import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import z from "@deepseek-ai/schemastery";
import { AcpConnection } from "./acp.js";
import { OpencodeAcpAdapter, PROVIDER_ID } from "./adapter.js";
import { parseVerboseModels, type OpencodeModelInfo } from "./models.js";

export const name = "opencode-acp-adapter";
export const inject = ["llm", "commands"];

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

async function refreshModels(bin: string): Promise<OpencodeModelInfo[]> {
  // opencode shares one SQLite db across every running instance (TUI, desktop,
  // our daemon); a concurrent writer briefly locks it — retry through the noise.
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, attempt * 1500));
    try {
      const text = await new Promise<string>((resolve, reject) => {
        execFile(bin, ["models", "--verbose"], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) reject(new Error(`opencode models failed: ${String(err)} ${stderr.slice(0, 400)}`));
          else resolve(stdout);
        });
      });
      const parsed = parseVerboseModels(text);
      if (parsed.length === 0) throw new Error("opencode models --verbose returned no active models");
      return parsed;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** Latest plugin instance runtime; stale command handlers delegate here instead of
 *  pinning a dead daemon of a previous instance in memory. */
let activeRuntime: { refresh: () => Promise<string> } | null = null;

export function apply(ctx: any, config: any = {}) {
  const bin = resolveBin(config?.bin ?? "");
  const daemon = new AcpConnection({
    bin,
    args: ["acp", "--port", "0"],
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
    const count = await refreshModels(bin).then((parsed) => {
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
