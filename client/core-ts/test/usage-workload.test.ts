import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { Core } from "../src/core.ts";
import { AccountDb } from "../src/db/account.ts";
import { migrate } from "../src/db/schema.ts";
import { type Sql, SqlError } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import { workloadKey } from "../src/station/link.ts";
import { HostWire } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";
import { usageWorkloadView, workloadWindow } from "../src/views/usage-workload.ts";
import { chatDerive } from "../src/views/views.ts";
import { apply, subscribe, v } from "./helpers.ts";
import { base, session, started, stationReplies, status } from "./station-fixture.ts";
import { link, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

function makeStationWorkload(
  win: { from: number; to: number; stepMs: number },
  now: number,
  opts: {
    cpus: number;
    memGb: number;
    agentMilli: number;
    jobMilli: number;
    taskMilli: number;
    peak: number;
    cpuMilli: number | null;
    cpuPeakRatio?: number;
    memGbUsed: number | null;
    memPeakRatio?: number;
    complete: boolean;
    liveTailComplete?: boolean;
    asOf?: number;
    standingCount?: number;
    hostSince?: number | null;
  },
): J {
  const effAsOf = opts.asOf ?? now;
  const memTotalKib = opts.memGb * 1024 * 1024;
  const buckets: J[] = [];
  for (let b0 = win.from; b0 < win.to; b0 += win.stepMs) {
    const b1 = Math.min(b0 + win.stepMs, win.to);
    const started = b0 < effAsOf;
    const done = started && (b1 <= effAsOf || opts.liveTailComplete === true);
    const memAvgKib = started && opts.memGbUsed !== null ? Math.round(opts.memGbUsed * 1024 * 1024) : null;
    const memPeakKib =
      started && opts.memPeakRatio !== undefined
        ? Math.round(memTotalKib * opts.memPeakRatio)
        : memAvgKib;
    const cpuPeakMilli =
      started && opts.cpuMilli !== null
        ? opts.cpuPeakRatio !== undefined
          ? Math.round(opts.cpus * 1000 * opts.cpuPeakRatio)
          : opts.cpuMilli + 1500
        : null;
    buckets.push({
      at: b0,
      end: b1,
      agentAvgMilli: started ? opts.agentMilli : 0,
      agentPeak: started && opts.agentMilli > 0 ? Math.max(1, Math.round(opts.agentMilli / 1000)) : 0,
      jobAvgMilli: started ? opts.jobMilli : 0,
      jobPeak: started && opts.jobMilli > 0 ? 1 : 0,
      taskAvgMilli: started ? opts.taskMilli : 0,
      taskPeak: started && opts.taskMilli > 0 ? 1 : 0,
      totalPeak: started ? opts.peak : 0,
      cpuAvgMilli: started ? opts.cpuMilli : null,
      cpuPeakMilli,
      cpuComplete: done && opts.complete,
      memAvgKib,
      memPeakKib,
      memComplete: done && opts.complete,
    });
  }
  return {
    from: win.from,
    to: win.to,
    stepMs: win.stepMs,
    asOf: effAsOf,
    standingCount: opts.standingCount ?? 0,
    hostSince: opts.hostSince ?? win.from - 86_400_000,
    cpus: opts.cpus,
    memTotalKib,
    buckets,
  };
}

test("usageWorkload aggregates reporting stations across rigs, offline snapshots, sub-bucket handovers, and idle intervals", async () => {
  const t = setup();
  try {
    const now = t.host.nowMs();
    const win = workloadWindow(7, undefined, now, () => 0);

    t.set(workspace(), {
      id: "ws",
      name: "Acme",
      role: "owner",
      stations: [
        { id: "maple", name: "Maple", last_seen: Math.trunc(now / 1000) - 2 },
        { id: "willow", name: "Willow", last_seen: Math.trunc(now / 1000) - 3 },
      ],
      members: [{ sub: "s1", email: "me@x.com", name: "Me", role: "owner" }],
    });
    t.set(link("ws/maple"), { state: "online" });
    t.set(link("ws/willow"), { state: "online" });

    const allView = ui();
    const singleView = ui();
    t.subscribe(1, { topic: "usageWorkload", scope: "ws", days: 7 });
    t.subscribe(2, { topic: "usageWorkload", scope: "ws", days: 7, station: "ws/willow" });
    await t.readAll([[allView, 1], [singleView, 2]]);

    // 1. Both stations report buckets (including sub-bucket SIGUSR2 handover `complete: false`) -> workspace sums CPU & memory!
    t.set(
      { topic: "stationWorkload", station: "ws/maple", from: win.from, to: win.to, stepMs: win.stepMs },
      makeStationWorkload(win, now, {
        cpus: 16,
        memGb: 128,
        agentMilli: 2000,
        jobMilli: 1000,
        taskMilli: 500,
        peak: 5,
        cpuMilli: 4200,
        cpuPeakRatio: 0.92,
        memGbUsed: 48,
        complete: false,
        standingCount: 2,
      }),
    );
    t.set(
      { topic: "stationWorkload", station: "ws/willow", from: win.from, to: win.to, stepMs: win.stepMs },
      makeStationWorkload(win, now, {
        cpus: 14,
        memGb: 64,
        agentMilli: 1000,
        jobMilli: 500,
        taskMilli: 0,
        peak: 3,
        cpuMilli: 2800,
        memGbUsed: 32,
        memPeakRatio: 0.93,
        complete: true,
      }),
    );
    await t.readAll([[allView, 1], [singleView, 2]]);

    assert.equal(allView.value.empty, false);
    assert.equal(allView.value.cpu.empty, false);
    assert.equal(allView.value.memory.empty, false);
    const closedBucket = allView.value.buckets.find((b: J) => b.at + win.stepMs <= now);
    assert.ok(closedBucket, "expected a closed bucket before now");
    assert.equal(closedBucket.agent, 3000);
    assert.equal(closedBucket.job, 1500);
    assert.equal(closedBucket.task, 500);
    assert.equal(closedBucket.cpu, 7000);
    assert.equal(closedBucket.mem, (48 + 32) * 1024 * 1024);
    assert.equal(closedBucket.peak, undefined, "workspace multi-station bucket must omit instantaneous peak");

    // Live tail bucket also sums reporting stations covering into [g.at, g.end).
    const tailBucket = allView.value.buckets.find((b: J) => b.at < now && b.at + win.stepMs > now);
    if (tailBucket) {
      assert.equal(tailBucket.cpu, 7000);
      assert.equal(tailBucket.mem, (48 + 32) * 1024 * 1024);
      assert.equal(tailBucket.agent, 3000);
    }

    // Single-station filter exposes peak, cpuPeak, memPeak, machine capacity; station rows report window averages
    // (not 60s spikes!) so transient 92% 1-minute bursts at 26% sustained load do not trigger false warning ink.
    assert.equal(singleView.value.station, "ws/willow");
    assert.equal(singleView.value.stationName, "Willow");
    assert.equal(singleView.value.concurrent.peakValue, "3");
    assert.equal(singleView.value.cpu.cap, 14_000);
    assert.equal(singleView.value.memory.cap, 64 * 1024 * 1024);
    const singleClosed = singleView.value.buckets.find((b: J) => b.at + win.stepMs <= now);
    assert.equal(singleClosed.peak, 3);
    assert.equal(singleClosed.cpuPeak, 4300);
    assert.equal(singleClosed.st, undefined, "single-station bucket omits multi-station st breakdown");
    const willowRow = allView.value.stations.find((s: J) => s.id === "ws/willow");
    assert.equal(willowRow.peakText, "平均 1.5");
    assert.equal(willowRow.cpuText, "2.8 / 14 核");
    assert.equal(willowRow.memText, "32 GB / 64 GB");
    assert.equal(willowRow.memWarn, false, "50% sustained RAM must not warn despite 93% transient spike");
    assert.equal(willowRow.cpuWarn, false);
    assert.equal(willowRow.cpus, 14);
    assert.equal(willowRow.memTotalKib, 64 * 1024 * 1024);
    const mapleRow = allView.value.stations.find((s: J) => s.id === "ws/maple");
    assert.equal(mapleRow.peakText, "平均 3.5");
    assert.equal(mapleRow.cpuText, "4.2 / 16 核");
    assert.equal(mapleRow.memText, "48 GB / 128 GB");
    assert.equal(mapleRow.cpuWarn, false, "26% sustained CPU must not warn despite 92% transient spike");
    assert.equal(typeof closedBucket.st, "string", "multi-station bucket carries packed st scrub breakdown");
    const stTokens = String(closedBucket.st).split(",");
    assert.equal(stTokens.length, 2);
    const decodePacked = (tok: string) => {
      const b64 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_";
      let n = 0;
      for (const ch of tok) n = n * 64 + b64.indexOf(ch);
      const mCode = n % 6144;
      const rem = Math.trunc(n / 6144);
      const pCode = rem % 1600;
      const c10 = Math.trunc(rem / 1600);
      return { c10, cpu10: pCode - 1, gib10: mCode - 1016 };
    };
    assert.deepEqual(decodePacked(stTokens[0]!), { c10: 35, cpu10: 42, gib10: 480 });
    assert.deepEqual(decodePacked(stTokens[1]!), { c10: 15, cpu10: 28, gib10: 320 });

    // Every bucket in 7d rolling mode has already started (`b.at < now`), leaving zero trailing future blank gap.
    for (const b of allView.value.buckets) {
      assert.ok(b.at < now, `rolling 7d window must not emit future unstarted bucket at=${b.at} >= now=${now}`);
    }

    // 1b. Online idle station whose `asOf` is 10 minutes old (idle stations flush on 15m quarter rollover)
    //     remains counted in `totalReported` (no false `1/2` note) and contributes to the current bucket.
    if (tailBucket && now - tailBucket.at > 15 * 60_000) {
      t.set(
        { topic: "stationWorkload", station: "ws/willow", from: win.from, to: win.to, stepMs: win.stepMs },
        makeStationWorkload(win, now, {
          cpus: 14,
          memGb: 64,
          agentMilli: 1000,
          jobMilli: 500,
          taskMilli: 0,
          peak: 3,
          cpuMilli: 2800,
          memGbUsed: 32,
          complete: true,
          asOf: now - 10 * 60_000,
        }),
      );
      await t.readAll([[allView, 1], [singleView, 2]]);
      assert.equal(
        allView.value.notes.some((n: string) => n.includes("1/2")),
        false,
        `online idle station within 20m window must not trigger partial note: ${JSON.stringify(allView.value.notes)}`,
      );
    }

    // 1c. Offline station holding a 4-hour-old snapshot triggers partial `1/2` note, sums historical buckets `< asOf`,
    //     and keeps Maple's live CPU/mem on buckets `>= asOf` without blanking the workspace curve.
    t.set(link("ws/willow"), { state: "offline" });
    const staleAsOf = now - 4 * 3_600_000;
    t.set(
      { topic: "stationWorkload", station: "ws/willow", from: win.from, to: win.to, stepMs: win.stepMs },
      makeStationWorkload(win, now, {
        cpus: 14,
        memGb: 64,
        agentMilli: 1000,
        jobMilli: 500,
        taskMilli: 0,
        peak: 3,
        cpuMilli: 2800,
        memGbUsed: 32,
        complete: true,
        asOf: staleAsOf,
      }),
    );
    await t.readAll([[allView, 1], [singleView, 2]]);
    assert.ok(
      allView.value.notes.some((n: string) => n.includes("1/2")),
      `expected stale offline station to surface 1/2 note in ${JSON.stringify(allView.value.notes)}`,
    );
    const preOfflineBucket = allView.value.buckets.find((b: J) => b.at + win.stepMs <= staleAsOf);
    assert.equal(preOfflineBucket.cpu, 7000);
    const liveTailStale = allView.value.buckets.find((b: J) => b.at >= staleAsOf && b.at < now);
    if (liveTailStale) {
      assert.equal(liveTailStale.cpu, 4200, "online Maple continues showing its CPU when Willow is offline");
      assert.equal(liveTailStale.mem, 48 * 1024 * 1024);
    }

    // 2. Willow is a task-only `rig` or older station returning 404 (`{ unsupported: true }`) ->
    //    workspace preserves Maple's concurrency, CPU, and memory, notes `1/2 台设备有记录`,
    //    and single-station filter on Willow stays `empty: false` so the filter chip remains dismissible!
    t.set(link("ws/willow"), { state: "online" });
    t.set(
      { topic: "stationWorkload", station: "ws/willow", from: win.from, to: win.to, stepMs: win.stepMs },
      { unsupported: true },
    );
    await t.readAll([[allView, 1], [singleView, 2]]);

    assert.equal(allView.error, undefined);
    assert.equal(allView.value.cpu.empty, false);
    assert.equal(allView.value.memory.empty, false);
    const closedAfter404 = allView.value.buckets.find((b: J) => b.at + win.stepMs <= now);
    assert.equal(closedAfter404.agent, 2000);
    assert.equal(closedAfter404.cpu, 4200);
    assert.equal(closedAfter404.mem, 48 * 1024 * 1024);
    assert.ok(
      allView.value.notes.some((n: string) => n.includes("1/2")),
      `expected partial station note in ${JSON.stringify(allView.value.notes)}`,
    );
    for (const note of allView.value.notes) {
      assert.equal(note.includes("·"), false, `note must not concatenate with middle dot: ${note}`);
    }

    // Single-station view on an unreported/404 station keeps `empty: false` with `—` summaries and omits bucket `peak`.
    assert.equal(singleView.value.empty, false, "single-station view must remain mounted so user can clear station chip");
    assert.equal(singleView.value.station, "ws/willow");
    assert.equal(singleView.value.stationName, "Willow");
    assert.equal(singleView.value.concurrent.empty, true);
    assert.equal(singleView.value.concurrent.peakValue, "—");
    assert.equal(singleView.value.cpu.empty, true);
    assert.equal(singleView.value.memory.empty, true);
    assert.equal(singleView.value.buckets[0].peak, undefined);
  } finally {
    t.store.runner.shutdown();
  }
});

test("usageWorkload holds brand-new live bucket rollover briefly (<30s) while online peer awaits quarter beat, then releases", () => {
  const bucketStart = Date.UTC(2026, 10, 30, 4, 0, 0); // 04:00:00Z (2h bucket boundary)
  const win = workloadWindow(7, undefined, bucketStart + 10_000, () => 0);
  const mapleDoc = makeStationWorkload(win, bucketStart + 10_000, {
    cpus: 16,
    memGb: 64,
    agentMilli: 2000,
    jobMilli: 0,
    taskMilli: 0,
    peak: 2,
    cpuMilli: 4000,
    memGbUsed: 32,
    complete: true,
    asOf: bucketStart + 8_000,
  });
  const willowPreRolloverDoc = makeStationWorkload(win, bucketStart + 10_000, {
    cpus: 16,
    memGb: 64,
    agentMilli: 1000,
    jobMilli: 0,
    taskMilli: 0,
    peak: 1,
    cpuMilli: 3000,
    memGbUsed: 24,
    complete: true,
    asOf: bucketStart - 10 * 60_000, // idle online station whose last push was 10m before rollover
  });
  const sources = [
    { address: "ws/maple", name: "Maple", online: true, value: { ok: mapleDoc } },
    { address: "ws/willow", name: "Willow", online: true, value: { ok: willowPreRolloverDoc } },
  ];

  // At +10s into the new bucket (< 30s), live bucket holds CPU/mem until Willow's quarter rollover beat arrives.
  const at10s = usageWorkloadView(sources, win, undefined, bucketStart + 10_000, () => 0) as J;
  const live10s = at10s.buckets.find((b: J) => b.at === bucketStart);
  assert.ok(live10s);
  assert.equal(live10s.cpu, undefined);
  assert.equal(live10s.mem, undefined);

  // At +35s into the new bucket (>= 30s), rollover hold expires so a silent socket never blanks Maple's live bucket.
  const at35s = usageWorkloadView(sources, win, undefined, bucketStart + 35_000, () => 0) as J;
  const live35s = at35s.buckets.find((b: J) => b.at === bucketStart);
  assert.equal(live35s.cpu, 4000);
  assert.equal(live35s.mem, 32 * 1024 * 1024);
});

test("usageWorkload worst-case 30d 120-bucket single-station payload with 12x80-char station names stays strictly < 32 KiB across all 5 languages", () => {
  const now = 1_795_872_000_000;
  const win = workloadWindow(30, undefined, now, () => 480);
  const sources = Array.from({ length: 12 }, (_, i) => {
    const longName = `station-${String(i + 1).padStart(2, "0")}-${"x".repeat(69)}`; // 80 chars
    return {
      address: `ws/st-${i + 1}`,
      name: longName,
      online: true,
      value: {
        ok: makeStationWorkload(win, now, {
          cpus: 32,
          memGb: 128,
          agentMilli: 4200,
          jobMilli: 2100,
          taskMilli: 900,
          peak: 11,
          cpuMilli: 18_400,
          cpuPeakRatio: 0.94,
          memGbUsed: 86.4,
          memPeakRatio: 0.95,
          complete: true,
          liveTailComplete: true,
          standingCount: 3,
          hostSince: win.from + 86_400_000,
        }),
      },
    };
  });
  try {
    for (const lang of ["zh", "zh-TW", "en", "ja", "ko"] as const) {
      setCurrent(lang);
      for (const sel of [undefined, "ws/st-1"] as const) {
        const out = usageWorkloadView(sources, win, sel, now, () => 480);
        const wireBytes = Buffer.byteLength(JSON.stringify({ id: 99, value: out }), "utf8");
        assert.ok(
          wireBytes < 32_768,
          `expected ${lang} (${sel ?? "all"}) worst-case wire envelope < 32768 B, got ${wireBytes} B`,
        );
      }
    }
  } finally {
    setCurrent("zh");
  }
});

test("workloadWindow rolls 7d/30d end to current local step boundary (zero future gap at 03:07) and preserves DST single-day buckets", () => {
  // Early morning 03:07 UTC+8 on 2026-12-02 (= 2026-12-01T19:07:00Z): 7d ends at 04:00 local (bucket #83 = 02:00–04:00).
  const now0307 = Date.UTC(2026, 11, 1, 19, 7, 0);
  const w7 = workloadWindow(7, undefined, now0307, () => 480);
  assert.equal((w7.to - w7.from) / w7.stepMs, 84);
  assert.equal(w7.to, Date.UTC(2026, 11, 1, 20, 0, 0), "03:07 UTC+8 must end at 04:00 UTC+8 (20:00Z)");
  assert.ok(w7.to - w7.stepMs <= now0307 && now0307 < w7.to);

  const w30 = workloadWindow(30, undefined, now0307, () => 480);
  assert.equal((w30.to - w30.from) / w30.stepMs, 120);
  assert.equal(w30.to, Date.UTC(2026, 11, 1, 22, 0, 0), "03:07 UTC+8 6h step must end at 06:00 UTC+8 (22:00Z)");
  assert.ok(w30.to - w30.stepMs <= now0307 && now0307 < w30.to);

  // Sustained >=90% load triggers cpuWarn / memWarn on station rows.
  const hotDoc = makeStationWorkload(w7, now0307, {
    cpus: 8,
    memGb: 28,
    agentMilli: 4000,
    jobMilli: 2000,
    taskMilli: 2000,
    peak: 13,
    cpuMilli: 7600, // 95% sustained
    memGbUsed: 26.1, // 93.2% sustained
    complete: true,
  });
  const hotOut = usageWorkloadView(
    [{ address: "ws/hot", name: "pool-0", online: true, value: { ok: hotDoc } }],
    w7,
    undefined,
    now0307,
    () => 480,
  ) as J;
  assert.equal(hotOut.stations[0].cpuWarn, true);
  assert.equal(hotOut.stations[0].memWarn, true);
  assert.equal(hotOut.stations[0].cpuText, "7.6 / 8 核");
  // US Eastern 2026-03-08 (UTC-5 before 07:00Z, UTC-4 from 07:00Z)
  const springTransition = Date.UTC(2026, 2, 8, 7, 0, 0);
  const offsetSpring = (ms: number) => (ms < springTransition ? -300 : -240);
  const wSpring = workloadWindow(7, "2026-03-08", springTransition + 3_600_000, offsetSpring);
  assert.equal((wSpring.to - wSpring.from) / wSpring.stepMs, 92);

  // US Eastern 2026-11-01 (UTC-4 before 06:00Z, UTC-5 from 06:00Z)
  const fallTransition = Date.UTC(2026, 10, 1, 6, 0, 0);
  const offsetFall = (ms: number) => (ms < fallTransition ? -240 : -300);
  const wFall = workloadWindow(7, "2026-11-01", fallTransition + 3_600_000, offsetFall);
  assert.equal((wFall.to - wFall.from) / wFall.stepMs, 100);
});

test("usageWorkload refreshes only on initial show, workload SSE, or window change (ignores session and job SSE)", async () => {
  let workloadGets = 0;
  const { host, core, push } = await started(base(), 0, undefined, (s) => {
    stationReplies(s.host, (req) => {
      if (!req.url.includes("/usage/workload?")) return undefined;
      workloadGets++;
      const url = new URL(req.url);
      const from = Number(url.searchParams.get("from"));
      const to = Number(url.searchParams.get("to"));
      const stepMs = Number(url.searchParams.get("stepMs"));
      return makeStationWorkload({ from, to, stepMs }, s.host.nowMs(), {
        cpus: 8,
        memGb: 32,
        agentMilli: 1000,
        jobMilli: 0,
        taskMilli: 0,
        peak: 1,
        cpuMilli: 2000,
        memGbUsed: 8,
        complete: true,
      });
    });
  });
  try {
    const conn = core.connect();
    const values = new Map<number, unknown>();
    subscribe(core, conn, 1, { topic: "usageWorkload", scope: "ws", days: 7 });
    await host.time.pass(200);
    apply(host, values);
    assert.equal(workloadGets, 1, "initial show fetches workload once");
    assert.equal((v(values, 1) as J).empty, false);

    // Push repeated session/job SSE events across a full minute -> must not trigger any workload re-fetch.
    for (let i = 0; i < 6; i++) {
      push("session", { ...session("k1", i + 1), running: i % 2 === 0 });
      push("job", { id: "j1", session: "k1", state: "running", startedAt: 1, endedAt: null, port: null, watch: false });
      push("job-removed", { id: "j1", session: "k1" });
      push("session-removed", { key: `k-other-${i}` });
      await host.time.pass(10_000);
    }
    assert.equal(workloadGets, 1, "high-frequency session/job SSE events must not re-fetch workload");

    // Station-coalesced workload SSE triggers a single refresh.
    push("workload", {});
    await host.time.pass(200);
    assert.equal(workloadGets, 2, "workload SSE refreshes shown workload once");

    // Switching window (7d -> 30d) fetches the new window once.
    subscribe(core, conn, 2, { topic: "usageWorkload", scope: "ws", days: 30 });
    await host.time.pass(200);
    assert.equal(workloadGets, 3, "switching workload window fetches the new range once");
  } finally {
    core.close();
  }
});

test("usageWorkload persists snapshots (bounded to 4), renders on cold open & offline, still refreshes online once, ignores 404 overwrite, and preserves overview/usage cache", async () => {
  let workloadGets = 0;
  let replyMode: "ok" | "ok-updated" | "404" | "503" = "ok";
  let accountSql: Sql | null = null;
  let inHook = false;
  const { host, core, push } = await started(base(), 0, undefined, (s) => {
    s.host.openDbHook = (name) => {
      if (inHook) return null;
      inHook = true;
      try {
        const db = Effect.runSync(s.host.openDb(name));
        if (name !== "device") accountSql = db;
        return db;
      } finally {
        inHook = false;
      }
    };
    stationReplies(s.host, (req) => {
      if (!req.url.includes("/usage/workload?")) return undefined;
      workloadGets++;
      if (replyMode === "404") return status(404, { error: "not found" });
      if (replyMode === "503") return status(503, { error: "offline" });
      const url = new URL(req.url);
      const from = Number(url.searchParams.get("from"));
      const to = Number(url.searchParams.get("to"));
      const stepMs = Number(url.searchParams.get("stepMs"));
      return makeStationWorkload({ from, to, stepMs }, s.host.nowMs(), {
        cpus: 8,
        memGb: 32,
        agentMilli: replyMode === "ok-updated" ? 2000 : 1000,
        jobMilli: 0,
        taskMilli: 0,
        peak: replyMode === "ok-updated" ? 2 : 1,
        cpuMilli: 2000,
        memGbUsed: 8,
        complete: true,
      });
    });
  });
  const stationAddr = "ws/st";
  try {
    const conn = core.connect();
    const values = new Map<number, unknown>();
    // Subscribe to 6 distinct windows so pruning to 4 is exercised.
    subscribe(core, conn, 1, { topic: "usageWorkload", scope: "ws", days: 7 });
    await host.time.pass(200);
    apply(host, values);
    assert.equal(workloadGets, 1);
    assert.equal((v(values, 1) as J).empty, false);

    const days = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"];
    for (let i = 0; i < days.length; i++) {
      subscribe(core, conn, 10 + i, { topic: "usageWorkload", scope: "ws", days: 7, day: days[i] });
      await host.time.pass(200);
    }
    const db = accountSql as Sql | null;
    assert.ok(db !== null, "captured account SQLite handle");
    const keptRows = db.all(
      "SELECT kind FROM station WHERE address = ? AND kind >= ? AND kind < ?",
      [stationAddr, "memory\nworkload\n", "memory\nworkload\x0b"],
    );
    assert.ok(keptRows.length <= 4, `expected at most 4 persisted workload windows, got ${keptRows.length}`);
    assert.ok(keptRows.length >= 1, "expected persisted workload windows in station table");

    // Subscribe to 30d so 30d is among the 4 persisted windows, and verify overview is untouched.
    subscribe(core, conn, 20, { topic: "usageWorkload", scope: "ws", days: 30 });
    await host.time.pass(200);
    const ovRows = db.all("SELECT 1 FROM station WHERE address = ? AND kind = 'overview'", [stationAddr]);
    assert.equal(ovRows.length, 1, "overview doc preserved");

    // 404 must NOT overwrite the persisted 30d snapshot on disk.
    const win30 = workloadWindow(30, undefined, host.nowMs(), (ms) => host.utcOffsetMin(ms));
    const kind30 = `memory\nworkload\n${win30.from}\n${win30.to}\n${win30.stepMs}`;
    const before404 = db.all("SELECT json FROM station WHERE address = ? AND kind = ?", [stationAddr, kind30]);
    assert.equal(before404.length, 1, "30d snapshot persisted before 404");

    replyMode = "404";
    push("workload", {});
    await host.time.pass(200);
    const after404 = db.all("SELECT json FROM station WHERE address = ? AND kind = ?", [stationAddr, kind30]);
    assert.deepEqual(after404, before404, "404 unsupported must not overwrite persisted snapshot on disk");
  } finally {
    core.close();
  }

  // Cold open on the same persisted host DB:
  // 1) Even when station returns 503/offline, cold open renders the persisted snapshot immediately.
  replyMode = "503";
  const offlineCore = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  try {
    await host.time.pass(200);
    const conn = offlineCore.connect();
    const values = new Map<number, unknown>();
    subscribe(offlineCore, conn, 1, { topic: "usageWorkload", scope: "ws", days: 30 });
    await host.time.pass(50);
    apply(host, values);
    const first = v(values, 1) as J;
    assert.equal(first.empty, false, "cold open renders persisted workload snapshot immediately on frame 1");
  } finally {
    offlineCore.close();
  }

  // 2) Online cold open renders persisted snapshot AND still triggers exactly 1 live background refresh.
  replyMode = "ok-updated";
  const getsBeforeCold = workloadGets;
  const coldCore = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  try {
    await host.time.pass(200);
    const conn = coldCore.connect();
    const values = new Map<number, unknown>();
    subscribe(coldCore, conn, 1, { topic: "usageWorkload", scope: "ws", days: 30 });
    await host.time.pass(200);
    apply(host, values);
    const first = v(values, 1) as J;
    assert.equal(first.empty, false, "online cold open renders workload snapshot");
    assert.equal(workloadGets, getsBeforeCold + 1, "online cold open still triggers exactly 1 live refresh");
  } finally {
    coldCore.close();
  }
});

/// The account database the core opens (its `device` one apart), and a count of the batch reads of workload windows.
function accountSqlOf(s: { host: FakeHost }): () => Sql {
  let sql: Sql | null = null;
  let inHook = false;
  s.host.openDbHook = (name) => {
    if (inHook) return null;
    inHook = true;
    try {
      const db = Effect.runSync(s.host.openDb(name));
      if (name !== "device") sql = db;
      return db;
    } finally {
      inHook = false;
    }
  };
  return () => sql!;
}

const workloadOf = (win: { from: number; to: number; stepMs: number }, now: number, agentMilli = 1000): J =>
  makeStationWorkload(win, now, { cpus: 8, memGb: 32, agentMilli, jobMilli: 0, taskMilli: 0, peak: 1, cpuMilli: 2000, memGbUsed: 8, complete: true });

const stationWindowSql = "SELECT address, json FROM station WHERE kind = ? AND kind >= 'memory' AND kind < 'memorz' AND address >= ? AND address < ?";

for (const kept of [true, false]) {
  test(`usageWorkload over 20 stations answering apart reads the workspace's kept windows once, and a kept curve waits for its station's cold /usage (kept=${kept})`, async () => {
    let accountSql: () => Sql = () => { throw new Error("no account db"); };
    const { host, core, push } = await started(base(), 0, undefined, (s) => {
      s.cloud.also = { stations: Array.from({ length: 20 }, (_, i) => ({ id: i === 0 ? "st" : `st${i}`, name: `studio${i}`, online: true, last_seen: null })) };
      accountSql = accountSqlOf(s);
    });
    const db = accountSql();
    const win = workloadWindow(7, undefined, host.nowMs(), (ms) => host.utcOffsetMin(ms));
    let batchReads = 0;
    let batchRows = 0;
    const all = db.all.bind(db);
    db.all = (q: string, ...args: unknown[]) => {
      // deno-lint-ignore no-explicit-any
      const rows = (all as any)(q, ...args);
      if (q === stationWindowSql) {
        batchReads++;
        batchRows += rows.length;
      }
      return rows;
    };
    if (kept) {
      for (let i = 0; i < 20; i++) {
        db.run("INSERT INTO station (address,kind,json,confirmed) VALUES (?,?,?,?)", [
          i === 0 ? "ws/st" : `ws/st${i}`,
          `memory\nworkload\n${win.from}\n${win.to}\n${win.stepMs}`,
          JSON.stringify(workloadOf(win, host.nowMs())),
          host.nowMs(),
        ]);
      }
    }
    // (every station's /usage held unanswered; each workload answered 100 ms apart from the last)
    let workloadGets = 0;
    let seq = 0;
    for (const method of ["fetch", "fetchStream"] as const) {
      const orig = host[method].bind(host);
      // deno-lint-ignore no-explicit-any
      (host as any)[method] = (req: { url: string }) => {
        if (req.url.includes("/usage?")) return Effect.never;
        // deno-lint-ignore no-explicit-any
        if (req.url.includes("/usage/workload?")) return Effect.andThen(Effect.sleep(++seq * 100), (orig as any)(req));
        // deno-lint-ignore no-explicit-any
        return (orig as any)(req);
      };
    }
    stationReplies(host, (req) => {
      if (!req.url.includes("/usage/workload?")) return undefined;
      workloadGets++;
      return workloadOf(win, host.nowMs(), 1000 + workloadGets);
    });
    try {
      const conn = core.connect();
      subscribe(core, conn, 1, { topic: "usage", scope: "ws", days: 7 });
      subscribe(core, conn, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
      for (let i = 0; i < 22; i++) await host.time.pass(100);
      const values = new Map<number, unknown>();
      apply(host, values);
      assert.equal(batchReads, 1, "the workspace's kept windows read once however the stations answer");
      assert.equal(batchRows, kept ? 20 : 0);
      // Kept or not, a station's window waits for its /usage read (out, or waiting its turn): the two never race.
      assert.equal(workloadGets, 0, "a window is read only after its station's /usage answers");
      if (kept) assert.equal(((v(values, 2) as J).stations as unknown[]).length > 0, true, "the kept curves show meanwhile");
      assert.ok(core.inner.stations.usageSlots.peak <= 3, `at most 3 /usage reads out at once, got ${core.inner.stations.usageSlots.peak}`);
      push("workload", {});
      await host.time.pass(300);
      assert.equal(batchReads, 1, "a station's answer written back reads nothing again");
    } finally {
      core.close();
    }
  });
}

test("usageWorkload keeps the latest 4 windows a station on disk, a window answered again within a minute included", async () => {
  let accountSql: () => Sql = () => { throw new Error("no account db"); };
  let updated = false;
  let down = false;
  const { host, core, push } = await started(base(), 0, undefined, (s) => {
    accountSql = accountSqlOf(s);
    stationReplies(s.host, (req) => {
      if (!req.url.includes("/usage/workload?")) return undefined;
      if (down) return status(503, { error: "offline" });
      const url = new URL(req.url);
      const win = { from: Number(url.searchParams.get("from")), to: Number(url.searchParams.get("to")), stepMs: Number(url.searchParams.get("stepMs")) };
      return workloadOf(win, s.host.nowMs(), updated ? 2000 : 1000);
    });
  });
  const db = accountSql();
  const kept = () => db.all("SELECT kind FROM station WHERE kind LIKE 'memory' || char(10) || 'workload%'", []).length;
  try {
    const conn = core.connect();
    const day = async (i: number) => {
      subscribe(core, conn, i, { topic: "usageWorkload", scope: "ws", days: 7, day: `2026-01-0${i}` });
      await host.time.pass(200);
      core.receive(conn, { kind: "unsubscribe", id: i, unsubscribe: true } as never);
    };
    // (the first day answered again within a minute: its second write waits out KEEP_MS)
    subscribe(core, conn, 1, { topic: "usageWorkload", scope: "ws", days: 7, day: "2026-01-01" });
    await host.time.pass(200);
    updated = true;
    push("workload", {});
    await host.time.pass(200);
    core.receive(conn, { kind: "unsubscribe", id: 1, unsubscribe: true } as never);
    for (let i = 2; i <= 5; i++) await day(i);
    down = true;
    const days = () =>
      db.all("SELECT kind FROM station WHERE kind LIKE 'memory' || char(10) || 'workload%' ORDER BY kind", []).map((r) => new Date(Number(String(r[0]).split("\n")[2])).toISOString().slice(0, 10));
    assert.deepEqual(days(), ["2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"], "the latest 4 windows seen are kept");
    await host.time.pass(61_000);
    assert.equal(kept(), 4);
    assert.deepEqual(days(), ["2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"], "nothing written later brings an older window back");
  } finally {
    core.close();
  }
});

test("usageWorkload never keeps a station's answer that is not an object over a kept window", async () => {
  let accountSql: () => Sql = () => { throw new Error("no account db"); };
  const { host, core } = await started(base(), 0, undefined, (s) => {
    accountSql = accountSqlOf(s);
  });
  const db = accountSql();
  const win = workloadWindow(7, undefined, host.nowMs(), (ms) => host.utcOffsetMin(ms));
  const kind = `memory\nworkload\n${win.from}\n${win.to}\n${win.stepMs}`;
  const before = JSON.stringify(workloadOf(win, host.nowMs()));
  db.run("INSERT INTO station(address,kind,json,confirmed) VALUES(?,?,?,?)", ["ws/st", kind, before, host.nowMs()]);
  let gets = 0;
  stationReplies(host, (req) => {
    if (!req.url.includes("/usage/workload?")) return undefined;
    gets++;
    return [];
  });
  try {
    const conn = core.connect();
    subscribe(core, conn, 1, { topic: "usageWorkload", scope: "ws", days: 7 });
    await host.time.pass(200);
    assert.equal(gets, 1);
    assert.deepEqual(db.all("SELECT json FROM station WHERE address = ? AND kind = ?", ["ws/st", kind]).map((r) => r[0]), [before]);
    const values = new Map<number, unknown>();
    apply(host, values);
    assert.equal((v(values, 1) as J).empty, false, "the kept curve still shows");
  } finally {
    core.close();
  }
});

test("usageWorkload reads a kept curve's window once its station's cold /usage has answered, never beside it", async () => {
  let accountSql: () => Sql = () => { throw new Error("no account db"); };
  const { host, core } = await started(base(), 0, undefined, (s) => {
    accountSql = accountSqlOf(s);
  });
  const db = accountSql();
  const win = workloadWindow(7, undefined, host.nowMs(), (ms) => host.utcOffsetMin(ms));
  db.run("INSERT INTO station(address,kind,json,confirmed) VALUES(?,?,?,?)", [
    "ws/st",
    `memory\nworkload\n${win.from}\n${win.to}\n${win.stepMs}`,
    JSON.stringify(workloadOf(win, host.nowMs())),
    host.nowMs(),
  ]);
  const log: string[] = [];
  for (const method of ["fetch", "fetchStream"] as const) {
    const orig = host[method].bind(host);
    // deno-lint-ignore no-explicit-any
    (host as any)[method] = (req: { url: string }) => {
      if (req.url.includes("/usage?")) {
        log.push(`usage asked ${host.nowMs()}`);
        // deno-lint-ignore no-explicit-any
        return Effect.andThen(Effect.sleep(500), Effect.tap((orig as any)(req), () => Effect.sync(() => log.push(`usage answered ${host.nowMs()}`))));
      }
      if (req.url.includes("/usage/workload?")) log.push(`workload asked ${host.nowMs()}`);
      // deno-lint-ignore no-explicit-any
      return (orig as any)(req);
    };
  }
  stationReplies(host, (req) => (req.url.includes("/usage/workload?") ? workloadOf(win, host.nowMs(), 3000) : undefined));
  try {
    const conn = core.connect();
    subscribe(core, conn, 1, { topic: "usage", scope: "ws", days: 7 });
    subscribe(core, conn, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
    await host.time.pass(300);
    assert.equal(log.filter((l) => l.startsWith("workload")).length, 0, `nothing beside the cold /usage: ${log.join(", ")}`);
    await host.time.pass(700);
    const workloads = log.filter((l) => l.startsWith("workload"));
    assert.equal(workloads.length, 1, `read once after: ${log.join(", ")}`);
    const answered = log.findIndex((l) => l.startsWith("usage answered"));
    assert.ok(answered >= 0 && answered < log.indexOf(workloads[0]!), `after /usage answered: ${log.join(", ")}`);
  } finally {
    core.close();
  }
});

async function reconnectUsage(mode: "snapshot" | "resume" | "replace") {
  const resume = mode === "resume";
  const overlap = mode === "replace";
  const s = await started(base(), 0, undefined, ({ gate }) => {
    gate.marks = true;
    gate.resumes = resume;
  });
  const { host, core } = s;
  const { stations, data } = core.inner;
  const station = "ws/st";
  const win = workloadWindow(7, undefined, host.nowMs(), (ms) => host.utcOffsetMin(ms));
  const log: string[] = [];
  const oldDone = Deferred.makeUnsafe<void>();
  const answer = Deferred.makeUnsafe<void>();
  const stream = stations.requests.stream.bind(stations.requests);
  let initial = true;
  stations.requests.stream = (...args) => {
    const request = stream(...args);
    if (!args[1].startsWith("/usage?")) return request;
    log.push("usage");
    if (!initial) return Effect.andThen(Deferred.await(answer), request);
    if (!overlap) return request;
    // Hold the interrupted request's cleanup until its replacement has started.
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.andThen(Deferred.await(oldDone), Effect.sync(() => { log.push("old closed"); })));
      const reply = yield* request;
      return { ...reply, body: { take: Effect.never } };
    });
  };
  stationReplies(host, (req) => {
    if (req.url.includes("/usage/workload?")) {
      log.push("workload");
      return workloadOf(win, host.nowMs());
    }
    // A refusal leaves usage due when the stream resumes.
    if (req.url.includes("/usage?")) return initial && !overlap ? status(404, {}) : { rows: [] };
    return undefined;
  });
  try {
    const ui = core.connect();
    subscribe(core, ui, 1, { topic: "stationWorkload", station, from: win.from, to: win.to, stepMs: win.stepMs });
    await host.settle();
    assert.ok(data.stationMemory(station, workloadKey(win.from, win.to, win.stepMs)), "window persisted");
    subscribe(core, ui, 2, { topic: "stationUsage", station });
    await host.settle();
    assert.deepEqual(log, ["workload", "usage"]);
    initial = false;
    log.length = 0;
    const old = stations.link(station)!;
    const streams = s.streams.length;
    if (overlap) {
      const topic = { topic: "workspace", workspace: "ws" } as const;
      const workspace = data.shared(topic);
      data.update(topic, (w) => ({ ...(w as object), stations: [] }));
      stations.reconcile();
      await host.settle();
      assert.equal(stations.link(station), undefined);
      data.set(topic, workspace);
      stations.reconcile();
      await host.settle();
      assert.notEqual(stations.link(station), old);
    } else {
      assert.equal(old.usageCurrent, false);
      s.end();
      await host.time.pass(3_000, 50);
    }
    assert.ok(s.streams.length > streams, "station stream reopened");
    if (resume) assert.ok(s.streams.at(-1)!.path.includes("since="), "stream resumed");
    assert.deepEqual(log, ["usage"]);
    if (overlap) {
      Deferred.doneUnsafe(oldDone, Effect.void);
      await host.settle();
      assert.deepEqual(log, ["usage", "old closed"]);
    }
    Deferred.doneUnsafe(answer, Effect.void);
    await host.settle();
    assert.deepEqual(log, overlap ? ["usage", "old closed", "workload"] : ["usage", "workload"]);
  } finally {
    Deferred.doneUnsafe(oldDone, Effect.void);
    Deferred.doneUnsafe(answer, Effect.void);
    core.close();
  }
}

