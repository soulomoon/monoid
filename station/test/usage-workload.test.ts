// Workload concurrency reconstruction (`turns` + `jobs`) and whole-machine `host_15m` aggregation tests:
// - Monotonic `cpu_last_at` / `mem_last_at` handover idempotency, >60s sleep gap discard, 35-day pruning, held memory advance;
// - Sub-quarter `cpuComplete` / `memComplete` exactness (rejects disjoint 30s+30s split-bucket counterexample);
// - `turns` cleaning (title exclusion, per-session interval merge, running latest-by-(started_at, rowid) vs UUID order, `ws IS NULL` home visibility);
// - `jobs` cleaning (`ran_at` vs legacy `remote_runs` start proof, `restarts > 0` & queued-cancel exclusion, `standingCount` watch/port);
// - DST 167-hour week window acceptance.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { HOST_QUARTER_MS, HostWorkloadAccumulator, flushHost15m, hasActiveWorkload } from "../src/store/host-15m.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";
import { usageWorkload } from "./reference/usage-workload.ts";

const Q0 = 1_795_860_000_000; // aligned to 900,000 ms (quarter 1,995,400)

test("host_15m enforces independent monotonic cpu_last_at/mem_last_at watermarks, gap discard, and 35-day retention", () => {
  const store = Store.open(":memory:");
  try {
    const db = store.db;
    // 1. Overlapping handover write: [0, 300s] followed by [150s, 450s] must cover 450s (never 600s).
    assert.equal(
      flushHost15m(
        db,
        [{ startMs: Q0, endMs: Q0 + 300_000, busyRatio: 0.5, peakMilli: 4000, cpus: 8 }],
        [{ startMs: Q0, endMs: Q0 + 300_000, usedKib: 16_000_000, totalKib: 64_000_000 }],
        Q0 + 300_000,
      ),
      true,
    );
    assert.equal(
      flushHost15m(
        db,
        [{ startMs: Q0 + 150_000, endMs: Q0 + 450_000, busyRatio: 0.5, peakMilli: 6000, cpus: 8 }],
        [{ startMs: Q0 + 150_000, endMs: Q0 + 300_000, usedKib: 32_000_000, totalKib: 64_000_000 }],
        Q0 + 450_000,
      ),
      true,
    );
    const row = db.prepare("SELECT * FROM host_15m WHERE quarter = ?").get(Q0 / HOST_QUARTER_MS) as Record<string, number | bigint>;
    assert.equal(Number(row.cpu_last_at), Q0 + 450_000);
    assert.equal(Number(row.cpu_up_ms), 450_000);
    assert.equal(Number(row.cpu_core_ms), 4 * 450_000);
    assert.equal(Number(row.cpu_peak_milli), 6000);
    // Memory segment [150s, 300s] was wholly <= mem_last_at (300s), so it was idempotently skipped!
    assert.equal(Number(row.mem_last_at), Q0 + 300_000);
    assert.equal(Number(row.mem_up_ms), 300_000);
    assert.equal(BigInt(row.mem_kib_ms!), 16_000_000n * 300_000n);

    // 2. Accumulator discards >60s sleep gaps and advances held memory cleanly on demand.
    const acc = new HostWorkloadAccumulator();
    acc.noteCpu(Q0 + 450_000, [100, 1000], null, 8);
    acc.noteMemory(Q0 + 450_000, 20_480_000_000, 65_536_000_000);
    // 15s normal beat
    acc.noteCpu(Q0 + 465_000, [150, 1100], 0.5, 8);
    // 120s sleep gap (> 60s): must NOT add 120s to cpu_up_ms or mem_up_ms
    acc.noteCpu(Q0 + 585_000, [200, 1200], 0.5, 8);
    // Read-before-flush advances held memory by 10s [585s, 595s]
    acc.advanceHeldMemory(Q0 + 595_000);
    acc.drainTo(db, Q0 + 595_000);

    const rowAfter = db.prepare("SELECT * FROM host_15m WHERE quarter = ?").get(Q0 / HOST_QUARTER_MS) as Record<string, number | bigint>;
    assert.equal(Number(rowAfter.cpu_up_ms), 450_000 + 15_000);
    // Memory had [450s, 465s] (15s) + [585s, 595s] (10s) added onto previous 300s = 325s
    assert.equal(Number(rowAfter.mem_up_ms), 300_000 + 15_000 + 10_000);
    assert.equal(Number(rowAfter.mem_last_at), Q0 + 595_000);

    // 3. 35-day retention pruning (3360 quarters).
    const future = Q0 + 3_365 * HOST_QUARTER_MS;
    flushHost15m(db, [{ startMs: future, endMs: future + 15_000, busyRatio: 0.25, peakMilli: 2000, cpus: 8 }], [], future + 15_000);
    assert.equal(db.prepare("SELECT 1 FROM host_15m WHERE quarter = ?").get(Q0 / HOST_QUARTER_MS), undefined);
  } finally {
    store.close();
  }
});

