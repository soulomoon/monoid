// The TypeScript reads the station answered before its reader moved to the reader, kept for the tests
// to compare the program with; what the station itself still runs of it is station/src/read/sessions.ts's.
//
// Sessions and threads as the pages read them, ported from the Rust station's admin/views.rs (`summary`, `sessions`, `session`,
// `threads`, `thread`, `thread_view`) and admin/mod.rs (GET /sessions/:key/timeline, /widget-state), with the same JSON,
// field for field and in serde_json's order. A file sent in a chat is found by its route, not read here
// (api/routes/sessions.ts `uploaded`).
//
// What the Rust station keeps outside the database is taken as views.ts takes it (a station with none of it):
// - the hub: no session has a runtime process (`process` "cold"); no transcript is watched, so a timeline is read from
//   the transcript's file each time, as the Rust does for a session nobody follows;
// - Slack names: as the names book has them (slack-known.ts), never waiting on Slack (a Slack user
//   goes by their id, with no email);
// - the cloud's names: those of the members who asked since the station started (`Store.names`).
import { knownChannel } from "./slack-known.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, isAbsolute } from "node:path";
import { clean, cleanPosix, samePath, within } from "../../src/ops/paths.ts";
import type { Viewer } from "../../src/mesh/credential.ts";
import type { Lang } from "../../src/ops/i18n.ts";
import { type InWorkspace, sees } from "../../src/store/rows.ts";
import { watching } from "./store.ts";
import * as store from "./store.ts";
import type { Json, SessionRow, Store, ThreadRow, ThreadSummary } from "./store.ts";
import { sessionPlaces, transcriptSources } from "./transcript-paths.ts";
import { type Read, chainOf, entriesOf, lengthOf, marksDir, stateOf } from "./transcripts.ts";
import { log } from "../../src/ops/log.ts";
import { HttpError, apiOf, authorNames as authorNamesOf, creator as creatorOf, messageView, people as peopleOf, useNames } from "./views.ts";
import { parseUsize } from "./jobs.ts";
import { agentHomeOf } from "./memory.ts";
import { shown } from "./jobs.ts";
import { type RuntimeKind, runtimeKind } from "../../src/agents/runtime.ts";
import { protectedPlace, realOutside } from "./places.ts";
import { platform } from "../../src/platform/index.ts";
import { STILLFAIL_CONNECT } from "../../src/store/rows.ts";
import { mime } from "../../src/read/sessions.ts";

export * from "../../src/read/sessions.ts";
export { mime };

// ---- the config: its connects' names and its profiles' homes (config.rs) ----

type Config = { connects: { id: string; name: string }[]; profiles: { id: string; home: string }[] };
const configs = new WeakMap<Store, { stamp: string; config: Config }>();

/// The station's config.json, as far as these reads need it (read again when it changed); none of it when it does not
/// read.
function configOf(s: Store): Config {
  let stamp = "none";
  try {
    const st = statSync(join(s.dataDir, "config.json"));
    stamp = `${st.size}:${st.mtimeMs}:${st.ino}`;
  } catch {}
  let config = configs.get(s)?.stamp === stamp ? configs.get(s)!.config : undefined;
  if (!config) {
    config = { connects: [], profiles: [] };
    try {
      const raw = JSON.parse(readFileSync(join(s.dataDir, "config.json"), "utf8"));
      for (const c of Array.isArray(raw.connects) ? raw.connects : []) {
        // Connect::name: its bot's name, else its id.
        const bot = typeof c?.slack?.botName === "string" && c.slack.botName !== "" ? c.slack.botName : undefined;
        if (typeof c?.id === "string") config.connects.push({ id: c.id, name: bot ?? c.id });
      }
      for (const p of Array.isArray(raw.profiles) ? raw.profiles : []) {
        // A profile's home, under the data directory when it is relative (config.rs `under`).
        if (typeof p?.id === "string" && typeof p?.home === "string") config.profiles.push({ id: p.id, home: isAbsolute(p.home) ? p.home : join(s.dataDir, p.home) });
      }
    } catch {
      // No config: none.
    }
    configs.set(s, { stamp, config });
  }
  return config;
}

// ---- people: views.ts's own, for this store ----

/// A creator reference in words: who, and their email where known.
const creator = (s: Store, reference: string | null): Json | null => (useNames(s), creatorOf(reference));

/// Several people, once each (by email, else id).
const people = (s: Store, refs: string[]): Json[] => (useNames(s), peopleOf(refs));

/// Who wrote in a thread, in words, each author asked once.
const authorNames = (s: Store, thread: number) => (useNames(s), authorNamesOf(apiOf(s), thread));

// ---- sessions ----

/// SessionRow as serde writes it: the token skipped, `cwd` left out when none.
function sessionJson(r: SessionRow): Json {
  const v: Json = {
    key: r.key, connect: r.connect, scope: r.scope, title: r.title, createdBy: r.createdBy, runtime: r.runtime, profile: r.profile,
    profilePinned: r.profilePinned, model: r.model, effort: r.effort, fast: r.fast, ...(r.speed ? { speed: r.speed } : {}), afresh: r.afresh, runtimeSessionId: r.runtimeSessionId, workspace: r.workspace,
  };
  if (r.cwd !== null) v.cwd = r.cwd;
  if (r.profiles != null && r.profiles.length > 0) v.profiles = r.profiles;
  // The most context it runs with (sessions/context-cap.ts): none, the model's whole window.
  if (r.context !== null) v.context = r.context;
  // Held over it until compacted: what it ran with till now (0: the model's whole window).
  if (r.contextBefore !== null) v.contextBefore = r.contextBefore;
  // Times its runtime session compacted its context: none, never yet.
  if (r.compactions !== undefined) v.compactions = r.compactions;
  Object.assign(v, { running: r.running, createdAt: r.createdAt, lastActiveAt: r.lastActiveAt, archivedAt: r.archivedAt, archivedBy: r.archivedBy, shownAt: r.shownAt });
  // Handed here from another station (replica/handover.ts): that station, so that a device drops the row it kept of
  // it there, as that station may never tell it.
  if (typeof r.from === "string") v.from = r.from;
  if (typeof r.conv === "string" && r.conv !== "" && r.conv !== r.key) v.conv = r.conv;
  return v;
}

/// admin/mod.rs `session_row`: the session, or 404.
function sessionRow(s: Store, key: string): SessionRow {
  const row = store.getSession(s, key);
  if (row === null) throw new HttpError(404, `unknown session ${key}`);
  return row;
}

type Lists = { stats: Map<string, store.SessionStats>; bindings: Map<string, string[]>; participants: Map<string, string[]>; watches: Map<string, Json>; lengths: Map<string, number>; usages: Map<string, Json> };

/// views.rs `summary_with`: a session for lists and events: its row (without the token), process state, counts and people.
function summaryWith(s: Store, key: string, l: Lists): Json {
  const row = sessionRow(s, key);
  const v = sessionJson(row);
  v.boundTo = l.bindings.get(key) ?? [];
  // The hub's, as given with the read.
  v.process = s.processes.get(key) ?? "cold";
  if (v.process === "coldFailed" || v.process === "warmFailed") {
    v.startFailed = true;
    v.process = v.process === "warmFailed" ? "warm" : "cold";
  }
  const stat = l.stats.get(key);
  v.turns = stat?.turns ?? 0;
  // How long its ended turns ran, all added up: the work a device shows with how many turns, without reading them; null
  // for a session with turns that ended before that was kept (it shows its turns alone).
  v.workMs = stat === undefined ? null : stat.workMs;
  v.pending = stat?.pending ?? 0;
  v.firstText = stat?.firstText ?? null;
  v.lastTurn = stat?.lastTurn ?? null;
  v.creator = creator(s, row.createdBy);
  v.participants = people(s, l.participants.get(key) ?? []);
  // What can be done to its context by hand (POST /sessions/:key/compact, /clear): its runtime's (agents/runtime.ts
  // `compact`). None from a station from before.
  v.contextActions = row.runtime === "claude" || row.runtime === "codex" ? ["compact", "clear"] : ["clear"];
  // Keeping watch (jobs::watching): the pages say so.
  const watch = l.watches.get(key);
  if (watch !== undefined) v.watch = watch;
  // How many entries its transcript has (GET /sessions/:key/timeline numbers them from 0): a device that holds fewer of
  // the latest knows what it missed. None until the station has read it at work since it began to say so.
  const length = l.lengths.get(key);
  if (length !== undefined) v.transcriptLength = length;
  // What its calls used (read/usage.ts SessionUsage): as the usage counter recorded them, kept as more are, so a device
  // knows it of one at rest. None before a call.
  const usage = l.usages.get(key);
  if (usage !== undefined) v.usage = usage;
  return v;
}

