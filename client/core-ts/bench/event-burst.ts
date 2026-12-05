// A station's events stream bringing a burst (a stream opened again after the app was away, a station busy) while a
// chat is being opened: how long the chat waits for its first value, how long the burst holds the core, and what of it
// went where (spent.ts). One account, one station of THREADS chats held on the device (a file database, as a phone's),
// each with LETTERS letters and ENTRIES entries of a kilobyte or so; the core started anew on it (nothing of its logs
// in memory), its station's lists read, and then BURST events in one chunk: letters for as many chats (one new each),
// the station's overview whole a few times and patched, a few chats' new messages, its screens and workload.
//
//   node --import ./test/setup-env.mjs bench/event-burst.ts <dir>
//
// Also: `live.start`, the opening of an agent's history (`live`), timed alone on the same database.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Queue } from "effect";
import { Core } from "../src/core.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { HostWire } from "../src/station/wire.ts";
import { spent, spentClock, spentSince } from "../src/spent.ts";
import { work, workSince } from "../src/work.ts";
import type { Topic } from "../src/protocol.ts";
import { chatsOf, stationHost, threadView } from "../test/station-fixture.ts";

const dir = process.argv[2] ?? "/tmp/event-burst";
const THREADS = Number(process.env.THREADS ?? 300);
const LETTERS = Number(process.env.LETTERS ?? 200);
const ENTRIES = Number(process.env.ENTRIES ?? 200);
const BURST = Number(process.env.BURST ?? 200);
/// How many items each of the first LIVE agents' transcripts holds (an agent at work for days).
const LIVE = 10;
const TRANSCRIPT = Number(process.env.TRANSCRIPT ?? 3000);
const ST = "ws/st";
// deno-lint-ignore no-explicit-any
type J = any;

const filler = (i: number) => `第 ${i} 段：${"这一段说明改了哪些文件、为什么这么改，以及测试怎么跑。".repeat(18)}`;
const letter = (thread: number, n: number): J => ({
  thread, n, kind: "message", ts: `${thread}.L${n}`, authorKind: "agent", author: `k${thread}`, authorName: null,
  text: `写给 [备份](https://still.fail/o/ws/st/c-${n % 7})：\n\n${filler(n)}`, at: n * 1000, letter: { way: n % 2 ? "in" : "out", title: "备份", link: `https://still.fail/o/ws/st/c-${n % 7}` },
});
const said = (thread: number, n: number): J => ({
  thread, n, kind: "message", ts: `${thread}.${n}`, authorKind: n % 2 ? "person" : "agent", author: n % 2 ? "a@x.com" : `k${thread}`, authorName: null,
  text: n % 2 ? `第 ${n} 条` : filler(n), at: n * 1000,
});
const profile = (i: number): J => ({
  id: `p${i}`, name: `Profile ${i}`, runtime: "claude", login: null, models: Array.from({ length: 40 }, (_, m) => ({ id: `model-${i}-${m}`, name: `Model ${m}`, context: 200_000, note: "x".repeat(200) })),
  checks: Array.from({ length: 10 }, (_, c) => ({ at: c, ok: true, detail: "y".repeat(120) })),
});
const overviewOf = (gen: number): J => ({
  viewer: { via: "local" }, connects: [], profiles: Array.from({ length: 8 }, (_, i) => profile(i)), processes: [], counts: { sessions: THREADS, running: gen % 3, warm: 0 },
  mesh: null, slackUsers: [], slackTeams: [], slackApps: [], disk: null, logins: [],
});

function answers(): Record<string, unknown> {
  const rows = Array.from({ length: THREADS }, (_, i) => ({ thread: i + 1, session: `k${i + 1}`, title: `对话 ${i + 1}`, lastActiveAt: 1_000 + i, last: { seq: ENTRIES } }));
  const a = chatsOf(rows);
  a["GET /sessions"] = (a["GET /sessions"] as J[]).map((x, i) => (i < LIVE ? { ...x, transcriptLength: TRANSCRIPT } : x));
  a["GET /threads"] = (a["GET /threads"] as J[]).map((t) => ({ ...t, ...threadView(t.id, ENTRIES), title: t.title, sessions: t.sessions, letters: LETTERS, lettersLast: LETTERS }));
  a["GET /overview"] = overviewOf(0);
  a["GET /jobs"] = [];
  a["GET /chats?archived=1"] = [];
  for (let i = 1; i <= THREADS; i++) {
    a[`GET /sessions/k${i}`] = { session: (a["GET /sessions"] as J[])[i - 1], threads: [], turns: [], jobs: [] };
    a[`GET /sessions/k${i}/timeline?before=1000000000000000&limit=200&brief=1`] = { start: 0, entries: [] };
  }
  return a;
}