test("sub-quarter cpuComplete/memComplete rejects disjoint 30s+30s tail coverage and accepts full 60s coverage", () => {
  const storeA = Store.open(":memory:");
  const storeB = Store.open(":memory:");
  const storeFull = Store.open(":memory:");
  try {
    // Station A covers [Q0, Q0 + 30s)
    flushHost15m(
      storeA.db,
      [{ startMs: Q0, endMs: Q0 + 30_000, busyRatio: 0.5, peakMilli: 4000, cpus: 8 }],
      [{ startMs: Q0, endMs: Q0 + 30_000, usedKib: 8_000_000, totalKib: 32_000_000 }],
      Q0 + 30_000,
    );
    // Station B started at Q0 + 30s and covers [Q0 + 30s, Q0 + 60s)
    flushHost15m(
      storeB.db,
      [{ startMs: Q0 + 30_000, endMs: Q0 + 60_000, busyRatio: 0.5, peakMilli: 4000, cpus: 8 }],
      [{ startMs: Q0 + 30_000, endMs: Q0 + 60_000, usedKib: 8_000_000, totalKib: 32_000_000 }],
      Q0 + 60_000,
    );
    // Station Full covers [Q0, Q0 + 60s)
    flushHost15m(
      storeFull.db,
      [{ startMs: Q0, endMs: Q0 + 60_000, busyRatio: 0.5, peakMilli: 4000, cpus: 8 }],
      [{ startMs: Q0, endMs: Q0 + 60_000, usedKib: 8_000_000, totalKib: 32_000_000 }],
      Q0 + 60_000,
    );

    const args = {
      from: String(Q0),
      to: String(Q0 + HOST_QUARTER_MS),
      stepMs: String(HOST_QUARTER_MS),
      asOf: String(Q0 + 60_000),
      viewer: { workspace: "ws-1", home: true },
    };
    const resA = usageWorkload(storeA as any, args) as any;
    const resB = usageWorkload(storeB as any, args) as any;
    const resFull = usageWorkload(storeFull as any, args) as any;

    assert.equal(resA.buckets[0].cpuComplete, false, "Station A stopped at 30s < asOf 60s");
    assert.equal(resA.buckets[0].memComplete, false);
    assert.equal(resA.buckets[0].cpuAvgMilli, 4000, "single-station view still reports observed 30s mean");

    assert.equal(resB.buckets[0].cpuComplete, false, "Station B missed [0, 30s) despite cpu_last_at == 60s");
    assert.equal(resB.buckets[0].memComplete, false);
    assert.equal(resB.buckets[0].cpuAvgMilli, 4000);

    assert.equal(resFull.buckets[0].cpuComplete, true, "Station Full covered all 60s");
    assert.equal(resFull.buckets[0].memComplete, true);
  } finally {
    storeA.close();
    storeB.close();
    storeFull.close();
  }
});