/// views.rs `summary`: one session's.
export function summary(s: Store, key: string): Json {
  const bindings = store.listBindings(s, [key]);
  return summaryWith(s, key, { stats: store.sessionStats(s, key), bindings, participants: store.participants(s, key), watches: watching(s, [key]), lengths: store.transcriptLengths(s, key), usages: store.sessionUsages(s, key) });
}

/// GET /sessions: the sessions shown in lists, or only the archived ones; those of one connect;
/// those of the viewer's workspace (all of them for a read made for no one).
export function sessions(s: Store, connect: string | null, archived: boolean, lang: Lang, viewer: InWorkspace | null = null): Json[] {
  const rows = store.listedSessions(s, connect, archived, viewer);
  const keys = rows.map((row) => row.key);
  const bindings = store.listBindings(s, keys);
  const l: Lists = { stats: store.sessionStats(s, keys), bindings, participants: store.participants(s, keys), watches: watching(s, keys), lengths: store.transcriptLengths(s, keys), usages: store.sessionUsages(s, keys) };
  return rows.map((x) => summaryWith(s, x.key, l));
}

/// GET /sessions/:key: the session, its threads, turns and jobs (newest first). `turns`: only that
/// many of its latest turns (`?turns=`), for a device that knows how many it had and how long they ran from its summary
/// (`turns`, `workMs`): all of them were read for that, many of one session in 25 s on a station (2026-11-03).
/// `now`: only its jobs that may matter now (`jobsNow`, `?jobs=now`), not its every one.
export function session(s: Store, key: string, viewer: Viewer, lang: Lang, turns: number | null = null, now = false): Json {
  // One of another workspace is none.
  const row = store.getSession(s, key);
  if (row !== null && !sees(viewer, row.ws)) throw new HttpError(404, `unknown session ${key}`);
  const listed = store.listTurns(s, key, turns);
  const jobs = (now ? store.jobsNow(s, key) : store.listJobs(s, key)).map((j) => shown(s, j));
  return { session: summary(s, key), threads: threadViews(s, viewer, key), turns: listed, jobs };
}

// ---- threads ----

/// ThreadRow as serde writes it: auto_title, home, hidden_at, hidden_by and shown_at left out when none.
function threadJson(t: ThreadRow): Json {
  const v: Json = { id: t.id, surface: t.surface, channel: t.channel, threadTs: t.threadTs, title: t.title };
  if (t.autoTitle !== null) v.autoTitle = t.autoTitle;
  v.createdBy = t.createdBy;
  v.createdAt = t.createdAt;
  if (t.home !== null) v.home = t.home;
  if (t.hiddenAt !== null) v.hiddenAt = t.hiddenAt;
  if (t.hiddenBy !== null) v.hiddenBy = t.hiddenBy;
  if (t.shownAt !== null) v.shownAt = t.shownAt;
  if (t.links !== undefined && t.links !== null) v.links = t.links;
  if (t.project !== undefined) v.project = t.project;
  if (t.projectLocked === true) v.projectLocked = true;
  if (t.tags !== undefined && t.tags.length > 0) v.tags = t.tags;
  return v;
}

/// stillfail-pion `thread_keys`: its home alone, else its sessions.
function threadKeys(t: ThreadSummary): string[] {
  if (typeof t.thread.home === "string" && t.thread.home !== "") return [t.thread.home];
  const out: string[] = [];
  for (const m of t.sessions) {
    if (m.session !== "" && !out.includes(m.session)) out.push(m.session);
  }
  return out;
}

const namedOpener = (o: { station: string | null; session: string; title: string | null; led?: true }) =>
  ({ ...(o.station !== null ? { station: o.station } : {}), session: o.session, ...(o.title !== null ? { title: o.title } : {}), ...(o.led === true ? { led: true } : {}) });

/// How many characters (code points) of its latest message a thread summary carries, as `firstText` does
/// (stillfail-pion `THREAD_LAST_TEXT_CHARS`), and of each of its quotes' `text` and `comment` (`THREAD_LAST_QUOTE_CHARS`).
export const THREAD_LAST_TEXT_CHARS = 300;
export const THREAD_LAST_QUOTE_CHARS = 200;

/// stillfail-pion `bounded_last_message`: a thread summary's latest message as lists need it, its `text` and its
/// quotes' `text`/`comment` cut to their first characters, everything else as it is.
export function boundedLastMessage(v: Json): Json {
  const cut = (x: unknown, n: number) => (typeof x === "string" ? store.takeChars(x, n) : x);
  const out: Json = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "text") out[k] = cut(x, THREAD_LAST_TEXT_CHARS);
    else if (k === "quotes" && Array.isArray(x)) {
      out[k] = x.map((q) => {
        if (q === null || typeof q !== "object" || Array.isArray(q)) return q;
        const nq: Json = {};
        for (const [qk, qx] of Object.entries(q as Json)) nq[qk] = qk === "text" || qk === "comment" ? cut(qx, THREAD_LAST_QUOTE_CHARS) : qx;
        return nq;
      });
    } else out[k] = x;
  }
  return out;
}

/// views.rs `thread_view`: a thread with its sessions, last entry and message, what the viewer read, who wrote. Of one
/// thread (what is told of it as it changes, for each viewer), its own shares alone.
function threadView(
  s: Store,
  t: ThreadSummary,
  shares: ReturnType<typeof store.chatShares> = store.chatShares(s, [t.thread.home ?? t.sessions[0]?.session ?? ""]),
  openers: ReturnType<typeof store.openers> = store.openers(s, threadKeys(t)),
): Json {
  const names = authorNames(s, t.thread.id);
  const v = threadJson(t.thread);
  v.sessions = t.sessions.map((m) => ({ thread: m.thread, session: m.session, connect: m.connect, joinedAt: m.joinedAt }));
  v.last = t.last;
  v.lastMessage = t.lastMessage === null ? null : boundedLastMessage(messageView(t.lastMessage, names, s));
  v.read = t.read;
  v.unread = t.unread;
  v.people = people(s, t.people);
  v.firstText = t.firstText;
  // What its agents and other chats' wrote each other (store/rows.ts Letter), shown apart from it: how many.
  if (t.letters > 0) v.letters = t.letters;
  // How far its own log of them goes (store/schema.ts LETTERS: GET /threads/:id/letters), what clients bring of it.
  if (t.lettersLast > 0) v.lettersLast = t.lettersLast;
  // A Slack channel's name, as far as known.
  v.channelName = t.thread.surface === store.STILLFAIL_SURFACE ? null : knownChannel(s, t.sessions.map((m) => m.connect).find((c) => c !== STILLFAIL_CONNECT) ?? null, t.thread.channel);
  v.creator = creator(s, t.thread.createdBy);
  // A still.fail chat's Slack and Feishu threads, where what people send can be copied, the one
  // said in last first; left out when none.
  if (t.thread.surface === store.STILLFAIL_SURFACE) {
    const to = store.ccThreads(s, t.thread.id);
    if (to.length > 0) v.cc = to.map((o) => ({ thread: o.thread.id, surface: o.thread.surface, channel: o.thread.channel, threadTs: o.thread.threadTs, channelName: knownChannel(s, o.connect, o.thread.channel) }));
  }
  // Which other workspaces it is shared with, by the session key its link names, on the one chat the share gives alone.
  const shared = shares.get(t.thread.home ?? t.sessions[0]?.session ?? "");
  v.xshare = shared === undefined || shared.thread !== t.thread.id ? null : { to: shared.to, write: shared.write, by: shared.by, at: shared.at, idleMs: shared.idleMs };
  for (const mk of threadKeys(t)) {
    const op = openers.get(mk);
    if (op !== undefined) {
      v.opener = namedOpener(op);
      break;
    }
  }
  return v;
}

