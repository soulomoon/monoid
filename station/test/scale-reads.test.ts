// What each read the reader answers runs of the station's database, held to what it answers as the station grows
// (scripts/scale-gate.ts): a station of a size and of three times it (scale-fixture.ts `SIZES`: the larger the real
// large station's, some 1,500 chats a month and 12,000 turns), every read asked as the reader-data test asks it
// (reader-data.test.ts's cases), each counted by the statement kernel in the reader that answered it (stillfail-pion
// `meter`, `Readers.meterAll`): calls, steps, full-scan steps, automatic indexes, and the pages it touched (each reader's
// cache let go before it and large enough to let none go during it: misses are pages touched).
//
// The station's time is the test's: `wall` is held at the fixture's `T0` and its timers kept here, none firing while a
// read is measured (a reader let go idle, a checkpoint). What reads need built (an index, a backfill) is built first by
// a run of the reads on readers of their own, let go before the measured run.
//
// Every read the reader answers (pool.ts `READ_OPS`) is measured or in `NOT_MEASURED` with why; what the gate finds
// over now is in scale-reads-known.ts, which only falls.
//
//   node ../scripts/native.ts run pion-reader -- node --test test/scale-reads.test.ts
//   SCALE_READS_PRINT=1 ... (every violation, and the tables as they would be)

import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { type Run, type Sums, dropOneFails, held, judge, pagesOver, said, wouldBe } from "../../scripts/scale-gate.ts";
import { wall } from "../src/ops/fibers.ts";
import type { Ask } from "../src/read/mb-reader.ts";
import { ARGS_ONLY, READ_OPS, Readers } from "../src/read/pool.ts";
import { Store } from "../src/store/store.ts";
import { SERVED_ROUTES } from "../src/mesh/served.ts";
import { fixtureOf } from "./scale-fixture-file.ts";
import { DAYS, SCALE_WS, SIZES, T0, type ScaleSize } from "./scale-fixture.ts";
import { ANSWER_GROWS, FULLSCAN, GROWS_RUN, KNOWN_RUN, KNOWN_TEN, WHY } from "./scale-reads-known.ts";

/// The larger size measured: three times the station, or ten in the daily run (`SCALE_BIG=ten`: held to `KNOWN_TEN`
/// alone, every entry to its number and taken out once nothing fails it, the tables kept at three only to their whys).
const DAILY = process.env.SCALE_BIG === "ten";
const BIG = DAILY ? SIZES.ten : SIZES.three;
const print = process.env.SCALE_READS_PRINT === "1";
/// What stands for the bytes crossing from Node to the reader among the statements' fingerprints.
const CROSSED = "ipc-ask-bytes";
const DAY = 86_400_000;

/// The reads not measured, and why.
const NOT_MEASURED: Record<string, string> = {
  checkpoint: "writes the log into the database: no read",
  memory: "reads the agents' memory files, not the database",
  machineSessions: "reads this machine's Claude Code and Codex transcripts on disk, not the database",
  machineSession: "reads one transcript of this machine's on disk, not the database",
  sessionPlace: "reads a file a message names, and git, on disk",
  tailRead: "reads a transcript's tail on disk",
  timeline: "reads a session's transcript pages on disk",
  transcriptState: "reads where a transcript's reading stands on disk",
  transcriptFile: "reads a session's transcript file on disk",
  widgetState: "reads a widget's state file on disk",
  job: "the fixture keeps no jobs yet",
  jobLog: "the fixture keeps no jobs yet",
  internalJobsEnds: "the fixture keeps no jobs yet",
  resourceChats: "the fixture keeps no devices yet",
  internalMeshControl: "the fixture keeps no mesh registrations yet",
};

