# @pananfly/dsh-opencode-acp

> 仓库地址: https://github.com/pananfly/dsh-opencode-acp · npm: `@pananfly/dsh-opencode-acp`

[English](./README.md) | **中文**

DSH LLM 适配器——注册模拟提供方 **`opencode-acp`**，把所有调用路由到一个常驻的 `opencode acp` 守护进程（stdio 上的按行分隔 JSON-RPC）。在 DSH 模型选择器里像普通提供方一样选用——完整 agent 轮次（opencode 自带工具）、流式思考、思考强度可选。

## 功能

- **模拟提供方** —— 通过 `ctx.llm.registerAdapter` 注册 `["opencode-acp"]`，选择器把它与真实提供方并列展示，其余不变
- **单常驻守护进程** —— 全部对话共用一个 `opencode acp --port 0` 子进程；意外退出后懒重启，绝不按请求拉起
- **流式思考** —— ACP `agent_thought_chunk` → harness reasoning 块，`agent_message_chunk` → text 块，思考过程实时渲染而非最终一次性返回
- **思考强度** —— opencode 模型的 `variants` 映射为选择器的 effort 选项；`reasoningEffort` 经 `session/set_config_option {configId:"effort"}` 下发
- **模型目录** —— 启动时从 `opencode models --verbose` 解析一次（名称、上下文上限、reasoning 变体），支持不重启 dsh 热更新
- **完全委托** —— 工具执行发生在 opencode 内部（它自己的 bash/edit/read 与权限配置）；`opencode-acp` 轮次期间 DSH 侧工具不参与

## 架构

```
DSH harness ── 在选择器中选取 "opencode-acp/<model>"
   │  ctx.llm.registerAdapter(["opencode-acp"], adapter)
   ▼
OpencodeAcpAdapter (src/adapter.ts)
   会话→ACP session 映射（LRU ≤ 32）· 增量轮次差分
   历史扁平化 · 通知→chunk 泵 · 取消转发
   │  session/new · session/set_config_option · session/prompt
   │  session/cancel · session/close
   ▼
AcpConnection (src/acp.ts)
   stdio 按行分隔 JSON-RPC 2.0 · initialize 握手
   懒重启 · 单请求超时+abort · 宿主退出兜底 · stop 升级链
   ▼
opencode acp --port 0        （单个常驻子进程）
   由 opencode 运行自己的 agent 循环与工具
```

| 模块 | 职责 |
|---|---|
| `src/index.ts` | 插件入口：二进制定位、目录生命周期、命令与 dispose 注册、预热 |
| `src/models.ts` | 解析 `opencode models --verbose` 的重复段落（头行 + 花括号配平 JSON） |
| `src/acp.ts` | `AcpConnection`：stdio JSON-RPC 客户端、进程生命周期 |
| `src/adapter.ts` | `OpencodeAcpAdapter`：鸭子类型的 DSH LlmAdapter |

## 实施与修改要点

- **会话映射** —— 一个 DSH 会话（`options.sessionId`）映射一个持久 ACP session。首轮将完整历史扁平化为文本段重放（`[system]` / `[assistant]` / `[called tool x]` / `[tool result]` 标记），后续轮次只发增量（`sentCount` 水位）。无每轮进程或 session 开销。
- **历史收缩重建** —— 重新生成/编辑使历史短于水位时，关闭旧 ACP session 并新建一个全量重放。
- **匿名调用即用即关** —— 不带 `sessionId` 的 `stream()` 永远不会再被命中，因此在生成器 `finally` 中立即释放 daemon 侧 session。
- **LRU 会话上限** —— 有名会话上限 32；淘汰最久未用者并 `session/close`，永不触碰正在使用的会话或有进行中轮次的会话。
- **并发防护** —— 同一会话上一轮流式未结束时再次 `stream()` 直接抛 `TURN_IN_PROGRESS`，避免污染共享 ACP session。
- **流式泵** —— `session/prompt` 并发分发（从不先 await）；`session/update` 通知进入按 session 的轮次队列，由带条件变量 waiter 的异步生成器排空；每种块类型只发一次 `block-start`，UI 得到干净的 reasoning/text 块。
- **取消与错误映射** —— abort 信号转发 `session/cancel`；`stopReason` 的 `max_tokens/refusal/cancelled` 映射为 `MAX_TOKENS`/`CONTENT_FILTER`/`ABORTED`。
- **进程卫生** —— `process.once("exit")` SIGKILL 兜底防止宿主死亡留下孤儿 daemon；`stop()` 先关 stdin（EOF）再 SIGTERM，3 秒后升级 SIGKILL，4 秒硬上限保证 resolve；`ensure()` 会等待未完成的 stop 再重启（无双进程窗口）。
- **请求健壮性** —— 所有请求带超时（默认 30s，`session/prompt` 600s），abort 监听器必定移除，写失败即 reject，stdout 无换行输出超过 16MB 上限直接丢弃缓冲。
- **目录加载** —— `models --verbose` 重试 ×4（opencode 多实例共享同一 SQLite 库，并发写入会短暂锁库）。首次加载完成前 `listModels()` 经 Proxy 返回 `[]` 而非抛错；加载完成后 `handle.replace()` 重提交路由，选择器即时更新。
- **重载安全** —— `/opencode-refresh` 委托模块级 `activeRuntime`，被替换实例的旧命令操作的是当前 daemon，而不是复活已停止的旧实例。