/// The threads of the viewer's workspace (of one session; without `includeArchived`, only live chats').
function threadViews(s: Store, viewer: Viewer, session: string | null, includeArchived = true): Json[] {
  const visible = store.listThreads(s, viewer.email, session, null, "count", viewer, undefined, includeArchived);
  // A pending chat would otherwise make the reader rebuild this whole list once for each unprepared session.
  store.requireCcSessions(s, visible.flatMap((t) => t.thread.surface === store.STILLFAIL_SURFACE
    ? t.sessions.map((m) => m.session) : []));
  const shares = store.chatShares(s, visible.map((t) => t.thread.home ?? t.sessions[0]?.session ?? ""));
  const openerKeys = [...new Set(visible.flatMap(threadKeys))];
  const openers = openerKeys.length > 0 ? store.openers(s, openerKeys) : new Map();
  return visible.map((t) => threadView(s, t, shares, openers));
}

/// GET /threads?session=&archived=0: the threads (of one session; `archived=0` only live chats').
export function threads(s: Store, viewer: Viewer, session: string | null, lang: Lang, includeArchived = true): Json[] {
  return threadViews(s, viewer, session, includeArchived);
}

/// GET /threads/:id (admin/mod.rs): the id an i64, the thread there.
export function thread(s: Store, viewer: Viewer, id: string, lang: Lang): Json {
  const n = parseI64(id);
  if (n === null || store.getThread(s, n) === null || !store.seesThread(s, viewer, n)) throw new HttpError(404, `unknown thread ${id}`);
  const found = store.listThreads(s, viewer.email, null, n)[0];
  if (found === undefined) throw new HttpError(404, `unknown thread ${n}`);
  return threadView(s, found);
}

/// `str::parse::<i64>`: digits with a sign at most, within an i64.
export function parseI64(text: string): number | null {
  if (!/^[+-]?\d+$/.test(text)) return null;
  const n = BigInt(text);
  return n > 9223372036854775807n || n < -9223372036854775808n ? null : Number(n);
}

// ---- a session's timeline and widgets ----

const OWN_CHANNELS = new Set(["CHAT", "EMBER", "STILLFAIL"]);

function stripPostingToolPrefix(tool: string): string {
  for (const prefix of ["mcp__stillfail__", "stillfail__", "stillfail.", "mcp__ember__", "ember__", "ember."]) {
    if (tool.startsWith(prefix)) return tool.slice(prefix.length);
  }
  return tool;
}

function postingTarget(entry: Json): { channel: string; threadTs: string; text: string } | null {
  if (entry === null || typeof entry !== "object" || entry.kind !== "tool_call" || entry.subagent === true) return null;
  if (entry.agentIdentity !== undefined && entry.agentIdentity !== null && typeof entry.agentIdentity === "object" && !Array.isArray(entry.agentIdentity)) return null;
  if (typeof entry.tool !== "string" || typeof entry.text !== "string") return null;
  const tool = stripPostingToolPrefix(entry.tool);
  if (tool !== "chat_post" && tool !== "slack_api") return null;
  let args: Json;
  try {
    args = JSON.parse(entry.text);
  } catch {
    return null;
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
  if (tool === "chat_post") {
    if (typeof args.to !== "string" || args.to === "" || typeof args.text !== "string") return null;
    const text = args.text.trim();
    if (text === "") return null;
    const slash = args.to.indexOf("/");
    const channel = slash >= 0 ? args.to.slice(0, slash) : args.to;
    const threadTs = slash >= 0 ? args.to.slice(slash + 1) : "";
    if (channel === "" || OWN_CHANNELS.has(channel)) return null;
    return { channel, threadTs, text };
  }
  if (args.method !== "chat.postMessage" && args.method !== "chat.scheduleMessage") return null;
  const p = args.params;
  if (p === null || typeof p !== "object" || Array.isArray(p)) return null;
  if (typeof p.channel !== "string" || p.channel === "" || OWN_CHANNELS.has(p.channel) || typeof p.text !== "string") return null;
  const text = p.text.trim();
  if (text === "") return null;
  const threadTs = typeof p.thread_ts === "string" ? p.thread_ts : "";
  return { channel: p.channel, threadTs, text };
}

function callFailed(entries: Json[], idx: number): boolean {
  const cid = entries[idx]?.callId;
  if (typeof cid === "string" && cid !== "") {
    for (let j = 0; j < entries.length; j++) {
      if (entries[j]?.kind === "tool_result" && entries[j]?.callId === cid) return entries[j]?.ok === false;
    }
    return false;
  }
  return idx + 1 < entries.length && entries[idx + 1]?.kind === "tool_result" && entries[idx + 1]?.ok === false;
}

function enrichTimelineIdentities(s: Store, key: string, entries: Json[]): Json[] {
  const calls: { idx: number; channel: string; threadTs: string; text: string; at: number | null }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const target = postingTarget(entries[i]);
    if (target === null || callFailed(entries, i)) continue;
    const parsedAt = typeof entries[i]?.at === "string" ? Date.parse(entries[i].at) : Number.NaN;
    calls.push({ idx: i, ...target, at: Number.isFinite(parsedAt) ? parsedAt : null });
  }
  if (calls.length === 0) return entries;
  const dests: { channel: string; threadTs: string; allAt: boolean; minAt: number; maxAt: number }[] = [];
  const destIndex = new Map<string, number>();
  for (const c of calls) {
    const dk = `${c.channel}\0${c.threadTs}`;
    const pos = destIndex.get(dk);
    if (pos !== undefined) {
      const d = dests[pos]!;
      if (c.at === null) d.allAt = false;
      else if (d.allAt) {
        if (c.at < d.minAt) d.minAt = c.at;
        if (c.at > d.maxAt) d.maxAt = c.at;
      }
    } else if (dests.length < 50) {
      destIndex.set(dk, dests.length);
      dests.push({ channel: c.channel, threadTs: c.threadTs, allAt: c.at !== null, minAt: c.at ?? 0, maxAt: c.at ?? 0 });
    }
  }
  const dbRows: { channel: string; threadTs: string; text: string; at: number; identity: Json }[] = [];
  const rowSeen = new Set<string>();
  for (const d of dests) {
    let rows: { thread: number; n: number; channel: string; thread_ts: string; text: string | null; at: number; agent_identity: string }[];
    try {
      if (d.threadTs !== "") {
        rows = d.allAt
          ? (s.db.prepare("SELECT e.thread, e.n, t.channel, t.thread_ts, e.text, e.at, e.agent_identity FROM threads t JOIN entries e ON e.thread = t.id WHERE t.channel = ? AND t.thread_ts = ? AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = ? AND e.agent_identity IS NOT NULL AND e.at >= ? AND e.at <= ? ORDER BY e.at, e.n LIMIT 2000").all(d.channel, d.threadTs, key, d.minAt - 300_000, d.maxAt + 300_000) as typeof rows)
          : (s.db.prepare("SELECT e.thread, e.n, t.channel, t.thread_ts, e.text, e.at, e.agent_identity FROM threads t JOIN entries e ON e.thread = t.id WHERE t.channel = ? AND t.thread_ts = ? AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = ? AND e.agent_identity IS NOT NULL ORDER BY e.at, e.n LIMIT 2000").all(d.channel, d.threadTs, key) as typeof rows);
      } else {
        rows = d.allAt
          ? (s.db.prepare("SELECT e.thread, e.n, t.channel, t.thread_ts, e.text, e.at, e.agent_identity FROM threads t JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = ? JOIN entries e ON e.thread = t.id WHERE t.channel = ? AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = ? AND e.agent_identity IS NOT NULL AND e.at >= ? AND e.at <= ? ORDER BY e.at, e.n LIMIT 2000").all(key, d.channel, key, d.minAt - 300_000, d.maxAt + 300_000) as typeof rows)
          : (s.db.prepare("SELECT e.thread, e.n, t.channel, t.thread_ts, e.text, e.at, e.agent_identity FROM threads t JOIN thread_sessions ts ON ts.thread = t.id AND ts.session = ? JOIN entries e ON e.thread = t.id WHERE t.channel = ? AND e.kind = 'message' AND e.author_kind = 'agent' AND e.author = ? AND e.agent_identity IS NOT NULL ORDER BY e.at, e.n LIMIT 2000").all(key, d.channel, key) as typeof rows);
      }
    } catch {
      continue;
    }
    for (const row of rows) {
      const rk = `${row.thread}:${row.n}`;
      if (rowSeen.has(rk)) continue;
      let identity: Json;
      try {
        identity = JSON.parse(row.agent_identity);
      } catch {
        continue;
      }
      if (identity === null || typeof identity !== "object" || Array.isArray(identity)) continue;
      rowSeen.add(rk);
      dbRows.push({
        channel: String(row.channel),
        threadTs: typeof row.thread_ts === "string" ? row.thread_ts : "",
        text: typeof row.text === "string" ? row.text.trim() : "",
        at: typeof row.at === "number" ? row.at : 0,
        identity,
      });
    }
  }
  if (dbRows.length === 0) return entries;
  const used = new Array<boolean>(dbRows.length).fill(false);
  const matched = new Array<Json | null>(calls.length).fill(null);
  const destMatches = (c: (typeof calls)[number], r: (typeof dbRows)[number]) =>
    c.threadTs !== "" ? r.channel === c.channel && r.threadTs === c.threadTs : r.channel === c.channel;
  // Pass 1: exact trimmed text match.
  for (let c = 0; c < calls.length; c++) {
    const call = calls[c]!;
    let best = -1;
    let bestDiff = 0;
    for (let r = 0; r < dbRows.length; r++) {
      if (used[r] || !destMatches(call, dbRows[r]!) || dbRows[r]!.text !== call.text) continue;
      if (call.at !== null) {
        const diff = Math.abs(dbRows[r]!.at - call.at);
        if (best < 0 || diff < bestDiff) {
          best = r;
          bestDiff = diff;
        }
      } else {
        best = r;
        break;
      }
    }
    if (best >= 0) {
      used[best] = true;
      matched[c] = dbRows[best]!.identity;
    }
  }
  // Pass 2: prefix / attachment-augmented text match within [-5s, +120s].
  for (let c = 0; c < calls.length; c++) {
    if (matched[c] !== null) continue;
    const call = calls[c]!;
    if (call.at === null) continue;
    let best = -1;
    let bestDiff = 0;
    for (let r = 0; r < dbRows.length; r++) {
      const row = dbRows[r]!;
      if (used[r] || !destMatches(call, row)) continue;
      if (row.text === "" || row.at < call.at - 5_000 || row.at > call.at + 120_000) continue;
      if (!row.text.startsWith(call.text) && !call.text.startsWith(row.text)) continue;
      const diff = Math.abs(row.at - call.at);
      if (best < 0 || diff < bestDiff) {
        best = r;
        bestDiff = diff;
      }
    }
    if (best >= 0) {
      used[best] = true;
      matched[c] = dbRows[best]!.identity;
    }
  }
  // Pass 3: timestamp proximity within [-5s, +60s] for the same destination.
  for (let c = 0; c < calls.length; c++) {
    if (matched[c] !== null) continue;
    const call = calls[c]!;
    if (call.at === null) continue;
    let best = -1;
    let bestDiff = 0;
    for (let r = 0; r < dbRows.length; r++) {
      const row = dbRows[r]!;
      if (used[r] || !destMatches(call, row)) continue;
      if (row.at < call.at - 5_000 || row.at > call.at + 60_000) continue;
      const diff = Math.abs(row.at - call.at);
      if (best < 0 || diff < bestDiff) {
        best = r;
        bestDiff = diff;
      }
    }
    if (best >= 0) {
      used[best] = true;
      matched[c] = dbRows[best]!.identity;
    }
  }
  if (!matched.some((m) => m !== null)) return entries;
  const out = entries.slice();
  for (let c = 0; c < calls.length; c++) {
    if (matched[c] !== null) out[calls[c]!.idx] = { ...out[calls[c]!.idx], agentIdentity: matched[c] };
  }
  return out;
}