/// What each route `--serve` answers a device (served.ts `SERVED_ROUTES`) is read as (reader_serve proto.pion
/// `route_read`: the same read of reader_data's, so measured here), or why it is not a read measured here.
const SERVED: Record<string, readonly string[] | { not: string }> = {
  "GET /admin/api/chats": ["chats", "sharedChats", "chatMarks", "chatRows"],
  "GET /admin/api/sessions": ["sessions"],
  "GET /admin/api/sessions/*": ["session"],
  "GET /admin/api/sessions/*/timeline": ["timeline"],
  "GET /admin/api/threads": ["threads"],
  "GET /admin/api/threads/*": ["thread"],
  "GET /admin/api/threads/*/entries": ["entries"],
  "GET /admin/api/threads/*/letters": ["letters"],
  "GET /admin/api/jobs": ["openJobs"],
  "GET /admin/api/jobs/*": ["job"],
  "GET /admin/api/jobs/*/log": ["jobLog"],
  "POST /admin/api/changed/chats": ["changed"],
  "POST /admin/api/changed/shared": ["changed"],
  "POST /admin/api/changed/sessions": ["changed"],
  "POST /admin/api/changed/threads": ["changed"],
  "GET /admin/api/events": { not: "the event stream Node's events make, carried and compressed: no read" },
  "PUT /admin/api/threads/*/read": { not: "a member's mark written: what it sets going is scale-propagate's" },
  "PUT /admin/api/threads/*/hidden": { not: "a member's mark written: what it sets going is scale-propagate's" },
  "PUT /admin/api/threads/*/muted": { not: "a member's mark written: what it sets going is scale-propagate's" },
  "PUT /admin/api/threads/*/keep": { not: "a member's mark written: what it sets going is scale-propagate's" },
  "DELETE /admin/api/threads/*/keep": { not: "a member's mark written: what it sets going is scale-propagate's" },
  "PUT /admin/api/sessions/*/pin": { not: "a member's mark written: what it sets going is scale-propagate's" },
  "DELETE /admin/api/sessions/*/pin": { not: "a member's mark written: what it sets going is scale-propagate's" },
  "POST /admin/api/threads/*/messages": { not: "a message written: what it sets going is scale-propagate's" },
  "POST /admin/api/sessions/*/title": { not: "a name given: a write" },
  "PUT /admin/api/threads/*/title": { not: "a name given: a write" },
  "PUT /admin/api/threads/*/dismissed": { not: "a card a member will not take up: a write" },
};

