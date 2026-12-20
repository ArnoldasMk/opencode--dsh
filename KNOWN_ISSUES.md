# Known issues

Current issues against DSH 0.3 / OpenCode ACP after the upstream 0.1.1 import:

1. **Missing adapter image metadata methods**
   - `OpencodeAcpAdapter` in `src/adapter.ts` does not implement
     `imageRequestPricing()` / `imageRequestTarget()` expected by current
     `@deepseek-ai/dsh-llm` (`LlmAdapter`).
   - Model-switch compaction calls `imageRequestPricing()` and fails with
     `MODEL_SWITCH_COMPACTION_FAILED:
     this.adapters.get(...)?.adapter.imageRequestPricing is not a function`.
   - This can block switching from a large-context provider (e.g. local Qwen)
     to an `opencode-acp` model when DSH tries to compact first.

2. **OpenCode tool calls are not surfaced to DSH**
   - `OpencodeAcpAdapter.onNotification()` only forwards ACP
     `agent_thought_chunk` and `agent_message_chunk` updates.
   - `tool_call` / `tool_call_update` updates are ignored. OpenCode executes
     its own tools inside its daemon, so DSH sessions contain no `tool/call`
     events or tool-call blocks, and the DSH chat / Pi mode UI cannot display
     tool rows for those turns.