test("turns and jobs reconstruction enforces workspace visibility, latest-turn ordering, legacy start proofs, and DST 167h windows", () => {
  const store = Store.open(":memory:");
  try {
    const db = store.db;
    const insertSession = db.prepare(
      `INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, running, created_at, last_active_at, ws)
       VALUES (?, 'chat', 's', 'claude', 'default', '/tmp', ?, ?, ?, ?, ?)`,
    );
    // Home legacy session with `ws = NULL` and `running = 1`
    insertSession.run("s-home-null", "tok-1", 1, Q0 - 10_000, Q0, null);
    // Home session with `running = 0` (orphan open turn must be ignored!)
    insertSession.run("s-stopped", "tok-2", 0, Q0 - 10_000, Q0, "ws-home");
    // Joined workspace session
    insertSession.run("s-joined", "tok-3", 1, Q0 - 10_000, Q0, "ws-other");

    const insertTurn = db.prepare(
      "INSERT INTO turns (id, session_key, kind, started_at, ended_at) VALUES (?, ?, ?, ?, ?)",
    );
    // Closed turn `zzz-old` + newer open turn `aaa-live` (UUID lexicographically smaller than `zzz-old`!)
    insertTurn.run("zzz-old", "s-home-null", "turn", Q0, Q0 + 300_000);
    // Overlapping duplicate turn on same session [Q0 + 150s, Q0 + 450s] -> must merge to [Q0, Q0 + 900s] (peak 1, never 2!)
    insertTurn.run("yyy-overlap", "s-home-null", "turn", Q0 + 150_000, Q0 + 450_000);
    insertTurn.run("aaa-live", "s-home-null", "turn", Q0 + 450_000, null);
    // Title turn must be excluded
    insertTurn.run("t-title", "s-home-null", "title", Q0, Q0 + 900_000);
    // Orphan unclosed turn on `running = 0` session must be excluded
    insertTurn.run("t-zombie", "s-stopped", "turn", Q0, null);
    // Other workspace turn must not leak into `ws-home`
    insertTurn.run("t-other", "s-joined", "turn", Q0, null);

    // Jobs:
    // 1. Forward local compute job with `ran_at` [Q0 + 300s, Q0 + 900s]
    db.prepare(
      `INSERT INTO jobs (id, session_key, name, command, cwd, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch, ran_at)
       VALUES ('j-ran', 's-home-null', 'test', 'cmd', '/tmp', 'jt-1', 'stopped', NULL, NULL, ?, ?, 0, '/tmp/l', 0, ?)`,
    ).run(Q0 + 100_000, Q0 + 900_000, Q0 + 300_000);
    // 2. Legacy stopped remote task WITH `remote_runs` start proof (`started_at` = Q0, queued until `r.at` = Q0 + 300s, ended Q0 + 900s)
    db.prepare(
      `INSERT INTO jobs (id, session_key, name, command, cwd, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch, ran_at)
       VALUES ('remote_ok', 'remote:ws-home:peer1:s1', 'build', 'cmd', '/tmp', 'jt-2', 'stopped', NULL, NULL, ?, ?, 0, '/tmp/l', 0, NULL)`,
    ).run(Q0, Q0 + 900_000);
    store.noteRemoteRun("remote_ok", "remote:ws-home:peer1:s1", Q0 + 300_000);
    // 3. Legacy queued-cancelled remote task WITHOUT `remote_runs` -> excluded!
    db.prepare(
      `INSERT INTO jobs (id, session_key, name, command, cwd, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch, ran_at)
       VALUES ('remote_cancelled', 'remote:ws-home:peer1:s1', 'build', 'cmd', '/tmp', 'jt-3', 'stopped', NULL, NULL, ?, ?, 0, '/tmp/l', 0, NULL)`,
    ).run(Q0, Q0 + 900_000);
    // 4. Legacy restarted remote task (`restarts = 1`) -> excluded!
    db.prepare(
      `INSERT INTO jobs (id, session_key, name, command, cwd, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch, ran_at)
       VALUES ('remote_restarted', 'remote:ws-home:peer1:s1', 'build', 'cmd', '/tmp', 'jt-4', 'exited', NULL, 0, ?, ?, 1, '/tmp/l', 0, NULL)`,
    ).run(Q0 - 86_400_000, Q0 + 900_000);
    store.noteRemoteRun("remote_restarted", "remote:ws-home:peer1:s1", Q0 - 86_400_000);
    // 5. Standing watch + web service -> excluded from compute spans, counted in `standingCount` (= 2)!
    db.prepare(
      `INSERT INTO jobs (id, session_key, name, command, cwd, token, state, pgid, started_at, log, watch, ran_at)
       VALUES ('j-watch', 's-home-null', 'ci', 'cmd', '/tmp', 'jt-5', 'running', 999, ?, '/tmp/l', 1, ?)`,
    ).run(Q0, Q0);
    db.prepare(
      `INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, pgid, started_at, log, watch, ran_at)
       VALUES ('j-srv', 's-home-null', 'web', 'cmd', '/tmp', 3000, 'jt-6', 'running', 998, ?, '/tmp/l', 0, ?)`,
    ).run(Q0, Q0);

    assert.equal(hasActiveWorkload(db), true, "running session makes workload active");

    const homeRes = usageWorkload(store as any, {
      from: String(Q0),
      to: String(Q0 + HOST_QUARTER_MS),
      stepMs: String(HOST_QUARTER_MS),
      asOf: String(Q0 + HOST_QUARTER_MS),
      viewer: { workspace: "ws-home", home: true },
    }) as any;

    assert.equal(homeRes.standingCount, 2);
    const b0 = homeRes.buckets[0];
    // Agent: [Q0, Q0 + 900s] continuous -> 1000 milli, peak 1
    assert.equal(b0.agentAvgMilli, 1000);
    assert.equal(b0.agentPeak, 1);
    // Local job (`j-ran`): [Q0 + 300s, Q0 + 900s] = 600s / 900s = 667 milli, peak 1
    assert.equal(b0.jobAvgMilli, 667);
    assert.equal(b0.jobPeak, 1);
    // Remote task (`remote_ok`): [Q0 + 300s, Q0 + 900s] = 600s / 900s = 667 milli, peak 1
    assert.equal(b0.taskAvgMilli, 667);
    assert.equal(b0.taskPeak, 1);
    // Simultaneous peak during [Q0 + 300s, Q0 + 900s] = 1 agent + 1 job + 1 task = 3!
    assert.equal(b0.totalPeak, 3);

    // Joined workspace viewer (`home: false, workspace: "ws-other"`) sees ONLY `s-joined` (0 standing, 1 agent, 0 jobs/tasks)
    const otherRes = usageWorkload(store as any, {
      from: String(Q0),
      to: String(Q0 + HOST_QUARTER_MS),
      stepMs: String(HOST_QUARTER_MS),
      asOf: String(Q0 + HOST_QUARTER_MS),
      viewer: { workspace: "ws-other", home: false },
    }) as any;
    assert.equal(otherRes.standingCount, 0);
    assert.equal(otherRes.buckets[0].agentAvgMilli, 1000);
    assert.equal(otherRes.buckets[0].jobAvgMilli, 0);
    assert.equal(otherRes.buckets[0].taskAvgMilli, 0);

    // DST spring-forward week: 167 hours (`167 * 3,600,000` ms) with `stepMs = 7,200,000` (2h) -> 84 buckets (last bucket 1h)
    const dstRes = usageWorkload(store as any, {
      from: String(Q0),
      to: String(Q0 + 167 * 3_600_000),
      stepMs: String(7_200_000),
      asOf: String(Q0 + 167 * 3_600_000),
      viewer: { workspace: "ws-home", home: true },
    }) as any;
    assert.equal(dstRes.buckets.length, 84);
    assert.equal(dstRes.buckets[83].end - dstRes.buckets[83].at, 3_600_000);

    // >35-day span is rejected even when stepMs keeps bucket count <= 160
    assert.throws(
      () =>
        usageWorkload(store as any, {
          from: String(Q0),
          to: String(Q0 + 36 * 86_400_000),
          stepMs: String(24 * 3_600_000),
          asOf: String(Q0 + 36 * 86_400_000),
          viewer: { workspace: "ws-home", home: true },
        }),
      /invalid workload window/,
    );
  } finally {
    store.close();
  }
});

