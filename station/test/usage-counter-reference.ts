// The usage counter as it read in TypeScript before its reads moved to the reader (stillfail-pion,
// reader `--builder usage-counter`; src/usage/counter-mb.ts): the transcripts read here in chunks cut at whole lines,
// each runtime's lines parsed into calls (`callsOf`) and written through the store (store/usage.ts). The station has
// no counter in TypeScript to fall back to; this is what the program's reads are compared with, row by row, on the
// same transcripts (test/mb-usage-counter.test.ts), and what the drivers' tests read their usage lines with.
import { Clock } from "effect";
import { createReadStream } from "node:fs";
import { type FileHandle, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { createZstdDecompress } from "node:zlib";
import { liveClock } from "../src/ops/fibers.ts";
import { log } from "../src/ops/log.ts";
import { segmentsFrom, writtenLength } from "./reference/packed.ts";
import { parseIso, sharedTranscripts, transcriptDir, transcriptPaths } from "./reference/transcript.ts";
import type { SessionRow, Store, UsageCall, UsageFile, UsageFor, UsageTurn, UsageWrite } from "../src/store/store.ts";
import { runtimeKind, type RuntimeKind } from "../src/agents/runtime.ts";
import type { UsageConfig } from "../src/usage/counter.ts";

/// Calls a little before a session was made (the runtime's clock against the station's) are still its own.
export const SKEW_MS = 5_000;
/// A later read takes the sessions with a turn running or ended this long before the last read began (the Rust's
/// EVERY, the margin it reads them again with).
const MARGIN_MS = 60_000;
/// How much of a transcript is read and parsed at a time.
const CHUNK = 1 << 20;
/// Bytes before a saved position: a file can be replaced and grow past that position between reads.
const ANCHOR = 256;
/// How many calls are recorded in one transaction before the event loop is let through.
const WRITE_BATCH = 64;
/// The sessions run since `?` with a transcript read before its calls were timed, of those that ran a runtime whose
/// calls are timed (stillfail-pion `untimed_sessions`). Kept scoped to `claude`/`codex` legacy NULL rows; `agy` timing
/// backfill uses the separate bounded `recentTimingCandidates` path below.
export const UNTIMED_SESSIONS = `SELECT DISTINCT u.session AS session_key FROM usage_files u JOIN sessions s ON s.key = u.session
  WHERE u.speed IS NULL AND u.offset > 0
    AND (s.runtime IN ('claude', 'codex') OR s.original_runtime IN ('claude', 'codex')
      OR EXISTS (SELECT 1 FROM runtime_sessions r WHERE r.session_key = s.key AND r.runtime IN ('claude', 'codex')))
    AND EXISTS (SELECT 1 FROM turns t INDEXED BY turns_by_session
      WHERE t.session_key = u.session AND (t.ended_at IS NULL OR t.ended_at >= ?))`;

/// Recent timing candidates (stillfail-pion `recent_timing_candidates`): distinct sessions with a running turn or a turn
/// ended since `timeFrom`, paged over `turns_ended` for the `agy`-only startup backfill path.
export const RECENT_TIMING_PAGE = 256;
export const RECENT_RUNNING_TURNS_SQL = `SELECT rowid, session_key FROM turns INDEXED BY turns_ended
  WHERE ended_at IS NULL AND rowid > ? ORDER BY rowid LIMIT 256`;
export const RECENT_ENDED_FIRST_SQL = `SELECT rowid, session_key, ended_at FROM turns INDEXED BY turns_ended
  WHERE ended_at >= ? ORDER BY ended_at, rowid LIMIT 256`;
export const RECENT_ENDED_SAME_SQL = `SELECT rowid, session_key, ended_at FROM turns INDEXED BY turns_ended
  WHERE ended_at = ? AND rowid > ? ORDER BY rowid LIMIT 256`;
export const RECENT_ENDED_AFTER_SQL = `SELECT rowid, session_key, ended_at FROM turns INDEXED BY turns_ended
  WHERE ended_at > ? ORDER BY ended_at, rowid LIMIT 256`;

export function recentTimingCandidates(db: Store["db"], timeFrom: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (rows: { session_key: string }[]) => {
    for (const r of rows) {
      if (!seen.has(r.session_key)) { seen.add(r.session_key); out.push(r.session_key); }
    }
  };
  const runningStmt = db.prepare(RECENT_RUNNING_TURNS_SQL);
  let runRowid = 0;
  while (true) {
    const rows = runningStmt.all(runRowid) as { rowid: number; session_key: string }[];
    add(rows);
    if (rows.length < RECENT_TIMING_PAGE) break;
    runRowid = rows[rows.length - 1]!.rowid;
  }
  const first = db.prepare(RECENT_ENDED_FIRST_SQL).all(timeFrom) as { rowid: number; session_key: string; ended_at: number }[];
  add(first);
  if (first.length < RECENT_TIMING_PAGE) return out;
  const sameStmt = db.prepare(RECENT_ENDED_SAME_SQL);
  const afterStmt = db.prepare(RECENT_ENDED_AFTER_SQL);
  let cursorAt = first[first.length - 1]!.ended_at;
  let cursorRowid = first[first.length - 1]!.rowid;
  while (true) {
    const same = sameStmt.all(cursorAt, cursorRowid) as { rowid: number; session_key: string; ended_at: number }[];
    add(same);
    if (same.length === RECENT_TIMING_PAGE) {
      cursorRowid = same[same.length - 1]!.rowid;
      continue;
    }
    const next = afterStmt.all(cursorAt) as { rowid: number; session_key: string; ended_at: number }[];
    add(next);
    if (next.length < RECENT_TIMING_PAGE) break;
    cursorAt = next[next.length - 1]!.ended_at;
    cursorRowid = next[next.length - 1]!.rowid;
  }
  return out;
}

type Runtime = RuntimeKind;

// ── reading transcripts ──

/// What reading a transcript carries from line to line and from read to read: the model it last named (Codex), its
/// session's id (Codex's first line), and the model's window as last told (dsh's request/context, before its calls).
/// `codexFast`: whether Codex's calls now go on its Fast tier, as its last `thread_settings_applied` said (calls.pion).
export type CallState = { model: string | null; codexId: string | null; window?: number | null; speed?: Speed; codexFast?: boolean };
/// The `service_tier`s Codex is asked for Fast by, as its transcripts say them (calls.pion `CODEX_FAST_TIERS`).
const CODEX_FAST_TIERS = ["priority", "fast", "ultrafast"];

export type AgyPendingUsage = { id: string; at: number; output: number | null };
export type AgyToolInterval = { start: number; end: number };
export type AgySpeed = { turnStart: number | null; invalid: boolean; usages: AgyPendingUsage[]; tools: AgyToolInterval[] };

/// Where a transcript's reading stands of its model's time (stillfail-pion, which the program reads with):
/// when it was last asked (`since`: a person's message, a tool's result, a request sent), and of the response under
/// way when it was asked (`openStart`), which (`openId`, Claude Code's message) and when it last wrote (`ended`, Codex).
export type Speed = { since: number | null; openStart: number | null; openId: string | null; ended: number | null; agy?: AgySpeed | null };
/// The longest a call is taken to have run: one longer is no call's alone (a pause the transcript does not tell).
export const GEN_MOST = 1_800_000;
export const AGY_SPEED_PREFIX = "v1:";
/// Outlier sample guard for Antigravity speed settlement (tok/s): filters corrupted segments from `session/load`
/// history replays or concurrent subagent/steer overlap (not a physical model speed limit).
export const AGY_MAX_TPS = 500;
/// Tolerance (ms) for cross-process millisecond quantization jitter (`startedAt > time`) on instant tools.
export const AGY_TOOL_SKEW_MS = 5;
export const AGY_MAX_USAGES = 64;
export const AGY_MAX_TOOLS = 2048;
export const AGY_MAX_ID_BYTES = 256;
/// Hard byte ceiling for serialized `usage_files.speed` (256 KiB), strictly above the worst-case structural bound:
/// - wrapper `v1:{"s":<16d>,"u":[...],"t":[...]}`: < 40 B
/// - 64 usages * (256 B id * 6x worst-case JSON \u00xx escaping + quotes/brackets + 16d time + 16d output) ~= 100,736 B (~98.4 KiB)
/// - 2048 tools * (`[` + 16d + `,` + 16d + `],` = 36 B) = 73,728 B (~72.0 KiB)
/// Total worst-case ~= 174,504 B (~170.4 KiB) < 262,144 B, so any valid in-memory state is chunk-split invariant.
export const AGY_MAX_SPEED_BYTES = 262_144;
export const noSpeed = (): Speed => ({ since: null, openStart: null, openId: null, ended: null, agy: null });

const isTimedRuntime = (runtime: Runtime) => runtime === "claude" || runtime === "codex" || runtime === "agy";
const needsTiming = (runtime: Runtime, speed: string | null | undefined) =>
  runtime === "claude" || runtime === "codex" ? (speed ?? null) === null
  : runtime === "agy" ? speed == null || !speed.startsWith(AGY_SPEED_PREFIX)
  : false;
const validSafeInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const validTime = (v: unknown): number | null => validSafeInt(v);

function agyInvalidate(agy: AgySpeed): void {
  agy.turnStart = null;
  agy.invalid = true;
  agy.usages.length = 0;
  agy.tools.length = 0;
}

function agyAddTool(agy: AgySpeed, start: number, end: number): void {
  if (end <= start) return;
  let s = start;
  let e = end;
  const out: AgyToolInterval[] = [];
  let inserted = false;
  for (const iv of agy.tools) {
    if (iv.end < s) out.push(iv);
    else if (e < iv.start) {
      if (!inserted) { out.push({ start: s, end: e }); inserted = true; }
      out.push(iv);
    } else {
      if (iv.start < s) s = iv.start;
      if (iv.end > e) e = iv.end;
    }
  }
  if (!inserted) out.push({ start: s, end: e });
  if (out.length > AGY_MAX_TOOLS) agyInvalidate(agy);
  else agy.tools = out;
}

function agyAddUsage(agy: AgySpeed, id: string, at: number, output: number | null): void {
  if (agy.usages.some((p) => p.id === id)) return;
  if (Buffer.byteLength(id, "utf8") > AGY_MAX_ID_BYTES || agy.usages.length >= AGY_MAX_USAGES) {
    agyInvalidate(agy);
    return;
  }
  agy.usages.push({ id, at, output });
}

function agySegmentGenMs(tools: readonly AgyToolInterval[], from: number, to: number): number {
  if (to <= from) return 0;
  let cursor = from;
  let net = 0;
  for (const iv of tools) {
    if (iv.end <= from) continue;
    if (iv.start >= to) break;
    if (iv.start > cursor) {
      const gap = iv.start - cursor;
      if (gap > GEN_MOST) return 0;
      net += gap;
    }
    if (iv.end > cursor) cursor = Math.min(iv.end, to);
  }
  if (to > cursor) {
    const gap = to - cursor;
    if (gap > GEN_MOST) return 0;
    net += gap;
  }
  return net;
}

function agySpeedText(agy: AgySpeed): string {
  if (agy.invalid) return "v1:!";
  if (agy.turnStart === null) return AGY_SPEED_PREFIX;
  const u = agy.usages.map((x) => `[${JSON.stringify(x.id)},${x.at},${x.output === null ? "null" : x.output}]`).join(",");
  const t = agy.tools.map((iv) => `[${iv.start},${iv.end}]`).join(",");
  const text = `v1:{"s":${agy.turnStart},"u":[${u}],"t":[${t}]}`;
  if (Buffer.byteLength(text, "utf8") > AGY_MAX_SPEED_BYTES) {
    agyInvalidate(agy);
    return "v1:!";
  }
  return text;
}

function agySpeedOf(body: string): AgySpeed | null {
  if (body === "") return null;
  if (body === "!") return { turnStart: null, invalid: true, usages: [], tools: [] };
  const invalid = (): AgySpeed => ({ turnStart: null, invalid: true, usages: [], tools: [] });
  const r = parsed(body);
  const ts = validTime(get(r, "s"));
  if (ts === null) return invalid();
  const agy: AgySpeed = { turnStart: ts, invalid: false, usages: [], tools: [] };
  const u = get(r, "u");
  if (u !== undefined) {
    if (!Array.isArray(u) || u.length > AGY_MAX_USAGES) return invalid();
    for (const item of u) {
      if (!Array.isArray(item) || (item.length !== 2 && item.length !== 3)) return invalid();
      const id = str(item[0]);
      const at = validTime(item[1]);
      if (id === null || at === null || Buffer.byteLength(id, "utf8") > AGY_MAX_ID_BYTES) return invalid();
      let output: number | null = null;
      if (item.length === 3 && item[2] !== null) {
        output = validSafeInt(item[2]);
        if (output === null) return invalid();
      }
      agy.usages.push({ id, at, output });
    }
  }
  const t = get(r, "t");
  if (t !== undefined) {
    if (!Array.isArray(t) || t.length > AGY_MAX_TOOLS) return invalid();
    let prevEnd: number | null = null;
    for (const item of t) {
      if (!Array.isArray(item) || item.length !== 2) return invalid();
      const s = validTime(item[0]);
      const e = validTime(item[1]);
      if (s === null || e === null || e <= s) return invalid();
      if (prevEnd !== null && !(prevEnd < s)) return invalid();
      agy.tools.push({ start: s, end: e });
      prevEnd = e;
    }
  }
  return agy;
}

/// usage_files.speed: the four, comma-separated, empty for none; null where none is known.
export function speedText(s: Speed): string | null {
  if (s.agy !== undefined && s.agy !== null) {
    return s.agy.invalid || s.agy.turnStart !== null ? agySpeedText(s.agy) : null;
  }
  if (s.since === null && s.openStart === null && s.openId === null && s.ended === null) return null;
  const n = (v: number | null) => (v === null ? "" : String(v));
  return `${n(s.since)},${n(s.openStart)},${n(s.ended)},${s.openId ?? ""}`;
}
/// usage_files.speed as the counter keeps it (stillfail-pion `kept_speed`): none known kept as ",,," (speedOf: none), so that
/// null is only ever a transcript read before calls were timed, timed again as a counter starts.
export const keptSpeed = (s: Speed): string => speedText(s) ?? ",,,";
export const keptSpeedFor = (runtime: Runtime, s: Speed): string =>
  runtime === "agy" ? (s.agy != null ? agySpeedText(s.agy) : AGY_SPEED_PREFIX) : keptSpeed(s);
export function speedOf(text: string | null | undefined): Speed {
  if (text == null) return noSpeed();
  if (text.startsWith(AGY_SPEED_PREFIX)) {
    if (Buffer.byteLength(text, "utf8") > AGY_MAX_SPEED_BYTES) {
      return { since: null, openStart: null, openId: null, ended: null, agy: { turnStart: null, invalid: true, usages: [], tools: [] } };
    }
    return { since: null, openStart: null, openId: null, ended: null, agy: agySpeedOf(text.slice(AGY_SPEED_PREFIX.length)) };
  }
  const [a = "", b = "", c = "", ...d] = text.split(",");
  const n = (v: string) => (/^-?[0-9]+$/.test(v) ? Number(v) : null);
  const id = d.join(",");
  return { since: n(a), openStart: n(b), ended: n(c), openId: id === "" ? null : id, agy: null };
}
/// A line's own time (its first "timestamp"), where it says one.
function stampOf(line: string): number | null {
  const key = '"timestamp":"';
  const at = line.indexOf(key);
  if (at < 0) return null;
  const end = line.indexOf('"', at + key.length);
  return end < 0 ? null : parseIso(line.slice(at + key.length, end));
}
/// The time from `start` to `end` as a call's, or 0: not known, or none a call takes alone.
const genOf = (start: number | null, end: number | null) =>
  start === null || end === null || end <= start || end - start > GEN_MOST ? 0 : end - start;
/// A Codex line's item, as its payload's type says it.
function payloadType(line: string): string | null {
  const key = '"payload":{"type":"';
  const at = line.indexOf(key);
  if (at < 0) return null;
  const end = line.indexOf('"', at + key.length);
  return end < 0 ? null : line.slice(at + key.length, end);
}
const CODEX_ASKED = new Set(["task_started", "user_message", "function_call_output", "custom_tool_call_output", "local_shell_call_output"]);
const CODEX_WRITES = new Set(["reasoning", "function_call", "custom_tool_call", "local_shell_call", "web_search_call"]);

const get = (v: unknown, k: string): unknown =>
  v !== null && typeof v === "object" && !Array.isArray(v) && Object.hasOwn(v, k) ? (v as Record<string, unknown>)[k] : undefined;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
/// serde_json's as_i64, or 0.
const n = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) ? v : 0);

