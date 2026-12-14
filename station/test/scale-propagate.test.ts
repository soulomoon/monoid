// What one small change sets going on a station, everything it sets going counted until the station is at rest, held
// to what the change wrote and told as the station grows (scripts/scale-gate.ts): a message said in a chat of a station
// of a size and of three times it (scale-fixture.ts `SIZES`), with what reads the station when a chat moves: its Comma
// statistics (comma/stats.ts `CommaStats`, as comma/module.ts builds it of the reader's reads) and two other stations
// of the workspace reading this one's for their own Comma connects (comma/peer.ts `workspaceRead`'s `there`). Every
// statement the readers ran for them, by fingerprint (stillfail-pion `meter`, `Readers.meterAll`), in sum: a change of
// the same size runs as much on a station three times as large, or the gate says which statement grew.
//
// The station's time is the test's (`wall` held, its timers fired here in order, each settled before the next), run on
// from the change until no reader or statistic has anything under way and the next timer is the hourly fallback's
// (stats.ts `EVERY_MS`), which reads its window whole by design and is not this change's.
//
// The store's statements on Node's thread are `node:sqlite`'s, which counts no steps: they are held by their count
// alone (`MAIN_THREAD`, scale-gate-proposal P3). The statistics' own database (comma-stats) is not counted, nor what
// a builder process runs (`NOT_MEASURED`: every `--builder` station/src starts, with why).
//
//   STILLFAIL_PION_READER=<stillfail-pion> node --test test/scale-propagate.test.ts
//   SCALE_PROPAGATE_PRINT=1 ... (every violation, and the tables as they would be)

import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { after, test } from "node:test";
import { type Run, type Sums, dropOneFails, held, judge, said, wouldBe } from "../../scripts/scale-gate.ts";
import { CommaStats } from "../src/comma/stats.ts";
import { workspaceRead } from "../src/comma/peer.ts";
import { wall } from "../src/ops/fibers.ts";
import { Readers } from "../src/read/pool.ts";
import { newMessage } from "../src/store/rows.ts";
import { Store } from "../src/store/store.ts";
import { takeQueries } from "../src/store/timed.ts";
import { fixtureOf } from "./scale-fixture-file.ts";
import { DAYS, SCALE_WS, SIZES, T0, ScaleClock, type ScaleSize } from "./scale-fixture.ts";
import { FULLSCAN, GROWS_RUN, KNOWN_RUN, KNOWN_TEN, WHY } from "./scale-propagate-known.ts";

/// The larger size measured: three times the station, or ten in the daily run (`SCALE_BIG=ten`: held to `KNOWN_TEN`
/// alone, every entry to its number and taken out once nothing fails it, the tables kept at three only to their whys).
const DAILY = process.env.SCALE_BIG === "ten";
const BIG = DAILY ? SIZES.ten : SIZES.three;
const print = process.env.SCALE_PROPAGATE_PRINT === "1";
/// The workspace's other stations reading this one's statistics.
const PEERS = 2;
/// Past this, a timer is not the change's: the hourly fallback (stats.ts `EVERY_MS`) is the first such.
const HORIZON_MS = 30 * 60_000;
/// What stands for the store's statements on Node's thread among the readers' fingerprints: their count alone.
const MAIN_THREAD = "node-main-thread";
/// What stands for the rows those statements gave back and changed (and the statistics' own database's, on the same
/// thread): node:sqlite's statements counted where they run (as many-threads-bounded.test.ts counts them).
const MAIN_ROWS = "node-main-thread-rows";
const rowsCounted = { on: false, rows: 0 };

{
  const proto = StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["all", "get", "iterate", "run"]) {
    const original = proto[name]!;
    proto[name] = function (this: unknown, ...args: unknown[]) {
      const out = original.apply(this, args);
      if (!rowsCounted.on) return out;
      if (name === "iterate") {
        // (each row as it is taken from the iterator, counted while the counting is on)
        const it = out as IterableIterator<unknown>;
        const next = it.next.bind(it);
        it.next = (...a: [] | [unknown]) => {
          const step = next(...a);
          if (!step.done && rowsCounted.on) rowsCounted.rows += 1;
          return step;
        };
        return it;
      }
      rowsCounted.rows += name === "all" ? (out as unknown[]).length : name === "get" ? (out !== undefined ? 1 : 0) : Number((out as { changes?: number | bigint }).changes ?? 0);
      return out;
    };
  }
}

