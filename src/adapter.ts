import { AcpConnection, type AcpNotification } from "./acp.js";
import type { OpencodeModelInfo } from "./models.js";

/**
 * Duck-typed DSH LlmAdapter over the opencode ACP daemon.
 *
 * One DSH session maps to one persistent ACP session; incremental turns send
 * only new messages. ACP `agent_thought_chunk` events map to harness
 * reasoning blocks and `agent_message_chunk` to text blocks, so thinking
 * streams in the UI instead of arriving as a final result only.
 */

export const PROVIDER_ID = "opencode-acp";
export const TOOL_BRIDGE_NAME = "opencode_tool";

/** Open-block chunk protocol: the harness BlockAssembler closes open blocks at finish. */
export type StreamChunk =
  | { type: "block-start"; index: number; blockType: "reasoning" | "text" | "tool-call" }
  | { type: "text-delta"; index: number; text: string }
  | { type: "reasoning-delta"; index: number; text: string }
  | { type: "tool-call-delta"; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: "usage"; usage: { inputTokens: number; outputTokens: number } };

const REASONING_INDEX = 0;
const TEXT_INDEX = 1;

/** Max concurrently retained named sessions before LRU eviction kicks in. */
const MAX_SESSIONS = 32;
/** session/prompt can legitimately run for minutes; everything else uses the ACP default. */
const PROMPT_TIMEOUT_MS = 3_600_000;

interface SessionMapping {
  acpSessionId: string;
  /** number of harness history messages already reflected in the ACP session */
  sentCount: number;
  /** last stream() hit, used by LRU eviction */
  lastUsed: number;
  /** Final OpenCode text held for the DSH continuation step after bridge tool calls. */
  pendingFollowUp?: string;
}

interface AcpToolCapture {
  callId: string;
  name: string;
  title: string;
  kind: string;
  status: string;
  rawInput: unknown;
  content: unknown;
  rawOutput: unknown;
}

interface CapturedToolResult {
  text: string;
  isError: boolean;
  concludeTurn: boolean;
}

interface SessionTurn {
  chunks: StreamChunk[];
  updatesDone: boolean;
  error: Error | null;
  finished: boolean;
  /** block indexes already announced via block-start */
  openBlocks: Set<number>;
  /** condition-variable waiters woken whenever chunks arrive or the turn settles */
  waiters: Array<() => void>;
  /** ACP tool calls captured in first-seen order. */
  toolOrder: string[];
  tools: Map<string, AcpToolCapture>;
  /** True once OpenCode has announced its first tool call in this turn. */
  seenToolCall: boolean;
  /** Text chunks received after the latest tool call, held for the final reply. */
  deferredText: string;
  /** Text emitted in the DSH continuation step after bridge tool execution. */
  followUpText: string;
}

function wake(turn: SessionTurn): void {
  for (const w of turn.waiters.splice(0)) w();
}