test("drainTo retains buffered samples on write failure, ignores non-monotonic timestamps, and never leaks post-asOf quarter data", () => {
  const store = Store.open(":memory:");
  try {
    const db = store.db;
    const acc = new HostWorkloadAccumulator();
    acc.noteCpu(Q0, [100, 1000], null, 8);
    acc.noteMemory(Q0, 32 * 1024 * 1024 * 1024, 64 * 1024 * 1024 * 1024);
    acc.noteCpu(Q0 + 15_000, [150, 1100], 0.5, 8);
    assert.equal(acc.hasPending(), true);

    // Simulate a failed SQLite write (e.g. SQLITE_BUSY / locked transaction): pending samples MUST remain buffered!
    db.exec("PRAGMA query_only = ON");
    assert.throws(() => acc.drainTo(db, Q0 + 15_000));
    db.exec("PRAGMA query_only = OFF");
    assert.equal(acc.hasPending(), true, "failed drainTo must retain buffered CPU/mem segments");

    // Non-monotonic past timestamp must NOT rewind prevCpu or break subsequent 15s beats.
    acc.noteCpu(Q0 - 86_400_000, [160, 1120], 0.5, 8);
    // Short 200ms pre-read sample with high instant tick ratio must use 60s window ratio (0.5 -> 4000), never instant spike (1.0 -> 8000).
    acc.noteCpu(Q0 + 15_200, [170, 1120], 0.5, 8);
    acc.noteCpu(Q0 + 30_000, [220, 1220], 0.5, 8);

    const res = acc.drainTo(db, Q0 + 30_000);
    assert.equal(res.wrote, true);
    assert.equal(acc.hasPending(), false);
    const row = db.prepare("SELECT * FROM host_15m WHERE quarter = ?").get(Q0 / HOST_QUARTER_MS) as Record<string, number | bigint>;
    assert.equal(Number(row.cpu_up_ms), 30_000, "continuous 30s coverage preserved across failed flush and past timestamp");
    assert.equal(Number(row.cpu_peak_milli), 4000, "short sub-second sample must not inflate sliding-window cpu_peak_milli");

    // Sub-quarter historical asOf cutting at Q0 + 15s when the quarter row already aggregated up to Q0 + 30s
    // must NOT smear post-asOf CPU/memory back into [Q0, Q0 + 15s).
    const cut = usageWorkload(store as any, {
      from: String(Q0),
      to: String(Q0 + HOST_QUARTER_MS),
      stepMs: String(HOST_QUARTER_MS),
      asOf: String(Q0 + 15_000),
      viewer: { workspace: "ws-home", home: true },
    }) as any;
    assert.equal(cut.buckets[0].cpuComplete, false);
    assert.equal(cut.buckets[0].cpuAvgMilli, null);
    assert.equal(cut.buckets[0].memComplete, false);
    assert.equal(cut.buckets[0].memAvgKib, null);
  } finally {
    store.close();
  }
});

