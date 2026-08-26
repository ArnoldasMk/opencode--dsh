import { spawn, type ChildProcess } from "node:child_process";

/**
 * Line-delimited JSON-RPC 2.0 client over one persistent `opencode acp` child process.
 * Handles the ACP handshake, lazy respawn after the daemon dies, and rejection of
 * in-flight requests when it exits.
 */

export interface AcpNotification {
  method: string;
  params: any;
}

interface Waiter {
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
  /** Releases per-request resources (abort listener, timeout timer). */
  cleanup?: () => void;
}

/** Hard cap for undelimited stdout buffering (pathological output guard). */
const MAX_LINE_BUFFER_BYTES = 16 * 1024 * 1024;
/** Default per-request timeout; long-running prompts pass a larger budget. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class AcpConnection {
  private bin: string;
  private args: string[];
  private cwd: string;
  private log?: (level: "info" | "warn" | "error", msg: string) => void;

  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, Waiter>();
  private buffer = "";
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private notificationHandler: ((n: AcpNotification) => void) | null = null;
  private exitHandlers = new Set<() => void>();

  constructor(opts: { bin: string; args?: string[]; cwd: string; log?: (level: "info" | "warn" | "error", msg: string) => void }) {
    this.bin = opts.bin;
    this.args = opts.args ?? ["acp", "--port", "0"];
    this.cwd = opts.cwd;
    this.log = opts.log;
  }

  /** Whether the underlying process is alive. */
  get alive(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  onExit(handler: () => void): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  onNotifications(handler: (n: AcpNotification) => void): void {
    this.notificationHandler = handler;
  }

  /**
   * Ensure a connected, initialized daemon. Concurrent callers share one start.
   * If the previous process died, spawns and handshakes a fresh one.
   */
  ensure(): Promise<void> {
    if (this.alive) return Promise.resolve();
    if (this.stopping) return this.stopping.then(() => this.ensure());
    if (!this.starting) this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  private start(): Promise<void> {
    this.log?.("info", `[dsh-opencode-acp] spawning ${this.bin} ${this.args.join(" ")}`);
    const proc = spawn(this.bin, this.args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    this.proc = proc;
    this.buffer = "";

    // Host-exit guard: if the host dies without running dispose effects,
    // take the daemon down with us (kill() is synchronous, safe inside "exit").
    const killOnHostExit = () => { try { proc.kill("SIGKILL"); } catch {} };
    process.once("exit", killOnHostExit);
    proc.on("exit", () => process.off("exit", killOnHostExit));

    proc.stdout!.on("data", (chunk: Buffer) => this.onData(chunk.toString()));
    proc.stderr!.on("data", (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line) this.log?.("warn", `[opencode-acp stderr] ${line}`);
    });
    // Swallow async EPIPE from a half-dead daemon; write() reports sync failures.
    proc.stdin!.on("error", () => {});
    proc.on("exit", (code, signal) => {
      if (this.proc === proc) this.proc = null;
      this.rejectAll(new Error(`opencode acp exited (code=${code} signal=${signal})`));
      for (const handler of this.exitHandlers) {
        try { handler(); } catch {}
      }
      this.log?.("warn", `[dsh-opencode-acp] daemon exited code=${code} signal=${signal}`);
    });
    proc.on("error", (err) => {
      this.rejectAll(new Error(`opencode acp spawn failed: ${String(err)}`));
      this.log?.("error", `[dsh-opencode-acp] spawn error: ${String(err)}`);
    });

    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }).then(() => {
      this.log?.("info", "[dsh-opencode-acp] daemon initialized");
    }).catch((err) => {
      try { proc.kill("SIGKILL"); } catch {}
      if (this.proc === proc) this.proc = null;
      throw err;
    });
  }

  private onData(text: string): void {
    this.buffer += text;
    if (this.buffer.length > MAX_LINE_BUFFER_BYTES && !this.buffer.includes("\n")) {
      this.log?.("error", "[dsh-opencode-acp] stdout produced an over-limit unterminated line; discarding buffer");
      this.buffer = "";
      return;
    }
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const waiter = this.pending.get(msg.id);
        if (!waiter) continue;
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(`${msg.error.message ?? "acp error"}${msg.error.code !== undefined ? ` (code ${msg.error.code})` : ""}`));
        else waiter.resolve(msg.result);
      } else if (msg.method !== undefined) {
        try { this.notificationHandler?.({ method: msg.method, params: msg.params }); } catch {}
      }
    }
  }

  private rejectAll(err: Error): void {
    for (const [, waiter] of this.pending) waiter.reject(err);
    this.pending.clear();
  }

  request(method: string, params: any, signal?: AbortSignal, timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS): Promise<any> {
    if (!this.alive) return Promise.reject(new Error("opencode acp daemon is not running"));
    if (signal?.aborted) return Promise.reject(new Error("aborted before dispatch"));
    const id = this.nextId++;
    return new Promise<any>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      let onAbort: (() => void) | null = null;

      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        onAbort = null;
      };
      const waiter: Waiter = {
        resolve: (msg) => { cleanup(); resolve(msg); },
        reject: (err) => { cleanup(); reject(err); },
      };

      this.pending.set(id, waiter);
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id);
        waiter.reject(new Error(`opencode acp write failed while dispatching "${method}"`));
        return;
      }

      timer = setTimeout(() => {
        this.pending.delete(id);
        waiter.reject(new Error(`opencode acp request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        onAbort = () => {
          if (this.pending.delete(id)) waiter.reject(new Error("request aborted while waiting for acp response"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  notify(method: string, params: any): void {
    if (!this.alive) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(msg: any): boolean {
    try {
      this.proc?.stdin?.write(JSON.stringify(msg) + "\n");
      return true;
    } catch (err) {
      this.log?.("error", `[dsh-opencode-acp] write failed: ${String(err)}`);
      return false;
    }
  }

  /**
   * Stop the daemon for good (plugin dispose or explicit refresh). Resolves once
   * the process is observed exiting (SIGKILL escalation after 3s, hard cap 4s so
   * callers never hang); ensure() waits for it before respawning.
   */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const proc = this.proc;
    this.proc = null;
    this.rejectAll(new Error("opencode acp daemon stopped"));
    if (!proc) return Promise.resolve();
    try { proc.stdin?.end(); } catch {}
    try { proc.kill("SIGTERM"); } catch {}
    const stoppingDone = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(escalate);
        clearTimeout(cap);
        resolve();
      };
      const escalate = setTimeout(() => {
        try { if (proc.exitCode === null) proc.kill("SIGKILL"); } catch {}
      }, 3000);
      escalate.unref?.();
      const cap = setTimeout(finish, 4000);
      cap.unref?.();
      proc.once("exit", finish);
      if (proc.exitCode !== null) finish();
    });
    this.stopping = stoppingDone;
    // Cleared asynchronously so even a synchronous settle (already-exited proc)
    // cannot leave a stale resolved promise behind for ensure() to loop on.
    void stoppingDone.then(() => {
      if (this.stopping === stoppingDone) this.stopping = null;
    });
    return stoppingDone;
  }
}