/// The database as a phone holds it after weeks: every chat's entries and letters.
function seed(file: string): number {
  const db = opened(file).db;
  db.exec("BEGIN");
  const e = db.prepare("INSERT OR REPLACE INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)");
  const l = db.prepare("INSERT OR REPLACE INTO letter (station, thread, n, json) VALUES (?, ?, ?, ?)");
  let bytes = 0;
  for (let t = 1; t <= THREADS; t++) {
    for (let n = 1; n <= ENTRIES; n++) {
      const j = JSON.stringify(said(t, n));
      bytes += j.length;
      e.run(ST, t, n, j);
    }
    for (let n = 1; n <= LETTERS; n++) {
      const j = JSON.stringify(letter(t, n));
      bytes += j.length;
      l.run(ST, t, n, j);
    }
  }
  const tr = db.prepare("INSERT OR REPLACE INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)");
  for (let k = 1; k <= LIVE; k++) {
    for (let i = 0; i < TRANSCRIPT; i++) {
      const j = JSON.stringify({ at: "2026-12-01T00:00:00Z", kind: i % 3 ? "assistant" : "tool", text: filler(i) });
      bytes += j.length;
      tr.run(ST, `k${k}`, i, j);
    }
  }
  db.exec("COMMIT");
  return bytes;
}

function burst(): string {
  const out: string[] = [];
  const ev = (name: string, data: unknown) => out.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  let lettersTold = 0;
  for (let i = 0; i < BURST; i++) {
    const k = i % 20;
    if (k === 0) ev("overview", overviewOf(i));
    else if (k <= 2) ev("overview-patch", { set: { counts: { sessions: THREADS, running: i % 3, warm: 0 } }, del: [] });
    else if (k === 3) ev("thread", { id: 1 + ((i * 7) % THREADS), entries: [said(1 + ((i * 7) % THREADS), ENTRIES + 1)] });
    else if (k === 4) ev("workload", { at: i });
    else {
      // (each chat's next letter, the chats in turn: those of the burst's start few, as a busy station's are)
      const t = 1 + (lettersTold % THREADS);
      ev("letters", { id: t, letters: [letter(t, LETTERS + 1 + Math.floor(lettersTold / THREADS))] });
      lettersTold++;
    }
  }
  return out.join("");
}

/// One connection to the file for the whole run (a test's kept database is not closed with its core), as the app's.
let shared: NodeSql | null = null;
function opened(file: string): NodeSql {
  if (shared) return shared;
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  return (shared = new NodeSql(db, true));
}

async function started(file: string, early?: (core: Core) => void) {
  const s = stationHost(answers());
  s.host.openDbHook = () => opened(file);
  const core = await Core.create(s.host, { clock: s.host.time.clock, wire: () => new HostWire(s.host) });
  early?.(core);
  await s.host.time.pass(500);
  for (let i = 0; i < 40; i++) await s.host.settle();
  return { ...s, core };
}