test("Host pre-handover follow beat + attachWorkloadStore preserves continuous baseline without dropping the first 15s segment", async () => {
  const { Host } = await import("../src/api/host.ts");
  const prevTestHost = process.env.STILLFAIL_TEST_HOST;
  const savedWallNow = wall.now;
  process.env.STILLFAIL_TEST_HOST = "1";
  const store = Store.open(":memory:");
  try {
    const t0 = Q0;
    let nowMs = t0;
    wall.now = () => nowMs;
    const host = new Host(":memory:", { read: async () => [], cached: () => [] });
    // Simulate side-by-side SIGUSR2 startup where initial beat fires at t0 BEFORE `attachWorkloadStore(db)` runs:
    (host as any).recordWorkloadBeat(t0, [100, 1000]);
    await new Promise((r) => setImmediate(r));
    assert.equal((host as any).workload.hasBaseline(t0 + 200), true, "pre-attach beat must seed both CPU and memory baseline");

    nowMs = t0 + 15_000;
    host.attachWorkloadStore(store.db);
    // Next 15s beat at t0 + 15s (same quarter) captures the full [t0, t0 + 15s] segment and flushes the initial quarter row immediately:
    (host as any).recordWorkloadBeat(t0 + 15_000, [150, 1100]);
    const totals1 = store.db
      .prepare("SELECT COALESCE(SUM(cpu_up_ms), 0) AS cpu_up_ms, COALESCE(SUM(mem_up_ms), 0) AS mem_up_ms FROM host_15m")
      .get() as Record<string, number | bigint>;
    assert.equal(Number(totals1.cpu_up_ms), 15_000, "first 15s post-handover segment must be captured in full");
    assert.equal(Number(totals1.mem_up_ms), 15_000, "first 15s post-handover memory segment must be captured in full");

    // Subsequent beat at t0 + 30s buffers and drains cleanly to 30s cumulative coverage:
    nowMs = t0 + 30_000;
    (host as any).recordWorkloadBeat(t0 + 30_000, [200, 1200]);
    const { wrote } = (host as any).workload.drainTo(store.db, t0 + 30_000);
    assert.equal(wrote, true);
    const totals2 = store.db
      .prepare("SELECT COALESCE(SUM(cpu_up_ms), 0) AS cpu_up_ms, COALESCE(SUM(mem_up_ms), 0) AS mem_up_ms FROM host_15m")
      .get() as Record<string, number | bigint>;
    assert.equal(Number(totals2.cpu_up_ms), 30_000);
    assert.equal(Number(totals2.mem_up_ms), 30_000);
  } finally {
    wall.now = savedWallNow;
    if (prevTestHost === undefined) delete process.env.STILLFAIL_TEST_HOST;
    else process.env.STILLFAIL_TEST_HOST = prevTestHost;
    store.close();
  }
});

