// The workspace's statistics as a Comma connect sends them (stats.ts): this station's, read here, and each other
// station's of the workspace, read of it over the mesh (`outflow.read`, the name stations of every version answer),
// and how a station answers another's read.
import { type Bytes, bytesOf, guardBytes, withBytes } from "../mesh/bus.ts";
import { oneBytes } from "../mesh/files.ts";
import { wall } from "../ops/fibers.ts";
import type { Lang } from "../ops/i18n.ts";
import { FAST_SETTLE_MS, type Moved, noteMoved, type Read, SETTLE_MS, type StationRows } from "./stats.ts";

type Json = any;

/// What another station of the workspace asks of this one's statistics.
export const READ = "outflow.read";
const OPS = ["outflowUsage", "outflowChats", "outflowMessages"];
/// The Router of the Comma connect on another station of the workspace writing in one of this station's chats.
export const SAY = "comma.say";
/// The Router of the Comma connect on another station of the workspace reading one attachment part from this station.
export const READ_FILE = "comma.read_file";
/// Another station of the workspace telling that one of its chats moved, so a Comma connect rebuilds its Task index soon.
export const CHANGED = "comma.changed";
/// The station of a Comma connect handing one of its Tasks to the station of the workspace Comma asked it to run on
/// (`task.invite` `start.station`), and what Comma asks of that Task after (relayed.ts): `{ connect, op, params }`.
export const TASK = "comma.task";
export const TASK_OPS: readonly string[] = ["task.invite", "task.put", "task.status", "task.leave", "task.posted_file"];
/// That station asking Comma, through the connect's station, for that Task (what its session posts, a file of a Message).
export const TASK_BACK = "comma.task_back";
export const TASK_BACK_OPS: readonly string[] = ["task.post", "task.file"];
/// An answer of another station's read, at most.
const ANSWER_MAX = 64 * 1024 * 1024;
/// Chats a read takes at once.
const CHATS_PAGE = 1000;
/// Bound the simultaneous peer reads: each answer can itself be large.
const PEER_READS = 2;

/// What answers another station's `outflow.read`: the read it names of this station's chats of the workspace it asks
/// in, the answer's JSON as the bytes after its head. `version` changes whenever the home workspace changes;
/// `member` refuses a peer no longer authorized in the requested workspace.
export function peerRead(read: (op: string, args: unknown, lang: Lang) => Promise<string>, home: () => string | null, lang: () => Lang,
  version: () => number, member: (peer: string, workspace: string) => void) {
  return async (peer: string, request: Json, workspace?: string) => {
    const op = typeof request?.op === "string" ? request.op : "";
    if (!OPS.includes(op)) throw new Error("no such read");
    if (typeof workspace !== "string" || workspace === "") throw new Error("which workspace is not known");
    const originalHome = home(), originalVersion = version();
    const check = () => {
      if (home() !== originalHome || version() !== originalVersion) throw new Error("the workspace changed while reading");
      member(peer, workspace);
    };
    check();
    const args = request?.args !== null && typeof request?.args === "object" ? request.args : {};
    const said = lang();
    const text = await read(op, { ...args, lang: said, ws: { workspace, home: workspace === originalHome } }, said);
    check();
    const bytes = Buffer.from(text, "utf8");
    // The transport writes the answer head before pulling the body. Check again after that wait, before the body
    // leaves, so a roster or home change while it writes the head cannot send an answer that is no longer permitted.
    return withBytes({ size: bytes.length }, guardBytes(oneBytes(bytes), check));
  };
}

