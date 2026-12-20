/**
 * Model catalog discovery via `opencode models --verbose`.
 * Output is a repeating section: `provider/model` header line, then one
 * pretty-printed JSON object, then a blank line.
 */

export interface OpencodeModelInfo {
  /** provider-qualified id, e.g. "opencode/big-pickle" */
  id: string;
  name: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning: boolean;
  /** thinking-level variant keys, e.g. ["low","medium","high"] */
  variants: string[];
}

interface VerboseModel {
  id?: string;
  name?: string;
  providerID?: string;
  status?: string;
  limit?: { context?: number; input?: number; output?: number };
  capabilities?: { reasoning?: boolean };
  variants?: Record<string, unknown>;
}

const HEADER = /^([a-z0-9][\w.-]*\/[\w.:-]+)\s*$/;

/** Parse `opencode models --verbose` text into model descriptors. */
export function parseVerboseModels(text: string): OpencodeModelInfo[] {
  // OpenCode v2 plain-text catalog compatibility.
  const plainIds = text.trim().split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (plainIds.length > 0 && plainIds.every((line) => /^[\w.-]+\/[\w./:-]+$/.test(line))) {
    return [...new Set(plainIds)].map((id) => ({
      id,
      name: id,
      reasoning: false,
      variants: [],
    }));
  }

  const lines = text.split("\n");
  const models: OpencodeModelInfo[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!HEADER.test(line)) continue;
    // collect the JSON block that follows (brace-balanced)
    let json = "";
    let depth = 0;
    let started = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = lines[j]!;
      if (!started && l.trim().length === 0) continue;
      if (!started && !l.trimStart().startsWith("{")) break;
      started = true;
      json += l + "\n";
      depth += countBraces(l);
      if (depth <= 0) { j++; break; }
    }
    i = j - 1;
    let parsed: VerboseModel;
    try { parsed = JSON.parse(json); } catch { continue; }
    const id = line;
    if (seen.has(id)) continue;
    if (parsed.status && parsed.status !== "active") continue;
    seen.add(id);
    const variantKeys = Object.keys(parsed.variants ?? {}).filter((k) => k !== "default");
    models.push({
      id,
      name: parsed.name ?? parsed.id ?? id,
      contextWindow: parsed.limit?.context,
      maxOutputTokens: parsed.limit?.output,
      reasoning: !!parsed.capabilities?.reasoning,
      variants: variantKeys,
    });
  }
  return models;
}

function countBraces(line: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of line) {
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
  }
  return depth;
}