test("usageWorkload waits for usage on snapshot and resume even when subscribed first", async () => {
  await reconnectUsage("snapshot");
  await reconnectUsage("resume");
});

test("usageWorkload stays behind the replacement usage read when the old link finishes closing", async () => {
  await reconnectUsage("replace");
});

for (const apart of [0, 5]) {
  test(`usageWorkload shows the new curve of all five windows one station's pages show at once, its answers ${apart} ms apart, and keeps the latest 4 on disk`, async () => {
    let accountSql: () => Sql = () => { throw new Error("no account db"); };
    let updated = false;
    const { host, core, push } = await started(base(), 0, undefined, (s) => {
      accountSql = accountSqlOf(s);
      stationReplies(s.host, (req) => {
        if (!req.url.includes("/usage/workload?")) return undefined;
        const url = new URL(req.url);
        const win = { from: Number(url.searchParams.get("from")), to: Number(url.searchParams.get("to")), stepMs: Number(url.searchParams.get("stepMs")) };
        return workloadOf(win, s.host.nowMs(), updated ? 2000 : 1000);
      });
    });
    const db = accountSql();
    let k = 0;
    if (apart > 0) {
      for (const method of ["fetch", "fetchStream"] as const) {
        const orig = host[method].bind(host);
        // deno-lint-ignore no-explicit-any
        (host as any)[method] = (req: { url: string }) =>
          // deno-lint-ignore no-explicit-any
          req.url.includes("/usage/workload?") ? Effect.andThen(Effect.sleep(++k * apart), (orig as any)(req)) : (orig as any)(req);
      }
    }
    try {
      const conn = core.connect();
      for (let d = 1; d <= 5; d++) {
        subscribe(core, conn, d, { topic: "usageWorkload", scope: "ws", days: 7, day: `2026-01-0${d}` });
        await host.time.pass(200);
      }
      const values = new Map<number, unknown>();
      const shown = () => {
        apply(host, values);
        return [1, 2, 3, 4, 5].map((d) => (((v(values, d) as J).stations as J[])[0] as J).peakText as string);
      };
      assert.ok(shown().every((t) => t.includes("1")), `before: ${shown()}`);
      updated = true;
      push("workload", {});
      await host.time.pass(200);
      assert.ok(shown().every((t) => t.includes("2")), `every window shown has its new curve: ${shown()}`);
      await host.time.pass(1_000);
      assert.ok(shown().every((t) => t.includes("2")), `and keeps it: ${shown()}`);
      assert.equal(db.all("SELECT kind FROM station WHERE kind LIKE 'memory' || char(10) || 'workload%'", []).length, 4);
    } finally {
      core.close();
    }
  });
}