/// What a change sets going that this journey does not count, with why: each builder process (`--builder <name>`, as
/// station/src starts it). Its line protocol has no ask beside its steps (station/src/read/mb-reader.ts takes each line
/// a builder writes as a step's result), so its statements are counted once the builders' own meter is there.
const BUILDER_UNMEASURED = "its statements are not counted: a builder's line protocol carries no meter ask beside its steps, until the builders' write batches are metered for their own budgets (the step after this gate)";
const NOT_MEASURED: Record<string, string> = Object.fromEntries(
  [
    "archive-last",
    "archive-marks",
    "card-posts",
    "cc-index",
    "closed-cards",
    "footprint",
    "legacy-edits",
    "legacy-said",
    "live-locator",
    "memory",
    "outflow-chats",
    "packed",
    "page-letters",
    "people-since",
    "post-blocks",
    "recent-chat",
    "replica-attachment",
    "replica-carry",
    "replica-chat",
    "replica-export",
    "replica-restore",
    "said",
    "search",
    "search-scope",
    "session-backfill",
    "session-bindings",
    "session-counts",
    "session-list",
    "session-up-jobs",
    "signin-save",
    "turn-counts",
    "usage-cache",
    "usage-check",
    "usage-counter",
    "usage-retire",
    "vault-uses",
    "widget-sources",
    "workspace-up-jobs",
  ].map((b) => [b, BUILDER_UNMEASURED]),
);

