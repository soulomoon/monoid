// An account's last hours, as its Profile overview draws them (GET /profiles/pace): what its allowance said in each hour
// (`profile_quota_hours`, the last reading of the hour, written with it: store.ts setProfileQuota, which holds PACE_HOURS
// and cuts them where it writes: no sweep) and what its calls spent in each, by model (usage_15m's quarters added up by
// hour, store/usage-15m.ts: the one statistic of `usage`). A read takes the PACE_HOURS asked alone.
import type { DatabaseSync } from "node:sqlite";
import type { QuotaWindowKind } from "../accounts/profiles.ts";

/// How many hours back an account's are kept and read (8 days: a week's window and the day before it).
export const PACE_HOURS = 192;
export const HOUR_MS = 3_600_000;

const QUOTA_SCHEMA = `
CREATE TABLE IF NOT EXISTS profile_quota_hours (
  profile TEXT NOT NULL,
  hour INTEGER NOT NULL,
  windows_json TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (profile, hour)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS profile_quota_hours_hour ON profile_quota_hours (hour);
`;

/// Installs the allowances' hours (the calls' are usage_15m's, store/usage-15m.ts).
export function installProfileHours(db: DatabaseSync): void {
  db.exec(QUOTA_SCHEMA);
}

/// What a profile's calls of one model spent in one hour, added up.
export type SpendHour = {
  hour: number; profile: string; runtime: string; model: string | null; fast: boolean; calls: number; input: number; cacheRead: number;
  cacheWrite: number; cacheWriteLong: number; output: number; genMs?: number; genOutput?: number;
};

/// What a profile's calls of one model whose time is known took (ms) and wrote in one quarter hour (usage/speed).
export type SpeedQuarter = { quarter: number; profile: string; model: string; genMs: number; genOutput: number };

/// How many hours back the quarters of the calls' times are read (Profile overview's 输出速度 over 6 hours, each point
/// the hour before it).
export const SPEED_QUARTER_HOURS = 8;

/// The hours kept from `?` on, by each profile's range of the key (profile, hour) in order: the profiles taken first by
/// a seek each (a loose scan of the key, however many older hours a profile keeps), then each one's hours from `?` on
/// read as one range, rather than profile_quota_hours_hour's entries each looked up again in the WITHOUT ROWID table,
/// apart, on a cold disk (store.ts profileHours; profile-hours-bounded.test.ts). Omit `ORDER BY` because the recursive
/// CTE already yields distinct `profile` values strictly ascending and `CROSS JOIN` walks each profile's
/// `PRIMARY KEY (profile, hour)` range forward; appending `ORDER BY` forced SQLite into a `TEMP B-TREE` that copied
/// and spilled every row's `windows_json` on the main thread.
export const QUOTA_HOURS_READ = `WITH RECURSIVE profiles(profile) AS (
    SELECT MIN(profile) FROM profile_quota_hours
    UNION ALL
    SELECT (SELECT MIN(profile) FROM profile_quota_hours WHERE profile > p.profile) FROM profiles p WHERE p.profile IS NOT NULL
  )
  SELECT q.profile, q.hour, q.at, q.windows_json
  FROM profiles p CROSS JOIN profile_quota_hours q
  WHERE p.profile IS NOT NULL AND q.profile = p.profile AND q.hour >= ?`;
/// One profile's hours kept from `?` on, by its key (profile, hour): at most PACE_HOURS + 1 rows, read again when an
/// allowance of that profile alone is kept or it is deleted (accounts/index.ts paceView).
export const QUOTA_HOURS_FOR_PROFILE_READ = `SELECT profile, hour, at, windows_json FROM profile_quota_hours
  WHERE profile = ? AND hour >= ? ORDER BY hour`;
/// The calls' spending by hour, account and model, from usage_15m (the one statistic of `usage`, AGENTS.md) from the
/// quarter `?` on: each workspace usage_scope_totals keeps (the triggers' own, a row for each scope usage_15m holds,
/// a few) taken first, and its quarters a range of usage_15m's key (scope, quarter, ...) read in order, rather than
/// usage_15m_quarter's entries each looked up again in the table, apart, on a cold disk.
export const SPEND_HOURS_READ = `SELECT (CASE WHEN u.quarter >= 0 THEN u.quarter / 4 ELSE (u.quarter - 3) / 4 END) AS hour,
    u.profile, u.runtime, u.model, u.fast,
    SUM(u.calls) AS calls, SUM(u.input) AS input, SUM(u.cache_read) AS cache_read,
    SUM(u.cache_write) AS cache_write, SUM(u.cache_write_long) AS cache_write_long, SUM(u.output) AS output,
    SUM(u.gen_ms) AS gen_ms, SUM(u.gen_output) AS gen_output
  FROM usage_scope_totals s CROSS JOIN usage_15m u
  WHERE u.scope = s.scope AND u.quarter >= ? AND u.profile <> '' AND u.calls > 0
  GROUP BY 1, 2, 3, 4, 5
  ORDER BY u.profile, hour`;
/// The calls' times by quarter, account and model from the quarter `?` on, by the same ranges of usage_15m's key: the
/// last SPEED_QUARTER_HOURS' quarters alone.
export const SPEED_QUARTERS_READ = `SELECT u.quarter, u.profile, u.model, SUM(u.gen_ms) AS gen_ms, SUM(u.gen_output) AS gen_output
  FROM usage_scope_totals s CROSS JOIN usage_15m u
  WHERE u.scope = s.scope AND u.quarter >= ? AND u.profile <> '' AND u.model <> '' AND u.gen_ms > 0
  GROUP BY 1, 2, 3
  ORDER BY u.quarter, u.profile, u.model`;

