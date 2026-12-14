// What 本机缓存's 全部清除 writes to the disk, on the core's own `Data` over a database file opened with the web's pragmas
// (web/src/core/wasm-sql.ts `configureWasmDb`): bytes written (`/proc/self/io` `wchar`, Linux alone), time taken and the
// file's size after, from the moment it is asked until the room is given back (`Data.roomGivenBack`). Not run in CI.
//
//   node bench/cache-clear-all.ts seed <db> [mb] [shape]
//                                                  a database of chats kept, at least `mb` MB (1100 by default). `shape`
//                                                  `whole` (the default): each chat written whole in turn, its rows side by
//                                                  side; `rounds`: 300 chats written a few items each a round, 30 rounds,
//                                                  as a device keeps them over weeks (entries of mixed kinds, two sessions'
//                                                  transcripts, trees keyed by a hash of what they hold, each of the chat or
//                                                  one of its sessions), `mb` then ignored
//   node bench/cache-clear-all.ts each <db>        every chat let go of one at a time (`cache.clear`, `forgetChat`), then
//                                                  the free pages cut off (`room.trim`) and what else gives the room back
//   node bench/cache-clear-all.ts each-commit <db> the same, each chat's committed before the next is let go of (as the
//                                                  Pion core's `forget_chat_kept`, a transaction a chat)
//   node bench/cache-clear-all.ts all <db>         every chat let go of at once (`cache.clearAll`, `clearAllKept`), the
//                                                  room given back after (`room.vacuum` again, `room.trim`)
//
// `each` also runs on a checkout from before `cache.clearAll` (it asks only what was there), so one seeded database,
// copied, measures both; `seed` writes through `Data` too (`putThread`, `putItems`, `keepFile`, `mdStore`).
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Clock, Effect } from "effect";
import { Data } from "../src/data.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost, type HostTime } from "../src/testing.ts";

const WEB_PRAGMAS = "PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16384; PRAGMA journal_size_limit = 4194304; PRAGMA temp_store = MEMORY;";
const STATIONS = ["w/a", "w/b", "w/c"];

/// The wall clock: the executor's steps and backoffs as a device's.
class WallTime implements HostTime {
  readonly clock: Clock.Clock = Effect.runSync(Clock.clockWith((c) => Effect.succeed(c)));
  readonly sleeps: number[] = [];
  now(): number {
    return Date.now();
  }
  async pass(ms: number): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
  }
  async passUntil(ms: number, done: () => boolean): Promise<boolean> {
    const end = Date.now() + ms;
    while (!done() && Date.now() < end) await this.pass(10);
    return done();
  }
}