/// A count a turn's line tells apart (its context, the model's window): none when it says none.
const told = (v: unknown): number | null => (n(v) > 0 ? n(v) : null);
const parsed = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

/// calls_of: a transcript's lines read into calls; `state` carries the model, Codex id and window on (the program's
/// stillfail-pion reads them so).
export function callsOf(runtime: Runtime, text: string, subagent: boolean, state: CallState): UsageCall[] {
  const out: UsageCall[] = [];
  const atIndex = new Map<string, number>();
  const speed = (state.speed ??= noSpeed());
  for (let line of text.split("\n")) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    // When the model was asked, and (Codex) when it wrote: read of lines that hold no usage too.
    if (runtime === "claude") {
      if (line.startsWith('{"type":"api-request"') || line.includes('"type":"user","message":{"role":"user"')) speed.since = stampOf(line) ?? speed.since;
    } else if (runtime === "codex") {
      const type = payloadType(line);
      if (type !== null && CODEX_ASKED.has(type)) speed.since = stampOf(line) ?? speed.since;
      else if (type !== null && (CODEX_WRITES.has(type) || (type === "message" && line.includes('"type":"response_item"') && str(get(get(parsed(line), "payload"), "role")) === "assistant"))) {
        const t = stampOf(line);
        if (t !== null) {
          if (speed.openStart === null) speed.openStart = speed.since;
          speed.ended = t;
        }
      }
    }
    // Most lines are something else: only those that may hold usage are parsed.
    const wanted =
      runtime === "claude" ? line.includes('"usage"')
      : runtime === "dsh" ? (line.startsWith('{"type":"assistant/message"') && line.includes('"usage"')) || line.startsWith('{"type":"request/context"')
      : runtime === "grok" ? line.startsWith('{"type":"stillfail/usage"')
      : runtime === "cursor" || runtime === "devin" || runtime === "hermes" || runtime === "copilot" || runtime === "kiro" || runtime === "fx" || runtime === "acp" || runtime === "codebuddy" ? line.includes('"type":"usage"')
      : runtime === "agy" ? line.includes('"type":"usage"') || line.includes('"type":"user"') || line.includes('"type":"tool"') || line.includes('"type":"end"')
      : line.includes("token_count") || line.includes("turn_context") || line.includes("session_meta") || line.includes("thread_settings_applied");
    if (!wanted) continue;
    let r: unknown;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const stamp = str(get(r, "timestamp"));
    const at = (stamp === null ? null : parseIso(stamp)) ?? 0;
    if (runtime === "grok") {
      // What the station kept of each Grok Build turn (agents/grok.ts usageLine): its counts already apart.
      const usage = get(r, "usage");
      const id = str(get(r, "id"));
      if (usage === undefined || usage === null || id === null) continue;
      const time = get(r, "time");
      out.push({
        id: `grok:${id}`, at: typeof time === "number" ? time : 0, model: str(get(r, "model")), subagent, fast: false,
        input: n(get(usage, "input")), cacheRead: n(get(usage, "cacheRead")), cacheWrite: n(get(usage, "cacheWrite")), cacheWriteLong: 0,
        output: n(get(usage, "output")), calls: Math.max(1, n(get(usage, "calls"))), context: told(get(r, "context")), window: told(get(r, "window")),
      });
    } else if (runtime === "cursor" || runtime === "devin" || runtime === "hermes" || runtime === "copilot" || runtime === "kiro" || runtime === "fx" || runtime === "acp" || runtime === "codebuddy") {
      // What the station's driver kept of each Cursor turn (agents/cursor-bridge.mjs): the SDK's counts, input apart
      // from the cache's, the whole run's (no context); of each Devin call (or an earlier turn told at once,
      // agents/devin.ts), with how many calls it counts, the context it left and the model's window where Devin said them.
      const usage = get(r, "usage");
      const id = str(get(r, "run"));
      if (str(get(r, "type")) !== "usage" || usage === undefined || usage === null || id === null) continue;
      const time = get(r, "time");
      out.push({
        id: `${runtime}:${id}`, at: typeof time === "number" ? time : 0, model: str(get(r, "model")), subagent, fast: false,
        input: n(get(usage, "inputTokens")), cacheRead: n(get(usage, "cacheReadTokens")), cacheWrite: n(get(usage, "cacheWriteTokens")), cacheWriteLong: 0,
        output: n(get(usage, "outputTokens")), calls: Math.max(1, n(get(r, "calls"))), context: told(get(r, "context")), window: told(get(r, "window")),
      });
    } else if (runtime === "agy") {
      const kind = str(get(r, "type"));
      if (kind === "user") {
        if (get(r, "steered") === true) continue;
        const t = validTime(get(r, "time"));
        speed.agy = t !== null
          ? { turnStart: t, invalid: false, usages: [], tools: [] }
          : { turnStart: null, invalid: true, usages: [], tools: [] };
      } else if (kind === "tool") {
        const agy = speed.agy;
        if (agy != null && !agy.invalid && agy.turnStart !== null) {
          const s = validTime(get(r, "startedAt"));
          const e = validTime(get(r, "time"));
          if (s !== null && e !== null && e >= s) agyAddTool(agy, s, e);
          else if (s !== null && e !== null && s - e <= AGY_TOOL_SKEW_MS) { /* tolerate tiny cross-process clock jitter as 0ms */ }
          else agyInvalidate(agy);
        }
      } else if (kind === "usage") {
        const usage = get(r, "usage");
        const id = str(get(r, "run"));
        if (usage === undefined || usage === null || id === null) continue;
        const callId = `agy:${id}`;
        const rawTime = get(r, "time");
        const atOpt = validTime(rawTime);
        const rawOut = get(usage, "outputTokens");
        const outTokens = n(rawOut);
        const outOpt = rawOut === undefined ? 0 : validSafeInt(rawOut);
        if (!atIndex.has(callId)) atIndex.set(callId, out.length);
        out.push({
          id: callId, at: typeof rawTime === "number" ? rawTime : 0, model: str(get(r, "model")), subagent, fast: false,
          input: n(get(usage, "inputTokens")), cacheRead: n(get(usage, "cacheReadTokens")), cacheWrite: n(get(usage, "cacheWriteTokens")), cacheWriteLong: 0,
          output: outTokens, calls: Math.max(1, n(get(r, "calls"))), context: told(get(r, "context")), window: told(get(r, "window")),
          genMs: 0,
        });
        const agy = speed.agy;
        if (agy != null && !agy.invalid && agy.turnStart !== null) {
          if (atOpt === null) agyInvalidate(agy);
          else agyAddUsage(agy, callId, atOpt, outOpt);
        }
      } else if (kind === "end") {
        const endOpt = validTime(get(r, "time"));
        const agy = speed.agy;
        if (agy != null) {
          if (!agy.invalid && agy.turnStart !== null && endOpt !== null && agy.usages.length > 0) {
            let valid = endOpt >= agy.turnStart;
            if (valid && agy.tools.length > 0 && agy.tools[agy.tools.length - 1]!.end > endOpt) valid = false;
            let checkPrev = agy.turnStart;
            if (valid) {
              for (const u of agy.usages) {
                if (u.at < checkPrev || u.at > endOpt) {
                  valid = false;
                  break;
                }
                checkPrev = u.at;
              }
            }
            if (valid) {
              let prev = agy.turnStart;
              for (const u of agy.usages) {
                const net = agySegmentGenMs(agy.tools, prev, u.at);
                if (net > 0 && u.output !== null && u.output * 1000 <= net * AGY_MAX_TPS) {
                  const i = atIndex.get(u.id);
                  if (i !== undefined) out[i]!.genMs = Math.max(out[i]!.genMs ?? 0, net);
                  else {
                    out.push({
                      id: u.id, at: u.at, model: null, subagent, fast: false,
                      input: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 0, calls: 0, context: null, window: null,
                      genMs: net,
                    });
                  }
                }
                prev = u.at;
              }
            }
          }
          speed.agy = null;
        }
      }
    } else if (runtime === "dsh") {
      // dsh's counts are apart: input is what was not cached. The model's window comes before a request's calls.
      const data = get(r, "data");
      if (str(get(r, "type")) === "request/context") {
        state.window = told(get(data, "contextWindow")) ?? state.window ?? null;
        continue;
      }
      const usage = get(data, "usage");
      const message = get(data, "message");
      const id = str(get(message, "id"));
      if (usage === undefined || usage === null || id === null) continue;
      const time = get(r, "time");
      const [input, cacheRead, cacheWrite] = [n(get(usage, "inputTokens")), n(get(usage, "cacheReadTokens")), n(get(usage, "cacheWriteTokens"))];
      out.push({
        id: `dsh:${id}`, at: typeof time === "number" ? time : 0, model: str(get(get(message, "source"), "model")), subagent, fast: false,
        input, cacheRead, cacheWrite, cacheWriteLong: 0, output: n(get(usage, "outputTokens")), calls: 1,
        context: subagent ? null : input + cacheRead + cacheWrite, window: state.window ?? null,
      });
    } else if (runtime === "claude") {
      if (str(get(r, "type")) !== "assistant") continue;
      const m = get(r, "message");
      if (m === undefined) continue;
      const usage = get(m, "usage");
      const id = str(get(m, "id"));
      if (usage === undefined || id === null) continue;
      const name = str(get(m, "model"));
      if (name === null || name === "<synthetic>") continue;
      const written = n(get(usage, "cache_creation_input_tokens"));
      const split = get(usage, "cache_creation");
      const long = split === undefined ? 0 : n(get(split, "ephemeral_1h_input_tokens"));
      const five = split === undefined ? null : n(get(split, "ephemeral_5m_input_tokens"));
      const short = five !== null && five + long === written ? five : written - long;
      const side = subagent || get(r, "isSidechain") === true;
      const input = n(get(usage, "input_tokens"));
      const cacheRead = n(get(usage, "cache_read_input_tokens"));
      // The main thread's prompt is its context; a subagent's is its own.
      // Its time: from when it was asked (as its first line came) to its line (a block written), a sidechain's untold.
      if (!side && speed.openId !== id) {
        speed.openId = id;
        speed.openStart = speed.since;
      }
      const call: UsageCall = {
        id, at, model: name, subagent: side, fast: get(usage, "speed") === "fast", input, cacheRead, cacheWrite: short,
        cacheWriteLong: long, output: n(get(usage, "output_tokens")), calls: 1, context: side ? null : input + cacheRead + written, window: null,
        genMs: side ? 0 : genOf(speed.openStart, at),
      };
      // One response is written as several lines (a block each), each with its usage: counted once, at its fullest.
      const i = atIndex.get(id);
      if (i !== undefined) {
        out[i]!.output = Math.max(out[i]!.output, call.output);
        out[i]!.genMs = Math.max(out[i]!.genMs ?? 0, call.genMs ?? 0);
      }
      else {
        atIndex.set(id, out.length);
        out.push(call);
      }
    } else {
      const p = get(r, "payload") ?? null;
      const type = str(get(r, "type"));
      if (type === "session_meta") state.codexId = str(get(p, "id")) ?? state.codexId;
      else if (type === "turn_context") state.model = str(get(p, "model")) ?? state.model;
      else if (type === "event_msg" && str(get(p, "type")) === "thread_settings_applied") {
        const tier = str(get(get(p, "thread_settings"), "service_tier"));
        if (tier !== null) state.codexFast = CODEX_FAST_TIERS.includes(tier);
      } else if (type === "event_msg" && str(get(p, "type")) === "token_count") {
        const info = get(p, "info");
        const last = info === undefined || info === null ? undefined : get(info, "last_token_usage");
        if (last === undefined || last === null) continue;
        // Token counts are told again with rate limits; the running total tells a call from its repeat. Codex's input
        // has what was cached in it.
        const totals = get(info, "total_token_usage");
        const total = totals === undefined ? at : n(get(totals, "total_tokens"));
        const sent = n(get(last, "input_tokens"));
        const cached = Math.min(n(get(last, "cached_input_tokens")), sent);
        // Its time: from when it was asked to the last item it wrote; the next is asked from here on.
        const genMs = genOf(speed.openStart, speed.ended);
        speed.openStart = null;
        speed.ended = null;
        speed.since = at;
        out.push({
          id: `codex:${state.codexId ?? ""}:${total}`, at, model: state.model, subagent, fast: state.codexFast === true,
          input: sent - cached, cacheRead: cached, cacheWrite: 0, cacheWriteLong: 0, output: n(get(last, "output_tokens")), calls: 1,
          context: subagent ? null : sent, window: told(get(info, "model_context_window")), genMs,
        });
      }
    }
  }
  return out;
}

