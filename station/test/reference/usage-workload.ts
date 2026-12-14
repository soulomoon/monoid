// Reference TypeScript implementation of `usageWorkload` matching `stillfail-pion`
// and `pion/station/packages/readops_local/src/usageworkload.pion` byte-for-byte.
import { JOB_ENDED_TIME_PENDING, hasJobEndedTime, jobEndedTimeReady } from "../../src/store/job-ended-time.ts";
import { jobWorkloadEndedReady } from "../../src/store/job-workload-ended.ts";
import { turnWorkloadEndedReady } from "../../src/store/turn-workload-ended.ts";
import { type InWorkspace, remoteWs, sees } from "../../src/store/rows.ts";
import type { Json, Store } from "./store.ts";
import { HttpError } from "./views.ts";

const QUARTER_MS = 900_000n;

type Span = { start: bigint; end: bigint };
type SweepEvent = { at: bigint; kind: 0 | 1 | 2; delta: 1 | -1 };

function mergeIntervals(spans: Span[]): Span[] {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
  const out: Span[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const s = sorted[i]!;
    const last = out[out.length - 1]!;
    if (s.start <= last.end) {
      if (s.end > last.end) last.end = s.end;
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

const max64 = (a: bigint, b: bigint) => (a >= b ? a : b);
const min64 = (a: bigint, b: bigint) => (a <= b ? a : b);

function parseBig(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^[+-]?\d+$/.test(v)) return BigInt(v);
  throw new HttpError(400, "invalid integer");
}

export function usageWorkload(store: Store, args: Record<string, unknown>): Json {
  const fromMs = parseBig(args.from);
  const toMs = parseBig(args.to);
  const stepMs = parseBig(args.stepMs);
  const rawAsOf = parseBig(args.asOf);
  if (
    stepMs < QUARTER_MS ||
    stepMs % QUARTER_MS !== 0n ||
    fromMs % QUARTER_MS !== 0n ||
    toMs % QUARTER_MS !== 0n ||
    toMs <= fromMs ||
    toMs - fromMs > 35n * 86_400_000n ||
    (toMs - fromMs + stepMs - 1n) / stepMs > 160n
  ) {
    throw new HttpError(400, "invalid workload window");
  }
  const effAsOf = max64(fromMs, min64(toMs, rawAsOf));
  const viewer = (args.viewer as InWorkspace | null | undefined) ?? null;
  const viewerWs = viewer?.workspace ?? "";
  const viewerHome = viewer?.home !== false;
  const seesWs = (ws: string | null): boolean => (viewer !== null ? sees(viewer, ws) : ws === null);
  const db = store.db;

  const sessionVisCache = new Map<string, boolean>();
  const bySession = new Map<string, Span[]>();

  if (effAsOf > fromMs) {
    if (turnWorkloadEndedReady(db)) {
      const endedTurns = db
        .prepare(
          `SELECT w.session_key, w.started_at, w.ended_at, s.ws
           FROM turn_workload_ended w JOIN sessions s ON s.key = w.session_key
           WHERE w.ended_at > ? AND w.started_at < ?`,
        )
        .all(fromMs, effAsOf) as { session_key: string; started_at: number | bigint; ended_at: number | bigint; ws: string | null }[];
      for (const r of endedTurns) {
        if (!seesWs(r.ws)) continue;
        const s0 = BigInt(r.started_at);
        const e0 = BigInt(r.ended_at);
        if (e0 <= s0) continue;
        const cs = max64(fromMs, s0);
        const ce = min64(effAsOf, e0);
        if (ce > cs) {
          let arr = bySession.get(r.session_key);
          if (arr === undefined) {
            arr = [];
            bySession.set(r.session_key, arr);
          }
          arr.push({ start: cs, end: ce });
        }
      }
    } else {
      const endedTurns = db
        .prepare(
          `SELECT t.session_key, t.kind, t.started_at, t.ended_at, s.ws
           FROM turns t INDEXED BY turns_ended JOIN sessions s ON s.key = t.session_key
           WHERE t.ended_at > ? AND t.started_at < ? AND t.id IS NOT NULL`,
        )
        .all(fromMs, effAsOf) as { session_key: string; kind: string; started_at: number | bigint; ended_at: number | bigint; ws: string | null }[];
      for (const r of endedTurns) {
        if (!seesWs(r.ws)) continue;
        if (r.kind === "title") continue;
        const s0 = BigInt(r.started_at);
        const e0 = BigInt(r.ended_at);
        if (e0 <= s0) continue;
        const cs = max64(fromMs, s0);
        const ce = min64(effAsOf, e0);
        if (ce > cs) {
          let arr = bySession.get(r.session_key);
          if (arr === undefined) {
            arr = [];
            bySession.set(r.session_key, arr);
          }
          arr.push({ start: cs, end: ce });
        }
      }
    }

    const runningSessions = db
      .prepare("SELECT key, ws FROM sessions INDEXED BY sessions_running WHERE running = 1")
      .all() as { key: string; ws: string | null }[];
    const latestTurnStmt = db.prepare(
      "SELECT kind, started_at, ended_at FROM turns INDEXED BY turns_by_session WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    );
    for (const rs of runningSessions) {
      if (!seesWs(rs.ws)) continue;
      const lt = latestTurnStmt.get(rs.key) as { kind: string; started_at: number | bigint; ended_at: number | bigint | null } | undefined;
      if (lt !== undefined && lt.ended_at === null && lt.kind !== "title") {
        const s0 = BigInt(lt.started_at);
        if (s0 < effAsOf) {
          const cs = max64(fromMs, s0);
          if (effAsOf > cs) {
            let arr = bySession.get(rs.key);
            if (arr === undefined) {
              arr = [];
              bySession.set(rs.key, arr);
            }
            arr.push({ start: cs, end: effAsOf });
          }
        }
      }
    }
  }

  const agentSpans: Span[] = [];
  for (const spans of bySession.values()) {
    for (const m of mergeIntervals(spans)) agentSpans.push(m);
  }

  const hasRanAt = db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'ran_at' LIMIT 1").get() !== undefined;
  const hasRemoteRuns = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'remote_runs'").get() !== undefined;
  const jobCols = hasRanAt
    ? "id, session_key, port, state, pgid, exit_code, started_at, ended_at, restarts, watch, queued, ran_at"
    : "id, session_key, port, state, pgid, exit_code, started_at, ended_at, restarts, watch, queued, NULL AS ran_at";
  const sessWsStmt = db.prepare("SELECT ws FROM sessions WHERE key = ?");
  const remoteRunStmt = hasRemoteRuns ? db.prepare("SELECT at FROM remote_runs WHERE job = ? AND session = ?") : null;

  const checkJobVis = (sk: string): { vis: boolean; isRemote: boolean } => {
    if (sk.startsWith("remote:")) {
      const rw = remoteWs(sk);
      return { vis: rw !== null && viewerWs.length > 0 && rw === viewerWs, isRemote: true };
    }
    let vis = sessionVisCache.get(sk);
    if (vis === undefined) {
      const row = sessWsStmt.get(sk) as { ws: string | null } | undefined;
      vis = row !== undefined ? seesWs(row.ws) : viewerHome;
      sessionVisCache.set(sk, vis);
    }
    return { vis, isRemote: false };
  };

  const jobSpans: Span[] = [];
  const taskSpans: Span[] = [];
  let standingCount = 0;

  type JobRow = {
    id: string;
    session_key: string;
    port: number | bigint | null;
    state: string;
    pgid?: number | bigint | null;
    exit_code: number | bigint | null;
    started_at: number | bigint;
    ended_at: number | bigint | null;
    restarts: number | bigint | null;
    watch: number | bigint | null;
    queued?: number | bigint | null;
    ran_at: number | bigint | null;
  };

  const runningJobs = db.prepare(`SELECT ${jobCols} FROM jobs INDEXED BY jobs_state WHERE state = 'running'`).all() as JobRow[];
  for (const j of runningJobs) {
    const { vis, isRemote } = checkJobVis(j.session_key);
    if (!vis) continue;
    const queued = BigInt(j.queued ?? 0) !== 0n;
    const watch = BigInt(j.watch ?? 0) !== 0n;
    const hasPort = j.port !== null && j.port !== undefined;
    if (watch || hasPort) {
      if (!queued) standingCount++;
      continue;
    }
    const hasPgid = j.pgid !== null && j.pgid !== undefined;
    if (queued || !hasPgid || effAsOf <= fromMs) continue;
    const startedAt = BigInt(j.started_at);
    let rawStart: bigint | null = null;
    if (j.ran_at !== null && j.ran_at !== undefined) {
      rawStart = BigInt(j.ran_at);
    } else if (BigInt(j.restarts ?? 0) === 0n) {
      if (isRemote) {
        const rr = remoteRunStmt?.get(j.id, j.session_key) as { at: number | bigint } | undefined;
        rawStart = rr !== undefined ? max64(startedAt, BigInt(rr.at)) : startedAt;
      } else {
        rawStart = startedAt;
      }
    }
    if (rawStart !== null && rawStart < effAsOf) {
      const cs = max64(fromMs, rawStart);
      if (effAsOf > cs) (isRemote ? taskSpans : jobSpans).push({ start: cs, end: effAsOf });
    }
  }

  const exitedServices = db
    .prepare("SELECT session_key FROM jobs INDEXED BY jobs_up WHERE state = 'exited' AND port IS NOT NULL")
    .all() as { session_key: string }[];
  for (const s of exitedServices) {
    if (checkJobVis(s.session_key).vis) standingCount++;
  }

  if (effAsOf > fromMs) {
    if (jobWorkloadEndedReady(db)) {
      type WorkloadEndedRow = {
        id: string;
        is_remote: number | bigint;
        scope: string;
        rr_session: string | null;
        started_at: number | bigint;
        ended_at: number | bigint;
        ran_at: number | bigint | null;
        restarts: number | bigint;
        exited_or_code: number | bigint;
      };
      const rows = db
        .prepare(
          `SELECT id, is_remote, scope, rr_session, started_at, ended_at, ran_at, restarts, exited_or_code
           FROM job_workload_ended WHERE ended_at > ? AND started_at < ?`,
        )
        .all(fromMs, effAsOf) as WorkloadEndedRow[];
      for (const w of rows) {
        const isRemote = BigInt(w.is_remote) !== 0n;
        let vis: boolean;
        if (isRemote) {
          vis = viewerWs.length > 0 && w.scope.length > 0 && w.scope === viewerWs;
        } else {
          let cached = sessionVisCache.get(w.scope);
          if (cached === undefined) {
            const row = sessWsStmt.get(w.scope) as { ws: string | null } | undefined;
            cached = row !== undefined ? seesWs(row.ws) : viewerHome;
            sessionVisCache.set(w.scope, cached);
          }
          vis = cached;
        }
        if (!vis) continue;
        const endedAt = BigInt(w.ended_at);
        const startedAt = BigInt(w.started_at);
        let rawStart: bigint | null = null;
        if (w.ran_at !== null && w.ran_at !== undefined) {
          const ra = BigInt(w.ran_at);
          if (endedAt > ra) rawStart = ra;
        } else if (BigInt(w.restarts) === 0n) {
          if (isRemote) {
            const rr = w.rr_session !== null ? (remoteRunStmt?.get(w.id, w.rr_session) as { at: number | bigint } | undefined) : undefined;
            if (rr !== undefined) {
              const st = max64(startedAt, BigInt(rr.at));
              if (endedAt > st) rawStart = st;
            }
          } else if (endedAt > startedAt && BigInt(w.exited_or_code) !== 0n) {
            rawStart = startedAt;
          }
        }
        if (rawStart !== null) {
          const cs = max64(fromMs, rawStart);
          const ce = min64(effAsOf, endedAt);
          if (ce > cs) (isRemote ? taskSpans : jobSpans).push({ start: cs, end: ce });
        }
      }
    } else {
      let endedJobs: JobRow[];
      if (hasJobEndedTime(db)) {
        if (!jobEndedTimeReady(db)) throw new Error(JOB_ENDED_TIME_PENDING);
        const jcols = hasRanAt
          ? "j.id, j.session_key, j.port, j.state, j.exit_code, j.started_at, j.ended_at, j.restarts, j.watch, j.ran_at"
          : "j.id, j.session_key, j.port, j.state, j.exit_code, j.started_at, j.ended_at, j.restarts, j.watch, NULL AS ran_at";
        endedJobs = db
          .prepare(`SELECT ${jcols} FROM job_ended_by_time e CROSS JOIN jobs j ON j.id = e.id WHERE e.ended_at > ? AND j.started_at < ?`)
          .all(fromMs, effAsOf) as JobRow[];
      } else {
        if (db.prepare("SELECT 1 FROM jobs LIMIT 1 OFFSET 64").get() !== undefined) throw new Error(JOB_ENDED_TIME_PENDING);
        endedJobs = db.prepare(`SELECT ${jobCols} FROM jobs WHERE ended_at > ? AND started_at < ? LIMIT 64`).all(fromMs, effAsOf) as JobRow[];
      }

      for (const j of endedJobs) {
        if (BigInt(j.watch ?? 0) !== 0n || (j.port !== null && j.port !== undefined)) continue;
        const { vis, isRemote } = checkJobVis(j.session_key);
        if (!vis || j.ended_at === null || j.ended_at === undefined) continue;
        const endedAt = BigInt(j.ended_at);
        const startedAt = BigInt(j.started_at);
        let rawStart: bigint | null = null;
        if (j.ran_at !== null && j.ran_at !== undefined) {
          const ra = BigInt(j.ran_at);
          if (endedAt > ra) rawStart = ra;
        } else if (BigInt(j.restarts ?? 0) === 0n) {
          if (isRemote) {
            const rr = remoteRunStmt?.get(j.id, j.session_key) as { at: number | bigint } | undefined;
            if (rr !== undefined) {
              const st = max64(startedAt, BigInt(rr.at));
              if (endedAt > st) rawStart = st;
            }
          } else if (endedAt > startedAt && (j.state === "exited" || (j.exit_code !== null && j.exit_code !== undefined))) {
            rawStart = startedAt;
          }
        }
        if (rawStart !== null) {
          const cs = max64(fromMs, rawStart);
          const ce = min64(effAsOf, endedAt);
          if (ce > cs) (isRemote ? taskSpans : jobSpans).push({ start: cs, end: ce });
        }
      }
    }
  }

  let hostSince: number | null = null;
  let hostCpus = 0;
  let hostMemTotalKib = 0;
  type HostQ = {
    cpuLastAt: bigint;
    cpuUpMs: bigint;
    cpuCoreMs: bigint;
    cpuPeakMilli: bigint;
    memLastAt: bigint;
    memUpMs: bigint;
    memKibMs: bigint;
    memPeakKib: bigint;
  };
  const hostByQ = new Map<bigint, HostQ>();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_15m'").get() !== undefined) {
    const first = db.prepare("SELECT quarter FROM host_15m ORDER BY quarter ASC LIMIT 1").get() as { quarter: number | bigint } | undefined;
    if (first !== undefined) hostSince = Number(BigInt(first.quarter) * QUARTER_MS);
    const latest = db.prepare("SELECT cpus, mem_total_kib FROM host_15m ORDER BY quarter DESC LIMIT 1").get() as
      | { cpus: number | bigint; mem_total_kib: number | bigint }
      | undefined;
    if (latest !== undefined) {
      hostCpus = Number(latest.cpus);
      hostMemTotalKib = Number(latest.mem_total_kib);
    }
    const qFrom = fromMs / QUARTER_MS;
    const qTo = (toMs - 1n) / QUARTER_MS;
    const hrows = db
      .prepare(
        "SELECT quarter, cpu_last_at, cpu_up_ms, cpu_core_ms, cpu_peak_milli, mem_last_at, mem_up_ms, mem_kib_ms, mem_peak_kib FROM host_15m WHERE quarter >= ? AND quarter <= ? ORDER BY quarter ASC",
      )
      .all(qFrom, qTo) as Record<string, number | bigint>[];
    for (const hr of hrows) {
      const q = BigInt(hr.quarter!);
      hostByQ.set(q, {
        cpuLastAt: BigInt(hr.cpu_last_at!),
        cpuUpMs: BigInt(hr.cpu_up_ms!),
        cpuCoreMs: BigInt(hr.cpu_core_ms!),
        cpuPeakMilli: BigInt(hr.cpu_peak_milli!),
        memLastAt: BigInt(hr.mem_last_at!),
        memUpMs: BigInt(hr.mem_up_ms!),
        memKibMs: BigInt(hr.mem_kib_ms!),
        memPeakKib: BigInt(hr.mem_peak_kib!),
      });
    }
  }

  const buckets: Json[] = [];
  for (let b0 = fromMs; b0 < toMs; ) {
    const b1 = min64(toMs, b0 + stepMs);
    if (b0 >= effAsOf) {
      buckets.push({
        at: Number(b0),
        end: Number(b1),
        agentAvgMilli: 0,
        jobAvgMilli: 0,
        taskAvgMilli: 0,
        agentPeak: 0,
        jobPeak: 0,
        taskPeak: 0,
        totalPeak: 0,
        cpuAvgMilli: null,
        cpuPeakMilli: null,
        cpuComplete: false,
        memAvgKib: null,
        memPeakKib: null,
        memComplete: false,
      });
      b0 = b1;
      continue;
    }
    const effB1 = min64(b1, effAsOf);
    const denom = effB1 - b0;
    const events: SweepEvent[] = [];
    const addSpans = (spans: Span[], kind: 0 | 1 | 2): bigint => {
      let sum = 0n;
      for (const sp of spans) {
        const s = max64(b0, sp.start);
        const e = min64(effB1, sp.end);
        if (e > s) {
          sum += e - s;
          events.push({ at: s, kind, delta: 1 }, { at: e, kind, delta: -1 });
        }
      }
      return sum;
    };
    const agentMs = addSpans(agentSpans, 0);
    const jobMs = addSpans(jobSpans, 1);
    const taskMs = addSpans(taskSpans, 2);
    events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.delta - b.delta));

    let curA = 0;
    let curJ = 0;
    let curT = 0;
    let peakA = 0;
    let peakJ = 0;
    let peakT = 0;
    let peakTot = 0;
    for (let idx = 0; idx < events.length; ) {
      const tAt = events[idx]!.at;
      while (idx < events.length && events[idx]!.at === tAt) {
        const ev = events[idx]!;
        if (ev.kind === 0) curA += ev.delta;
        else if (ev.kind === 1) curJ += ev.delta;
        else curT += ev.delta;
        idx++;
      }
      if (curA > peakA) peakA = curA;
      if (curJ > peakJ) peakJ = curJ;
      if (curT > peakT) peakT = curT;
      if (curA + curJ + curT > peakTot) peakTot = curA + curJ + curT;
    }

    let sumCpuGuar = 0n;
    let sumCpuObsUp = 0n;
    let sumCpuCoreMs = 0n;
    let maxCpuPeak = 0n;
    let sumMemGuar = 0n;
    let sumMemObsUp = 0n;
    let sumMemKibMs = 0n;
    let maxMemPeak = 0n;

    const qStartIdx = b0 / QUARTER_MS;
    const qEndIdx = (effB1 - 1n) / QUARTER_MS;
    for (let q = qStartIdx; q <= qEndIdx; q++) {
      const qStart = q * QUARTER_MS;
      const effQEnd = min64((q + 1n) * QUARTER_MS, effAsOf);
      const qTarget = effQEnd - qStart;
      if (qTarget <= 0n) continue;
      const hr = hostByQ.get(q);
      if (hr === undefined) continue;

      if (hr.cpuLastAt <= effQEnd) {
        const cpuMissing = max64(0n, hr.cpuLastAt - qStart - hr.cpuUpMs);
        const cpuReached = max64(0n, hr.cpuLastAt - qStart);
        const cpuGuar = max64(0n, cpuReached - cpuMissing);
        const cpuObsUp = min64(hr.cpuUpMs, cpuReached);
        sumCpuGuar += cpuGuar;
        sumCpuObsUp += cpuObsUp;
        sumCpuCoreMs += hr.cpuCoreMs;
        if (cpuObsUp > 0n && hr.cpuPeakMilli > maxCpuPeak) maxCpuPeak = hr.cpuPeakMilli;
      }

      if (hr.memLastAt <= effQEnd) {
        const memMissing = max64(0n, hr.memLastAt - qStart - hr.memUpMs);
        const memReached = max64(0n, hr.memLastAt - qStart);
        const memGuar = max64(0n, memReached - memMissing);
        const memObsUp = min64(hr.memUpMs, memReached);
        sumMemGuar += memGuar;
        sumMemObsUp += memObsUp;
        sumMemKibMs += hr.memKibMs;
        if (memObsUp > 0n && hr.memPeakKib > maxMemPeak) maxMemPeak = hr.memPeakKib;
      }
    }

    buckets.push({
      at: Number(b0),
      end: Number(b1),
      agentAvgMilli: Number((agentMs * 1000n + denom / 2n) / denom),
      jobAvgMilli: Number((jobMs * 1000n + denom / 2n) / denom),
      taskAvgMilli: Number((taskMs * 1000n + denom / 2n) / denom),
      agentPeak: peakA,
      jobPeak: peakJ,
      taskPeak: peakT,
      totalPeak: peakTot,
      cpuAvgMilli: sumCpuObsUp > 0n ? Number((sumCpuCoreMs * 1000n + sumCpuObsUp / 2n) / sumCpuObsUp) : null,
      cpuPeakMilli: sumCpuObsUp > 0n ? Number(maxCpuPeak) : null,
      cpuComplete: sumCpuGuar === denom,
      memAvgKib: sumMemObsUp > 0n ? Number((sumMemKibMs + sumMemObsUp / 2n) / sumMemObsUp) : null,
      memPeakKib: sumMemObsUp > 0n ? Number(maxMemPeak) : null,
      memComplete: sumMemGuar === denom,
    });
    b0 = b1;
  }

  return {
    from: Number(fromMs),
    to: Number(toMs),
    stepMs: Number(stepMs),
    asOf: Number(effAsOf),
    cpus: hostCpus,
    memTotalKib: hostMemTotalKib,
    hostSince,
    standingCount,
    buckets,
  };
}