test("usageWorkload opened again offline shows the curve last answered, however soon after the one before it came", async () => {
  let accountSql: () => Sql = () => { throw new Error("no account db"); };
  let mode: "first" | "second" | "down" = "first";
  const { host, core, push } = await started(base(), 0, undefined, (s) => {
    accountSql = accountSqlOf(s);
    stationReplies(s.host, (req) => {
      if (!req.url.includes("/usage/workload?")) return undefined;
      if (mode === "down") return status(503, { error: "offline" });
      const url = new URL(req.url);
      const win = { from: Number(url.searchParams.get("from")), to: Number(url.searchParams.get("to")), stepMs: Number(url.searchParams.get("stepMs")) };
      return workloadOf(win, s.host.nowMs(), mode === "second" ? 2000 : 1000);
    });
  });
  const db = accountSql();
  const win = workloadWindow(7, undefined, host.nowMs(), (ms) => host.utcOffsetMin(ms));
  const kind = `memory\nworkload\n${win.from}\n${win.to}\n${win.stepMs}`;
  try {
    const conn = core.connect();
    subscribe(core, conn, 1, { topic: "usageWorkload", scope: "ws", days: 7 });
    await host.time.pass(200);
    mode = "second";
    push("workload", {});
    await host.time.pass(200);
    assert.deepEqual(db.all("SELECT json_extract(json, '$.buckets[0].agentAvgMilli') FROM station WHERE kind = ?", [kind]).map((r) => r[0]), [2000], "the second answer is kept at once");
  } finally {
    core.close();
  }
  mode = "down";
  const again = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  try {
    await host.time.pass(200);
    subscribe(again, again.connect(), 2, { topic: "usageWorkload", scope: "ws", days: 7 });
    await host.time.pass(200);
    const values = new Map<number, unknown>();
    apply(host, values);
    assert.ok(String((((v(values, 2) as J).stations as J[])[0] as J).peakText).includes("2"), "the curve last answered");
  } finally {
    again.close();
  }
});