/// GET /sessions/:key/timeline: transcript entries before those a page was sent: up to `limit` (200, from 1 to 1000)
/// before entry `before` (0), and the index of the first; in brief (transcript.ts `brief`) with
/// `brief=1`. `after` instead: up to `limit` entries just after entry `after` (what a device that holds up to there has yet
/// to have). `from` and `to` instead: those entries (both included, at most 1000), whole unless `brief=1`, as one in brief
/// is read again when it is opened. `end`: how many entries the transcript has. The transcript is found through the
/// session's profile; none found: nothing.
export function timeline(s: Store, key: string, beforeParam: string | undefined, limitParam: string | undefined, lang: Lang, fromParam?: string, toParam?: string, briefParam?: string, afterParam?: string): Json {
  const before = parseUsize(beforeParam) ?? 0;
  const limit = Math.min(Math.max(parseUsize(limitParam) ?? 200, 1), 1000);
  const started = performance.now();
  const found = transcriptsOf(s, key);
  if (found === null) return { start: 0, entries: [], end: 0 };
  const { runtime, paths } = found;
  const looked = performance.now();
  // Read on to where they are written now, each stretch from the mark before it (read/transcripts.ts).
  const chain = chainOf(runtime, paths, marksDir(s.dataDir));
  const end = lengthOf(chain);
  const readOnAt = performance.now();
  // What a slow one spent where, and read how much: the pages of a history took 2 to 4 s each on a station (2026-11-03),
  // unsaid where.
  const read: Read = { bytes: 0, lines: 0, packed: 0 };
  const between = (a: number, b: number) => {
    const entries = enrichTimelineIdentities(s, key, entriesOf(runtime, chain, a, b, briefParam === "1", read));
    const ms = Math.round(performance.now() - started);
    if (ms >= 1_000) log.warn("readers", "a timeline read's stages", { ms, found: Math.round(looked - started), readOn: Math.round(readOnAt - looked), runtime, transcripts: paths.length, end, from: a, to: b, entries: entries.length, ...read });
    return entries;
  };
  const from = parseUsize(fromParam);
  const to = parseUsize(toParam);
  if (from !== null && to !== null) return { start: from, entries: between(from, Math.min(to, from + 999) + 1), end };
  const after = parseUsize(afterParam);
  if (after !== null) {
    const start = Math.min(after + 1, end);
    return { start, entries: between(start, start + limit), end };
  }
  const upto = Math.min(before, end);
  const start = Math.max(0, upto - limit);
  return { start, entries: between(start, upto), end };
}

/// A session's transcripts: those of the runtime sessions it ran in before first (sessions/afresh.ts),
/// and none now (its context cleared) still reads those it ran in; found whatever profile it is on now, if any. Null:
/// none found.
function transcriptsOfRow(s: Store, key: string, row: SessionRow): { runtime: RuntimeKind; paths: { path: string; runtime: RuntimeKind }[] } | null {
  const runtime = runtimeKind(row.runtime) ?? null;
  const sources = store.runtimeSessionSources(s, key);
  if (runtime === null || sources.length === 0) return null;
  return { runtime, paths: transcriptSources(s.dataDir, configOf(s).profiles, sources, sessionPlaces(row)).paths };
}

function transcriptsOf(s: Store, key: string): { runtime: RuntimeKind; paths: { path: string; runtime: RuntimeKind }[] } | null {
  return transcriptsOfRow(s, key, sessionRow(s, key));
}

/// Where the reading of a session's transcripts stands (read/transcripts.ts `stateOf`), for its live view to go on from
/// (sessions/live.ts): no read of the transcripts' past on the station's main thread. `states` null: none found.
export function transcriptState(s: Store, key: string): Json {
  const found = transcriptsOf(s, key);
  return { states: found === null ? null : stateOf(found.runtime, found.paths, marksDir(s.dataDir)) };
}

/// GET /sessions/:key/transcript: where its runtime keeps the session's transcript on this machine (the current runtime
/// session's, found as `timeline` finds it), for a person to open or hand to another tool; null before it is written.
export function transcriptFile(s: Store, key: string, lang: Lang): Json {
  const row = sessionRow(s, key);
  if (row.runtimeSessionId === null) return { path: null };
  const source = store.runtimeSessionSource(s, key, row.runtimeSessionId);
  if (!source) return { path: null };
  const { paths, current } = transcriptSources(s.dataDir, configOf(s).profiles, [source], sessionPlaces(row));
  return { path: current ? paths.at(-1)!.path : null };
}