/// The bytes after an answer, as text (at most ANSWER_MAX).
export async function textOf(bytes: Bytes): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of bytes) {
    size += chunk.length;
    if (size > ANSWER_MAX) throw new Error("that station's answer is too long");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type WorkspaceReads = {
  /// The workspace read and whether it is this station's home one; null before the station is in one.
  of: () => { workspace: string; home: boolean } | null;
  /// This station's read: as the reader pool answers it.
  here: (op: string, args: Json) => Promise<string>;
  /// The other stations of the workspace, by id; throws when the roster is not known now.
  others: () => Promise<string[]>;
  /// Another station's read.
  there: (station: string, op: string, args: Json) => Promise<string>;
};

const DAY_MS = 24 * 60 * 60_000;

/// An `outflowUsage` answer, refused where any row is short of what is indexed: a partial answer must not make this
/// station's previously indexed rows look absent.
function usageAnswer(text: string): Json {
  const usage = JSON.parse(text);
  const nullableText = (value: unknown) => value === null || typeof value === "string";
  if (!Array.isArray(usage?.rows) || usage.rows.some((row: Json) =>
    typeof row?.day !== "string" || typeof row?.session !== "string" || typeof row?.runtime !== "string" ||
    !nullableText(row?.person) || !nullableText(row?.account) || !nullableText(row?.model))) {
    throw new Error("that station's usage answer is incomplete");
  }
  return usage;
}

/// One station's usage (when `includeUsage`) and chats of the workspace from `from` until `to`, by `ask`; with `moved`
/// (not whole), only the chats that moved, by key, and `gone` those asked that it no longer gives. A station from before
/// keys answers every chat (no `gone`): taken as a whole read of it, its pages read on. Without `chats`, none of its
/// chats is read (its spending alone) and none is gone.
async function stationRows(
  ask: (op: string, args: Json) => Promise<string>,
  from: number,
  to: number,
  includeUsage = true,
  moved?: Moved,
  readChats = true,
  usageFrom = from,
): Promise<{ usage?: Json; chats: Json[]; gone?: number[] }> {
  let usage: Json | undefined;
  if (includeUsage) {
    usage = usageAnswer(await ask("outflowUsage", { from: usageFrom, to, tz: 0 }));
    // A station from before reads 31 days at most, a day short of what a build reads after midnight (stats.ts
    // buildFrom): the rest read once more, from where it stopped. (Gone once stations from before are: 7 days after
    // this ships.)
    if (typeof usage.to === "number" && usage.to > usageFrom && usage.to < to) {
      // (its days apart from the first part's: the first part ends at the start of a UTC day)
      if (usage.to % DAY_MS !== 0) throw new Error("that station's usage answer is incomplete");
      const tail = usageAnswer(await ask("outflowUsage", { from: usage.to, to, tz: 0 }));
      if (tail.from !== usage.to || tail.to !== to) throw new Error("that station's usage answer is incomplete");
      usage = { ...usage, to, rows: [...usage.rows, ...tail.rows], people: { ...usage.people, ...tail.people } };
    }
  }
  if (!readChats) return includeUsage ? { usage, chats: [], gone: [] } : { chats: [], gone: [] };
  const chats: Json[] = [];
  let before: string | null = null;
  const cursors = new Set<string>();
  const keys = moved === undefined || moved.whole ? null : { threads: [...moved.threads], sessions: [...moved.sessions] };
  for (;;) {
    const page = JSON.parse(await ask("outflowChats", { since: from, limit: CHATS_PAGE, ...(before === null ? {} : { before }), ...(keys !== null && before === null ? keys : {}) }));
    if (!Array.isArray(page?.chats) || page.chats.some((chat: Json) => typeof chat?.thread !== "number")) {
      throw new Error("that station's chat answer is incomplete");
    }
    if (keys !== null && before === null && page.gone !== undefined) {
      if (!Array.isArray(page.gone) || page.gone.some((t: unknown) => typeof t !== "number")) throw new Error("that station's chat answer is incomplete");
      return includeUsage ? { usage, chats: page.chats, gone: page.gone } : { chats: page.chats, gone: page.gone };
    }
    chats.push(...page.chats);
    // Older stations returned all chats without pagination fields.
    if (page.more === undefined || page.more === false) break;
    if (page.more !== true || typeof page.next !== "string" || page.next === "" || cursors.has(page.next)) {
      throw new Error("that station's chat cursor does not continue");
    }
    cursors.add(page.next);
    before = page.next;
  }
  return includeUsage ? { usage, chats } : { chats };
}

/// What a build reads: this station's rows, and each other station's of the workspace that answers; with `moved`, only
/// those stations (`""`: this one), each by what moved of it; with `usageOf`, the usage of those stations too (and only
/// that of them, when `moved` does not name them).
export function workspaceRead(w: WorkspaceReads): Read {
  return async (from, to, options) => {
    const includeUsage = options?.usage !== false;
    const moved = options?.moved;
    const usageOf = options?.usageOf;
    const usageFrom = options?.usageFrom ?? from;
    const chatsOf = (at: string) => moved === undefined || moved.has(at);
    const reads = (at: string) => chatsOf(at) || usageOf?.has(at) === true;
    const usageAt = (at: string) => includeUsage || usageOf?.has(at) === true;
    const of = w.of();
    const ws = of === null ? {} : { ws: of };
    const stations: StationRows[] = [];
    if (reads("")) stations.push(await stationRows((op, args) => w.here(op, { ...args, ...ws }), from, to, usageAt(""), moved?.get(""), chatsOf(""), usageFrom));
    const unread: string[] = [];
    const named = moved === undefined ? null : [...moved.keys(), ...(usageOf ?? [])];
    const others = of === null || (named !== null && named.every((at) => at === "")) ? [] : (await w.others()).filter(reads);
    const results: (StationRows | null)[] = Array.from({ length: others.length }, () => null);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(PEER_READS, others.length) }, async () => {
      for (;;) {
        const at = next++;
        const station = others[at];
        if (station === undefined) return;
        try {
          results[at] = { station, ...(await stationRows((op, args) => w.there(station, op, args), from, to, usageAt(station), moved?.get(station), chatsOf(station), usageFrom)) };
        } catch {
          // Keep this station's previous rows when it cannot answer.
        }
      }
    }));
    // Completion order must not change the order in which the index gives revisions to the rows.
    for (let i = 0; i < others.length; i++) {
      const result = results[i];
      if (result !== null && result !== undefined) stations.push(result);
      else unread.push(others[i]!);
    }
    return { stations, unread };
  };
}