test("Host post-handover beat crossing a 15m quarter boundary resamples memory asynchronously and flushes the full 15s split across both quarters", async () => {
  const { Host } = await import("../src/api/host.ts");
  const prevTestHost = process.env.STILLFAIL_TEST_HOST;
  const savedWallNow = wall.now;
  process.env.STILLFAIL_TEST_HOST = "1";
  const store = Store.open(":memory:");
  try {
    const t0 = Q0 - 9_000;
    let nowMs = t0;
    wall.now = () => nowMs;
    const host = new Host(":memory:", { read: async () => [], cached: () => [] });
    (host as any).recordWorkloadBeat(t0, [100, 1000]);
    await new Promise((r) => setImmediate(r));

    nowMs = t0 + 15_000; // Q0 + 6_000, crosses into quarter Q0
    host.attachWorkloadStore(store.db);
    (host as any).recordWorkloadBeat(t0 + 15_000, [150, 1100]);
    await new Promise((r) => setImmediate(r));

    const rows = store.db
      .prepare("SELECT quarter, cpu_up_ms, mem_up_ms FROM host_15m ORDER BY quarter ASC")
      .all() as Array<Record<string, number | bigint>>;
    assert.equal(rows.length, 2, "segment crossing a quarter boundary must split across both quarters");
    assert.equal(Number(rows[0].quarter), Q0 / HOST_QUARTER_MS - 1);
    assert.equal(Number(rows[0].cpu_up_ms), 9_000);
    assert.equal(Number(rows[0].mem_up_ms), 9_000);
    assert.equal(Number(rows[1].quarter), Q0 / HOST_QUARTER_MS);
    assert.equal(Number(rows[1].cpu_up_ms), 6_000);
    assert.equal(Number(rows[1].mem_up_ms), 6_000);
  } finally {
    wall.now = savedWallNow;
    if (prevTestHost === undefined) delete process.env.STILLFAIL_TEST_HOST;
    else process.env.STILLFAIL_TEST_HOST = prevTestHost;
    store.close();
  }
});

const nativeReaderBinary = pionBinary();

