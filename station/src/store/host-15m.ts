// 15-minute whole-machine CPU and memory aggregates (`host_15m`, 35-day retention) with independent monotonic
// `cpu_last_at` and `mem_last_at` watermarks so SIGUSR2 handovers, retries, and 15s/60s beat flushes never double-count
// or truncate pending segments.
import type { DatabaseSync } from "node:sqlite";

export const HOST_QUARTER_MS = 900_000;
export const HOST_RETENTION_QUARTERS = 3_360; // 35 days * 96 quarters/day
export const HOST_MAX_GAP_MS = 60_000;
export const HOST_ACTIVE_FLUSH_MS = 60_000;
export const HOST_HELD_MEM_MAX_AGE_MS = 1_200_000; // 20 minutes

export type CpuSegment = {
  startMs: number;
  endMs: number;
  busyRatio: number;
  peakMilli: number;
  cpus: number;
};

export type MemSegment = {
  startMs: number;
  endMs: number;
  usedKib: number;
  totalKib: number;
};

export function floorQuarter(ms: number): number {
  return Math.floor(ms / HOST_QUARTER_MS);
}

type QuarterDelta = {
  cpus: number;
  memTotalKib: number;
  cpu: { startMs: number; endMs: number; busyRatio: number; peakMilli: number; cpus: number }[];
  mem: { startMs: number; endMs: number; usedKib: number; totalKib: number }[];
};

function splitIntoQuarters(
  cpuSegs: readonly CpuSegment[],
  memSegs: readonly MemSegment[],
): Map<number, QuarterDelta> {
  const byQ = new Map<number, QuarterDelta>();
  const ensure = (q: number): QuarterDelta => {
    let d = byQ.get(q);
    if (d === undefined) {
      d = { cpus: 0, memTotalKib: 0, cpu: [], mem: [] };
      byQ.set(q, d);
    }
    return d;
  };
  for (const seg of cpuSegs) {
    let cur = Math.trunc(seg.startMs);
    const end = Math.trunc(seg.endMs);
    if (!(end > cur) || seg.cpus <= 0) continue;
    while (cur < end) {
      const q = floorQuarter(cur);
      const qEnd = (q + 1) * HOST_QUARTER_MS;
      const sliceEnd = Math.min(end, qEnd);
      const d = ensure(q);
      d.cpus = seg.cpus;
      d.cpu.push({ startMs: cur, endMs: sliceEnd, busyRatio: Math.min(Math.max(seg.busyRatio, 0), 1), peakMilli: Math.max(0, Math.round(seg.peakMilli)), cpus: seg.cpus });
      cur = sliceEnd;
    }
  }
  for (const seg of memSegs) {
    let cur = Math.trunc(seg.startMs);
    const end = Math.trunc(seg.endMs);
    if (!(end > cur) || seg.totalKib <= 0) continue;
    while (cur < end) {
      const q = floorQuarter(cur);
      const qEnd = (q + 1) * HOST_QUARTER_MS;
      const sliceEnd = Math.min(end, qEnd);
      const d = ensure(q);
      d.memTotalKib = seg.totalKib;
      d.mem.push({ startMs: cur, endMs: sliceEnd, usedKib: Math.max(0, Math.round(seg.usedKib)), totalKib: Math.max(0, Math.round(seg.totalKib)) });
      cur = sliceEnd;
    }
  }
  return byQ;
}

