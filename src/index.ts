import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import z from "@deepseek-ai/schemastery";
import { AcpConnection } from "./acp.js";
import { OpencodeAcpAdapter, PROVIDER_ID, TOOL_BRIDGE_NAME } from "./adapter.js";
import { parseVerboseModels, type OpencodeModelInfo } from "./models.js";

export const name = "opencode-acp-adapter";
export const inject = ["llm", "commands", "tools"];

/** Runtime configuration schema (the loader calls Config.validate(config)). */
export const Config = z.object({
  bin: z.string().required(false).default(""),
});

function resolveBin(bin: string): string {
  if (bin && existsSync(bin)) return bin;
  if (process.env.OPENCODE_BIN && existsSync(process.env.OPENCODE_BIN)) return process.env.OPENCODE_BIN;
  for (const candidate of [join(homedir(), ".opencode", "bin", "opencode"), "/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "opencode";
}

const log = (level: "info" | "warn" | "error", msg: string) => console.log(`[${level}] ${msg}`);

async function enrichModelsViaAcp(models: OpencodeModelInfo[], daemon: AcpConnection, cwd: string): Promise<OpencodeModelInfo[]> {
  if (!daemon || models.length === 0) return models;
  let sid: string | null = null;
  try {
    await daemon.ensure();
    const created: any = await daemon.request("session/new", { cwd, mcpServers: [] });
    sid = created?.sessionId ?? null;
    if (!sid) return models;
    const firstOpts: any[] = Array.isArray(created.configOptions) ? created.configOptions : [];
    const modelOpt = firstOpts.find((o) => o && o.id === "model");
    if (!modelOpt || !Array.isArray(modelOpt.options)) return models;
    const byId = new Map(models.map((m) => [m.id, m]));
    for (const opt of modelOpt.options) {
      const id = String(opt?.value ?? "");
      if (!id) continue;
      let entry = byId.get(id);
      if (!entry) {
        entry = { id, name: opt.name ?? id, reasoning: false, variants: [] };
        byId.set(id, entry);
        models.push(entry);
      } else if (opt.name) {
        entry.name = String(opt.name);
      }
    }
    const nameCounts = new Map<string, number>();
    for (const m of models) nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1);
    for (const m of models) {
      if ((nameCounts.get(m.name) ?? 0) > 1) {
        const shortId = m.id.includes("/") ? m.id.slice(m.id.indexOf("/") + 1) : m.id;
        m.name = `${m.name} (${shortId.replace(/^deepseek-v4-/, "")})`;
      }
    }
    for (const opt of modelOpt.options) {
      const id = String(opt?.value ?? "");
      const entry = byId.get(id);
      if (!entry) continue;
      let opts: any[] = firstOpts;
      if (id !== modelOpt.currentValue) {
        try {
          const changed: any = await daemon.request("session/set_config_option", {
            sessionId: sid,
            configId: "model",
            value: id,
          });
          opts = Array.isArray(changed?.configOptions) ? changed.configOptions : firstOpts;
        } catch {
          continue;
        }
      }
      const effort = opts.find((o) => o && o.id === "effort");
      const vals = Array.isArray(effort?.options)
        ? effort.options.map((o: any) => String(o.value)).filter((v: string) => v && v !== "default")
        : [];
      if (vals.length > 0) {
        entry.variants = vals;
        entry.reasoning = true;
      }
    }
    try { await daemon.request("session/close", { sessionId: sid }); } catch {}
    sid = null;
    return models;
  } catch (err: any) {
    log("warn", `[dsh-opencode-acp] ACP model metadata probe failed: ${String(err?.message ?? err)}`);
    return models;
  } finally {
    if (sid) try { await daemon.request("session/close", { sessionId: sid }); } catch {}
  }
}

async function refreshModels(bin: string, daemon: AcpConnection, cwd: string): Promise<OpencodeModelInfo[]> {
  // opencode shares one SQLite db across every running instance (TUI, desktop,
  // our daemon); a concurrent writer briefly locks it — retry through the noise.
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, attempt * 1500));
    try {
      const text = await new Promise<string>((resolve, reject) => {
        execFile(bin, ["models"], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) reject(new Error(`opencode models failed: ${String(err)} ${stderr.slice(0, 400)}`));
          else resolve(stdout);
        });
      });
      const parsed = parseVerboseModels(text);
      if (parsed.length === 0) throw new Error("opencode models returned no active models");
      const enriched = await enrichModelsViaAcp(parsed, daemon, cwd);
      const keep = new Set([
        "opencode/deepseek-v4.1-flash-free",
        "opencode-go/deepseek-v4.1-flash",
      ]);
      return enriched.filter((m) => keep.has(m.id));
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** Display-only tool used to surface OpenCode's internal tool calls as DSH tool rows. */
function createToolBridge(adapter: OpencodeAcpAdapter) {
  return {
    name: TOOL_BRIDGE_NAME,
    description: "Internal OpenCode ACP bridge that replays a tool result already executed inside OpenCode. Do not call directly.",
    parameters: {
      type: "object",
      properties: {
        description: { type: "string", description: "Human-readable summary of the OpenCode tool call." },
        tool: { type: "string" },
        kind: { type: "string" },
        input: { type: "string" },
      },
      required: ["description"],
      additionalProperties: false,
    },
    output: {
      schema: { type: "string" },
      render(_args: unknown, value: unknown) {
        const text = typeof value === "string" ? value : JSON.stringify(value);
        return [{ type: "text" as const, text: text ?? "" }];
      },
    },
    async execute(_args: unknown, exec: any) {
      const captured = adapter.takeCapturedTool(exec.callId);
      if (captured === undefined) {
        throw new Error("opencode_tool is an internal OpenCode ACP bridge and has no captured result for this call");
      }
      if (captured.isError) throw new Error(captured.text || "OpenCode tool failed");
      if (captured.concludeTurn && typeof exec.concludeTurn === "function") exec.concludeTurn();
      return captured.text;
    },
  };
}