async function main(): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "core.db");
  // The schema made by a core, then the logs written as weeks of use would.
  const first = await started(file);
  first.core.close();
  const bytes = seed(file);
  const sizeMb = Math.round((opened(file).db.prepare("SELECT page_count * page_size AS b FROM pragma_page_count, pragma_page_size").get() as { b: number }).b / 1e5) / 10;

  // The app started anew on it with an agent's history shown at once (the page it was left on): `live.start` as the
  // core reads its station's lists.
  if (process.env.EARLY) {
    spentClock(() => performance.now());
    const from = { ...spent };
    const w0 = { ...work };
    const t = performance.now();
    const e = await started(file, (core) => {
      spentClock(() => performance.now());
      const ui = core.connect();
      for (let i = 0; i < LIVE; i++) core.receive(ui, { kind: "subscribe", id: 100 + i, subscribe: { topic: "live", station: ST, key: `k${i + 1}` } });
    });
    const parts = spentSince(from).filter(([, ms]) => ms >= 1).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([p, ms]) => `${p}=${Math.round(ms)}`);
    console.log(JSON.stringify({ early: LIVE, ms: Math.round(performance.now() - t), logNumbers: workSince(w0).logNumbers, logSpans: workSince(w0).logSpans, parts }));
    e.core.close();
  }
  // The app started anew on it: the core reads its station's lists, then the burst comes as a chat opens.
  const s = await started(file);
  const ui = s.core.connect();
  spentClock(() => performance.now());
  const stream = s.streams[s.streams.length - 1]!;
  const chunk = new TextEncoder().encode(burst());
  const chat: Topic = { topic: "chat", station: ST, thread: THREADS, session: null };
  let shownAt = 0;
  const emit = s.host.emit.bind(s.host);
  s.host.emit = (client, message) => {
    if (!shownAt && (message as { id?: number }).id === 1 && ("ok" in (message as object) || "value" in (message as object))) shownAt = performance.now();
    emit(client, message);
  };
  const prof = process.env.PROF ? new Session() : null;
  if (prof) {
    prof.connect();
    await prof.post("Profiler.enable");
    await prof.post("Profiler.setSamplingInterval", { interval: 100 });
    await prof.post("Profiler.start");
  }
  const spentFrom = { ...spent };
  const workFrom = { ...work };
  const t0 = performance.now();
  Queue.offerUnsafe(stream.queue, chunk);
  s.core.receive(ui, { kind: "subscribe", id: 1, subscribe: chat });
  for (let i = 0; i < 20; i++) await s.host.settle();
  const settled = performance.now() - t0;
  if (prof) writeFileSync(process.env.PROF!, JSON.stringify((await prof.post("Profiler.stop")).profile));
  const parts = spentSince(spentFrom).filter(([, ms]) => ms >= 1).sort((a, b) => b[1] - a[1]).map(([p, ms]) => `${p}=${Math.round(ms)}`);
  const w = workSince(workFrom);
  console.log(JSON.stringify({
    threads: THREADS, letters: LETTERS, entries: ENTRIES, logMb: Math.round(bytes / 1e5) / 10, dbMb: sizeMb, burst: BURST, chunkKb: Math.round(chunk.length / 1024),
    chatOpenMs: shownAt ? Math.round(shownAt - t0) : null, burstSettledMs: Math.round(settled), logNumbers: w.logNumbers, logSpans: w.logSpans, parts,
  }));

  // An agent's history opened (`live`): `live.start`, timed alone.
  const liveFrom = { ...spent };
  const liveWork = { ...work };
  const prof2 = process.env.PROF ? new Session() : null;
  if (prof2) {
    prof2.connect();
    await prof2.post("Profiler.enable");
    await prof2.post("Profiler.setSamplingInterval", { interval: 100 });
    await prof2.post("Profiler.start");
  }
  const l0 = performance.now();
  for (let i = 0; i < 10; i++) {
    s.core.receive(ui, { kind: "subscribe", id: 100 + i, subscribe: { topic: "live", station: ST, key: `k${i + 1}` } });
    await s.host.settle();
  }
  const live = spentSince(liveFrom).filter(([, ms]) => ms >= 1).sort((a, b) => b[1] - a[1]).map(([p, ms]) => `${p}=${Math.round(ms)}`);
  const liveMs = performance.now() - l0;
  if (prof2) writeFileSync(process.env.PROF! + ".live", JSON.stringify((await prof2.post("Profiler.stop")).profile));
  const lw = workSince(liveWork);
  console.log(JSON.stringify({ liveOpened: LIVE, transcript: TRANSCRIPT, liveMs: Math.round(liveMs), logNumbers: lw.logNumbers, logSpans: lw.logSpans, logRows: lw.logRows, live }));
  s.core.close();
  process.exit(0);
}

await main();
