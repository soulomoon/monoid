// Shared schema, normalization, and sanitization gate for the 11-runtime golden corpus.
import { readFileSync } from "node:fs";

export type Json = any;

export const ALL_11_RUNTIMES = [
  "claude",
  "claude-tui",
  "codex",
  "dsh",
  "grok",
  "cursor",
  "devin",
  "hermes",
  "agy",
  "pi",
  "copilot",
] as const;

export type GoldenRuntime = (typeof ALL_11_RUNTIMES)[number];

export interface GoldenCase {
  id: string;
  runtime: GoldenRuntime | "dirsync" | "multi";
  runtimes?: GoldenRuntime[];
  kind:
    | "acp-stream"
    | "agy-open-meta"
    | "codex-stream"
    | "codex-errors"
    | "claude-stream"
    | "claude-tui-lifecycle"
    | "cursor-stream"
    | "dsh-stream"
    | "pi-stream"
    | "pi-setup"
    | "steer-unread"
    | "dirsync-rules";
  description: string;
  input: Json;
  expected: Json;
}

/// Parse a JSONL golden corpus file (ignoring blank lines and `#` / `//` comments).
export function loadCorpusJsonl(filePath: string): GoldenCase[] {
  const raw = readFileSync(filePath, "utf8");
  const cases: GoldenCase[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    try {
      cases.push(JSON.parse(trimmed) as GoldenCase);
    } catch (err) {
      throw new Error(`Invalid JSON in ${filePath}:${i + 1}: ${(err as Error).message}`);
    }
  }
  return cases;
}

/// Normalize runtime events according to the G2 golden oracle contract:
/// - Strips volatile per-turn counter fields (`turn`, `requestId`)
/// - Normalizes volatile wall timestamps (`startedAt` -> 0)
/// - Coalesces adjacent `live` `delta` events with the same `(id, field)` when `tokens` is absent
/// - Preserves strict causal ordering of all deterministic business events.
export function normalizeEvents(events: Json[]): Json[] {
  const out: Json[] = [];
  for (const raw of events) {
    const { turn: _turn, requestId: _req, ...event } = raw;
    if (event.type === "kept" && event.line && typeof event.line.startedAt === "number") {
      event.line = { ...event.line, startedAt: 0 };
    }
    const last = out.at(-1);
    if (
      event.type === "live" &&
      event.event?.kind === "delta" &&
      last?.type === "live" &&
      last.event?.kind === "delta" &&
      last.event.id === event.event.id &&
      last.event.field === event.event.field &&
      last.event.tokens === undefined &&
      event.event.tokens === undefined
    ) {
      out[out.length - 1] = {
        type: "live",
        event: { ...last.event, text: last.event.text + event.event.text },
      };
    } else {
      out.push(event);
    }
  }
  return out;
}

/// Patterns forbidden anywhere in the golden corpus or scale gate (ensuring 100% synthetic data).
const FORBIDDEN_PATTERNS: Array<{ name: string; re: RegExp }> = [
  {
    name: "real email domain",
    re: /@(?:cue\.surf|afk\.surf|toeverything\.info|gmail\.com|icloud\.com|outlook\.com|hotmail\.com|yahoo\.com|proton\.me|qq\.com|163\.com)\b/i,
  },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Slack user/channel ID", re: /\b[UC][0-9A-Z]{8,12}\b/ },
  { name: "Feishu open/chat ID", re: /\b(?:ou|oc)_[0-9a-f]{16,}\b/i },
  { name: "OpenAI/Anthropic secret key", re: /\bsk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: "real ULID workspace id", re: /\b01[A-Z0-9]{24}\b/ },
  { name: "real hex station id (64 chars)", re: /\b[0-9a-f]{64}\b/i },
];

export function assertSanitized(content: string, sourceLabel: string): void {
  for (const { name, re } of FORBIDDEN_PATTERNS) {
    const m = re.exec(content);
    if (m) {
      throw new Error(`Sanitization violation in ${sourceLabel}: matched ${name} (${m[0].slice(0, 16)}...)`);
    }
  }
}