test("usageWorkload reads the kept windows of 80 stations in one statement", async () => {
  let accountSql: () => Sql = () => { throw new Error("no account db"); };
  const { host, core } = await started(base(), 0, undefined, (s) => {
    s.cloud.also = { stations: Array.from({ length: 80 }, (_, i) => ({ id: i === 0 ? "st" : `st${i}`, name: `studio${i}`, online: false, last_seen: null })) };
    accountSql = accountSqlOf(s);
  });
  const db = accountSql();
  const win = workloadWindow(7, undefined, host.nowMs(), (ms) => host.utcOffsetMin(ms));
  for (let i = 0; i < 80; i += 2) {
    db.run("INSERT INTO station (address,kind,json,confirmed) VALUES (?,?,?,?)", [
      i === 0 ? "ws/st" : `ws/st${i}`, `memory\nworkload\n${win.from}\n${win.to}\n${win.stepMs}`, JSON.stringify(workloadOf(win, host.nowMs())), host.nowMs(),
    ]);
  }
  let reads = 0;
  let rows = 0;
  const all = db.all.bind(db);
  db.all = (q: string, ...args: unknown[]) => {
    // deno-lint-ignore no-explicit-any
    const got = (all as any)(q, ...args);
    if (q === stationWindowSql) {
      reads++;
      rows += got.length;
    }
    return got;
  };
  try {
    const conn = core.connect();
    subscribe(core, conn, 1, { topic: "usageWorkload", scope: "ws", days: 7 });
    await host.time.pass(300);
    assert.equal(reads, 1);
    assert.equal(rows, 40);
  } finally {
    core.close();
  }
});

