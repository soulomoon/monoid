import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import { usageWorkloadView, workloadWindow } from "../src/views/usage-workload.ts";
import { apply, subscribe, v } from "./helpers.ts";
import { base, session, started, stationReplies } from "./station-fixture.ts";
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