## 使用

### 安装

```sh
# 从 npm
dsh plugin --profile web add @pananfly/dsh-opencode-acp
# 或本地
pnpm build && dsh plugin --profile web add ./path/to/dsh-opencode-acp
```

要求运行 dsh 的机器上装有 `opencode` 二进制。

### 二进制定位顺序

1. 插件配置 `bin`（见 `cordis.patch.yml`，由 `OPENCODE_BIN` 插值）
2. 环境变量 `OPENCODE_BIN`
3. `~/.opencode/bin/opencode`、`/opt/homebrew/bin/opencode`、`/usr/local/bin/opencode`
4. `PATH` 上的裸 `opencode`

### 配置

| 配置项 | 默认 | 说明 |
|---|---|---|
| `bin`（插件配置） | `""` | 显式指定 opencode 二进制路径 |
| `OPENCODE_BIN`（环境变量） | — | opencode 二进制路径兜底 |
| `OPENCODE_ACP_CWD`（环境变量） | dsh cwd | 交给 ACP session 的工作目录 |

### 命令

- `/opencode-refresh` —— 停止并重启 daemon、重载模型目录、热替换注册（`handle.replace`），无需重启 dsh 即可刷新选择器。

### 控制台

```
[info] [dsh-opencode-acp] spawning /Users/you/.opencode/bin/opencode acp --port 0
[info] [dsh-opencode-acp] daemon initialized
[info] [dsh-opencode-acp] catalog refreshed: 12 models (4 with effort levels)
[warn] [dsh-opencode-acp] daemon exited code=1 signal=null
[error] [dsh-opencode-acp] initial catalog load failed: ... (use /opencode-refresh to retry)
# /opencode-refresh → "opencode-acp restarted; 12 models available (4 support thinking levels)"
```

## 适用范围 —— 不适用于 TUI

provider 注册在**安装了本插件的 dsh profile 内部**（`ctx.llm.registerAdapter`）。因此当前只在 `web` profile 可用（`headless` 若也安装本插件则同样可用），**不适用于 TUI 调用场景**：

- dsh 官方只发布两个应用模板（`PROFILE_TEMPLATES`）：`web` → `dsh-web-app`、`headless` → `dsh-headless`。**不存在 TUI 应用**；CLI 帮助里出现的 `tui` 只是占位示例
- 其他任意 profile 名初始化出来的是裸 `@deepseek-ai/dsh-base`：插件能装进去，但没有任何应用被加载，也就没有模型选择器来消费注册的 provider
- profile 之间不共享插件——在这里安装只影响本 profile。反过来，没装本插件的 profile 无法解析指向 `opencode-acp/*` 的默认模型

若未来 dsh 发布了 TUI 应用，把本插件装进那个 profile 即可生效——适配器面向的是共享的 `llm` 服务 API。

## 说明

- 未注册 ACP permission handler：需要权限的 opencode 工具会被 opencode 自身自动拒绝；如需使用请在 opencode 自己的配置中放行。
- 工具记录保持干净：`tool_call`/`tool_call_update` 通知有意忽略（历史重放时仅出现紧凑的 `[called tool x]` 标记）。
- 会话有界：匿名轮次立即释放 ACP session；有名会话 LRU 上限 32——长期运行的 daemon 不会累积会话。

## 开发

```sh
pnpm install
pnpm build
pnpm typecheck
# 发布（scoped public）
pnpm publish --access public
```

## 许可证

MIT