/// GET /sessions/:key/widget-state?path: what a widget in one of the session's messages holds, null when nothing or
/// what is kept does not read as JSON.
export function widgetState(s: Store, key: string, path: string | undefined, lang: Lang): Json {
  sessionRow(s, key);
  const kept = store.widgetState(s, key, path ?? "");
  let state: Json = null;
  if (kept !== null) {
    try {
      state = JSON.parse(kept);
    } catch {
      state = null;
    }
  }
  return { state };
}

const canonical = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

type PlaceMatch =
  | { kind: "disk"; path: string }
  | { kind: "git"; path: string; repo: string; ref: string; file: string; mtime: number };

/// GET /sessions/:key/peek and /open (src/api/routes/sessions.ts): a file or directory a message names by its path, for
/// its preview: absolute (`~/` the home), or under the session's working directory. Only within the session's own
/// directories (its workspace, the directory it was continued in), the station's repositories (<data>/repos) and the
/// agents' home (their memory and skills, which they name as much as their own files), its
/// links followed first: a page reads what the session works on, not the rest of the machine. What it is, for the
/// route to read.
export function sessionPlace(s: Store, key: string, given: string, lang: Lang): Json {
  const row = sessionRow(s, key);
  // (refused by the key of its words: the client says them, core-ts station/requests.ts `httpError`)
  const notFound = () => new HttpError(404, "station.files.notFound");
  const asked = given.trim();
  if (asked === "" || asked.includes("\0")) throw notFound();
  const base = row.cwd ?? row.workspace;
  const home = process.env.HOME ?? "";
  const tilde = asked.startsWith("~/") && home !== "";
  const relative = !tilde && !isAbsolute(asked);
  const full = tilde ? join(home, asked.slice(2)) : relative ? join(base, asked) : asked;
  const cleanFull = clean(full);
  // Nothing in a folder macOS protects is looked at here (its links followed up to one, ops/places.ts): that would hold
  // this reader on a prompt for the station's launcher, and the pages with it.
  const outside = realOutside(cleanFull);
  if (outside !== null && protectedPlace(outside) !== null && platform.hasFolderPermissions) throw new HttpError(403, "station.files.protected");
  const wsOutside = outside === null && relative && row.cwd !== null && row.workspace !== "" ? realOutside(clean(join(row.workspace, asked))) : null;
  if (wsOutside !== null && protectedPlace(wsOutside) !== null && platform.hasFolderPermissions) throw new HttpError(403, "station.files.protected");
  const reposDir = join(s.dataDir, "repos");
  const agentDir = agentHomeOf(s.dataDir);
  let loadedTouched: { repos: string[]; fromCache: boolean } | null = null;
  let found: PlaceMatch | null;
  if (!relative) {
    const absTarget = outside ?? cleanFull;
    found = sharedRepoAbs(reposDir, absTarget) ?? (outside !== null ? { kind: "disk", path: outside } : null);
  } else if (outside !== null) {
    found = { kind: "disk", path: outside };
  } else if (wsOutside !== null) {
    found = { kind: "disk", path: wsOutside };
  } else {
    found = inRepositories([row.workspace, row.cwd], asked);
    if (found === null) {
      const firstTouched = touchedReposFor(s, key, row, reposDir, agentDir, false);
      loadedTouched = { repos: firstTouched.repos, fromCache: firstTouched.fromCache };
      if (firstTouched.repos.length > 0) found = inRepositories(firstTouched.repos, asked, false, true);
      if (found === null && firstTouched.fromCache) {
        const refreshedTouched = touchedReposFor(s, key, row, reposDir, agentDir, true);
        loadedTouched = { repos: refreshedTouched.repos, fromCache: false };
        if (refreshedTouched.refreshed && refreshedTouched.repos.length > 0) {
          found = inRepositories(refreshedTouched.repos, asked, false, true);
        }
      }
      if (found === null) found = inRepositories([reposDir], asked, true);
    }
  }
  if (found === null) throw notFound();
  const path = found.path;
  const roots = [row.workspace, row.cwd, reposDir, agentDir].flatMap((r) => (r ? [realOutside(r)] : [])).filter((r): r is string => r !== null);
  let allowed = roots.some((r) => within(path, r));
  if (!allowed) {
    const cur = loadedTouched ?? touchedReposFor(s, key, row, reposDir, agentDir, false);
    if (cur.repos.some((r) => within(path, r))) {
      allowed = true;
    } else if (cur.fromCache) {
      const fresh = touchedReposFor(s, key, row, reposDir, agentDir, true);
      if (fresh.refreshed && fresh.repos.some((r) => within(path, r))) allowed = true;
    }
  }
  if (!allowed) throw new HttpError(403, "station.files.outside");
  if (found.kind === "git") {
    const meta = gitEntryMeta(found.repo, found.ref, found.file);
    if (meta === null) throw notFound();
    return {
      path,
      name: basename(path),
      dir: meta.dir,
      size: meta.size,
      mtime: Math.round(found.mtime),
      contentType: mime(path),
      git: { repo: found.repo, ref: found.ref, file: found.file },
    };
  }
  let st;
  try {
    st = statSync(path);
  } catch {
    throw notFound();
  }
  return { path, name: basename(path), dir: st.isDirectory(), size: st.size, mtime: Math.round(st.mtimeMs), contentType: mime(path) };
}

/// The files git has of each repository, by its directory, as last listed (kept a minute).
const listed = new Map<string, { at: number; fp: string; files: string[] }>();
/// The files git has at a specific commit OID of each shared repository, refreshed immediately when the ref moves.
const treeListed = new Map<string, { ref: string; files: string[] }>();
/// Cached `repoGitRef` decisions validated by exact ref-file fingerprints (60s TTL cap).
const repoRefs = new Map<string, { at: number; fp: string; ref: { oid: string; mtime: number } | null }>();
/// External git repositories recently touched by a session's tool calls or background jobs (15s TTL, input-sig validated).
const sessionRepos = new Map<string, { at: number; sig: string; repos: string[] }>();

function shellTokens(cmd: string): string[] {
  const win = process.platform === "win32";
  const out: string[] = [];
  let i = 0;
  const isSep = (c: string) => c === ";" || c === "&" || c === "|" || c === "\n" || c === "\r" || c === "(" || c === ")";
  const isSpace = (c: string) => c === " " || c === "\t";
  while (i < cmd.length) {
    const c = cmd[i]!;
    if (isSpace(c)) { i++; continue; }
    if (isSep(c)) {
      if (out.length === 0 || out[out.length - 1] !== ";") out.push(";");
      i++;
      continue;
    }
    let tok = "";
    while (i < cmd.length) {
      const ch = cmd[i]!;
      if (isSpace(ch) || isSep(ch)) break;
      if (ch === "'") {
        i++;
        while (i < cmd.length && cmd[i] !== "'") tok += cmd[i++];
        if (i < cmd.length) i++;
      } else if (ch === "\"") {
        i++;
        while (i < cmd.length && cmd[i] !== "\"") {
          if (!win && cmd[i] === "\\" && i + 1 < cmd.length) {
            i++;
            tok += cmd[i++];
          } else {
            tok += cmd[i++];
          }
        }
        if (i < cmd.length) i++;
      } else if (!win && ch === "\\" && i + 1 < cmd.length) {
        i++;
        tok += cmd[i++];
      } else {
        tok += cmd[i++];
      }
    }
    if (tok !== "") out.push(tok);
  }
  return out;
}

function extractShellDirs(cmd: string, out: string[]): void {
  const toks = shellTokens(cmd);
  for (let i = 0; i < toks.length; i++) {
    const low = toks[i]!.toLowerCase();
    if (low === "cd" || low === "pushd" || low === "set-location" || low === "push-location" || low === "sl") {
      let j = i + 1;
      while (j < toks.length && toks[j] !== ";") {
        const tj = toks[j]!;
        if (tj.startsWith("-") || tj.toLowerCase() === "/d") j++;
        else { out.push(tj); break; }
      }
    } else if (low === "git" || low === "git.exe") {
      const limit = Math.min(i + 8, toks.length);
      for (let j = i + 1; j < limit && toks[j] !== ";"; j++) {
        if (toks[j] === "-C" && j + 1 < toks.length && toks[j + 1] !== ";") {
          out.push(toks[j + 1]!);
          j++;
        }
      }
    }
  }
}