const dirs: string[] = [];
const kept = { now: wall.now, after: wall.after, every: wall.every };
after(() => {
  Object.assign(wall, kept);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/// The station's time, the test's: `wall` held at `now`, its timers kept and fired in their order as it is moved on.
class HeldTime {
  now = T0;
  #due: { at: number; seq: number; f: () => void }[] = [];
  #seq = 0;
  hold(): void {
    wall.now = () => this.now;
    wall.after = (ms, f) => {
      const t = { at: this.now + Math.max(0, ms), seq: this.#seq++, f };
      this.#due.push(t);
      return () => void (this.#due = this.#due.filter((x) => x !== t));
    };
    wall.every = () => () => {};
  }
  /// The next timer within `horizon` of now fired, the clock moved to it; false when none is.
  fireNext(horizon: number): boolean {
    this.#due.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const t = this.#due[0];
    if (t === undefined || t.at > this.now + horizon) return false;
    this.#due.shift();
    this.now = Math.max(this.now, t.at);
    t.f();
    return true;
  }
}

/// Turns of the loop until `quiet` turns in a row had nothing under way of what this test watches.
async function settle(busy: () => boolean, quiet = 50): Promise<void> {
  for (let still = 0; still < quiet; ) {
    await new Promise((r) => setImmediate(r));
    still = busy() || process.getActiveResourcesInfo().some((r) => r === "FSReqPromise" || r === "FSReqCallback" || r === "CloseReq") ? 0 : still + 1;
  }
}

type Taken = { entries: { fp: string; text: string; calls: number; steps: number; stepsMax: number; fullscan: number; sorts: number; autoindex: number }[]; other: { calls: number } };
function summed(taken: unknown[], text: Map<string, string>): Record<string, Sums> {
  const sql: Record<string, Sums> = {};
  for (const t of taken as Taken[]) {
    assert.equal(t.other.calls, 0, "a reader's meter spilled statements into other");
    for (const e of t.entries) {
      text.set(e.fp, e.text);
      const w = (sql[e.fp] ??= [0, 0, 0, 0, 0, 0]);
      w[0] += e.calls;
      w[1] += e.steps;
      w[2] += e.fullscan;
      w[3] += e.sorts;
      w[4] += e.autoindex;
      w[5] = Math.max(w[5], e.stepsMax);
    }
  }
  return sql;
}

/// A message said in the station's newest chat at `size`, run to rest: what the readers ran for it, and what it wrote.
async function measured(name: string, size: ScaleSize, text: Map<string, string>): Promise<Run> {
  const data = mkdtempSync(join(tmpdir(), `scale-propagate-${name}-`));
  dirs.push(data);
  mkdirSync(join(data, "archive"), { recursive: true });
  copyFileSync(fixtureOf(name, size), join(data, "stillfail.db"));
  const key = `k-${size.chats - 1}`;
  const thread = (() => {
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    try {
      return Number((db.prepare("SELECT thread FROM thread_sessions WHERE session = ?").get(key) as { thread: number }).thread);
    } finally {
      db.close();
    }
  })();
  const ws = { workspace: SCALE_WS, home: false };
  // (what the reads need built, built first on readers of their own, the machine's time running)
  Object.assign(wall, kept);
  const first = new Readers(data, 1);
  try {
    await first.read("outflowChats", { ws, since: T0 - (DAYS + 1) * 86_400_000, limit: 1000 }, "en").catch(() => "");
    await first.read("outflowUsage", { ws, from: T0 - (DAYS + 1) * 86_400_000, to: T0, tz: 0 }, "en").catch(() => "");
  } finally {
    first.close();
  }
  const time = new HeldTime();
  time.hold();
  const clock = new ScaleClock(T0);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"), clock);
  const readers = new Readers(data, 1);
  const statsDir = join(data, "stats");
  mkdirSync(statsDir, { recursive: true });
  let reading = 0;
  const counted = <A>(p: Promise<A>) => {
    reading++;
    return p.finally(() => void reading--);
  };
  const here = (op: string, args: unknown) => counted(readers.read(op, args, "en", { background: true }));
  const changes = (changed: (fast?: boolean) => void) =>
    store.subscribe((change) => {
      if (change.type === "usage") changed(false);
      else if (change.type === "session" || change.type === "thread" || change.type === "read") changed(true);
    });
  const retry = { after: (ms: number, f: () => void) => wall.after(ms, f) };
  // (this station's statistics, of its own reads; and each other station's, reading this one's as `there`, its own empty)
  const own = new CommaStats(join(statsDir, "own.db"), workspaceRead({ of: () => ws, here, others: async () => [], there: async () => "" }), changes, undefined, undefined, retry);
  const peers = Array.from({ length: PEERS }, (_, i) =>
    new CommaStats(join(statsDir, `peer-${i}.db`), workspaceRead({
      of: () => ({ workspace: SCALE_WS, home: true }),
      here: async (op) => (op === "outflowUsage" ? '{"rows":[]}' : '{"chats":[]}'),
      others: async () => ["this"],
      there: (_station, op, args) => here(op, { ...(args as object), ws }),
    }), changes, undefined, undefined, retry));
  const all = [own, ...peers];
  const rest = async () => {
    for (let i = 0; i < 1000; i++) {
      await settle(() => reading > 0);
      await Promise.all(all.map((s) => s.settled()));
      await settle(() => reading > 0);
      if (!time.fireNext(HORIZON_MS - (time.now - T0))) return;
    }
    throw new Error(`${name}: the station did not come to rest`);
  };
  try {
    for (const s of all) s.start();
    await rest();
    // (what starting them read, taken away: the change's own from here)
    await readers.meterAll({ take: true, cold: true });
    takeQueries();
    rowsCounted.rows = 0;
    rowsCounted.on = true;
    const said = "好的，我先跑一遍测试再合。";
    clock.ms = time.now + 1000;
    time.now = clock.ms;
    store.insertMessage(newMessage(thread, `${clock.ms / 1000}.000100`, "person", "pat@example.com", said));
    await rest();
    const sql = summed(await readers.meterAll({ take: true }), text);
    // (the store's statements on Node's thread, counted alone: node:sqlite counts no steps, scale-gate-proposal P3)
    sql[MAIN_THREAD] = [takeQueries().calls, 0, 0, 0, 0, 0];
    rowsCounted.on = false;
    sql[MAIN_ROWS] = [1, rowsCounted.rows, 0, 0, 0, rowsCounted.rows];
    text.set(MAIN_ROWS, "the rows node:sqlite's statements on Node's thread gave back and changed (the store's and the statistics'), counted");
    text.set(MAIN_THREAD, "the store's statements on Node's main thread, counted (store/timed.ts takeQueries): their steps are not counted");
    return { sql, out: Buffer.byteLength(said) };
  } finally {
    for (const s of all) s.close();
    readers.close();
    store.close();
    Object.assign(wall, kept);
  }
}

test("what a message sets going on a station, run to rest, follows what it wrote, not how large the station is", async () => {
  const text = new Map<string, string>();
  const one = await measured("one", SIZES.one, text);
  const three = await measured(DAILY ? "ten" : "three", BIG, text);
  const journey = "a message, propagated";
  const violations = judge(journey, "station", one, three);
  const [tables, others] = DAILY ? [{ KNOWN_TEN }, { KNOWN_RUN, GROWS_RUN, FULLSCAN }] : [{ KNOWN_RUN, GROWS_RUN, FULLSCAN }, { KNOWN_TEN }];
  const faults = held(violations, tables, WHY, new Set([journey]), (fp) => text.get(fp), others);
  if (print) console.log(`${violations.map((v) => said(v, (fp) => text.get(fp))).join("\n")}\nThe tables as they would be:\n${JSON.stringify(wouldBe(violations), null, 1)}\nEND TABLES`);
  assert.deepEqual(faults, []);
  // (what each table lists would fail it: each less its first entry, judged again on these counts)
  assert.ok(dropOneFails(violations, tables, WHY, new Set([journey]), others), "a table less one entry passes: the gate would let it in");
});

test("every builder station/src starts is measured by the journey or named in NOT_MEASURED", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "../src");
  const started = new Set<string>();
  for (const f of readdirSync(src, { recursive: true })) {
    if (!String(f).endsWith(".ts")) continue;
    for (const m of readFileSync(join(src, String(f)), "utf8").matchAll(/"--builder",\s*"([a-z-]+)"/g)) started.add(m[1]!);
  }
  assert.deepEqual([...started].filter((b) => NOT_MEASURED[b] === undefined).sort(), [], "builders neither measured nor in NOT_MEASURED");
  assert.deepEqual(Object.keys(NOT_MEASURED).filter((b) => !started.has(b)).sort(), [], "NOT_MEASURED names a builder station/src does not start");
});