/// One window of an allowance as an hour keeps it (`kind` and `group` only where the allowance said them).
export type HourWindow = {
  label: string; kind?: QuotaWindowKind; group?: string; scope: string | null; usedPercent: number; resetsAt: number | null; minutes: number | null;
};

/// What a profile's allowance said in one hour: its windows, read at `at`.
export type QuotaHour = { profile: string; hour: number; at: number; windows: HourWindow[] };

/// What `Readers.profileHours` (`internalProfileHours`) asks for in one off-main-thread snapshot.
export type ProfileHoursReadRequest = {
  quotaFromHour?: number;
  spendFromHour?: number;
  speedFromQuarter?: number;
};

/// What `Readers.profileHours` (`internalProfileHours`) returns for the requested slices.
export type ProfileHoursReadResult = {
  quotas?: QuotaHour[];
  spend?: SpendHour[];
  speed?: SpeedQuarter[];
};

/// Maps a raw `profile_quota_hours` row to a `QuotaHour`.
export function quotaHourOf(r: Record<string, unknown>): QuotaHour {
  let windows: HourWindow[] = [];
  if (typeof r.windows_json === "string") {
    try {
      const parsed = JSON.parse(r.windows_json);
      if (Array.isArray(parsed)) windows = parsed as HourWindow[];
    } catch {}
  }
  return { profile: r.profile as string, hour: r.hour as number, at: r.at as number, windows };
}

/// Ensures `(profile, hour)` ascending order with an O(N) fast-path when already ordered.
export function sortQuotaHoursIfNeeded(out: QuotaHour[]): QuotaHour[] {
  for (let i = 1; i < out.length; i++) {
    const a = out[i - 1]!, b = out[i]!;
    if (a.profile > b.profile || (a.profile === b.profile && a.hour > b.hour)) {
      out.sort((x, y) => (x.profile < y.profile ? -1 : x.profile > y.profile ? 1 : 0) || x.hour - y.hour);
      break;
    }
  }
  return out;
}

/// Maps a raw `SPEND_HOURS_READ` row to a `SpendHour`.
export function spendHourOf(r: Record<string, unknown>): SpendHour {
  return {
    hour: r.hour as number,
    profile: r.profile as string,
    runtime: r.runtime as string,
    model: r.model === "" ? null : (r.model as string),
    fast: r.fast === 1,
    calls: r.calls as number,
    input: r.input as number,
    cacheRead: r.cache_read as number,
    cacheWrite: r.cache_write as number,
    cacheWriteLong: r.cache_write_long as number,
    output: r.output as number,
    genMs: r.gen_ms as number,
    genOutput: r.gen_output as number,
  };
}

/// Maps a raw `SPEED_QUARTERS_READ` row to a `SpeedQuarter`.
export function speedQuarterOf(r: Record<string, unknown>): SpeedQuarter {
  return {
    quarter: r.quarter as number,
    profile: r.profile as string,
    model: r.model as string,
    genMs: r.gen_ms as number,
    genOutput: r.gen_output as number,
  };
}

/// Reads the requested pace slices (`quotas`, `spend`, `speed`) from `db`. Used by the readers' reference
/// (`test/reference-worker.ts` `internalProfileHours`); the native readers' counterparts are readops `profile_hours`.
export function readProfileHours(db: DatabaseSync, req: ProfileHoursReadRequest): ProfileHoursReadResult {
  const out: ProfileHoursReadResult = {};
  if (typeof req.quotaFromHour === "number" && Number.isFinite(req.quotaFromHour)) {
    const fromHour = Math.trunc(req.quotaFromHour);
    out.quotas = sortQuotaHoursIfNeeded((db.prepare(QUOTA_HOURS_READ).all(fromHour) as Record<string, unknown>[]).map(quotaHourOf));
  }
  if (typeof req.spendFromHour === "number" && Number.isFinite(req.spendFromHour)) {
    const fromQuarter = Math.trunc(req.spendFromHour) * 4;
    out.spend = (db.prepare(SPEND_HOURS_READ).all(fromQuarter) as Record<string, unknown>[]).map(spendHourOf);
  }
  if (typeof req.speedFromQuarter === "number" && Number.isFinite(req.speedFromQuarter)) {
    const fromQuarter = Math.trunc(req.speedFromQuarter);
    out.speed = (db.prepare(SPEED_QUARTERS_READ).all(fromQuarter) as Record<string, unknown>[]).map(speedQuarterOf);
  }
  return out;
}

const WINDOW_KINDS: ReadonlySet<string> = new Set<QuotaWindowKind>(["rolling", "weekly", "monthly", "trial", "bonus", "limit", "premium"]);

/// What an allowance's windows (its own and its models', `scoped`) an hour keeps of them.
export function hourWindows(quota: unknown): HourWindow[] {
  if (typeof quota !== "object" || quota === null) return [];
  const q = quota as Record<string, unknown>;
  const all = [...(Array.isArray(q.windows) ? q.windows : []), ...(Array.isArray(q.scoped) ? q.scoped : [])];
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return all.flatMap((w) => {
    if (typeof w !== "object" || w === null) return [];
    const r = w as Record<string, unknown>;
    const used = num(r.usedPercent);
    if (used === null) return [];
    const group = typeof r.group === "string" ? r.group.trim() : "";
    return [{
      label: typeof r.label === "string" ? r.label : "",
      // (said only where the allowance said them: an hour kept of one that did not stays as it was)
      ...(typeof r.kind === "string" && WINDOW_KINDS.has(r.kind) ? { kind: r.kind as QuotaWindowKind } : {}),
      ...(group !== "" ? { group } : {}),
      scope: typeof r.scope === "string" && r.scope !== "" ? r.scope : null,
      usedPercent: used,
      resetsAt: num(r.resetsAt),
      minutes: num(r.minutes),
    }];
  });
}