test("an upgraded account seeks an empty workload window in the same steps at 5 and 50 stations", async (t) => {
  const { printOf, SqlMeter } = await import("../src/hosts/sql-meter.ts");
  const { WasmSql, wasmCapiOf } = await import("../src/hosts/wasm-sql.ts");
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const measure = (count: number) => {
    const meter = new SqlMeter();
    const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as never, wasmCapiOf(sqlite3), meter);
    const kind = "memory\nworkload\n1";
    const stations = Array.from({ length: count }, (_, i) => "ws/st" + i);
    migrate(sql);
    sql.exec("DROP INDEX station_memory_kind_address");
    for (const station of stations) {
      sql.run("INSERT INTO station (address, kind, json) VALUES (?, ?, '{}')", [station, kind + "0"]);
      sql.run("INSERT INTO station (address, kind, json) VALUES (?, ?, '{}')", [station.replace("ws/", "ws0/"), kind]);
    }
    const runner = new Runner(new FakeHost().time.clock);
    const db = new AccountDb("sub", "test", sql, runner, chatDerive);
    try {
      const plan = sql.all("EXPLAIN QUERY PLAN " + stationWindowSql, [kind, "ws/", "ws0"]);
      assert.match(String(plan), /SEARCH station USING INDEX station_memory_kind_address/);
      const usagePlan = sql.all("EXPLAIN QUERY PLAN SELECT address FROM station WHERE kind = 'usage' AND address IN (SELECT value FROM json_each(?))", [JSON.stringify(stations)]);
      assert.match(String(usagePlan), /USING COVERING INDEX sqlite_autoindex_station_1/);
      meter.table(true);
      db.preloadWorkspaceStationDocs("ws", kind, stations);
      const { entries } = meter.table(true);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].fp, printOf(stationWindowSql).fp);
      assert.equal(entries[0].calls, 1);
      assert.equal(entries[0].fullscan, 0);
      assert.ok(entries[0].steps > 0);
      db.preloadWorkspaceStationDocs("ws", kind, stations);
      for (const station of stations) assert.equal(db.stationDoc(station, kind), undefined);
      assert.deepEqual(meter.table(true).entries, []);
      return entries[0].steps;
    } finally {
      db.close();
      runner.shutdown();
    }
  };
  const small = measure(5);
  const large = measure(50);
  t.diagnostic("empty workload window VM steps at 5 and 50 stations: " + small + ", " + large);
  assert.equal(large, small);
});