function collectToolPaths(text: string, out: string[]): void {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const o = JSON.parse(trimmed) as Record<string, unknown>;
      if (o && typeof o === "object" && !Array.isArray(o)) {
        for (const k of [
          "Path", "path", "file_path", "target_file", "target_directory",
          "DirectoryPath", "Directory", "SearchDirectory", "SearchPath",
          "notebook_path", "cwd", "Cwd", "workdir", "working_directory",
        ]) {
          const v = o[k];
          if (typeof v === "string" && v !== "") out.push(v);
        }
        for (const k of ["CommandLine", "command", "cmd"]) {
          const v = o[k];
          if (typeof v === "string" && v !== "") extractShellDirs(v, out);
        }
      }
    } catch {}
  }
  if (text.includes("*** ")) {
    const prefixes = ["*** Update File: ", "*** Add File: ", "*** Delete File: ", "*** Move to: "];
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      for (const pref of prefixes) {
        if (line.startsWith(pref)) {
          const rest = line.slice(pref.length).trim();
          if (rest !== "") out.push(rest);
          break;
        }
      }
    }
  }
}

function normalizeExternalCandidate(raw: string): string | null {
  const t = raw.trim();
  if (t === "" || t.includes("\0")) return null;
  const home = process.env.HOME ?? "";
  const win = process.platform === "win32";
  let expanded = t;
  if ((t.startsWith("~/") || (win && t.startsWith("~\\"))) && home !== "") {
    expanded = join(home, t.slice(2));
  } else if (win && /^\/[A-Za-z]\//.test(t)) {
    expanded = `${t[1]}:${t.slice(2)}`;
  }
  if (!isAbsolute(expanded)) return null;
  return clean(expanded);
}

function isForbiddenExternalRoot(
  p: string,
  cleanHome: string,
  realHome: string | null,
  cleanHomedir: string,
  realHomedir: string | null,
  cleanData: string,
  realData: string | null,
): boolean {
  if (p === "") return true;
  const parent = dirname(p);
  if (parent === "" || samePath(parent, p)) return true;
  if (cleanHome !== "" && samePath(p, cleanHome)) return true;
  if (realHome && samePath(p, realHome)) return true;
  if (cleanHomedir !== "" && samePath(p, cleanHomedir)) return true;
  if (realHomedir && samePath(p, realHomedir)) return true;
  if (cleanData !== "" && (within(p, cleanData) || within(cleanData, p))) return true;
  if (realData && (within(p, realData) || within(realData, p))) return true;
  return false;
}

function resolveExternalRepo(
  raw: string,
  skipRoots: string[],
  cleanHome: string,
  realHome: string | null,
  cleanHomedir: string,
  realHomedir: string | null,
  cleanData: string,
  realData: string | null,
  visited: Set<string>,
): string | null {
  const cleaned = normalizeExternalCandidate(raw);
  if (cleaned === null) return null;
  if (skipRoots.some((r) => within(cleaned, r))) return null;
  const win = process.platform === "win32";
  let cur = cleaned;
  for (let step = 0; step < 16; step++) {
    if (isForbiddenExternalRoot(cur, cleanHome, realHome, cleanHomedir, realHomedir, cleanData, realData)) return null;
    const vk = win ? cur.toLowerCase() : cur;
    if (visited.has(vk)) return null;
    visited.add(vk);
    if (platform.hasFolderPermissions && protectedPlace(realOutside(cur) ?? cur) !== null) return null;
    if (existsSync(join(cur, ".git"))) {
      const rr = realOutside(cur);
      if (rr === null) return null;
      if (isForbiddenExternalRoot(rr, cleanHome, realHome, cleanHomedir, realHomedir, cleanData, realData)) return null;
      if (skipRoots.some((r) => within(rr, r))) return null;
      if (platform.hasFolderPermissions && protectedPlace(rr) !== null) return null;
      return rr;
    }
    const parent = dirname(cur);
    if (parent === "" || samePath(parent, cur)) return null;
    cur = parent;
  }
  return null;
}