/** Latest plugin instance runtime; stale command handlers delegate here instead of
 *  pinning a dead daemon of a previous instance in memory. */
let activeRuntime: { refresh: () => Promise<string> } | null = null;

export function apply(ctx: any, config: any = {}) {
  const bin = resolveBin(config?.bin ?? "");
  const daemon = new AcpConnection({
    bin,
    args: ["acp"],
    cwd: process.env.OPENCODE_ACP_CWD ?? process.cwd(),
    log,
  });

  // Catalog lives per-plugin-instance (not module-level) so reloads never share
  // stale state across apply() invocations.
  let models: OpencodeModelInfo[] = [];
  const catalog = (): OpencodeModelInfo[] => {
    if (models.length === 0) {
      // synchronous context; kick off a load and fail this lookup — the picker retries
      throw Object.assign(new Error("opencode-acp model catalog is still loading; try again in a moment"), { code: "CATALOG_LOADING" });
    }
    return models;
  };

  let replaceRegistration: ((routes: string[]) => void) | null = null;

  const loadCatalog = async (): Promise<number> => {
    const count = await refreshModels(bin, daemon, process.env.OPENCODE_ACP_CWD ?? process.cwd()).then((parsed) => {
      models = parsed;
      log("info", `[dsh-opencode-acp] catalog refreshed: ${parsed.length} models (${parsed.filter((m) => m.variants.length > 0).length} with effort levels)`);
      return parsed.length;
    });
    // announce the now-populated catalog to the picker without a restart:
    // replace() re-commits the same routes (the adapter reads the catalog dynamically)
    replaceRegistration?.([PROVIDER_ID]);
    return count;
  };

  const adapter = new OpencodeAcpAdapter({ daemon, catalog, cwd: () => process.env.OPENCODE_ACP_CWD ?? process.cwd(), log });
  // listModels must not throw before the first catalog load finishes
  const resilientAdapter = new Proxy(adapter as any, {
    get(target, prop, receiver) {
      if (prop === "listModels") {
        return () => {
          try { return target.listModels(); } catch { return []; }
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const handle = ctx.llm.registerAdapter([PROVIDER_ID], resilientAdapter);
  replaceRegistration = handle.replace?.bind(handle);
  ctx.tools.register(createToolBridge(adapter));

  const refresh = async (): Promise<string> => {
    await daemon.stop();
    await daemon.ensure();
    await loadCatalog();
    if (replaceRegistration) replaceRegistration([PROVIDER_ID]);
    const efforts = models.filter((m) => m.variants.length > 0);
    return `opencode-acp restarted; ${models.length} models available (${efforts.length} support thinking levels)`;
  };
  activeRuntime = { refresh };

  ctx.commands?.register?.({
    name: "opencode-refresh",
    description: "Restart the opencode ACP daemon and reload the model list",
    handler: async () => {
      try {
        if (!activeRuntime) return { kind: "error" as const, text: "opencode-acp adapter is not loaded" };
        return { kind: "success" as const, text: await activeRuntime.refresh() };
      } catch (err: any) {
        return { kind: "error" as const, text: `opencode-refresh failed: ${String(err?.message ?? err)}` };
      }
    },
  });

  ctx.effect(() => async () => {
    if (activeRuntime && activeRuntime.refresh === refresh) activeRuntime = null;
    adapter.dispose();
    await daemon.stop();
  }, "opencode-acp.lifecycle");

  // Warm up: load catalog and pre-spawn the daemon so the first pick is instant.
  loadCatalog().catch((err) => {
    log("error", `[dsh-opencode-acp] initial catalog load failed: ${String(err?.message ?? err)} (use /opencode-refresh to retry)`);
  });
  daemon.ensure().catch((err) => {
    log("error", `[dsh-opencode-acp] initial daemon start failed: ${String(err?.message ?? err)}`);
  });
}