/// Commits `cpuSegs` and `memSegs` into `host_15m` idempotently against each quarter's `cpu_last_at` and `mem_last_at`,
/// and prunes quarters older than 35 days (`curQuarter - 3360`). Returns whether any row changed.
export function flushHost15m(
  db: DatabaseSync,
  cpuSegs: readonly CpuSegment[],
  memSegs: readonly MemSegment[],
  nowMs: number,
): boolean {
  const byQ = splitIntoQuarters(cpuSegs, memSegs);
  const cutoffQuarter = floorQuarter(nowMs) - HOST_RETENTION_QUARTERS;
  if (byQ.size === 0) return false;
  const getStmt = db.prepare(`SELECT cpu_last_at, cpu_up_ms, cpu_core_ms, cpu_peak_milli,
    mem_last_at, mem_up_ms, mem_kib_ms, mem_peak_kib, cpus, mem_total_kib FROM host_15m WHERE quarter = ?`);
  const putStmt = db.prepare(`INSERT INTO host_15m (
      quarter, cpu_last_at, cpu_up_ms, cpu_core_ms, cpu_peak_milli,
      mem_last_at, mem_up_ms, mem_kib_ms, mem_peak_kib, cpus, mem_total_kib
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (quarter) DO UPDATE SET
      cpu_last_at = excluded.cpu_last_at,
      cpu_up_ms = excluded.cpu_up_ms,
      cpu_core_ms = excluded.cpu_core_ms,
      cpu_peak_milli = excluded.cpu_peak_milli,
      mem_last_at = excluded.mem_last_at,
      mem_up_ms = excluded.mem_up_ms,
      mem_kib_ms = excluded.mem_kib_ms,
      mem_peak_kib = excluded.mem_peak_kib,
      cpus = CASE WHEN excluded.cpus > 0 THEN excluded.cpus ELSE host_15m.cpus END,
      mem_total_kib = CASE WHEN excluded.mem_total_kib > 0 THEN excluded.mem_total_kib ELSE host_15m.mem_total_kib END`);
  const pruneStmt = db.prepare("DELETE FROM host_15m WHERE quarter < ?");

  let wrote = false;
  db.exec("PRAGMA busy_timeout = 0");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const quarters = [...byQ.keys()].sort((a, b) => a - b);
      for (const q of quarters) {
        if (q < cutoffQuarter) continue;
        const delta = byQ.get(q)!;
        const qStart = q * HOST_QUARTER_MS;
        const existing = getStmt.get(q) as {
          cpu_last_at: number | bigint;
          cpu_up_ms: number | bigint;
          cpu_core_ms: number | bigint;
          cpu_peak_milli: number | bigint;
          mem_last_at: number | bigint;
          mem_up_ms: number | bigint;
          mem_kib_ms: number | bigint;
          mem_peak_kib: number | bigint;
          cpus: number | bigint;
          mem_total_kib: number | bigint;
        } | undefined;

        let cpuLastAt = existing !== undefined ? Number(existing.cpu_last_at) : qStart;
        let cpuUpMs = existing !== undefined ? Number(existing.cpu_up_ms) : 0;
        let cpuCoreMs = existing !== undefined ? BigInt(Math.trunc(Number(existing.cpu_core_ms))) : 0n;
        let cpuPeakMilli = existing !== undefined ? Number(existing.cpu_peak_milli) : 0;
        let memLastAt = existing !== undefined ? Number(existing.mem_last_at) : qStart;
        let memUpMs = existing !== undefined ? Number(existing.mem_up_ms) : 0;
        let memKibMs = existing !== undefined ? (typeof existing.mem_kib_ms === "bigint" ? existing.mem_kib_ms : BigInt(Math.trunc(existing.mem_kib_ms))) : 0n;
        let memPeakKib = existing !== undefined ? Number(existing.mem_peak_kib) : 0;
        let cpus = existing !== undefined ? Number(existing.cpus) : 0;
        let memTotalKib = existing !== undefined ? Number(existing.mem_total_kib) : 0;
        let changed = false;

        for (const c of delta.cpu) {
          const effStart = Math.max(c.startMs, cpuLastAt, qStart);
          if (c.endMs > effStart) {
            const dt = c.endMs - effStart;
            cpuUpMs = Math.min(HOST_QUARTER_MS, cpuUpMs + dt);
            cpuCoreMs += BigInt(Math.round(c.busyRatio * c.cpus * dt));
            cpuPeakMilli = Math.max(cpuPeakMilli, c.peakMilli);
            cpuLastAt = c.endMs;
            cpus = c.cpus;
            changed = true;
          }
        }
        for (const m of delta.mem) {
          const effStart = Math.max(m.startMs, memLastAt, qStart);
          if (m.endMs > effStart) {
            const dt = m.endMs - effStart;
            memUpMs = Math.min(HOST_QUARTER_MS, memUpMs + dt);
            memKibMs += BigInt(m.usedKib) * BigInt(dt);
            memPeakKib = Math.max(memPeakKib, m.usedKib);
            memLastAt = m.endMs;
            memTotalKib = m.totalKib;
            changed = true;
          }
        }
        if (changed) {
          putStmt.run(
            q,
            cpuLastAt,
            cpuUpMs,
            cpuCoreMs,
            cpuPeakMilli,
            memLastAt,
            memUpMs,
            memKibMs,
            memPeakKib,
            cpus,
            memTotalKib,
          );
          wrote = true;
        }
      }
      pruneStmt.run(cutoffQuarter);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  } finally {
    try { db.exec("PRAGMA busy_timeout = 5000"); } catch {}
  }
  return wrote;
}