function metaSig(path: string): string {
  try {
    const st = statSync(path);
    return `${st.isDirectory() ? "d" : "f"}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "";
  }
}

function readRefLine(path: string): string {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > 1024) return "";
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function symrefTargetLine(gitDir: string, raw: string): string {
  if (!raw.startsWith("ref:")) return "";
  const target = raw.slice(4).trim();
  if (!target.startsWith("refs/") || target.includes("..") || target.includes("\\") || target.includes("\0")) return "";
  return readRefLine(join(gitDir, target));
}

function gitDirIfFilesBackend(repo: string, isBare: boolean): string | null {
  const gitDir = isBare ? repo : join(repo, ".git");
  try {
    if (!statSync(gitDir).isDirectory()) return null;
  } catch {
    return null;
  }
  if (existsSync(join(gitDir, "reftable"))) return null;
  return gitDir;
}

function repoRefFingerprint(repo: string, isBare: boolean): string | null {
  const gitDir = gitDirIfFilesBackend(repo, isBare);
  if (gitDir === null) return null;
  const headRaw = readRefLine(join(gitDir, "HEAD"));
  const headTarget = symrefTargetLine(gitDir, headRaw);
  const ohRaw = readRefLine(join(gitDir, "refs", "remotes", "origin", "HEAD"));
  const ohTarget = symrefTargetLine(gitDir, ohRaw);
  const omRaw = readRefLine(join(gitDir, "refs", "remotes", "origin", "main"));
  const omasRaw = readRefLine(join(gitDir, "refs", "remotes", "origin", "master"));
  const packedSig = metaSig(join(gitDir, "packed-refs"));
  const fetchSig = metaSig(join(gitDir, "FETCH_HEAD"));
  return `${headRaw}\0${headTarget}\0${ohRaw}\0${ohTarget}\0${omRaw}\0${omasRaw}\0${packedSig}\0${fetchSig}`;
}

function repoIndexFingerprint(repo: string): string | null {
  const gitDir = gitDirIfFilesBackend(repo, false);
  if (gitDir === null) return null;
  const headRaw = readRefLine(join(gitDir, "HEAD"));
  const headTarget = symrefTargetLine(gitDir, headRaw);
  const indexSig = metaSig(join(gitDir, "index"));
  const fetchSig = metaSig(join(gitDir, "FETCH_HEAD"));
  return `${headRaw}\0${headTarget}\0${indexSig}\0${fetchSig}`;
}

function withinTtl(now: number, cachedAt: number, ttlMs: number): boolean {
  return !(now < cachedAt) && !(now - cachedAt > ttlMs);
}

function touchedInputs(s: Store, key: string, row: SessionRow): {
  sig: string;
  tx: { runtime: RuntimeKind; paths: { path: string; runtime: RuntimeKind }[] } | null;
  jobCwds: string[];
} {
  const parts: string[] = [row.workspace ?? "", row.cwd ?? ""];
  const tx = transcriptsOfRow(s, key, row);
  if (tx !== null) {
    parts.push(tx.runtime);
    for (const p of tx.paths) parts.push(`${p.runtime}:${p.path}=${metaSig(p.path)}`);
  }
  parts.push("|jobs|");
  const jobCwds: string[] = [];
  try {
    const jobRows = s.db.prepare("SELECT rowid, cwd FROM jobs INDEXED BY jobs_by_session WHERE session_key = ? ORDER BY rowid DESC LIMIT 20").all(key) as { rowid: number; cwd: string | null }[];
    for (const jr of jobRows) {
      const jc = typeof jr.cwd === "string" ? jr.cwd : "";
      if (jc !== "") jobCwds.push(jc);
      parts.push(`${jr.rowid}:${jc}`);
    }
  } catch {}
  return { sig: parts.join("\0"), tx, jobCwds };
}

function discoverTouchedRepos(
  s: Store,
  row: SessionRow,
  reposDir: string,
  agentDir: string,
  tx: { runtime: RuntimeKind; paths: { path: string; runtime: RuntimeKind }[] } | null,
  jobCwds: string[],
): string[] {
  const cleanData = s.dataDir ? clean(s.dataDir) : "";
  const realData = cleanData ? realOutside(cleanData) : null;
  const home = process.env.HOME ?? "";
  const cleanHome = home ? clean(home) : "";
  const realHome = cleanHome ? realOutside(cleanHome) : null;
  const hd = homedir();
  const cleanHomedir = hd ? clean(hd) : "";
  const realHomedir = cleanHomedir ? realOutside(cleanHomedir) : null;
  const skipRoots: string[] = [];
  for (const r of [row.workspace, row.cwd, reposDir, agentDir, s.dataDir]) {
    if (!r) continue;
    const cr = clean(r);
    skipRoots.push(cr);
    const rr = realOutside(cr);
    if (rr !== null) skipRoots.push(rr);
  }
  const candidates: string[] = [];
  if (tx !== null && tx.paths.length > 0) {
    try {
      const chain = chainOf(tx.runtime, tx.paths, marksDir(s.dataDir));
      const end = lengthOf(chain);
      if (end > 0) {
        const start = Math.max(0, end - 400);
        const entries = entriesOf(tx.runtime, chain, start, end, false);
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i]!;
          if (e.kind === "tool_call" && typeof e.text === "string") collectToolPaths(e.text, candidates);
        }
      }
    } catch {}
  }
  for (const jc of jobCwds) candidates.push(jc);
  const found: string[] = [];
  const visited = new Set<string>();
  for (const c of candidates) {
    if (found.length >= 16) break;
    const repo = resolveExternalRepo(c, skipRoots, cleanHome, realHome, cleanHomedir, realHomedir, cleanData, realData, visited);
    if (repo !== null && !found.some((r) => samePath(r, repo))) found.push(repo);
  }
  return found;
}

function touchedReposFor(
  s: Store,
  key: string,
  row: SessionRow,
  reposDir: string,
  agentDir: string,
  forceRefresh: boolean,
): { repos: string[]; fromCache: boolean; refreshed: boolean } {
  const cacheKey = `${s.dataDir}\0${key}`;
  const now = store.nowMs();
  if (!forceRefresh) {
    const cached = sessionRepos.get(cacheKey);
    if (cached !== undefined && withinTtl(now, cached.at, 15_000)) return { repos: cached.repos, fromCache: true, refreshed: false };
  }
  const { sig, tx, jobCwds } = touchedInputs(s, key, row);
  if (forceRefresh) {
    const cached = sessionRepos.get(cacheKey);
    if (cached !== undefined && cached.sig === sig && withinTtl(now, cached.at, 15_000)) {
      return { repos: cached.repos, fromCache: false, refreshed: false };
    }
  }
  const repos = discoverTouchedRepos(s, row, reposDir, agentDir, tx, jobCwds);
  if (sessionRepos.size >= 512) sessionRepos.clear();
  sessionRepos.set(cacheKey, { at: now, sig, repos });
  return { repos, fromCache: false, refreshed: true };
}

function gitRun(args: string[], timeout = 5000): string | null {
  try {
    return execFileSync("git", args, { maxBuffer: 64 << 20, timeout, stdio: ["ignore", "pipe", "ignore"] }).toString("utf8");
  } catch {
    return null;
  }
}

function parseNonNeg(text: string): number | null {
  const t = text.trim();
  if (!/^[0-9]+$/.test(t)) return null;
  return Number(t);
}

function gitRefCommit(repo: string, refName: string): { oid: string; ct: number } | null {
  const out = gitRun(["-C", repo, "log", "-1", "--format=%H%x09%ct", refName]);
  if (out === null) return null;
  const line = out.trim();
  if (line === "") return null;
  const cols = line.split("\t");
  if (cols.length < 2 || !cols[0]) return null;
  const ct = parseNonNeg(cols[1]!);
  return ct === null ? null : { oid: cols[0], ct };
}

function repoGitRef(repo: string, isBare: boolean): { oid: string; mtime: number } | null {
  const now = store.nowMs();
  const fp = repoRefFingerprint(repo, isBare);
  const cacheKey = `${isBare ? "1" : "0"}\0${repo}`;
  if (fp !== null) {
    const cached = repoRefs.get(cacheKey);
    if (cached !== undefined && cached.fp === fp && withinTtl(now, cached.at, 60_000)) return cached.ref;
  }
  const ref = repoGitRefUncached(repo, isBare);
  if (fp !== null) {
    if (repoRefs.size >= 512) repoRefs.clear();
    repoRefs.set(cacheKey, { at: now, fp, ref });
  }
  return ref;
}

function repoGitRefUncached(repo: string, isBare: boolean): { oid: string; mtime: number } | null {
  const out = gitRun([
    "-C",
    repo,
    "for-each-ref",
    "--format=%(refname)%09%(objectname)%09%(committerdate:unix)%09%(symref)",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
  ]) ?? "";
  const byRef = new Map<string, { oid: string; ct: number }>();
  let originHeadTarget = "";
  for (const rawLine of out.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const cols = line.split("\t");
    if (cols.length < 3) continue;
    const refname = cols[0]!;
    const oid = cols[1]!;
    const ct = parseNonNeg(cols[2]!) ?? 0;
    const sym = cols.length >= 4 ? cols[3]! : "";
    if (refname === "refs/remotes/origin/HEAD" && sym !== "") originHeadTarget = sym;
    if (oid !== "") byRef.set(refname, { oid, ct });
  }
  const fromOriginHead = originHeadTarget !== "" ? (byRef.get(originHeadTarget) ?? gitRefCommit(repo, originHeadTarget)) : null;
  const target = fromOriginHead
    ?? byRef.get("refs/remotes/origin/main")
    ?? byRef.get("refs/remotes/origin/master")
    ?? (isBare ? gitRefCommit(repo, "HEAD") : null);
  if (target === null) return null;
  if (isBare) return { oid: target.oid, mtime: target.ct * 1000 };
  const head = gitRefCommit(repo, "HEAD");
  if (head !== null && (head.oid === target.oid || head.ct > target.ct)) return null;
  return { oid: target.oid, mtime: target.ct * 1000 };
}

function isBareRepo(dir: string): boolean {
  try {
    if (statSync(join(dir, "HEAD")).isDirectory()) return false;
    if (!statSync(join(dir, "objects")).isDirectory()) return false;
    if (!statSync(join(dir, "refs")).isDirectory()) return false;
    return true;
  } catch {
    return false;
  }
}

function listGitTreeFiles(repo: string, refOid: string): string[] {
  const cached = treeListed.get(repo);
  if (cached !== undefined && cached.ref === refOid) return cached.files;
  const out = gitRun(["-C", repo, "ls-tree", "-r", "-z", "--name-only", refOid]);
  const files = out === null ? [] : out.split("\0").filter(Boolean);
  treeListed.set(repo, { ref: refOid, files });
  return files;
}

function gitEntryMeta(repo: string, refOid: string, relFile: string): { dir: boolean; size: number } | null {
  const out = gitRun(["--literal-pathspecs", "-C", repo, "ls-tree", "-l", "-z", refOid, "--", relFile], 15000);
  if (out === null) return null;
  for (const entry of out.split("\0")) {
    if (entry === "") continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const header = entry.slice(0, tab);
    const pathPart = entry.slice(tab + 1);
    if (pathPart !== relFile) continue;
    const toks = header.split(" ").filter(Boolean);
    if (toks.length < 4) continue;
    const [mode, kind, , sizeTok] = toks;
    if (mode === "120000") return null;
    if (kind === "tree") return { dir: true, size: 0 };
    if (kind === "blob") {
      const sz = parseNonNeg(sizeTok!);
      return sz === null ? null : { dir: false, size: sz };
    }
  }
  return null;
}

function lookRepos(repos: Map<string, boolean>, dir: string, depth: number, allowBare: boolean): void {
  if (existsSync(join(dir, ".git"))) {
    if (!repos.has(dir)) repos.set(dir, false);
    return;
  }
  if (allowBare && isBareRepo(dir)) {
    if (!repos.has(dir)) repos.set(dir, true);
    return;
  }
  if (depth === 0) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") lookRepos(repos, join(dir, e.name), depth - 1, allowBare);
}

function lookReposUp(repos: Map<string, boolean>, dir: string): void {
  const home = process.env.HOME ?? "";
  const cleanHome = home !== "" ? clean(home) : "";
  const cleanHomedir = homedir() !== "" ? clean(homedir()) : "";
  let cur = clean(dir);
  for (let step = 0; step < 8; step++) {
    const parent = dirname(cur);
    if (parent === "" || parent === cur) return;
    if ((cleanHome !== "" && samePath(parent, cleanHome)) || (cleanHomedir !== "" && samePath(parent, cleanHomedir))) return;
    if (platform.hasFolderPermissions && protectedPlace(realOutside(parent) ?? parent) !== null) return;
    if (existsSync(join(parent, ".git"))) {
      if (!repos.has(parent)) repos.set(parent, false);
      return;
    }
    cur = parent;
  }
}

function relUnderDir(path: string, dir: string): string | null {
  if (!within(path, dir) || samePath(path, dir)) return null;
  if (path.length <= dir.length) return null;
  const rel = cleanPosix(path.slice(dir.length)).slice(1);
  return rel === "" ? null : rel;
}

function sharedRepoAbs(reposDir: string, target: string): PlaceMatch | null {
  const cleanRepos = clean(reposDir);
  const realRepos = realOutside(cleanRepos);
  const inRepos = within(target, cleanRepos) || (realRepos !== null && within(target, realRepos));
  if (!inRepos) return null;
  const repos = new Map<string, boolean>();
  lookRepos(repos, reposDir, 2, true);
  for (const [repo, isBare] of repos) {
    const cleanRepo = clean(repo);
    const realRepo = realOutside(cleanRepo);
    if (realRepo === null) continue;
    const rel = relUnderDir(target, realRepo) ?? relUnderDir(target, cleanRepo);
    if (rel === null) continue;
    const gitRef = repoGitRef(repo, isBare);
    if (gitRef !== null && gitEntryMeta(realRepo, gitRef.oid, rel) !== null) {
      return { kind: "git", path: clean(join(realRepo, rel)), repo: realRepo, ref: gitRef.oid, file: rel, mtime: gitRef.mtime };
    }
  }
  return null;
}

function sameSegment(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/// A relative path not under the working directory, as agents write one from inside a repository (`ifc/a.ex` for
/// `<workspace>/cue/apps/x/lib/ifc/a.ex`): the file of a repository in `dirs` (one of them, or two levels below)
/// whose path ends with it, or a directory of one (git lists only files); the shortest, when several do. Null when none
/// does. `latest`: of several repositories that have it, the one last fetched or checked out (the station's clones,
/// <data>/repos: an old copy of a project beside the one worked on has the same files).
function inRepositories(dirs: (string | null)[], given: string, latest = false, ordered = false): PlaceMatch | null {
  // As git lists them: `/` between the parts, whatever this machine uses.
  const tail = cleanPosix(given).slice(1);
  if (tail === "") return null;
  const parts = tail.split("/");
  const repos = new Map<string, boolean>();
  for (const dir of dirs) {
    if (!dir || (platform.hasFolderPermissions && protectedPlace(realOutside(dir) ?? dir) !== null)) continue;
    if (ordered) {
      if (!repos.has(dir)) repos.set(dir, false);
    } else {
      lookRepos(repos, dir, 2, latest);
      if (!latest) lookReposUp(repos, dir);
    }
  }
  const hasEllipsis = parts.some((p) => p === "..." || p === "…");
  let best: string | null = null;
  let bestMatch: PlaceMatch | null = null;
  let bestAt = -1;
  const take = (path: string, resolved: PlaceMatch, at: number) => {
    if (best !== null && (at < bestAt || (at === bestAt && path.length >= best.length))) return;
    [best, bestMatch, bestAt] = [path, resolved, at];
  };
  const listGit = (repo: string, fp: string) => {
    const out = gitRun(["-C", repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    const files = out === null ? [] : out.split("\0").filter(Boolean);
    const entry = { at: store.nowMs(), fp, files };
    if (listed.size >= 512) listed.clear();
    listed.set(repo, entry);
    return entry;
  };
  const searchFiles = (repo: string, files: string[], names: RegExp, at: number) => {
    let matched = false;
    for (const f of files) {
      const m = names.exec(f);
      if (m === null) continue;
      const path = join(repo, f.slice(0, m.index + m[0].length));
      const resolved = realOutside(clean(path));
      if (resolved !== null) {
        matched = true;
        take(path, { kind: "disk", path: resolved }, at);
      }
    }
    return matched;
  };
  const searchTreeFiles = (repo: string, realRepo: string, refOid: string, commitMtime: number, files: string[], names: RegExp, at: number) => {
    let matched = false;
    for (const f of files) {
      const m = names.exec(f);
      if (m === null) continue;
      const rel = f.slice(0, m.index + m[0].length);
      const path = join(repo, rel);
      const virtualReal = clean(join(realRepo, rel));
      matched = true;
      take(path, { kind: "git", path: virtualReal, repo: realRepo, ref: refOid, file: rel, mtime: commitMtime }, at);
    }
    return matched;
  };
  let repoIdx = 0;
  for (const [repo, isBare] of repos) {
    const gitRef = latest ? repoGitRef(repo, isBare) : null;
    const at = latest ? touched(repo, isBare, gitRef?.mtime ?? 0) : ordered ? repos.size - repoIdx : 0;
    repoIdx++;
    const variants: { tail: string; names: RegExp }[] = [{ tail, names: naming(tail) }];
    if (parts.length >= 2 && sameSegment(parts[0]!, basename(repo))) {
      const stripped = parts.slice(1).join("/");
      variants.push({ tail: stripped, names: naming(stripped) });
    }
    if (gitRef !== null) {
      const realRepo = realOutside(clean(repo));
      if (realRepo === null) continue;
      const files = listGitTreeFiles(repo, gitRef.oid);
      for (const v of variants) searchTreeFiles(repo, realRepo, gitRef.oid, gitRef.mtime, files, v.names, at);
      continue;
    }
    if (isBare) continue;
    let directHit = false;
    if (!hasEllipsis) {
      for (const v of variants) {
        const direct = join(repo, v.tail);
        const resolved = realOutside(clean(direct));
        if (resolved !== null) {
          take(direct, { kind: "disk", path: resolved }, at);
          directHit = true;
        }
      }
    }
    if (directHit) continue;
    const curFp = latest ? (repoIndexFingerprint(repo) ?? "") : "";
    let seen = listed.get(repo);
    const now = store.nowMs();
    let allowMissRefresh = false;
    // Shared `<data>/repos` caches (`latest=true`) validate via `(HEAD, index, FETCH_HEAD)` when available
    // (direct repo-relative paths still resolve above; untracked short-name lookups heal within the 60s TTL).
    // When `latest=false` or the fingerprint is unavailable (`curFp === ""`), keep the 60s TTL + refresh-on-miss path.
    if (latest && curFp !== "") {
      if (seen === undefined || seen.fp !== curFp || !withinTtl(now, seen.at, 60_000)) {
        seen = listGit(repo, curFp);
      }
    } else {
      const fromCache = seen !== undefined && withinTtl(now, seen.at, 60_000);
      if (!fromCache) seen = listGit(repo, curFp);
      else allowMissRefresh = true;
    }
    let matched = false;
    for (const v of variants) if (searchFiles(repo, seen!.files, v.names, at)) matched = true;
    if (!matched && allowMissRefresh) {
      const fresh = listGit(repo, curFp).files;
      for (const v of variants) searchFiles(repo, fresh, v.names, at);
    }
  }
  return bestMatch;
}

/// What finds a path named by `tail` (its parts between `/`) in a file's path as git lists it: the file, or the directory
/// of it the tail ends at. A part `...` or `…` is any directories, as agents shorten a long path in the middle.
function naming(tail: string): RegExp {
  const parts = tail.split("/").map((p) => (p === "..." || p === "…" ? ".+" : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  return new RegExp(`(?:^|/)${parts.join("/")}(?=/|$)`);
}

/// When a repository was last fetched, checked out or committed to (its git directory's files), in ms.
function touched(repo: string, isBare = false, refMtime = 0): number {
  let at = refMtime;
  for (const f of ["FETCH_HEAD", "HEAD", "index"]) {
    try {
      const p = isBare ? join(repo, f) : join(repo, ".git", f);
      at = Math.max(at, statSync(p).mtimeMs);
    } catch {
      // Not there (a repository never fetched).
    }
  }
  return at;
}