test("workload windows survive LRU eviction and track writes, pruning, station removal and rollback", () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"));
  const runner = new Runner(new FakeHost().time.clock);
  const db = new AccountDb("sub", "test", sql, runner, chatDerive);
  const prefix = "memory\nworkload\n";
  const kind = prefix + "1";
  const put = (station: string, n: number) => db.putStationDoc(station, kind, { n }, n, null, false);
  const all = sql.all.bind(sql);
  let reads = 0;
  sql.all = (q, params) => {
    reads++;
    return all(q, params);
  };
  try {
    put("ws/a", 1);
    put("ws0/a", 2);
    const preload = () => db.preloadWorkspaceStationDocs("ws", kind, ["ws/a", "ws/b"]);
    preload();
    db.preloadWorkspaceStationDocs("ws0", kind, ["ws0/a"]);
    const saved = db.stationDoc("ws/a", kind);
    assert.deepEqual(saved, { n: 1 });
    for (let i = 0; i < 4200; i++) db.putAccountDoc("noise" + i, { i }, null, null);
    reads = 0;
    preload();
    assert.equal(db.stationDoc("ws/a", kind), saved);
    assert.equal(db.stationDoc("ws/b", kind), undefined);
    assert.deepEqual(db.stationDoc("ws0/a", kind), { n: 2 });
    assert.equal(reads, 0);
    db.preloadWorkspaceStationDocs("", kind, []);
    put("ws/a", 3);
    put("ws/b", 4);
    put("ws/new", 5);
    db.commitNow();
    reads = 0;
    assert.deepEqual(db.stationDoc("ws/a", kind), { n: 3 });
    assert.deepEqual(db.stationDoc("ws/b", kind), { n: 4 });
    assert.deepEqual(db.stationDoc("ws/new", kind), { n: 5 });
    assert.equal(reads, 0);
    db.putStationDoc("ws/a", prefix + "2", {}, 6, null, false);
    db.boundStationDocs("ws/a", prefix, 1);
    db.dropStationDoc("ws/b", kind, null);
    db.forgetStation("ws/new");
    reads = 0;
    for (const addr of ["ws/a", "ws/b", "ws/new"]) assert.equal(db.stationDoc(addr, kind), undefined);
    assert.deepEqual(db.stationDoc("ws0/a", kind), { n: 2 });
    assert.equal(reads, 0);
    db.commitNow();
    put("ws/a", 7);
    db.dropWorkspaceStationDocs("ws0", prefix);
    assert.deepEqual(db.stationDoc("ws/a", kind), { n: 7 });
    assert.equal(db.stationDoc("ws0/a", kind), undefined);
    const exec = sql.exec.bind(sql);
    sql.exec = (q) => {
      if (q === "COMMIT") throw new SqlError("disk full", "full");
      exec(q);
    };
    db.commitNow();
    sql.exec = exec;
    assert.equal(db.stationDoc("ws/a", kind), undefined);
    assert.deepEqual(db.stationDoc("ws0/a", kind), { n: 2 });
  } finally {
    db.close();
    runner.shutdown();
  }
});