/// archive.rs `packed`: where a file is once put away.
const packed = (path: string) => `${path}.zst`;

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const canonical = async (path: string) => {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
};

/// Rust's Path::extension: after the name's last dot, none for a name that only begins with one.
function extension(path: string): string | null {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? null : name.slice(dot + 1);
}

/// A part of a transcript: its whole lines and their bounds in the file.
export type Part = { text: string; from: number; offset: number; bytes: Buffer };

/// Whole lines of `bytes` (what follows `from` in the file), a part at most CHUNK long each where lines allow.
function* partsOf(bytes: Buffer, from: number): Generator<Part> {
  let at = 0;
  while (at < bytes.length) {
    const window = Math.min(bytes.length, at + CHUNK);
    let cut = bytes.lastIndexOf(0x0a, window - 1);
    if (cut < at) cut = bytes.indexOf(0x0a, window);
    if (cut < 0) return;
    const part = bytes.subarray(at, cut + 1);
    yield { text: part.toString("utf8"), from: from + at, offset: from + cut + 1, bytes: part };
    at = cut + 1;
  }
}

/// A line already begun at the cutoff belongs to the old part; complete later lines belong to the followed suffix.
function sectionsOf(part: Part, cutoff: number): (Part & { followed: boolean })[] {
  if (part.offset <= cutoff) return [{ ...part, followed: false }];
  if (part.from >= cutoff) return [{ ...part, followed: true }];
  const at = cutoff - part.from;
  const end = part.bytes[at - 1] === 0x0a ? at : part.bytes.indexOf(0x0a, at) + 1;
  const old = part.bytes.subarray(0, end);
  const next = part.bytes.subarray(end);
  return [
    { text: old.toString("utf8"), bytes: old, from: part.from, offset: part.from + end, followed: false },
    ...(end < part.bytes.length ? [{ text: next.toString("utf8"), bytes: next, from: part.from + end, offset: part.offset, followed: true }] : []),
  ];
}