export function pruneHost15m(db: DatabaseSync, nowMs: number): void {
  const cutoffQuarter = floorQuarter(nowMs) - HOST_RETENTION_QUARTERS;
  db.prepare("DELETE FROM host_15m WHERE quarter < ?").run(cutoffQuarter);
}

/// Fast index-only check for whether any session turn or compute job (excluding watch/port) is currently running.
export const ACTIVE_WORKLOAD_SQL = `SELECT EXISTS (
  SELECT 1 FROM sessions INDEXED BY sessions_running WHERE running = 1 LIMIT 1
) OR EXISTS (
  SELECT 1 FROM jobs INDEXED BY jobs_state WHERE state = 'running' AND COALESCE(queued, 0) = 0 AND pgid IS NOT NULL AND COALESCE(watch, 0) = 0 AND port IS NULL LIMIT 1
) AS active`;

const activeWorkloadStmts = new WeakMap<DatabaseSync, ReturnType<DatabaseSync["prepare"]>>();

export function hasActiveWorkload(db: DatabaseSync): boolean {
  let stmt = activeWorkloadStmts.get(db);
  if (stmt === undefined) {
    stmt = db.prepare(ACTIVE_WORKLOAD_SQL);
    activeWorkloadStmts.set(db, stmt);
  }
  const row = stmt.get() as { active: number } | undefined;
  return (row?.active ?? 0) !== 0;
}

/// In-memory beat accumulator attached to `Host.follow`: buffers 15s CPU & held-memory segments, samples fresh memory
/// every 60s when active and on 15m quarter rollover when idle, and flushes on demand (`GET /usage/workload` or shutdown).
export class HostWorkloadAccumulator {
  private prevCpu: { at: number; busyTicks: number; totalTicks: number } | null = null;
  private prevMemAt: number | null = null;
  private heldMem: { usedKib: number; totalKib: number; sampledAt: number } | null = null;
  private lastFlushAt = -Infinity;
  private lastFlushedQuarter: number | null = null;
  private cpuBuf: CpuSegment[] = [];
  private memBuf: MemSegment[] = [];

  noteCpu(at: number, ticks: readonly [number, number] | null, windowBusyRatio: number | null, cpus: number): void {
    if (ticks === null || cpus <= 0) return;
    if (this.prevCpu !== null && at <= this.prevCpu.at) return;
    const [b1, t1] = ticks;
    if (this.prevCpu !== null) {
      const dt = at - this.prevCpu.at;
      if (dt > 0 && dt <= HOST_MAX_GAP_MS && t1 >= this.prevCpu.totalTicks) {
        const dTotal = t1 - this.prevCpu.totalTicks;
        const ratio = dTotal > 0 ? Math.min(Math.max((b1 - this.prevCpu.busyTicks) / dTotal, 0), 1) : 0;
        const peakRatio = windowBusyRatio !== null ? Math.min(Math.max(windowBusyRatio, 0), 1) : dt >= 14_000 ? ratio : 0;
        const peakMilli = Math.round(peakRatio * cpus * 1000);
        this.cpuBuf.push({ startMs: this.prevCpu.at, endMs: at, busyRatio: ratio, peakMilli, cpus });
      }
    }
    this.prevCpu = { at, busyTicks: b1, totalTicks: t1 };
    this.advanceHeldMemory(at);
  }