const written = (): number => Number(/wchar:\s*(\d+)/.exec(readFileSync("/proc/self/io", "utf8"))![1]);
const run = <A, E>(e: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(e as Effect.Effect<A, never>);
const MB = 1024 * 1024;
const mb = (n: number) => `${(n / MB).toFixed(1)} MB`;

async function opened(path: string) {
  const host = new FakeHost(new WallTime());
  let handle: DatabaseSync | undefined;
  host.openDbHook = () => {
    const db = new DatabaseSync(path, { timeout: 5000 });
    db.exec(WEB_PRAGMAS);
    handle = db;
    return new NodeSql(db);
  };
  const runner = new Runner();
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  // (the page cache as the clearing runs: what the web's pragma sets, unless the open changed it)
  const pragma = (name: string) => Object.values(handle!.prepare(`PRAGMA ${name}`).get() as object)[0];
  return { data, runner, pragmas: () => ({ cache_size: pragma("cache_size"), journal_mode: pragma("journal_mode"), secure_delete: pragma("secure_delete"), auto_vacuum: pragma("auto_vacuum"), page_size: pragma("page_size") }) };
}

/// Text that does not repeat (a page of SQLite holds what it is given, as a station's replies are).
const text = (chars: number) => randomBytes(Math.ceil((chars * 3) / 4)).toString("base64").slice(0, chars);

/// A seeded draw (mulberry32), so `rounds` writes the same database each time.
function draws(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

/// 300 chats, 30 rounds of a few items each (as the attached measure.py's shape): every chat's rows spread over the
/// whole file, its trees keyed by a hash so they lie among every other chat's.
async function seedRounds(path: string): Promise<void> {
  const { data, runner } = await opened(path);
  const r = draws(7);
  const CH = 300;
  const chats = Array.from({ length: CH }, (_, c) => ({ station: STATIONS[c % STATIONS.length]!, th: c + 1, sessions: [`ses${c + 1}_0`, `ses${c + 1}_1`] }));
  for (const c of chats) data.putThread(c.station, { id: c.th, title: `chat ${c.th}`, sessions: c.sessions.map((session) => ({ session })) });
  const KINDS = ["message", "message", "message", "message", "message", "message", "edit", "notice", "tool", "tool"];
  for (let round = 0; round < 30; round++) {
    for (const c of chats) {
      const items: [number, unknown][] = [];
      for (let k = 0; k < 5; k++) {
        const n = round * 5 + k + 1;
        const kind = r.pick(KINDS);
        const e: Record<string, unknown> = { kind, at: 1790000000000 + n, author: `u${n % 3}`, authorKind: r.pick(["person", "agent", "agent"]), fromBot: false, text: text(r.int(100, 2400)) };
        if (kind === "edit") e.target = Math.max(1, n - 1);
        items.push([n, e]);
      }
      data.putItems("entry", c.station, String(c.th), items);
      for (const session of c.sessions) {
        const t: [number, unknown][] = [];
        for (let k = 0; k < 7; k++) t.push([round * 7 + k, { type: "tool", out: text(r.int(300, 6000)) }]);
        data.putItems("transcript", c.station, session, t);
      }
      for (let k = 0; k < 3; k++) {
        const of = r.pick([`t:${c.th}`, `s:${c.sessions[0]}`, `s:${c.sessions[1]}`]);
        const key = createHash("sha256").update(`${c.station}${c.th}${round}${k}`).digest("hex").slice(0, 32);
        data.mdStore(c.station, of)!.put(key, JSON.stringify([["p", text(r.int(1500, 9000))]]));
      }
    }
    data.flushMd();
    await run(data.written);
  }
  await run(data.logsCounted());
  await run(data.maintained);
  runner.shutdown();
  console.log(JSON.stringify({ seeded: path, shape: "rounds", chats: CH, bytes: statSync(path).size }));
}

async function seed(path: string, least: number): Promise<void> {
  const { data, runner } = await opened(path);
  let th = 0;
  while (statSync(path).size < least * MB) {
    for (let i = 0; i < 20; i++) {
      th++;
      const station = STATIONS[th % STATIONS.length]!;
      const sessions = [`k${th}a`, `k${th}b`];
      data.putThread(station, { id: th, title: `chat ${th}`, sessions: sessions.map((session) => ({ session })) });
      for (let part = 0; part < 6; part++) {
        const items: [number, unknown][] = [];
        for (let n = 1; n <= 100; n++) items.push([part * 100 + n, { kind: "message", authorKind: n % 2 ? "agent" : "person", text: text(4000) }]);
        data.putItems("entry", station, String(th), items);
      }
      data.putItems("letter", station, String(th), [[1, { kind: "letter", text: text(200) }]]);
      for (const session of sessions) {
        const items: [number, unknown][] = [];
        for (let n = 0; n < 150; n++) items.push([n, { kind: "text", text: text(1000) }]);
        data.putItems("transcript", station, session, items);
        data.keepFile(station, session, "shot.png", "thumb", "image/png", text(8000));
      }
      const store = data.mdStore(station, `t:${th}`)!;
      for (let n = 0; n < 40; n++) store.put(`${station}-${th}-${n}`, JSON.stringify([["p", text(2000)]]));
      data.flushMd();
    }
    await run(data.written);
  }
  await run(data.logsCounted());
  await run(data.maintained);
  runner.shutdown();
  console.log(JSON.stringify({ seeded: path, chats: th, bytes: statSync(path).size }));
}

/// Every chat `forgetChat` is called for, as the app's page lists them (each of a session, of entries, of letters).
function chatsOf(path: string): [string, number][] {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare("SELECT station, thread FROM thread_member UNION SELECT station, thread FROM entry UNION SELECT station, thread FROM letter").all() as { station: string; thread: number }[];
  db.close();
  return rows.map((r) => [r.station, Number(r.thread)]);
}

async function clear(path: string, mode: "each" | "each-commit" | "all"): Promise<void> {
  const chats = mode === "all" ? [] : chatsOf(path);
  const { data, runner, pragmas } = await opened(path);
  // (what an open leaves to after its first views done first: only what the clearing asks is measured)
  await run(data.maintained);
  const asRun = pragmas();
  const before = { bytes: statSync(path).size, wchar: written(), at: performance.now() };
  if (mode !== "all") {
    for (const [station, thread] of chats) {
      data.forgetChat(station, thread);
      if (mode === "each-commit") data.of(station)!.commitNow();
    }
    await run(data.written);
    // (before `cache.clearAll` nothing registered it after a chat let go of: the open's own `room.trim`, asked again)
    const db = data.of(STATIONS[0]!)!;
    data.maintain(db, db.trimTask(1));
  } else {
    // deno-lint-ignore no-explicit-any
    const done = (data as any).clearAllKept() as { failed: unknown; any: boolean };
    if (done.failed !== null) throw done.failed;
    await run(data.written);
  }
  const cleared = { wchar: written(), at: performance.now() };
  await run(data.roomGivenBack);
  await run(data.maintained);
  const after = { wchar: written(), at: performance.now() };
  runner.shutdown();
  console.log(
    JSON.stringify({
      mode,
      chats: chats.length || undefined,
      pragmas: asRun,
      fileBefore: mb(before.bytes),
      fileAfter: mb(statSync(path).size),
      clearWrote: mb(cleared.wchar - before.wchar),
      roomWrote: mb(after.wchar - cleared.wchar),
      totalWrote: mb(after.wchar - before.wchar),
      totalOfFile: `${(((after.wchar - before.wchar) / before.bytes) * 100).toFixed(1)}%`,
      clearMs: Math.round(cleared.at - before.at),
      totalMs: Math.round(after.at - before.at),
    }),
  );
}

const [what, path, size] = process.argv.slice(2);
if (path === undefined) throw new Error("usage: node bench/cache-clear-all.ts seed|each|each-commit|all <db> [mb] [whole|rounds]");
const shape = process.argv[5] ?? "whole";
if (what === "seed") await (shape === "rounds" ? seedRounds(path) : seed(path, Number(size ?? 1100)));
else if (what === "each" || what === "each-commit" || what === "all") await clear(path, what);
else throw new Error(`unknown: ${what}`);
process.exit(0);