/// Keep unfinished lines as pieces and copy them only when a newline arrives, even if one line spans many chunks.
class Lines {
  #held: Buffer[] = [];
  #size = 0;
  #start: number;

  constructor(start: number) { this.#start = start; }

  *add(piece: Buffer): Generator<Part> {
    const cut = piece.lastIndexOf(0x0a);
    if (cut < 0) {
      if (piece.length) { this.#held.push(piece); this.#size += piece.length; }
      return;
    }
    const complete = piece.subarray(0, cut + 1);
    const bytes = this.#size === 0 ? complete : Buffer.concat([...this.#held, complete], this.#size + complete.length);
    yield* partsOf(bytes, this.#start);
    this.#start += bytes.length;
    const rest = piece.subarray(cut + 1);
    this.#held = rest.length ? [rest] : [];
    this.#size = rest.length;
  }
}

/// A file put away, past `offset`, as `readFrom` says it: decompressed as it is read, never whole (one is hundreds of MB,
/// and every one is read again as the station starts). Shorter than `offset`: read again from its start.
async function* packedFrom(path: string, offset: number, keep: () => boolean): AsyncGenerator<Part> {
  if (!keep()) return;
  // In segments (read/packed.ts): those from `offset` on alone.
  const length = await writtenLength(packed(path)).catch(() => null);
  if (!keep()) return;
  if (length !== null) {
    if (offset > length) {
      yield* packedFrom(path, 0, keep);
      return;
    }
    const segments = await segmentsFrom(packed(path), offset).catch(() => null);
    if (segments === null) return;
    const lines = new Lines(offset);
    try {
      for await (const piece of segments) {
        if (!keep()) return;
        yield* lines.add(piece);
      }
    } catch {
      return;
    }
    return;
  }
  const raw = createReadStream(packed(path), { highWaterMark: CHUNK });
  const stream = raw.pipe(createZstdDecompress({ chunkSize: CHUNK }));
  raw.on("error", (error) => stream.destroy(error));
  // What is past `offset` and not given yet.
  const lines = new Lines(offset);
  let total = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      if (!keep()) return;
      const from = Math.max(0, offset - total);
      total += chunk.length;
      if (from >= chunk.length) continue;
      yield* lines.add(from === 0 ? chunk : chunk.subarray(from));
    }
  } catch {
    return;
  } finally {
    raw.destroy();
    stream.destroy();
  }
  if (total < offset) {
    yield* packedFrom(path, 0, keep);
    return;
  }
}

/// read_from: what a file holds past `offset`, up to its last whole line, in parts with where each ends. A file now
/// shorter than `offset` was written anew: it is read from its start (calls already recorded stay once). A file put
/// away (only its `.zst` there) is read decompressed.
/// Whether a transcript is put away: only its `.zst` there.
const putAway = async (path: string): Promise<boolean> => !(await exists(path)) && (await exists(packed(path)));

export async function* readFrom(path: string, offset: number, keep: () => boolean = () => true): AsyncGenerator<Part> {
  if (!keep()) return;
  if (await putAway(path)) {
    yield* packedFrom(path, offset, keep);
    return;
  }
  if (!keep()) return;
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return;
  }
  let pos = size < offset ? 0 : offset;
  if (pos === size) return;
  let file: FileHandle;
  try {
    file = await open(path, "r");
  } catch {
    return;
  }
  try {
    // Up to the size it had: what is written meanwhile is the next read's.
    const lines = new Lines(pos);
    while (pos < size) {
      if (!keep()) return;
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - pos));
      const { bytesRead } = await file.read(buf, 0, buf.length, pos);
      if (!keep()) return;
      if (bytesRead === 0) break;
      pos += bytesRead;
      yield* lines.add(buf.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}

async function jsonlIn(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const paths = new Set<string>();
  for (const name of names) {
    const p = join(dir, name);
    if (!(await isFile(p))) continue;
    const q = extension(p) === "zst" ? p.slice(0, -".zst".length) : p;
    if (extension(q) === "jsonl") paths.add(q);
  }
  return [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/// claude_files: a Claude Code session's transcripts in a project directory: its own, and its sub-agents' beside it
/// (`<id>/subagents/*.jsonl`); `subagent` says which. `only`: that runtime session's alone (a session continued from a
/// terminal shares its directory with the terminal's own).
export async function claudeFiles(dir: string, only: string | null): Promise<[string, boolean][]> {
  let own: string[];
  if (only !== null) {
    const p = join(dir, `${only}.jsonl`);
    own = (await isFile(p)) || (!(await exists(p)) && (await isFile(packed(p)))) ? [p] : [];
  } else own = await jsonlIn(dir);
  const out: [string, boolean][] = own.map((p) => [p, false]);
  for (const p of own) {
    const id = basename(p).slice(0, -".jsonl".length);
    for (const s of await jsonlIn(join(dir, id, "subagents"))) out.push([s, true]);
  }
  return out;
}

/// The first line of a file (or of its `.zst`), up to its end when it has no newline; null when it does not read.
async function firstLine(path: string): Promise<string | null> {
  const source = (await exists(path)) ? path : packed(path);
  if (!(await exists(source))) return null;
  return new Promise((resolve) => {
    const raw = createReadStream(source);
    const stream = source === path ? raw : raw.pipe(createZstdDecompress());
    const parts: Buffer[] = [];
    let done = false;
    const finish = (line: string | null) => {
      if (done) return;
      done = true;
      raw.destroy();
      if (stream !== raw) stream.destroy();
      resolve(line);
    };
    stream.on("data", (chunk: Buffer) => {
      const nl = chunk.indexOf(0x0a);
      if (nl < 0) parts.push(chunk);
      else {
        parts.push(chunk.subarray(0, nl + 1));
        finish(Buffer.concat(parts).toString("utf8"));
      }
    });
    stream.on("end", () => finish(Buffer.concat(parts).toString("utf8")));
    stream.on("error", () => finish(null));
    raw.on("error", () => finish(null));
  });
}

/// codex_meta: a Codex transcript's session id and the directory it ran in, from its first line.
export async function codexMeta(path: string): Promise<[string, string] | null> {
  const line = await firstLine(path);
  if (line === null) return null;
  let r: unknown;
  try {
    r = JSON.parse(line);
  } catch {
    return null;
  }
  const p = get(r, "payload");
  const [id, cwd] = [str(get(p, "id")), str(get(p, "cwd"))];
  return id !== null && cwd !== null ? [id, cwd] : null;
}

/// former.rs `claude_project`: Claude Code's directory name for where a session runs.
export const claudeProject = (path: string): string => Array.from(path, (c) => (/^[A-Za-z0-9]$/.test(c) ? c : "-")).join("");

/// Lets the event loop through (timers, I/O, requests) before going on.
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

class Stopped extends Error {}

/// Old single-frame archives have no seek table. Count their uncompressed bytes as a stream when a recent session
/// needs one, so the following byte boundary is saved before any part is recorded.
async function unpackedLength(path: string, keep: () => boolean): Promise<number | null> {
  const raw = createReadStream(path, { highWaterMark: CHUNK });
  const stream = raw.pipe(createZstdDecompress({ chunkSize: CHUNK }));
  raw.on("error", (error) => stream.destroy(error));
  let size = 0;
  try {
    for await (const bytes of stream as AsyncIterable<Buffer>) {
      if (!keep()) throw new Stopped();
      size += bytes.length;
    }
    return size;
  } catch (error) {
    if (error instanceof Stopped) throw error;
    return null;
  } finally { raw.destroy(); stream.destroy(); }
}

/// Bytes immediately before a saved offset, from the raw transcript or the segment containing it.
async function anchorAt(path: string, offset: number, archived: boolean, keep: () => boolean): Promise<string | null> {
  const length = Math.min(ANCHOR, offset);
  if (length === 0) return "";
  const start = offset - length;
  if (!archived) {
    let file: FileHandle | undefined;
    try {
      file = await open(path, "r");
      const out = Buffer.alloc(length);
      const { bytesRead } = await file.read(out, 0, length, start);
      return bytesRead === length ? out.toString("hex") : null;
    } catch { return null; } finally { await file?.close(); }
  }
  let source: AsyncIterable<Buffer> | null;
  try { source = await segmentsFrom(packed(path), start); } catch { return null; }
  let raw: ReturnType<typeof createReadStream> | null = null;
  let stream: ReturnType<typeof createZstdDecompress> | null = null;
  let skip = 0;
  if (source === null) {
    raw = createReadStream(packed(path), { highWaterMark: CHUNK });
    stream = raw.pipe(createZstdDecompress({ chunkSize: CHUNK }));
    raw.on("error", (error) => stream!.destroy(error));
    source = stream as AsyncIterable<Buffer>;
    skip = start;
  }
  const pieces: Buffer[] = [];
  let got = 0;
  try {
    for await (const piece of source) {
      if (!keep()) throw new Stopped();
      if (skip >= piece.length) { skip -= piece.length; continue; }
      const bytes = piece.subarray(skip, skip + length - got);
      skip = 0;
      pieces.push(bytes);
      got += bytes.length;
      if (got === length) break;
    }
    return got === length ? Buffer.concat(pieces, length).toString("hex") : null;
  } catch (error) {
    if (error instanceof Stopped) throw error;
    return null;
  } finally { raw?.destroy(); stream?.destroy(); }
}

type CountedFile = UsageFile & { cutoff: number | null; anchor: string | null; path: string };

// ── the counter ──

export type ReferenceCounterOptions = {
  store: Store;
  config: () => UsageConfig;
  /// Its time (a TestClock in tests).
  clock?: Clock.Clock;
  /// The turns a part's calls were made in (store/usage.ts `usageTurns`), asked of a reader (none: of the store, here).
  turns?: (session: string, from: number, until: number) => Promise<UsageTurn[]>;
};

/// counter.ts `UsageCounter`'s reads as they were made here: one at a time, `read` queued behind the one under way.
export class ReferenceUsageCounter {
  readonly #store: Store;
  readonly #config: () => UsageConfig;
  readonly #clock: Clock.Clock;
  readonly #turns: ((session: string, from: number, until: number) => Promise<UsageTurn[]>) | null;
  /// When the last read started; 0 before the first.
  #last = 0;
  /// The first sweep is under way.
  #first = false;
  /// The read under way (reads queue behind it).
  #reading: Promise<unknown> = Promise.resolve();
  #abort = new AbortController();
  /// The sessions the read under way recorded new calls of, and when the earliest of the calls it recorded was made.
  #counted = new Set<string>();
  #from = Infinity;
  /// Positions of transcripts this counter has needed, read from the store by path and kept as it writes them.
  #files: Map<string, CountedFile> | null = null;
  /// Codex's path for a runtime session, remembered by session rather than searched through all known files.
  #codexPaths = new Map<string, Map<string, string>>();
  /// What the read under way found and has not written yet: written together, in one transaction, once WRITE_BATCH calls
  /// gathered and as the read ends (`#flush`).
  #pending: { write: UsageWrite; session: string; position: CountedFile; changed: { from: number } }[] = [];
  #pendingCalls = 0;

  constructor(options: ReferenceCounterOptions) {
    this.#store = options.store;
    this.#config = options.config;
    this.#clock = options.clock ?? liveClock;
    this.#turns = options.turns ?? null;
  }

  /// Stops reading: the read under way stops at its next batch (what it recorded stays).
  async stop(): Promise<void> {
    this.#abort.abort();
    await this.#reading.catch(() => {});
  }

  /// reading_all: whether everything is still being read for the first time.
  readingAll(): boolean {
    return this.#first || this.#last === 0;
  }

  /// The read under way times again the calls from then on (ms) of what each transcript it reads had been read of
  /// before its calls were timed (`#timedAgain`); null, it times only what it reads anew.
  #timeFrom: number | null = null;

  /// One read: the transcripts of sessions that ran since the last sweep; `only`: of those sessions alone. How many
  /// calls were new. Reads queue behind one another. `timeFrom`: what was read before calls were timed is timed again
  /// from then on (counter.ts `timeFrom`).
  read(only?: ReadonlySet<string>, timeFrom?: number): Promise<number> {
    const next = this.#reading.catch(() => {}).then(() => {
      this.#timeFrom = timeFrom ?? null;
      return this.#read(only ?? null);
    });
    this.#reading = next;
    return next;
  }

  /// A transcript read again up to `upto`, where it was read to before its calls were timed: each of its calls made
  /// from `timeFrom` on given the time it took (only longer, never a call more), WRITE_BATCH calls a write so that no
  /// write holds the database long, and where its reading of that stands kept with its position (at `path` and at
  /// `wasPath`, where it was read before through another place) in the last. Where its reading stands at `upto`
  /// (stillfail-pion).
  async #timedAgain(path: string, wasPath: string, runtime: Runtime, subagent: boolean, session: string, upto: number, cutoff: number, timeFrom: number): Promise<Speed> {
    const state: CallState = { model: null, codexId: runtime === "codex" ? (await codexMeta(path))?.[0] ?? null : null, speed: noSpeed() };
    const timed: [string, number, number][] = [];
    reading: for await (const part of readFrom(path, 0)) {
      if (this.#abort.signal.aborted) throw new Stopped();
      for (const section of sectionsOf(part, cutoff)) {
        if (section.from >= upto) break reading;
        const bytes = section.offset > upto ? section.bytes.subarray(0, upto - section.from) : section.bytes;
        for (const c of callsOf(runtime, bytes.toString("utf8"), subagent, state)) {
          if ((c.genMs ?? 0) > 0 && c.at >= timeFrom) timed.push([c.id, c.at, c.genMs!]);
        }
      }
    }
    // (none found to time, kept as ",,," or "v1:": read as none (speedOf), and not timed again at the next start)
    const savedSpeed = keptSpeedFor(runtime, state.speed!);
    const db = this.#store.db;
    let earliest = Infinity;
    for (let i = 0; i < Math.max(1, timed.length); i += WRITE_BATCH) {
      if (this.#abort.signal.aborted) throw new Stopped();
      db.exec("BEGIN IMMEDIATE");
      try {
        const update = db.prepare("UPDATE usage SET gen_ms = ?2, gen_output = CASE WHEN ?2 > 0 THEN output ELSE 0 END WHERE id = ?1 AND gen_ms < ?2");
        for (const [id, at, genMs] of timed.slice(i, i + WRITE_BATCH)) {
          if (Number(update.run(id, genMs).changes) > 0) earliest = Math.min(earliest, at);
        }
        if (i + WRITE_BATCH >= timed.length) {
          db.prepare("UPDATE usage_files SET speed = ?1 WHERE (path = ?2 OR path = ?3) AND offset = ?4").run(savedSpeed, path, wasPath, upto);
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      if (i + WRITE_BATCH < timed.length) await breathe();
    }
    if (Number.isFinite(earliest)) {
      this.#counted.add(session);
      this.#from = Math.min(this.#from, earliest);
    }
    return state.speed!;
  }

  async #read(only: ReadonlySet<string> | null): Promise<number> {
    const started = this.#clock.currentTimeMillisUnsafe();
    const last = this.#last;
    if (only === null) this.#first = last === 0;
    const store = this.#store;
    const cursor = store.usageCounter();
    const recent = only !== null ? [] : store.usageActiveSessions(Math.max(cursor.since, (last || cursor.through) - MARGIN_MS));
    const recentAny = recent.length > 0;
    const wanted = only !== null ? new Set(only) : new Set(recent);
    // Timing back, of all:
    // 1. Legacy `claude`/`codex` NULL rows via `UNTIMED_SESSIONS` (normal `wanted`).
    // 2. Bounded recent/running turn candidates via `turns_ended` for `agy`-only backfill, kept separate from `wanted`
    //    so non-agy sessions (e.g. Codex) never trigger transcript directory walks on startup.
    const agyOnlyWanted: string[] = [];
    if (only === null && this.#timeFrom !== null) {
      for (const r of store.db.prepare(UNTIMED_SESSIONS).all(this.#timeFrom) as { session_key: string }[]) wanted.add(r.session_key);
      for (const key of recentTimingCandidates(store.db, this.#timeFrom)) {
        if (!wanted.has(key)) agyOnlyWanted.push(key);
      }
    }
    const sessions: SessionRow[] = store.sessionsOf([...wanted]);
    const agyOnlySessions: SessionRow[] = agyOnlyWanted.length === 0 ? [] : store.sessionsOf(agyOnlyWanted);
    const known = (this.#files ??= new Map<string, CountedFile>());
    const config = this.#config();
    const homes = config.profiles.map((p) => p.home);
    let added = 0;
    this.#counted.clear();
    this.#from = Infinity;
    // What a read before left unwritten (it failed or was stopped) is read again from the store's positions.
    this.#pending = [];
    this.#pendingCalls = 0;
    // Claude Code: each session's project directory (named after where it runs), in the shared transcripts and in any
    // profile's own.
    const distinct = async (roots: string[]) => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const r of roots) {
        if (!(await isDir(r))) continue;
        const real = await canonical(r);
        if (seen.has(real)) continue;
        seen.add(real);
        out.push(r);
      }
      return out;
    };
    // Where each runtime's transcripts are: the shared place, then each profile's home's.
    const ways = (runtime: Runtime) => [sharedTranscripts(config.dataDir, runtime), ...config.profiles.map((p) => join(p.home, transcriptDir(runtime)))];
    // How far a transcript was read, however it was reached then: one read through a home's own directory before is
    // reached through the shared place once that directory is a link there (sessions/agent-home.ts `linkTranscripts`).
    const readBefore = (path: string, runtime: Runtime): CountedFile | undefined => {
      const position = (name: string) => {
        const cached = known.get(name);
        if (cached !== undefined) return cached;
        const file = store.usageFile(name);
        const counter = store.usageCounterFile(name);
        if (file === undefined && counter === null) return undefined;
        const saved = { ...(file ?? { session: null, offset: 0, model: null, speed: null }), cutoff: counter?.cutoff ?? null, anchor: counter?.anchor ?? null, path: name };
        known.set(name, saved);
        return saved;
      };
      const had = position(path);
      if (had !== undefined) return had;
      const roots = ways(runtime);
      const root = roots.find((r) => path.startsWith(r + sep));
      if (root === undefined) return undefined;
      for (const r of roots) {
        const was = position(r + path.slice(root.length));
        if (was !== undefined) return was;
      }
      return undefined;
    };
    const claudeRoots = await distinct(ways("claude"));
    const seenFiles = new Set<string>();
    // A chat may have left a runtime while its final turn was still writing. Count each earlier segment with the
    // runtime that wrote it, even when the session now runs on another one.
    for (const s of sessions) {
      if (wanted !== null && !wanted.has(s.key)) continue;
      for (const source of store.runtimeSessionSources(s.key, s)) {
        const runtime = runtimeKind(source.runtime);
        if (!runtime || runtime === s.runtime) continue;
        const transcript = transcriptPaths(runtime, config.dataDir, homes, [source.id]).paths[0];
        if (!transcript) continue;
        const files: [string, boolean][] = runtime === "claude" ? await claudeFiles(dirname(transcript), source.id) : [[runtime === "grok" ? join(dirname(transcript), "stillfail-usage.jsonl") : transcript, false]];
        for (const [path, subagent] of files) {
          if (runtime === "grok" && !(await exists(path))) continue;
          const real = await canonical(path);
          if (seenFiles.has(real)) continue;
          seenFiles.add(real);
          added += await this.#readFile(path, runtime, subagent, s, readBefore(path, runtime), cursor.since);
        }
      }
    }
    for (const s of sessions) {
      if (s.runtime !== "claude") continue;
      const project = claudeProject(s.cwd ?? s.workspace);
      const only = s.cwd !== null ? s.runtimeSessionId : null;
      if (s.cwd !== null && only === null) continue;
      for (const root of claudeRoots) {
        for (const [path, subagent] of await claudeFiles(join(root, project), only)) {
          const real = await canonical(path);
          if (seenFiles.has(real)) continue;
          seenFiles.add(real);
          added += await this.#readFile(path, "claude", subagent, s, readBefore(path, "claude"), cursor.since);
        }
      }
    }
    // Codex: its transcripts are kept by date, so each new one is matched to a session by its id, or by where it ran.
    // Read of a few sessions alone (every few seconds while they work), not every one is walked: those of their
    // runtime sessions, as read before or found by their ids.
    const codex = sessions.filter((s) => s.runtime === "codex");
    const found = new Map<string, SessionRow>();
    for (const s of codex) for (const { id } of store.runtimeSessionSources(s.key, s).filter((source) => source.runtime === "codex")) {
      const paths = this.#codexPaths.get(s.key) ?? new Map<string, string>();
      this.#codexPaths.set(s.key, paths);
      let had = paths.get(id);
      if (had !== undefined && !(await isFile(had)) && !(await isFile(packed(had)))) { paths.delete(id); had = undefined; }
      // A running thread can report its path before it creates the file; earlier threads can still search history.
      const path = had ?? transcriptPaths("codex", config.dataDir, homes, [id], [], { anywhere: !(s.running && s.runtimeSessionId === id) }).paths[0];
      if (path !== undefined) { paths.set(id, path); found.set(path, s); }
    }
    for (const [path, s] of found) {
      const file = readBefore(path, "codex");
      if (file !== undefined && file.session !== null && file.session !== s.key) continue;
      added += await this.#readFile(path, "codex", false, s, file, cursor.since);
    }
    // DeepSeek Harness: each runtime session's own file, found as its history finds it (dsh.ts); Grok Build: what the
    // station kept of its turns beside each one's transcript (grok.ts); Cursor and Devin: their transcripts, the
    // station's own (cursor.ts, devin.ts).
    for (const s of sessions) {
      if (s.runtime !== "dsh" && s.runtime !== "grok" && s.runtime !== "cursor" && s.runtime !== "devin" && s.runtime !== "hermes" && s.runtime !== "agy" && s.runtime !== "copilot" && s.runtime !== "kiro" && s.runtime !== "fx" && s.runtime !== "acp" && s.runtime !== "codebuddy") continue;
      const runtime = s.runtime;
      for (const { id } of store.runtimeSessionSources(s.key, s).filter((source) => source.runtime === runtime)) {
        const transcript = transcriptPaths(runtime, config.dataDir, homes, [id]).paths[0];
        const path = transcript !== undefined && runtime === "grok" ? join(dirname(transcript), "stillfail-usage.jsonl") : transcript;
        if (path === undefined || (runtime === "grok" && !(await exists(path)))) continue;
        const real = await canonical(path);
        if (seenFiles.has(real)) continue;
        seenFiles.add(real);
        added += await this.#readFile(path, runtime, false, s, readBefore(path, runtime), cursor.since);
      }
    }
    // Antigravity startup timing backfill: only locate and read already-tracked `agy` sources that still need timing
    // for `agyOnlySessions`, so non-agy sessions never trigger Codex/Claude walks and untracked or already-upgraded
    // idle `agy` files never enter `#readFile`.
    for (const s of agyOnlySessions) {
      for (const source of store.runtimeSessionSources(s.key, s)) {
        if (source.runtime !== "agy") continue;
        const path = transcriptPaths("agy", config.dataDir, homes, [source.id]).paths[0];
        if (path === undefined) continue;
        const was = readBefore(path, "agy");
        if (was === undefined || was.offset <= 0 || !needsTiming("agy", was.speed)) continue;
        const real = await canonical(path);
        if (seenFiles.has(real)) continue;
        seenFiles.add(real);
        added += await this.#readFile(path, "agy", false, s, was, cursor.since);
      }
    }
    added += this.#flush();
    if (only === null) {
      if (recentAny) store.advanceUsageCounter(started);
      this.#last = started;
      this.#first = false;
    }
    if (this.#counted.size > 0) {
      if (last === 0 && only === null) log.info("usage", "usage read from recent transcripts", { calls: added, ms: this.#clock.currentTimeMillisUnsafe() - started });
      store.usageChanged([...this.#counted], Number.isFinite(this.#from) ? this.#from : undefined);
    }
    return added;
  }

  /// Writes what the read gathered (`#pending`), in one transaction; how many calls were new. Not written (a failure):
  /// the positions kept here are let go, so that the next read goes on from the store's.
  #flush(): number {
    const pending = this.#pending;
    this.#pending = [];
    this.#pendingCalls = 0;
    let recorded: number[];
    try {
      recorded = this.#store.recordUsageAll(pending.map((p) => p.write));
    } catch (error) {
      this.#files = null;
      throw error;
    }
    let added = 0;
    pending.forEach((p, i) => {
      this.#files?.set(p.write.path, p.position);
      if (Number.isFinite(p.changed.from)) {
        this.#counted.add(p.session);
        this.#from = Math.min(this.#from, p.changed.from);
      }
      added += recorded[i]!;
    });
    return added;
  }

  /// Reads one transcript of `session` on from where it was left, and records its calls, a part at a time.
  async #readFile(path: string, runtime: Runtime, subagent: boolean, session: SessionRow, was: CountedFile | undefined, since: number): Promise<number> {
    // A transcript may have been put away after its turn ended but before its last new calls were read. A seekable
    // archive tells its original size without decompression; an older archive is measured only for a wanted session.
    const archived = await putAway(path);
    let size: number | null;
    if (archived) {
      size = await writtenLength(packed(path)).catch(() => null)
        ?? await unpackedLength(packed(path), () => !this.#abort.signal.aborted);
      if (size === null) return 0;
    } else {
      try { size = (await stat(path)).size; } catch { return 0; }
    }
    // Put away and read to its end already, nothing left to write of it: its end is not decompressed again
    // (usagecount/stillfail-pion `read_out`).
    const toTime = this.#timeFrom !== null && was !== undefined && was.offset > 0
      && (((was.speed ?? null) === null && !isTimedRuntime(runtime)) || (isTimedRuntime(runtime) && needsTiming(runtime, was.speed)));
    if (archived && was !== undefined && size === was.offset && was.cutoff !== null && was.anchor !== null && was.path === path && !toTime) return 0;
    let anchor = "";
    const shortened = was !== undefined && size < was.offset;
    if (!shortened && was !== undefined) {
      const found = await anchorAt(path, was.offset, archived, () => !this.#abort.signal.aborted);
      if (found === null) return 0;
      anchor = found;
    }
    const replaced = was !== undefined && (shortened || (was.anchor !== null && anchor !== was.anchor));
    const before: UsageFile = replaced ? { session: was.session, offset: 0, model: null, speed: null } : (was ?? { session: null, offset: 0, model: null, speed: null });
    if (replaced) anchor = "";
    let cutoff = was?.cutoff ?? null;
    if (replaced || cutoff === null || was?.anchor === null || was?.path !== path) {
      cutoff = this.#store.beginUsageCounterFile(path, before, { cutoff: replaced ? size : (cutoff ?? size), anchor }, replaced).cutoff;
    }
    this.#files?.set(path, { ...before, cutoff, anchor, path });
    // Read before calls were timed, of a runtime whose calls are not timed (a chat that left Claude Code, Codex or Antigravity):
    // nothing to time, kept so, its reading on as it is.
    if (this.#timeFrom !== null && was !== undefined && (was.speed ?? null) === null && !replaced && before.offset > 0 && size === before.offset
      && !isTimedRuntime(runtime)) {
      const db = this.#store.db;
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("UPDATE usage_files SET speed = ?1 WHERE (path = ?2 OR path = ?3) AND offset = ?4").run(",,,", path, was.path, before.offset);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      for (const name of new Set([path, was.path])) {
        const kept = this.#files?.get(name);
        if (kept !== undefined) this.#files!.set(name, { ...kept, speed: ",,," });
      }
    }
    const state: CallState = { model: before.model, codexId: null, speed: speedOf(before.speed) };
    // Read before its calls were timed: those from `timeFrom` on timed now, its reading on from where that left.
    if (this.#timeFrom !== null && was !== undefined && isTimedRuntime(runtime) && needsTiming(runtime, was.speed) && !replaced && before.offset > 0) {
      state.speed = await this.#timedAgain(path, was.path, runtime, subagent, session.key, before.offset, cutoff, this.#timeFrom);
      const savedSpeed = keptSpeedFor(runtime, state.speed);
      for (const name of new Set([path, was.path])) {
        const kept = this.#files?.get(name);
        if (kept !== undefined) this.#files!.set(name, { ...kept, speed: savedSpeed });
      }
    }
    if (archived && !replaced && size === before.offset) return 0;
    // A session created after the counter began can have its first call timestamped just before that boundary when
    // the runtime's clock is behind. Use the same clock-skew allowance already used to attribute calls to a session.
    const firstNewAt = session.createdAt >= since ? Math.min(since, session.createdAt - SKEW_MS) : since;
    let added = 0;
    let first = true;
    for await (const part of readFrom(path, before.offset)) {
      if (this.#abort.signal.aborted) throw new Stopped();
      if (first) {
        // A Codex transcript's id is in its first line: read again for a file read on from the middle.
        if (runtime === "codex") state.codexId = (await codexMeta(path))?.[0] ?? null;
        first = false;
      }
      for (const section of sectionsOf(part, cutoff)) {
        const nextAnchor = (section.bytes.length >= ANCHOR ? section.bytes.subarray(-ANCHOR)
          : Buffer.concat([Buffer.from(anchor, "hex"), section.bytes]).subarray(-ANCHOR)).toString("hex");
        // What ran before the station had the session (a terminal's, continued here) is not the station's.
        const modelBefore = state.model;
        const speedBefore = keptSpeedFor(runtime, state.speed!);
        const fromKnownSuffix = was !== undefined && !replaced && section.from >= before.offset;
        const calls = callsOf(runtime, section.text, subagent, state).filter((c) => c.at >= session.createdAt - SKEW_MS && (section.followed || c.at >= firstNewAt || fromKnownSuffix));
        // The turns they were made in, those alone (store/usage.ts usageTurns).
        const from = calls.reduce((m, c) => Math.min(m, c.at), Infinity);
        const until = calls.reduce((m, c) => Math.max(m, c.at), -Infinity);
        const of = calls.length === 0 ? [] : this.#turns !== null ? await this.#turns(session.key, from, until) : this.#store.usageTurns(session.key, from, until);
        const withFor: [UsageCall, UsageFor][] = calls.map((c) => {
          // The turn it was made in: the last to start before it (the first, for one before them all).
          let lo = 0;
          let hi = of.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (of[mid]!.startedAt <= c.at) lo = mid + 1;
            else hi = mid;
          }
          return [c, of[Math.max(lo - 1, 0)]!.of];
        });
        // A dense part can contain thousands of calls. Save its starting position until all its calls are recorded: if
        // stopped between transactions, replaying the part is safe (the store keeps each call by id). `section.from` also
        // handles a transcript that was shortened and is being read again from zero.
        for (let i = 0; i < Math.max(1, withFor.length); i += WRITE_BATCH) {
          if (this.#abort.signal.aborted) throw new Stopped();
          const complete = i + WRITE_BATCH >= withFor.length;
          const file = { session: session.key, offset: complete ? section.offset : section.from, model: complete ? state.model : modelBefore,
            speed: complete ? keptSpeedFor(runtime, state.speed!) : speedBefore };
          const batch = withFor.slice(i, i + WRITE_BATCH);
          const changed = { from: Infinity };
          const savedAnchor = complete ? nextAnchor : anchor;
          this.#pending.push({
            write: { path, file, runtime, calls: batch, options: { changed, counter: { cutoff, anchor: savedAnchor }, ...(section.followed ? {} : { minNewAt: firstNewAt }) } },
            session: session.key, position: { ...file, cutoff, anchor: savedAnchor, path }, changed,
          });
          this.#pendingCalls += batch.length;
          if (this.#pendingCalls >= WRITE_BATCH) {
            added += this.#flush();
            await breathe();
          }
        }
        anchor = nextAnchor;
      }
    }
    return added;
  }
}