  noteMemory(at: number, usedBytes: number, totalBytes: number): void {
    if (!(totalBytes > 0) || !(usedBytes >= 0)) return;
    if (this.prevMemAt !== null && at < this.prevMemAt) return;
    const usedKib = Math.max(0, Math.round(usedBytes / 1024));
    const totalKib = Math.max(1, Math.round(totalBytes / 1024));
    if (this.prevMemAt !== null && this.heldMem !== null) {
      const mdt = at - this.prevMemAt;
      if (mdt > 0 && mdt <= HOST_MAX_GAP_MS && at - this.heldMem.sampledAt <= HOST_HELD_MEM_MAX_AGE_MS) {
        this.memBuf.push({ startMs: this.prevMemAt, endMs: at, usedKib, totalKib });
      }
    }
    this.heldMem = { usedKib, totalKib, sampledAt: at };
    this.prevMemAt = at;
  }

  advanceHeldMemory(at: number): void {
    if (this.heldMem === null) return;
    if (at - this.heldMem.sampledAt > HOST_HELD_MEM_MAX_AGE_MS) {
      this.heldMem = null;
      return;
    }
    if (this.prevMemAt !== null) {
      if (at <= this.prevMemAt) return;
      const mdt = at - this.prevMemAt;
      if (mdt > 0 && mdt <= HOST_MAX_GAP_MS) {
        this.memBuf.push({ startMs: this.prevMemAt, endMs: at, usedKib: this.heldMem.usedKib, totalKib: this.heldMem.totalKib });
      }
    }
    this.prevMemAt = at;
  }

  needsMemorySample(at: number, active: boolean): boolean {
    if (this.heldMem === null || at - this.heldMem.sampledAt > HOST_HELD_MEM_MAX_AGE_MS) return true;
    if (active) return at - this.heldMem.sampledAt >= HOST_ACTIVE_FLUSH_MS;
    return floorQuarter(at) !== floorQuarter(this.heldMem.sampledAt);
  }

  shouldFlushOnBeat(at: number, active: boolean): boolean {
    if (this.cpuBuf.length === 0 && this.memBuf.length === 0) return false;
    const curQ = floorQuarter(at);
    if (this.lastFlushedQuarter === null || curQ !== this.lastFlushedQuarter) return true;
    if (active && at - this.lastFlushAt >= HOST_ACTIVE_FLUSH_MS) return true;
    return false;
  }

  hasPending(): boolean {
    return this.cpuBuf.length > 0 || this.memBuf.length > 0;
  }

  hasCpuBaseline(at: number): boolean {
    return this.prevCpu !== null && at - this.prevCpu.at <= HOST_MAX_GAP_MS;
  }

  hasMemoryBaseline(): boolean {
    return this.prevMemAt !== null && this.heldMem !== null;
  }

  hasBaseline(at: number): boolean {
    return (
      this.hasCpuBaseline(at) &&
      this.heldMem !== null &&
      at - this.heldMem.sampledAt <= HOST_HELD_MEM_MAX_AGE_MS
    );
  }

  drainTo(db: DatabaseSync, nowMs: number): { wrote: boolean; quarterChanged: boolean } {
    const curQ = floorQuarter(nowMs);
    const quarterChanged = this.lastFlushedQuarter !== null && curQ !== this.lastFlushedQuarter;
    if (this.cpuBuf.length === 0 && this.memBuf.length === 0) {
      this.lastFlushedQuarter = curQ;
      return { wrote: false, quarterChanged };
    }
    const cpus = [...this.cpuBuf];
    const mems = [...this.memBuf];
    const wrote = flushHost15m(db, cpus, mems, nowMs);
    this.cpuBuf.splice(0, cpus.length);
    this.memBuf.splice(0, mems.length);
    this.lastFlushAt = nowMs;
    this.lastFlushedQuarter = curQ;
    return { wrote, quarterChanged };
  }
}