const dirs: string[] = [];
const kept = { now: wall.now, after: wall.after, every: wall.every };
after(() => {
  Object.assign(wall, kept);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/// The station's time held at `T0`; its timers kept, never firing by themselves.
function holdWall(): void {
  wall.now = () => T0;
  wall.after = () => () => {};
  wall.every = () => () => {};
}

/// A data directory of the fixture of `size`, its database copied in.
function stationOf(name: string, size: ScaleSize): string {
  const dir = mkdtempSync(join(tmpdir(), `scale-reads-${name}-`));
  dirs.push(dir);
  mkdirSync(join(dir, "archive"), { recursive: true });
  copyFileSync(fixtureOf(name, size), join(dir, "stillfail.db"));
  return dir;
}

const viewer = { email: "pat@example.com", home: true, workspace: SCALE_WS, slack: [], workspaces: [SCALE_WS], roles: { [SCALE_WS]: "owner" } };

/// Each read asked, as reader-data.test.ts asks it, of the station's newest chat (its session `k-<n-1>`, its thread).
/// `mid`: where a page of the archive halfway through it begins (`<when>:<key or chat id>`, as a page before says it).
function asks(size: ScaleSize, thread: number, mid = ""): [string, string, Record<string, unknown>][] {
  const key = `k-${size.chats - 1}`;
  const now = T0;
  const since = T0 - (DAYS + 1) * DAY;
  return [
    ["historyPendingCard", "historyPendingCard", { thread }],
    ["statePendingCard", "statePendingCard", { threads: [thread] }],
    ["deliveryCardState", "deliveryCardState", { thread, n: 2 }],
    ["reviewPendingCard", "reviewPendingCard", { thread }],
    ["stateQuestion", "stateQuestion", { key, ts: `${1_700_000_000 + size.chats - 1}.000200`, threads: [thread] }],
    ["pendingDeliveries", "pendingDeliveries", { key }],
    ["latestMessages", "latestMessages", { thread, limit: 10 }],
    ["chatHistoryMessages", "chatHistoryMessages", { thread, limit: 10 }],
    ["openedChatSaid", "openedChatSaid", { thread, author: key, agentOnly: false }],
    ["sessionsAtWork", "sessionsAtWork", { processes: [key] }],
    ["policyChecks", "policyChecks", { since, viewer }],
    ["recentConnectPeople", "recentConnectPeople", { connect: "cl", limit: 10 }],
    ["usageTurns", "usageTurns", { session: key, from: 0, until: now }],
    ["usageCalls", "usageCalls", { session: key, from: "0", to: String(now), beforeAt: String(now), beforeSeq: "0", limit: 10, viewer }],
    ["outflowMessages", "outflowMessages", { thread }],
    ["archiveLook", "archiveLook", { now, after: DAY, slackAfter: DAY }],
    ["recentChatList", "recentChatList", { ws: null, home: null, limit: 10 }],
    ["searchChatList", "searchChatList", { ws: null, home: null, query: "Chat 4", limit: 10 }],
    ["threadList", "threadList", {}],
    ["sharedOf", "sharedOf", { sessions: [key], threads: [thread] }],
    ["sharedChats", "sharedChats", { viewer, sessions: [key], threads: [thread] }],
    ["chatMarks", "chatMarks", { viewer }],
    ["entries", "entries", { thread: String(thread), params: {}, viewer }],
    ["letters", "letters", { thread: String(thread), params: {}, viewer }],
    ["summary", "summary", { key, viewer }],
    ["sessions", "sessions", { connect: null, archived: false, viewer, lang: "en" }],
    ["session", "session", { key, viewer }],
    ["threads", "threads", { viewer, session: null, lang: "en" }],
    ["threads active", "threads", { viewer, session: null, lang: "en", archived: false }],
    ["thread", "thread", { id: String(thread), viewer }],
    ["turnNotices", "turnNotices", { key, since: 0, ended: null, lang: "en", now }],
    ["saidNotices", "saidNotices", { thread, entries: [{ n: 1, kind: "message", authorKind: "person", author: "pat@example.com", text: "hello", at: now }], since: 0, lang: "en", now }],
    ["chats", "chats", { viewer, archived: false }],
    ["chats archived", "chats", { viewer, archived: true }],
    ["chats archived page", "chats", { viewer, archived: true, page: "" }],
    ["chats archived page mid", "chats", { viewer, archived: true, page: mid }],
    ["chatRows", "chatRows", { viewer, sessions: [key], threads: [thread], archived: false }],
    ["outflowChats", "outflowChats", { ws: { workspace: SCALE_WS, home: false }, since, limit: 1000 }],
    ["openJobs", "openJobs", { viewer }],
    ["usage", "usage", { from: now - DAY, to: now, tz: 0, viewer }],
    ["usageWorkload", "usageWorkload", { from: String(now - DAY), to: String(now), stepMs: String(15 * 60_000), asOf: String(now), viewer }],
    ["outflowUsage", "outflowUsage", { from: now - DAY, to: now, tz: 0, viewer }],
    ["internalCardEditPage", "internalCardEditPage", { thread, target: "1", before: null }],
    ["internalCardMessagePage", "internalCardMessagePage", { thread, target: "1", before: null }],
    ["internalProfileHours", "internalProfileHours", { quotaFromHour: 0, spendFromHour: 0, speedFromQuarter: 0 }],
    ["changed chats", "changed", { op: "chats", args: { viewer, archived: false }, id: "id", held: {} }],
    ["changed sharedChats", "changed", { op: "sharedChats", args: { viewer, sessions: null, threads: null }, id: "id", held: {} }],
    ["changed sessions", "changed", { op: "sessions", args: { connect: null, archived: false, viewer, lang: "en" }, id: "key", held: {} }],
    ["changed threads", "changed", { op: "threads", args: { viewer, session: null, lang: "en" }, id: "id", held: {} }],
    ["changed threads active", "changed", { op: "threads", args: { viewer, session: null, lang: "en", archived: false }, id: "id", held: {} }],
  ];
}

type Taken = { entries: { fp: string; text: string; calls: number; steps: number; stepsMax: number; fullscan: number; sorts: number; autoindex: number; misses: number }[]; other: { calls: number } };

/// What the readers' meters took, summed by fingerprint across them; the pages touched beside.
function summed(taken: unknown[], text: Map<string, string>, what: string): { sql: Record<string, Sums>; pages: number } {
  const sql: Record<string, Sums> = {};
  let pages = 0;
  for (const t of taken as Taken[]) {
    assert.equal(t.other.calls, 0, `${what}: a reader's meter spilled statements into other`);
    for (const e of t.entries) {
      text.set(e.fp, e.text);
      const w = (sql[e.fp] ??= [0, 0, 0, 0, 0, 0]);
      w[0] += e.calls;
      w[1] += e.steps;
      w[2] += e.fullscan;
      w[3] += e.sorts;
      w[4] += e.autoindex;
      w[5] = Math.max(w[5], e.stepsMax);
      pages += e.misses;
    }
  }
  return { sql, pages };
}

/// What a read gives out: how many items its first list says (`chats`, `rows`, `items`, ...), else its bytes.
function outOf(text: string): number {
  try {
    const v = JSON.parse(text);
    if (Array.isArray(v)) return v.length;
    for (const k of ["chats", "rows", "items", "entries", "sessions", "threads", "messages", "letters", "people"]) if (Array.isArray(v?.[k])) return v[k].length;
  } catch {}
  return Buffer.byteLength(text);
}

// The same entries read with a reference attached to a gap. Its whole ask is charged once by the original
// entries journey at this size. Only the parameters and request number may differ. Gate all SQL and pages anew.
async function around(readers: Readers, name: string, text: Map<string, string>, original: Ask, bytes: number, answer: string) {
  const page = JSON.parse(answer);
  assert.deepEqual(original.args.params, {});
  assert.equal(Object.hasOwn(page, "seq"), false);
  assert.equal(page.last, 10);
  assert.equal(page.entries.length, 10);
  const target = page.entries[4];
  assert.equal(target.n, 5);
  assert.ok(typeof target.ts === "string" && target.ts.length > 0);
  const runs: Record<string, Run & { pages: number }> = {};
  for (const [label, ts, seq] of [["entries around hit", target.ts, 5], ["entries around miss", "missing", null]] as const) {
    const params = [["from", "1"], ["to", "2"], ["aroundTs", ts]];
    const given: Ask[] = [];
    await readers.meterAll({ take: true, cold: true });
    readers.onGive = (ask) => void given.push(ask);
    const reply = await readers.read("entries", { thread: original.args.thread, params, viewer }, "en");
    readers.onGive = undefined;
    const what = `${name} ${label}`;
    const { sql, pages } = summed(await readers.meterAll({ take: true }), text, what);
    assert.ok(Object.keys(sql).length > 0, what);
    assert.deepEqual(JSON.parse(reply), { last: page.last, entries: seq === null ? [] : page.entries, seq }, what);
    assert.equal(given.length, 1, what);
    const ask = given[0]!;
    assert.deepEqual({ ...ask, catalog: undefined }, { ...original, catalog: undefined, id: ask.id, args: { ...original.args, params } }, what);
    const crossed = Buffer.byteLength(JSON.stringify({ ...ask, catalog: undefined }));
    const extra = Buffer.byteLength(JSON.stringify(params)) - Buffer.byteLength(JSON.stringify(original.args.params));
    const digits = String(ask.id).length - String(original.id).length;
    if (print) console.log(`${what} ${CROSSED}: entries ${bytes}, variant ${crossed}, delta ${crossed - bytes} (params ${extra}, id ${digits})`);
    assert.equal(crossed, bytes + extra + digits, what);
    runs[label] = { sql, out: outOf(reply), pages };
  }
  return runs;
}

// As for entries around a gap, charge the shared IPC context to the original
// usage journey. Account for every additional byte, SQL statement and page.
async function dailyUsage(readers: Readers, name: string, text: Map<string, string>, original: Ask, bytes: number) {
  const end = (Math.floor(T0 / DAY) + 1) * DAY;
  const runs: Record<string, Run & { pages: number }> = {};
  const index = { daily: "index", history: true, historyRange: { from: end - 365 * DAY, to: end }, from: end - 60 * DAY };
  const blocks = { daily: "blocks", parts: [60, 1].map((n) => new Date(end - n * DAY).toISOString().slice(0, 10) + ".0").join(","), from: 0 };
  for (const args of [index, blocks]) {
    const label = "usage " + args.daily;
    const given: Ask[] = [];
    await readers.meterAll({ take: true, cold: true });
    readers.onGive = (ask) => void given.push(ask);
    const reply = await readers.read("usage", { ...args, to: "9223372036854775807", tz: 0, viewer, remoteRuns: false }, "en");
    readers.onGive = undefined;
    const { sql, pages } = summed(await readers.meterAll({ take: true }), text, name + " " + label);
    assert.ok(Object.keys(sql).length > 0);
    if (print) console.log(name, label, "steps", Object.values(sql).reduce((n, v) => n + v[1], 0), "pages", pages);
    assert.equal(JSON.parse(reply).daily, 1);
    assert.equal(given.length, 1);
    const ask = given[0]!;
    assert.deepEqual({ ...ask, catalog: undefined }, { ...original, catalog: undefined, id: ask.id, args: ask.args });
    const crossed = Buffer.byteLength(JSON.stringify({ ...ask, catalog: undefined }));
    const extra = Buffer.byteLength(JSON.stringify(ask.args)) - Buffer.byteLength(JSON.stringify(original.args));
    assert.equal(crossed, bytes + extra + String(ask.id).length - String(original.id).length);
    sql[CROSSED] = [1, Buffer.byteLength(JSON.stringify(ask.args)), 0, 0, 0, 0];
    runs[label] = { sql, out: outOf(reply), pages };
  }
  return runs;
}

/// Each read at `size`: what it ran and touched, and gave out.
async function measured(name: string, size: ScaleSize, text: Map<string, string>): Promise<Record<string, Run & { pages: number }>> {
  const data = stationOf(name, size);
  const [thread, mid] = (() => {
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    try {
      // (the archive's items as its pages go, store.ts ARCHIVED_PAGE: the last of the page before the one halfway)
      const items = (db.prepare(ARCHIVED_ITEMS).get() as { n: number }).n;
      const before = db.prepare(`${ARCHIVED_ORDER} LIMIT 1 OFFSET ?`).get(Math.max(0, Math.floor(items / 2 / ARCHIVE_PAGE) * ARCHIVE_PAGE - 1)) as { at: number; id: string };
      return [Number((db.prepare("SELECT thread FROM thread_sessions WHERE session = ?").get(`k-${size.chats - 1}`) as { thread: number }).thread), `${before.at}:${before.id}`] as const;
    } finally {
      db.close();
    }
  })();
  const list = asks(size, thread, mid);
  // (what the reads need built, built: every read once, on readers let go after, the machine's time running)
  Object.assign(wall, kept);
  const first = new Readers(data, 1);
  try {
    for (const [, op, args] of list) await first.read(op, args, "en").catch(() => "");
  } finally {
    first.close();
  }
  holdWall();
  const readers = new Readers(data, 1);
  // (what Node keeps of the station that full asks carry (pool.ts give): its people's names and its sessions at
  // work, a tenth of its chats each, so they grow with it as a station's do)
  for (let i = 0; i < size.chats / 10; i++) readers.names.set(`p${i}@example.com`, `Person ${i}`);
  const working = new Map(Array.from({ length: size.chats / 10 }, (_, i) => [`k-${i}`, "claude"] as [string, string]));
  readers.processes = () => working;
  const out: Record<string, Run & { pages: number }> = {};
  try {
    // (the reader started and its first statements, of no read's, taken away)
    await readers.read("threadList", {}, "en");
    await readers.meterAll({ take: true });
    const entries: Ask[] = [], usage: Ask[] = [];
    let page = "";
    for (const [label, op, args] of list) {
      await readers.meterAll({ take: true, cold: true });
      let crossed = 0;
      readers.onGive = (ask) => {
        crossed += Buffer.byteLength(JSON.stringify({ ...ask, catalog: undefined }));
        if (label === "entries") entries.push(ask);
        if (label === "usage") usage.push(ask);
      };
      const answer = await readers.read(op, args, "en").catch((e: Error) => {
        throw new Error(`${name} ${label}: ${e.message}`);
      });
      readers.onGive = undefined;
      const { sql, pages } = summed(await readers.meterAll({ take: true }), text, `${name} ${label}`);
      // (what crossed to the reader for it, held as a statement's steps are: its bytes, the catalog a first ask carries
      // left out, pool.ts `give`)
      sql[CROSSED] = [1, crossed, 0, 0, 0, 0];
      text.set(CROSSED, "the bytes of the asks Node gave the reader for this read (pool.ts give: names, processes, client keys, the args)");
      out[label] = { sql, out: outOf(answer), pages };
      if (label === "entries") page = answer;
    }
    // (a journey of this test's alone, made to be an N+1: each listed session read again by its key to answer the
    // first, so its reads grow with the station while its answer stays one)
    await readers.meterAll({ take: true, cold: true });
    const listed = JSON.parse(await readers.read("sessions", { connect: null, archived: false, viewer, lang: "en" }, "en"));
    const keys = (Array.isArray(listed) ? listed : listed.sessions ?? []).map((x: { key: string }) => x.key);
    let first = "";
    // (every key read: `first ||= await read(...)` stopped at the first, leaving the list's own N+1s all it measured)
    for (const k of keys) {
      const one = await readers.read("session", { key: k, viewer }, "en");
      first ||= one;
    }
    out[INJECTED] = { ...summed(await readers.meterAll({ take: true }), text, `${name} injected`), out: Math.min(1, first.length) };
    assert.equal(usage.length, 1);
    Object.assign(out, await dailyUsage(readers, name, text, usage[0]!, out.usage.sql[CROSSED][1]));
    assert.equal(entries.length, 1);
    Object.assign(out, await around(readers, name, text, entries[0]!, out.entries.sql[CROSSED][1], page));
  } finally {
    readers.close();
    Object.assign(wall, kept);
  }
  return out;
}

/// How many items a page of the archive has (readops_chats viewerrows.pion ARCHIVE_PAGE), and its items in the order its
/// pages go (ARCHIVED_ITEMS_SQL).
const ARCHIVE_PAGE = 50;
const ARCHIVED_ORDER = `SELECT at, id FROM (SELECT key AS id, archived_at AS at FROM sessions WHERE archived_at IS NOT NULL AND (conv IS NULL OR conv = key)
  UNION ALL SELECT CAST(id AS TEXT) AS id, hidden_at AS at FROM threads WHERE hidden_at IS NOT NULL) ORDER BY at DESC, id DESC`;
const ARCHIVED_ITEMS = `SELECT COUNT(*) AS n FROM (${ARCHIVED_ORDER})`;

/// The journey this test makes an N+1 of, to see the gate fail it (never in the tables).
const INJECTED = "injected: a session read for each listed";

test("every route --serve answers a device is a read measured here, or said why not", () => {
  const measuredOps = new Set(asks(SIZES.one, 1).map(([, op]) => op));
  assert.deepEqual(Object.keys(SERVED).sort(), [...SERVED_ROUTES].sort(), "SERVED names each of served.ts's SERVED_ROUTES, and no other");
  const proto = readFileSync(new URL("../../pion/station/packages/reader_serve/src/proto.pion", import.meta.url), "utf8");
  for (const [route, ops] of Object.entries(SERVED)) {
    if (!Array.isArray(ops)) continue;
    for (const op of ops) {
      assert.ok(measuredOps.has(op) || NOT_MEASURED[op] !== undefined, `${route}: its read ${op} neither measured nor in NOT_MEASURED`);
      assert.ok(proto.includes(`"${op}"`), `${route}: reader_serve's route_read names no read ${op}`);
    }
  }
});

test("Pion reads that get empty context maps never use the full ask", () => {
  const source = readFileSync(new URL("../../pion/station/packages/reader_data/src/lib.pion", import.meta.url), "utf8");
  function check(code: string) {
    for (const name of ["answer_in_result", "answer_in"]) {
      // Top-level arms start at four spaces. Include each arm's nested matches up to the next arm.
      const method = code.split(`fn Reader::${name}(`)[1]?.split(/^}/m)[0];
      const body = method?.split(/^  match op \{/m)[1];
      assert.ok(body, `missing Reader::${name} match op`);
      const seen = new Set<string>();
      for (const [, op, arm] of body.matchAll(/^    "(\w+)" =>([\s\S]*?)(?=^    (?:"\w+"|_) =>|^  })/gm)) {
        if (!ARGS_ONLY.has(op)) continue;
        seen.add(op);
        assert.doesNotMatch(arm, /\bask\b/, `${name} ${op} needs the full ask`);
      }
      // The two lossless reads also have arms in the outer dispatch.
      for (const op of name === "answer_in" ? ARGS_ONLY : ["policyChecks", "internalProfileHours"]) {
        assert.ok(seen.has(op), `missing ${name} arm for ${op}`);
      }
    }
  }
  check(source);
  for (const call of ["profile_hours_json", "profile_hours"]) {
    const changed = source.replace(`${call}(db, args)`, `${call}(db, ask)`);
    assert.throws(() => check(changed), /internalProfileHours needs the full ask/);
  }
});

test("every read the reader answers is measured, or said why not", () => {
  const measuredOps = new Set(asks(SIZES.one, 1).map(([, op]) => op));
  assert.deepEqual(READ_OPS.filter((op) => !measuredOps.has(op) && NOT_MEASURED[op] === undefined), [], "reads neither measured nor in NOT_MEASURED");
  assert.deepEqual(Object.keys(NOT_MEASURED).filter((op) => measuredOps.has(op) || (!READ_OPS.includes(op) && op !== "checkpoint")), [], "NOT_MEASURED names a read measured, or none the reader answers");
});

// Scale the number of corrections on the same thread. Asking near the end must seek
// directly into each log even when nearly the entire revision range precedes the cursor.
test("revised entries and letters seek past earlier corrections", async () => {
  const measure = async (count: number) => {
    const data = mkdtempSync(join(tmpdir(), "scale-corrections-"));
    dirs.push(data);
    const store = Store.open(join(data, "stillfail.db"));
    try {
      store.db.exec(`
        INSERT INTO threads(id,surface,channel,thread_ts,created_at) VALUES(1,'chat','CHAT','1',1);
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${count})
          INSERT INTO entries(thread,n,kind,author_kind,author,text,at) SELECT 1,i,'message','person','pat@example.com','test',i FROM seq;
        INSERT INTO letters(thread,n,ts,author_kind,author,text,at,letter)
          SELECT thread,n,n,author_kind,author,text,at,'{}' FROM entries;
        UPDATE entries SET attachments='[]';
        UPDATE letters SET attachments='[]';
      `);
    } finally { store.close(); }
    const readers = new Readers(data, 1);
    const runs: Record<string, Run & { pages: number }> = {};
    try {
      for (const [op, through] of [["entries", count], ["letters", count * 2]] as const) {
        const args = { thread: 1, params: { revisedAfter: String(through - 8), limit: "8" }, viewer };
        await readers.read(op, args, "en");
        await readers.meterAll({ take: true, cold: true });
        const page = JSON.parse(await readers.read(op, args, "en"));
        const { sql, pages } = summed(await readers.meterAll({ take: true }), new Map(), op);
        assert.equal(page.revisedThrough, through);
        assert.equal(page[op].length, 8);
        runs[op] = { sql, pages, out: page[op].length };
      }
    } finally { readers.close(); }
    return runs;
  };
  const one = await measure(SIZES.one.chats);
  const big = await measure(BIG.chats);
  for (const op of ["entries", "letters"]) {
    assert.deepEqual(judge(op, "corrections", one[op]!, big[op]!), []);
    assert.equal(pagesOver(op, "corrections", one[op]!, big[op]!), null);
  }
});

test("what each read runs and touches follows what it answers, not how large the station is", async () => {
  const text = new Map<string, string>();
  const one = await measured("one", SIZES.one, text);
  const three = await measured(DAILY ? "ten" : "three", BIG, text);
  const violations = [];
  const answerGrows: string[] = [];
  // (the journey made to grow fails on its calls)
  assert.ok(judge(INJECTED, "station", one[INJECTED]!, three[INJECTED]!).some((v) => v.kind === "calls"), "an N+1 made to grow passed the gate");
  for (const [label, a] of Object.entries(one)) {
    const b = three[label];
    if (b === undefined || label === INJECTED) continue;
    violations.push(...judge(label, "station", a, b));
    const p = pagesOver(label, "station", a, b);
    if (p !== null) violations.push(p);
    const g = a.out > 0 ? b.out / a.out : 1;
    if (g > 1.1 && ANSWER_GROWS[label] === undefined) answerGrows.push(`${label}: its answer grows × ${g.toFixed(2)} with the station (${a.out} → ${b.out}): page it, or say why in ANSWER_GROWS`);
  }
  const [tables, others] = DAILY ? [{ KNOWN_TEN }, { KNOWN_RUN, GROWS_RUN, FULLSCAN }] : [{ KNOWN_RUN, GROWS_RUN, FULLSCAN }, { KNOWN_TEN }];
  const faults = held(violations, tables, WHY, new Set(Object.keys(one)), (fp) => text.get(fp), others);
  for (const [label, why] of Object.entries(ANSWER_GROWS)) {
    const a = one[label];
    const b = three[label];
    if (a === undefined || b === undefined) faults.push(`ANSWER_GROWS: ${label}: measured nowhere`);
    else if (!(a.out > 0 && b.out / a.out > 1.1)) faults.push(`ANSWER_GROWS: ${label}: its answer no longer grows: take it out (${why})`);
  }
  faults.push(...answerGrows);
  if (print) {
    for (const [label, a] of Object.entries(one)) console.log(`${label}: out ${a.out} → ${three[label]?.out}; pages ${a.pages} → ${three[label]?.pages}`);
    console.log(`${violations.map((v) => said(v, (fp) => text.get(fp))).join("\n")}\nThe tables as they would be:\n${JSON.stringify(wouldBe(violations), null, 1)}\nEND TABLES`);
  }
  assert.deepEqual(faults, []);
  // (what each table lists would fail it: each less its first entry, judged again on these counts)
  assert.ok(dropOneFails(violations, tables, WHY, new Set(Object.keys(one)), others), "a table less one entry passes: the gate would let it in");
});