function failure(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

export class OpencodeAcpAdapter {
  daemon: AcpConnection;
  catalog: () => OpencodeModelInfo[];
  cwd: () => string;
  log: (level: "info" | "warn" | "error", msg: string) => void;

  private sessions = new Map<string, SessionMapping>();
  private turns = new Map<string, SessionTurn>();
  /** sessionKeys with a stream() currently running; enforces one turn per conversation */
  private inflight = new Set<string>();
  /** Captured OpenCode results waiting for the DSH tool bridge to replay. */
  private capturedTools = new Map<string, CapturedToolResult>();
  private offExit: () => void;

  constructor(opts: {
    daemon: AcpConnection;
    catalog: () => OpencodeModelInfo[];
    cwd: () => string;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.daemon = opts.daemon;
    this.catalog = opts.catalog;
    this.cwd = opts.cwd;
    this.log = opts.log;
    opts.daemon.onNotifications((n) => this.onNotification(n));
    this.offExit = opts.daemon.onExit(() => {
      // every mapping is stale once the daemon dies; next call recreates + replays
      this.sessions.clear();
      for (const [, turn] of this.turns) {
        turn.error ??= new Error("opencode acp daemon exited mid-turn");
        this.settleTurn(turn);
      }
    });
  }

  dispose(): void {
    this.offExit();
    this.sessions.clear();
    this.turns.clear();
    this.capturedTools.clear();
  }

  providerInfo() {
    return { id: PROVIDER_ID, name: "OpenCode CLI (ACP)" };
  }

  /** Optional harness hook: use default retry policy. */
  providerRetryPolicy() {
    return undefined;
  }

  /**
   * OpenCode models advertise text-only inputModalities, so images are priced
   * as their deterministic text placeholder with zero visual tokens.
   */
  imageRequestPricing(_provider: string, _model: string) {
    return {
      priceImages: (images: any[]) => {
        if (!Array.isArray(images)) return [];
        return images.map((entry: any) => {
          const attachment = entry && entry.attachment !== undefined ? entry.attachment : entry;
          return { visualTokens: 0, text: textOnlyImageText(attachment) };
        });
      },
    };
  }

  /** Match the default LlmAdapter.imageRequestTarget() projection. */
  imageRequestTarget(_provider: string, _model: string, image: any) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    };
  }

  /** Consume one captured OpenCode result for the DSH tool bridge. */
  takeCapturedTool(callId: string): CapturedToolResult | undefined {
    const captured = this.capturedTools.get(callId);
    if (captured !== undefined) this.capturedTools.delete(callId);
    return captured;
  }

  listModels() {
    return this.catalog().map((m) => ({
      provider: PROVIDER_ID,
      id: m.id,
      name: m.name,
      inputModalities: ["text"],
    }));
  }

  async resolveModel(_provider: string, model: string, _signal?: AbortSignal) {
    const entry = this.catalog().find((m) => m.id === model);
    if (!entry) throw failure(`opencode-acp: unknown model "${model}" (run /opencode-refresh after installing new models)`, "UNKNOWN_MODEL");
    const efforts = entry.reasoning ? entry.variants : [];
    return {
      provider: PROVIDER_ID,
      id: model,
      name: entry.name,
      inputModalities: ["text"],
      ...(entry.contextWindow !== undefined ? { context: { contextWindow: entry.contextWindow } } : {}),
      ...(entry.maxOutputTokens !== undefined ? { defaultMaxTokens: entry.maxOutputTokens } : {}),
      ...(efforts.length > 0 ? {
        reasoning: {
          efforts: efforts.map((v) => ({ id: v, name: capitalize(v) })),
        },
      } : {}),
    };
  }

  /**
   * Bind exact-model metadata and dispatch to one adapter generation
   * (dsh-llm >=0.1.1-rc.2 calls this instead of resolveModel+stream directly).
   */
  async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: any) => this.stream(options),
    };
  }

  async *stream(options: any): AsyncGenerator<StreamChunk> {
    const messages: any[] = options.messages ?? [];
    if (messages.length === 0) throw failure("opencode-acp: empty conversation", "INVALID_REQUEST");
    const modelId: string = options.model;
    const effort: string | undefined = options.reasoningEffort;
    const signal: AbortSignal | undefined = options.signal;

    const explicitSession = options.sessionId !== undefined;
    const sessionKey = explicitSession ? String(options.sessionId) : `anon-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (this.inflight.has(sessionKey)) {
      throw failure("opencode-acp: previous turn on this conversation is still streaming", "TURN_IN_PROGRESS");
    }
    this.inflight.add(sessionKey);
    try {
      // The DSH agent loop continues one more step after our display-only
      // bridge tool runs. Answer that step from OpenCode's buffered final
      // text instead of sending the synthetic exchange back to OpenCode.
      const followUpMapping = this.sessions.get(sessionKey);
      if (followUpMapping && followUpMapping.pendingFollowUp !== undefined) {
        const followUp = followUpMapping.pendingFollowUp;
        followUpMapping.pendingFollowUp = undefined;
        followUpMapping.lastUsed = Date.now();
        followUpMapping.sentCount = messages.length;
        if (followUp.length > 0) {
          yield { type: "text-delta", index: TEXT_INDEX, text: followUp };
        }
        return;
      }

      await this.daemon.ensure();
      const catalogEntry = this.catalog().find((m) => m.id === modelId);
      if (!catalogEntry) throw failure(`opencode-acp: unknown model "${modelId}"`, "UNKNOWN_MODEL");

      let mapping = this.sessions.get(sessionKey);

      // Rebuild when the mapping is gone or history shrank/changed shape (regenerate/edit).
      if (!mapping || messages.length <= mapping.sentCount) {
        if (mapping) await this.closeSession(mapping.acpSessionId);
        const acpSessionId = await this.createSession(modelId, catalogEntry, effort, signal);
        mapping = { acpSessionId, sentCount: messages.length, lastUsed: Date.now() };
        this.sessions.set(sessionKey, mapping);
        try {
          yield* this.pump(acpSessionId, flattenAll(options.system, messages), signal, mapping);
        } finally {
          // Anonymous mappings can never be hit again: release the daemon-side
          // session immediately instead of letting it accumulate there.
          if (!explicitSession) {
            this.sessions.delete(sessionKey);
            await this.closeSession(acpSessionId);
          }
        }
      } else {
        mapping.lastUsed = Date.now();
        const delta = flattenMessages(messages.slice(mapping.sentCount));
        if (!delta.some((t) => t.trim().length > 0)) return; // nothing new to ask; avoid an empty prompt round trip
        await this.applyEffortIfChanged(mapping.acpSessionId, catalogEntry, effort, signal);
        mapping.sentCount = messages.length;
        yield* this.pump(mapping.acpSessionId, delta.map((text) => ({ type: "text", text })), signal, mapping);
      }
    } finally {
      this.inflight.delete(sessionKey);
      if (explicitSession) this.evictSessions(sessionKey);
    }
  }

  /** Close + drop least-recently-used named sessions over the cap. Never touches
   *  the conversation in use or any session with an active turn. */
  private evictSessions(keepKey: string): void {
    if (this.sessions.size <= MAX_SESSIONS) return;
    const candidates = [...this.sessions.entries()]
      .filter(([key, m]) => key !== keepKey && !this.turns.has(m.acpSessionId))
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
    let excess = this.sessions.size - MAX_SESSIONS;
    for (const [key, m] of candidates) {
      if (excess <= 0) break;
      excess--;
      this.sessions.delete(key);
      void this.closeSession(m.acpSessionId);
    }
  }

  /**
   * Dispatch one prompt and stream its notification chunks while generation is
   * still running — the prompt promise is consumed concurrently, never awaited first.
   */
  private async *pump(acpSessionId: string, parts: Array<{ type: "text"; text: string }>, signal: AbortSignal | undefined, mapping: SessionMapping): AsyncGenerator<StreamChunk> {
    const turn = this.beginTurn(acpSessionId);
    const promptPromise = this.prompt(acpSessionId, parts, turn, signal).catch((err: any) => {
      turn.error ??= err instanceof Error ? err : new Error(String(err));
      this.settleTurn(turn);
    });
    try {
      while (true) {
        if (signal?.aborted) this.daemon.notify("session/cancel", { sessionId: acpSessionId });
        const next = await this.nextChunk(turn);
        if (next.done) {
          if (turn.error) throw turn.error;
          if (turn.toolOrder.length > 0 && turn.followUpText.length > 0) {
            mapping.pendingFollowUp = turn.followUpText;
          }
          return;
        }
        yield next.value!;
      }
    } finally {
      this.turns.delete(acpSessionId);
      await promptPromise;
    }
  }

  // ---- ACP session helpers -------------------------------------------------

  private async createSession(modelId: string, entry: OpencodeModelInfo, effort: string | undefined, signal?: AbortSignal): Promise<string> {
    const created = await this.daemon.request("session/new", { cwd: this.cwd(), mcpServers: [] }, signal);
    const sessionId: string = created.sessionId;
    await this.daemon.request("session/set_config_option", { sessionId, configId: "model", value: modelId }, signal).catch((err) => {
      throw failure(`opencode-acp: failed to select model ${modelId}: ${err.message}`, "UNKNOWN_MODEL");
    });
    if (effort && entry.variants.includes(effort)) {
      await this.daemon.request("session/set_config_option", { sessionId, configId: "effort", value: effort }, signal).catch(() => {});
    }
    return sessionId;
  }

  /** Re-apply the effort on a continuing session (it persists per ACP session, but is cheap to keep exact). */
  private applyEffortIfChanged(sessionId: string, entry: OpencodeModelInfo, effort: string | undefined, signal?: AbortSignal): Promise<void> {
    if (!effort || !entry.variants.includes(effort)) return Promise.resolve();
    return this.daemon.request("session/set_config_option", { sessionId, configId: "effort", value: effort }, signal).then(() => undefined).catch(() => {});
  }

  private async closeSession(acpSessionId: string): Promise<void> {
    this.turns.delete(acpSessionId);
    try {
      await this.daemon.request("session/close", { sessionId: acpSessionId });
    } catch {}
  }

  /**
   * Dispatch one prompt and pump its notifications into the turn queue;
   * appends usage + terminal error mapping, then settles. Never throws.
   */
  private async prompt(acpSessionId: string, parts: Array<{ type: "text"; text: string }>, turn: SessionTurn, signal?: AbortSignal): Promise<void> {
    if (parts.length === 0 || parts.every((p) => p.text.trim().length === 0)) {
      throw failure("opencode-acp: nothing to send", "EMPTY_RESPONSE");
    }
    const abortForward = () => this.daemon.notify("session/cancel", { sessionId: acpSessionId });
    signal?.addEventListener("abort", abortForward, { once: true });

    let response: any;
    try {
      response = await this.daemon.request("session/prompt", { sessionId: acpSessionId, prompt: parts }, signal, PROMPT_TIMEOUT_MS);
    } catch (err: any) {
      signal?.removeEventListener("abort", abortForward);
      turn.error ??= err instanceof Error ? err : new Error(String(err));
      this.settleTurn(turn);
      return;
    }
    signal?.removeEventListener("abort", abortForward);
    turn.updatesDone = true;

    const usage = response?.usage;
    if (usage && (usage.outputTokens > 0 || usage.totalTokens > 0)) {
      turn.chunks.push({
        type: "usage",
        usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 },
      });
    }
    switch (response?.stopReason) {
      case "max_tokens":
        turn.error = failure("opencode-acp: hit the model's output token limit", "MAX_TOKENS");
        break;
      case "refusal":
        turn.error = failure("opencode-acp: the model refused the request", "CONTENT_FILTER");
        break;
      case "cancelled":
        turn.error = failure("opencode-acp: generation cancelled", "ABORTED");
        break;
      case "end_turn":
      default:
        break;
    }
    if (!turn.error) this.finalizeTurnTools(turn);
    this.settleTurn(turn);
  }

  // ---- notification -> chunk queue -----------------------------------------

  private onNotification(n: AcpNotification): void {
    if (n.method !== "session/update") return;
    const update = n.params?.update;
    const acpSessionId = n.params?.sessionId;
    const turn = this.turns.get(acpSessionId);
    if (!turn || turn.updatesDone) return;
    switch (update?.sessionUpdate) {
      case "agent_thought_chunk": {
        const text = update.content?.text ?? "";
        if (text) pushChunk(turn, { type: "block-start", index: REASONING_INDEX, blockType: "reasoning" }, { type: "reasoning-delta", index: REASONING_INDEX, text });
        break;
      }
      case "agent_message_chunk": {
        const text = update.content?.text ?? "";
        if (text) {
          if (turn.seenToolCall) turn.deferredText += text;
          else pushChunk(turn, { type: "text-delta", index: TEXT_INDEX, text });
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        this.recordToolUpdate(turn, update);
        break;
      }
      default:
        // usage_update / available_commands_update and other ACP metadata are ignored.
        return;
    }
    wake(turn);
  }

  private recordToolUpdate(turn: SessionTurn, update: any): void {
    const callId = typeof update?.toolCallId === "string" ? update.toolCallId : "";
    if (!callId) return;
    let tool = turn.tools.get(callId);
    if (tool === undefined) {
      // Text between two OpenCode tools belongs before the tool-call blocks in
      // this DSH step; text after the last tool is held for the follow-up step.
      if (turn.seenToolCall && turn.deferredText.length > 0) {
        turn.chunks.push({ type: "text-delta", index: TEXT_INDEX, text: turn.deferredText });
        turn.deferredText = "";
      }
      tool = {
        callId,
        name: "",
        title: "",
        kind: "",
        status: "pending",
        rawInput: undefined,
        content: undefined,
        rawOutput: undefined,
      };
      turn.tools.set(callId, tool);
      turn.toolOrder.push(callId);
    }
    if (typeof update.name === "string" && update.name) tool.name = update.name;
    if (typeof update.title === "string" && update.title) tool.title = update.title;
    if (typeof update.kind === "string" && update.kind) tool.kind = update.kind;
    if (typeof update.status === "string" && update.status) tool.status = update.status;
    if (update.rawInput !== undefined) {
      if (update.rawInput !== null && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)
        && tool.rawInput !== null && typeof tool.rawInput === "object" && !Array.isArray(tool.rawInput)) {
        tool.rawInput = { ...(tool.rawInput as Record<string, unknown>), ...(update.rawInput as Record<string, unknown>) };
      } else {
        tool.rawInput = update.rawInput;
      }
    }
    if (update.rawOutput !== undefined) tool.rawOutput = update.rawOutput;
    if (update.content !== undefined) tool.content = update.content;
    turn.seenToolCall = true;
  }

  private finalizeTurnTools(turn: SessionTurn): void {
    if (turn.toolOrder.length === 0) return;
    const tools = turn.toolOrder
      .map((callId) => turn.tools.get(callId))
      .filter((tool): tool is AcpToolCapture => tool !== undefined);
    if (tools.length === 0) return;

    turn.followUpText = turn.deferredText.trim().length > 0 ? turn.deferredText : "";
    const hasFollowUp = turn.followUpText.length > 0;
    for (let i = 0; i < tools.length; i += 1) {
      const tool = tools[i]!;
      const callId = `opencode-${tool.callId}`;
      const index = 2 + i;
      turn.chunks.push({ type: "block-start", index, blockType: "tool-call" });
      turn.chunks.push({
        type: "tool-call-delta",
        index,
        id: callId,
        name: TOOL_BRIDGE_NAME,
        argumentsDelta: JSON.stringify(buildToolBridgeArgs(tool)),
      });
      const isError = acpToolIsError(tool);
      const isLast = i === tools.length - 1;
      this.rememberCapturedTool(callId, {
        text: formatAcpToolOutput(tool),
        isError,
        concludeTurn: isLast && !hasFollowUp && !isError,
      });
    }
  }

  private rememberCapturedTool(callId: string, result: CapturedToolResult): void {
    this.capturedTools.set(callId, result);
    while (this.capturedTools.size > 1024) {
      const oldest = this.capturedTools.keys().next().value;
      if (oldest === undefined) break;
      this.capturedTools.delete(oldest);
    }
  }

  private beginTurn(acpSessionId: string): SessionTurn {
    const existing = this.turns.get(acpSessionId);
    if (existing && !existing.finished) {
      throw failure("opencode-acp: turn already in progress for this acp session", "TURN_IN_PROGRESS");
    }
    const turn: SessionTurn = {
      chunks: [],
      updatesDone: false,
      error: null,
      finished: false,
      openBlocks: new Set<number>(),
      waiters: [],
      toolOrder: [],
      tools: new Map(),
      seenToolCall: false,
      deferredText: "",
      followUpText: "",
    };
    this.turns.set(acpSessionId, turn);
    return turn;
  }

  private async nextChunk(turn: SessionTurn): Promise<IteratorResult<StreamChunk>> {
    for (;;) {
      const chunk = turn.chunks.shift();
      if (chunk) return { done: false, value: chunk };
      if (turn.finished) return { done: true, value: undefined };
      await new Promise<void>((resolve) => turn.waiters.push(resolve));
    }
  }

  private settleTurn(turn: SessionTurn): void {
    turn.finished = true;
    wake(turn);
  }
}

/** Emit a block-start once per block kind before its first delta of that kind. */
function pushChunk(turn: SessionTurn, ...chunks: StreamChunk[]): void {
  if (chunks.length >= 2 && chunks[0]!.type === "block-start" && chunks[1]!.type.endsWith("-delta")) {
    const start = chunks[0] as Extract<StreamChunk, { type: "block-start" }>;
    if (!turn.openBlocks.has(start.index)) {
      turn.openBlocks.add(start.index);
      turn.chunks.push(start);
    }
    turn.chunks.push(chunks[1]!);
  } else {
    turn.chunks.push(...chunks);
  }
}

function capitalize(v: string): string {
  return v.split(/[_-]/).map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part)).join(" ");
}

function textOnlyImageText(ref: any): string {
  const id = ref && ref.attachmentId !== undefined ? String(ref.attachmentId) : "";
  const digest = id.slice("sha256:".length, "sha256:".length + 8);
  return `[image omitted because this model accepts text only; attachment sha256:${digest}]`;
}

function acpContentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(acpContentText).join("");
  if (value === undefined || value === null) return "";
  if (typeof value === "object") {
    const record = value as any;
    if (record.type === "text" && typeof record.text === "string") return record.text;
    if (record.type === "image") return "[image]";
    if (record.type === "resource" || record.type === "resource_link") {
      if (record.resource && typeof record.resource.text === "string") return record.resource.text;
      return `[resource${record.uri !== undefined ? `: ${String(record.uri)}` : ""}]`;
    }
    try {
      return JSON.stringify(record);
    } catch {
      return String(record);
    }
  }
  return String(value);
}

function acpToolPieceText(piece: unknown): string {
  if (piece === undefined || piece === null) return "";
  if (typeof piece !== "object") return acpContentText(piece);
  const record = piece as any;
  switch (record.type) {
    case "content":
      return acpContentText(record.content);
    case "diff": {
      const path = typeof record.path === "string" ? record.path : "file";
      const oldText = typeof record.oldText === "string" ? record.oldText : "";
      const newText = typeof record.newText === "string" ? record.newText : "";
      if (oldText || newText) {
        return `${oldText ? `--- ${path}\n${oldText}\n` : ""}+++ ${path}\n${newText}`;
      }
      return `[diff: ${path}]`;
    }
    case "terminal":
      return `[terminal: ${record.terminalId !== undefined ? String(record.terminalId) : ""}]`;
    default:
      return acpContentText(record);
  }
}

function acpToolIsError(tool: AcpToolCapture): boolean {
  const status = tool.status.toLowerCase();
  if (status === "failed" || status === "error") return true;
  const raw = tool.rawOutput;
  if (raw && typeof raw === "object") {
    const metadata = (raw as any).metadata;
    if (metadata && typeof metadata === "object") {
      const metadataStatus = typeof metadata.status === "string" ? metadata.status.toLowerCase() : "";
      if (metadataStatus === "failed" || metadataStatus === "error") return true;
    }
  }
  return false;
}

function formatAcpToolOutput(tool: AcpToolCapture): string {
  let output = "";
  if (Array.isArray(tool.content)) {
    output = tool.content.map(acpToolPieceText).filter((part: string) => part.length > 0).join("\n");
  } else if (tool.content !== undefined) {
    output = acpContentText(tool.content);
  }
  if (!output && tool.rawOutput !== undefined) {
    output = typeof tool.rawOutput === "string" ? tool.rawOutput : acpContentText(tool.rawOutput);
  }
  if (!output) output = acpToolIsError(tool) ? "OpenCode tool failed" : "OpenCode tool completed";
  return output;
}

function summarizeToolInput(rawInput: unknown): string {
  if (rawInput === undefined) return "";
  let text = "";
  try {
    const json = JSON.stringify(rawInput);
    text = typeof json === "string" ? json : String(rawInput);
  } catch {
    text = String(rawInput);
  }
  return text.length > 8000 ? `${text.slice(0, 8000)}…` : text;
}

function buildToolBridgeArgs(tool: AcpToolCapture): { description: string; tool: string; kind: string; input: string } {
  const name = tool.name.trim() || "tool";
  const title = tool.title.trim();
  const description = title && title !== name ? `${name}: ${title}` : name;
  return {
    description,
    tool: tool.name.trim(),
    kind: tool.kind.trim(),
    input: summarizeToolInput(tool.rawInput),
  };
}

// ---- harness message flattening ---------------------------------------------

function blockText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b: any) => b.type === "text").map((b: any) => b.text ?? "").join("");
  return "";
}

function flattenOne(message: any): string | null {
  const role = message.role;
  if (role === "system") {
    const t = blockText(message.content);
    return t ? `[system]\n${t}` : null;
  }
  if (role === "assistant") {
    const blocks: any[] = Array.isArray(message.content) ? message.content : [];
    // The synthetic bridge step carries OpenCode's tool calls for DSH display;
    // never replay that bridge exchange back to OpenCode as new history.
    if (blocks.some((block) => block && block.type === "tool-call" && block.name === TOOL_BRIDGE_NAME)) return null;
    const segments: string[] = [];
    for (const block of blocks) {
      if (block.type === "text" && block.text) segments.push(block.text);
      else if (block.type === "tool-call") segments.push(`[called tool ${block.name}]`);
    }
    return segments.length > 0 ? `[assistant]\n${segments.join("\n")}` : null;
  }
  if (role === "user") {
    const segments: string[] = [];
    for (const block of message.content ?? []) {
      if (block.type === "text" && block.text) segments.push(block.text);
      else if (block.type === "tool-result") segments.push(`[tool result]\n${blockText(block.content)}`);
    }
    return segments.length > 0 ? segments.join("\n") : null;
  }
  return null;
}

function flattenMessages(messages: any[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    const text = flattenOne(m);
    if (text && text.trim()) out.push(text);
  }
  return out;
}

function flattenAll(system: any, messages: any[]): Array<{ type: "text"; text: string }> {
  const all: string[] = [];
  const sys = system !== undefined ? flattenOne({ role: "system", content: typeof system === "string" ? [{ type: "text", text: system }] : system }) : null;
  if (sys) all.push(sys);
  all.push(...flattenMessages(messages));
  return all.map((text) => ({ type: "text" as const, text }));
}