test(
  "native reader usageWorkload matches TypeScript reference bit-for-bit across viewer visibility modes and edge cases",
  { skip: nativeReaderBinary === null ? "the native reader program is not built here" : false },
  async () => {
    const data = mkdtempSync(join(tmpdir(), "usage-workload-parity-"));
    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    const readers = readersOf(data, nativeReaderBinary);
    try {
      const db = store.db;
      const from = Q0;
      const stepMs = 2 * HOST_QUARTER_MS; // 30m buckets
      const to = Q0 + 12 * HOST_QUARTER_MS; // 6 buckets (3h)
      const asOf = to - 300_000; // partial final quarter

      const insSess = db.prepare(
        `INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, running, created_at, last_active_at, ws)
         VALUES (?, 'chat', 's', 'claude', 'default', '/tmp', ?, ?, ?, ?, ?)`,
      );
      insSess.run("s-a-run", "tok-1", 1, from - 10_000, asOf, "ws-a");
      insSess.run("s-null-run", "tok-2", 1, from - 10_000, asOf, null);
      insSess.run("s-b-run", "tok-3", 1, from - 10_000, asOf, "ws-b");
      insSess.run("s-a-stop", "tok-4", 0, from - 10_000, asOf, "ws-a");

      const insTurn = db.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at) VALUES (?, ?, ?, ?, ?)");
      // >20 unsorted + overlapping spans on one session to exercise in-place sort & merge
      for (let i = 0; i < 24; i++) {
        const off = ((i * 7) % 24) * 300_000;
        insTurn.run(`ta-${i}`, "s-a-run", i % 9 === 0 ? "title" : "turn", from + off, from + off + 420_000);
        insTurn.run(`tn-${i}`, "s-null-run", "turn", from + off + 60_000, from + off + 360_000);
      }
      // Open live turns + zombie open turn on stopped session
      insTurn.run("ta-open", "s-a-run", "turn", asOf - 120_000, null);
      insTurn.run("tb-open", "s-b-run", "turn", from + 60_000, null);
      insTurn.run("ta-zombie", "s-a-stop", "turn", from + 60_000, null);

      const insJob = db.prepare(
        `INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch, ran_at)
         VALUES (?, ?, ?, 'cmd', '/tmp', ?, ?, ?, ?, ?, ?, ?, ?, '/tmp/l', ?, ?)`,
      );
      // Local compute jobs: modern ran_at, legacy exited, orphan session, restarted, standing watch/service
      insJob.run("j-a-ran", "s-a-run", "j1", null, "jt-1", "stopped", null, null, from, from + 1_200_000, 0, 0, from + 300_000);
      insJob.run("j-orphan", "orphan:key", "j2", null, "jt-2", "exited", null, 0, from + 100_000, from + 900_000, 0, 0, null);
      insJob.run("j-null-ws", "s-null-run", "j3", null, "jt-3", "exited", null, 0, from + 200_000, from + 1_500_000, 0, 0, from + 250_000);
      insJob.run("j-restarted", "s-a-run", "j4", null, "jt-4", "exited", null, 0, from, from + 600_000, 1, 0, null);
      insJob.run("j-running", "s-a-run", "j5", null, "jt-5", "running", 1234, null, from + 3_600_000, null, 0, 0, from + 3_660_000);
      insJob.run("j-watch", "s-a-run", "w1", null, "jt-6", "running", 1235, null, from, null, 0, 1, from);
      insJob.run("j-srv-run", "s-null-run", "srv1", 8080, "jt-7", "running", 1236, null, from, null, 0, 0, from);
      insJob.run("j-srv-exit", "orphan:srv", "srv2", 8081, "jt-8", "exited", null, 0, from, from + 60_000, 0, 0, from);
      // Remote tasks: valid ws-a, valid ws-b, invalid slash ws, legacy remote_runs, queued-cancelled
      insJob.run("r-a-ran", "remote:ws-a:peer1:s1", "r1", null, "jt-9", "exited", null, 0, from + 100_000, from + 2_000_000, 0, 0, from + 200_000);
      insJob.run("r-a-rr", "remote:ws-a:peer1:s2", "r2", null, "jt-10", "stopped", null, null, from + 300_000, from + 1_800_000, 0, 0, null);
      store.noteRemoteRun("r-a-rr", "remote:ws-a:peer1:s2", from + 450_000);
      insJob.run("r-a-cancel", "remote:ws-a:peer1:s3", "r3", null, "jt-11", "stopped", null, null, from + 300_000, from + 1_800_000, 0, 0, null);
      insJob.run("r-b-run", "remote:ws-b:peer1:s4", "r4", null, "jt-12", "running", 1237, null, from + 2_000_000, null, 0, 0, from + 2_100_000);
      insJob.run("r-bad-slash", "remote:bad/ws:peer1:s5", "r5", null, "jt-13", "exited", null, 0, from + 100_000, from + 900_000, 0, 0, from + 100_000);

      // Host quarters with a missing gap quarter + partial tail
      for (let qi = 0; qi < 12; qi++) {
        if (qi === 4) continue; // gap quarter
        const qStart = from + qi * HOST_QUARTER_MS;
        const qEnd = Math.min(qStart + HOST_QUARTER_MS, asOf);
        flushHost15m(
          db,
          [{ startMs: qStart, endMs: qEnd, busyRatio: 0.4, peakMilli: 3200 + qi * 100, cpus: 8 }],
          [{ startMs: qStart, endMs: qEnd, usedKib: 12_000_000 + qi * 500_000, totalKib: 64_000_000 }],
          qEnd,
        );
      }

      const viewers: Array<Record<string, unknown> | null> = [
        { workspace: "ws-a", home: true },
        { workspace: "ws-a", home: false },
        { workspace: "ws-b", home: true },
        { workspace: null, home: true },
        { workspace: null, home: false },
        null,
      ];
      for (const viewer of viewers) {
        const args = {
          from: String(from),
          to: String(to),
          stepMs: String(stepMs),
          asOf: String(asOf),
          viewer,
        };
        const expected = usageWorkload(store as any, args);
        const actual = JSON.parse(await readers.read("usageWorkload", args, "en"));
        assert.deepStrictEqual(actual, expected, `mismatch for viewer=${JSON.stringify(viewer)}`);
      }
    } finally {
      readers.close();
      store.close();
      rmSync(data, { recursive: true, force: true });
    }
  },
);