/// Another station's answer to a read, as text.
export async function answerText(got: Json): Promise<string> {
  const bytes = bytesOf(got);
  if (bytes === null) throw new Error("that station answered without its data");
  return textOf(bytes);
}

export const PEER_CHANGE_RETRY_MS = [2_000, 5_000, 15_000] as const;

/// What a `comma.changed` says moved of the station telling it: those chats and sessions, or (null) any of its chats.
export type ChangedKeys = { threads: number[]; sessions: string[] } | null;

/// Coalesces local chat changes over `settleMs` and notifies workspace peers with `comma.changed`, retrying peers
/// whose delivery or roster lookup failed with bounded backoff so transient handovers do not leave Comma stale. What
/// moved (`nudge`'s chats and sessions) is told with it while it is known and at most MOVED_MOST; a nudge that says
/// none, more, or a telling that was not taken once its tries were spent makes the next one say none (any chat).
/// This station's spending (`usage`) is told `usageSettleMs` after it changed, with what moved by then; a telling of it
/// not taken says it again with the next.
export function peerChangeNotifier(options: {
  workspaces: () => string[];
  others: (workspace: string) => Promise<string[]>;
  message: (workspace: string, keys: ChangedKeys, usage: boolean) => Json | null;
  send: (peer: string, message: Json) => Promise<unknown>;
  settleMs?: number;
  usageSettleMs?: number;
  retryMs?: readonly number[];
  after?: (ms: number, f: () => void) => () => void;
}): { nudge: (moved?: { threads?: readonly number[]; sessions?: readonly string[] }) => void; usage: () => void; close: () => void } {
  const settleMs = options.settleMs ?? FAST_SETTLE_MS;
  const usageSettleMs = options.usageSettleMs ?? SETTLE_MS;
  const retryMs = options.retryMs ?? PEER_CHANGE_RETRY_MS;
  const after = options.after ?? ((ms, f) => wall.after(ms, f));
  let closed = false;
  let generation = 0;
  let settle: (() => void) | null = null;
  let usageSettle: (() => void) | null = null;
  const retries = new Map<string, () => void>();
  // What moved and is not told yet (`whole`: any chat; `usage`: this station's spending); what a telling still being
  // tried again says, by workspace.
  type Told = { keys: ChangedKeys; usage: boolean };
  let pending = { threads: new Set<number>(), sessions: new Set<string>(), whole: false, usage: false };
  const trying = new Map<string, Told>();
  const merge = (told: Told) => {
    if (told.usage) pending.usage = true;
    noteMoved(pending, told.keys ?? undefined);
  };
  const clearRetries = () => {
    for (const stop of retries.values()) stop();
    retries.clear();
    // (what they were trying to tell is told with the next telling, to every peer)
    for (const told of trying.values()) merge(told);
    trying.clear();
  };
  const scheduleRetry = (ws: string, targets: string[] | null, attempt: number, gen: number, told: Told) => {
    const delay = retryMs[attempt];
    if (closed || gen !== generation) return;
    if (delay === undefined) {
      // Its tries spent: the next telling says any chat moved, so the peers that did not take it read this one whole,
      // and its spending again; one that said only spending, its spending alone.
      trying.delete(ws);
      if (told.keys === null || told.keys.threads.length > 0 || told.keys.sessions.length > 0) noteMoved(pending);
      if (told.usage) pending.usage = true;
      return;
    }
    retries.get(ws)?.();
    trying.set(ws, told);
    retries.set(ws, after(delay, () => { // timer: retry failed peer comma change with backoff
      retries.delete(ws);
      void flush(ws, targets, attempt + 1, gen, told);
    }));
  };
  const flush = async (ws: string, targets: string[] | null, attempt: number, gen: number, told: Told) => {
    if (closed || gen !== generation) return;
    let peers: string[];
    if (targets !== null) {
      peers = targets;
    } else {
      try {
        peers = await options.others(ws);
      } catch {
        scheduleRetry(ws, null, attempt, gen, told);
        return;
      }
    }
    if (closed || gen !== generation) return;
    if (peers.length === 0) { trying.delete(ws); return; }
    const msg = options.message(ws, told.keys, told.usage);
    // (nothing for this workspace's stations: none of what moved is theirs, nothing spent, and no read to tell)
    if (msg === null) { trying.delete(ws); return; }
    const settled = await Promise.allSettled(peers.map((peer) => options.send(peer, msg)));
    if (closed || gen !== generation) return;
    const failed = peers.filter((_, i) => settled[i]?.status === "rejected");
    if (failed.length > 0) scheduleRetry(ws, failed, attempt, gen, told);
    else trying.delete(ws);
  };
  // What is pending, told to each workspace's stations now.
  const tell = () => {
    settle?.();
    settle = null;
    if (closed) return;
    const gen = ++generation;
    clearRetries();
    const said = pending;
    pending = { threads: new Set(), sessions: new Set(), whole: false, usage: false };
    const keys: ChangedKeys = said.whole
      ? null : { threads: [...said.threads].sort((a, b) => a - b), sessions: [...said.sessions].sort() };
    const told: Told = { keys, usage: said.usage };
    const seen = new Set<string>();
    for (const ws of options.workspaces()) {
      if (typeof ws !== "string" || ws === "" || seen.has(ws)) continue;
      seen.add(ws);
      // (kept as being told from the start: a newer telling taking over while this one is in flight says it too)
      trying.set(ws, told);
      void flush(ws, null, 0, gen, told);
    }
  };
  return {
    nudge(moved) {
      if (closed) return;
      noteMoved(pending, moved);
      if (settle !== null) return;
      settle = after(settleMs, () => { // timer: burst debouncing
        settle = null;
        tell();
      });
    },
    usage() {
      if (closed || usageSettle !== null) return;
      usageSettle = after(usageSettleMs, () => { // timer: burst debouncing
        usageSettle = null;
        pending.usage = true;
        tell();
      });
    },
    close() {
      if (closed) return;
      closed = true;
      generation++;
      settle?.();
      settle = null;
      usageSettle?.();
      usageSettle = null;
      clearRetries();
    },
  };
}
