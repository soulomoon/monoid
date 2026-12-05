// Kiro subscription credit allowance: reads the profile's OAuth/social access token from its `kiro-cli` SQLite store
// (`<home>/kiro/data/kiro-cli/data.sqlite3`, or the shared macOS store for pre-isolation profiles) and queries
// `GET https://q.<region>.amazonaws.com/getUsageLimits`.
//
// When a token is expired or rejected with 401, refreshes once by running `kiro-cli whoami --format json` in the
// profile's environment so `kiro-cli` holds its own refresh lock and rotates the refresh token safely without racing
// against live sessions.
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isLegacyMacKiro, kiroData, kiroHome, kiroMacAuthHome, kiroWhoami, noteKiroAccount } from "../agents/kiro.ts";
import type { Env } from "../agents/machine-logins.ts";
import { profileFetch } from "../ops/agent-env.ts";
import { wall } from "../ops/fibers.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import { withShellCommand } from "../ops/shell-path.ts";
import { platform } from "../platform/index.ts";
import type { Profile } from "../sessions/config.ts";
import type { ProfileQuota, QuotaWindow, Urls } from "./profiles.ts";
import { at, blocked, percent, refused } from "./quota.ts";

type Json = any;

const TIMEOUT_MS = 15_000;
const REFRESH_LEAD_MS = 60_000;
const MONTH_MINUTES = 30 * 24 * 60;
const DEFAULT_REGION = "us-east-1";
const REGION_RE = /^[a-z0-9-]+$/;
/// Default social-login CodeWhisperer profile ARN built into `kiro-cli 3.7.1`.
const DEFAULT_SOCIAL_PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK";
const TOKEN_KEYS = [
  "kirocli:social:token",
  "kirocli:odic:token",
  "codewhisperer:social:token",
  "codewhisperer:odic:token",
] as const;

export type KiroAuth = {
  accessToken: string;
  expiresAt: number | null;
  region: string;
  profileArn: string | null;
};

const pathExists = (p: string) => access(p).then(() => true, () => false);

function isObject(v: unknown): v is Record<string, Json> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const parsed = Number(v.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/// Extracts AWS region from an ARN (`arn:aws:codewhisperer:<region>:...`), or null.
export function regionFromArn(arn: string | null | undefined): string | null {
  if (typeof arn !== "string") return null;
  const parts = arn.split(":");
  const region = parts.length >= 4 ? parts[3]!.trim() : "";
  return region !== "" && REGION_RE.test(region) ? region : null;
}

/// Parses `auth_kv` rows and optional `state['api.codewhisperer.profile']` JSON into a usable Kiro token & region.
export function kiroAuthFromKv(rows: ReadonlyArray<readonly [string, string]>, stateProfileJson?: string | null): KiroAuth | null {
  const map = new Map<string, string>(rows);
  let chosenKey: string | null = null;
  let parsed: Record<string, Json> | null = null;
  for (const key of TOKEN_KEYS) {
    const raw = map.get(key);
    if (typeof raw !== "string" || raw.trim() === "") continue;
    try {
      const obj = JSON.parse(raw);
      if (isObject(obj) && typeof obj.access_token === "string" && obj.access_token.trim() !== "") {
        chosenKey = key;
        parsed = obj;
        break;
      }
    } catch {}
  }
  if (parsed === null || chosenKey === null) return null;

  let stateArn: string | null = null;
  if (typeof stateProfileJson === "string" && stateProfileJson.trim() !== "") {
    try {
      const sp = JSON.parse(stateProfileJson);
      if (isObject(sp) && typeof sp.arn === "string" && sp.arn.trim() !== "") stateArn = sp.arn.trim();
    } catch {}
  }

  let regRegion: string | null = null;
  const regRaw = map.get("kirocli:odic:device-registration") ?? map.get("codewhisperer:odic:device-registration");
  if (typeof regRaw === "string" && regRaw.trim() !== "") {
    try {
      const reg = JSON.parse(regRaw);
      if (isObject(reg) && typeof reg.region === "string" && REGION_RE.test(reg.region.trim())) regRegion = reg.region.trim();
    } catch {}
  }

  const isSocial = chosenKey.includes(":social:");
  const rawArn = typeof parsed.profile_arn === "string" && parsed.profile_arn.trim() !== "" ? parsed.profile_arn.trim() : null;
  const profileArn = rawArn ?? stateArn ?? (isSocial ? DEFAULT_SOCIAL_PROFILE_ARN : null);
  const tokenRegion = typeof parsed.region === "string" && REGION_RE.test(parsed.region.trim()) ? parsed.region.trim() : null;
  const region = regionFromArn(profileArn) ?? tokenRegion ?? regRegion ?? DEFAULT_REGION;
  return {
    accessToken: parsed.access_token.trim(),
    expiresAt: at(parsed.expires_at),
    region,
    profileArn,
  };
}

export type KiroDbRead =
  | { ok: true; auth: KiroAuth }
  | { ok: false; kind: "signed_out" }
  | { ok: false; kind: "error"; detail: string };

/// Locates a Kiro profile's SQLite credential database: explicit `profile.env.HOME` on macOS first (matching #9598),
/// then `<home>/kiro/data/kiro-cli/data.sqlite3`, falling back on macOS to `$HOME/Library/Application Support/kiro-cli/data.sqlite3`
/// only for pre-isolation legacy profiles.
export async function resolveKiroDb(
  home: string,
  realHome: string | undefined,
  os: string = platform.os,
  explicitHome?: string,
): Promise<{ dbPath: string; isolated: boolean } | null> {
  const explicit = typeof explicitHome === "string" ? explicitHome.trim() : "";
  if (os === "macos" && explicit !== "" && isAbsolute(explicit)) {
    const explicitDb = join(explicit, "Library", "Application Support", "kiro-cli", "data.sqlite3");
    return (await pathExists(explicitDb)) ? { dbPath: explicitDb, isolated: false } : null;
  }
  const isolatedDb = join(kiroData(home), "kiro-cli", "data.sqlite3");
  if (await pathExists(isolatedDb)) return { dbPath: isolatedDb, isolated: true };
  if (os === "macos" && typeof realHome === "string" && realHome !== "" && isAbsolute(realHome) && (await isLegacyMacKiro(home, realHome))) {
    return { dbPath: join(realHome, "Library", "Application Support", "kiro-cli", "data.sqlite3"), isolated: false };
  }
  return null;
}

/// Opens a Kiro `data.sqlite3` read-only and distinguishes a missing token (`signed_out`) from a transient SQLite
/// open/busy/I/O error (`error`, reported as `unanswered` so cached allowance is preserved).
export function readKiroAuthResult(dbPath: string): KiroDbRead {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const rows: [string, string][] = [];
    try {
      const stmt = db.prepare(
        "SELECT key, value FROM auth_kv WHERE key IN ('kirocli:social:token','kirocli:odic:token','codewhisperer:social:token','codewhisperer:odic:token','kirocli:odic:device-registration','codewhisperer:odic:device-registration')",
      );
      for (const row of stmt.all() as { key?: unknown; value?: unknown }[]) {
        if (typeof row.key === "string" && typeof row.value === "string") rows.push([row.key, row.value]);
      }
    } catch (e: any) {
      const msg = typeof e?.message === "string" ? e.message : String(e);
      if (/no such table/i.test(msg)) return { ok: false, kind: "signed_out" };
      return { ok: false, kind: "error", detail: msg };
    }
    let stateProfile: string | null = null;
    try {
      const row = db.prepare("SELECT value FROM state WHERE key = 'api.codewhisperer.profile' LIMIT 1").get() as { value?: unknown } | undefined;
      if (typeof row?.value === "string") stateProfile = row.value;
      else if (row?.value instanceof Uint8Array) stateProfile = Buffer.from(row.value).toString("utf8");
    } catch (e: any) {
      const msg = typeof e?.message === "string" ? e.message : String(e);
      if (!/no such table/i.test(msg)) return { ok: false, kind: "error", detail: msg };
    }
    const auth = kiroAuthFromKv(rows, stateProfile);
    return auth !== null ? { ok: true, auth } : { ok: false, kind: "signed_out" };
  } catch (e: any) {
    return { ok: false, kind: "error", detail: typeof e?.message === "string" ? e.message : String(e) };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/// Opens a Kiro `data.sqlite3` read-only and extracts the active token metadata without ever mutating the store.
export function readKiroAuthFromDb(dbPath: string): KiroAuth | null {
  const res = readKiroAuthResult(dbPath);
  return res.ok ? res.auth : null;
}

/// Formats a credit quantity cleanly (up to 2 decimal places, trimming trailing zeros: `1000.0 -> "1000"`, `966.46 -> "966.46"`).
export function formatKiroCredit(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.round(value * 100) / 100) : 0;
  return Number.isInteger(safe) ? String(safe) : safe.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

/// Normalizes an all-caps Kiro subscription title (`"KIRO STUDENT"` -> `"Kiro Student"`, `"KIRO PRO+"` -> `"Kiro Pro+"`).
export function kiroPlanTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed === trimmed.toUpperCase() && /[A-Z]/.test(trimmed)) {
    return trimmed
      .toLowerCase()
      .replace(/(^|[\s\-_/])([a-z])/g, (_m, sep: string, ch: string) => `${sep}${ch.toUpperCase()}`);
  }
  return trimmed;
}

/// Builds the `GET /getUsageLimits` URL for Kiro's CodeWhisperer quota endpoint.
export function kiroQuotaUrl(region: string, profileArn: string | null, baseOverride?: string): string {
  const safeRegion = REGION_RE.test(region) ? region : DEFAULT_REGION;
  const base = (baseOverride ?? `https://q.${safeRegion}.amazonaws.com`).replace(/\/+$/, "");
  const params = new URLSearchParams({ origin: "AI_EDITOR", resourceType: "CREDIT", isEmailRequired: "true" });
  if (profileArn !== null && profileArn !== "") params.set("profileArn", profileArn);
  return `${base}/getUsageLimits?${params.toString()}`;
}

/// Parses a `GetUsageLimits` response into a canonical `ProfileQuota` (never relies on `daysUntilReset`, which Kiro
/// may report as `0` even with weeks remaining; reset timestamps come from `nextDateReset` epoch seconds).
export function parseKiroQuota(body: Json, lang: Lang = stationLang()): ProfileQuota {
  const unavailable = (): ProfileQuota => ({ state: "unavailable", windows: [], detail: tr(lang, "station.quota.planUnavailable"), checkedAt: 0 });
  if (!isObject(body)) return unavailable();
  const list: Json[] = Array.isArray(body.usageBreakdownList) ? body.usageBreakdownList.filter(isObject) : [];
  const item = list.find((b) => String(b.resourceType ?? "").toUpperCase() === "CREDIT") ?? list[0] ?? (isObject(body.usageBreakdown) ? body.usageBreakdown : null);
  if (item === null) return unavailable();

  const baseLimit = num(item.usageLimitWithPrecision) ?? num(item.usageLimit);
  const baseUsed = num(item.currentUsageWithPrecision) ?? num(item.currentUsage) ?? 0;
  const resetsAt = at(item.nextDateReset ?? body.nextDateReset);

  const trial = isObject(item.freeTrialInfo) && String(item.freeTrialInfo.freeTrialStatus ?? "").toUpperCase() === "ACTIVE" ? item.freeTrialInfo : null;
  const trialLimit = trial !== null ? (num(trial.usageLimitWithPrecision) ?? num(trial.usageLimit) ?? 0) : 0;
  const trialUsed = trial !== null ? (num(trial.currentUsageWithPrecision) ?? num(trial.currentUsage) ?? 0) : 0;
  const trialResetsAt = trial !== null ? at(trial.freeTrialExpiry) : null;

  let bonusLimit = 0;
  let bonusUsed = 0;
  let bonusResetsAt: number | null = null;
  if (Array.isArray(item.bonuses)) {
    for (const bonus of item.bonuses) {
      if (!isObject(bonus) || String(bonus.status ?? "").toUpperCase() !== "ACTIVE") continue;
      const bl = num(bonus.usageLimit) ?? 0;
      const bu = num(bonus.currentUsage) ?? 0;
      if (bl > 0) {
        bonusLimit += bl;
        bonusUsed += Math.max(0, bu);
        const exp = at(bonus.expiresAt);
        if (exp !== null && (bonusResetsAt === null || exp < bonusResetsAt)) bonusResetsAt = exp;
      }
    }
  }

  const windows: QuotaWindow[] = [];
  if (baseLimit !== null && baseLimit > 0) {
    windows.push({ label: "每月", kind: "monthly", usedPercent: percent((baseUsed / baseLimit) * 100), resetsAt, minutes: MONTH_MINUTES });
  }
  if (trialLimit > 0) {
    windows.push({ label: "试用", kind: "trial", usedPercent: percent((trialUsed / trialLimit) * 100), resetsAt: trialResetsAt });
  }
  if (windows.length === 0 && bonusLimit > 0) {
    windows.push({ label: "赠送", kind: "bonus", usedPercent: percent((bonusUsed / bonusLimit) * 100), resetsAt: bonusResetsAt ?? resetsAt });
  }
  if (windows.length === 0) return unavailable();

  const totalLimit = (baseLimit !== null && baseLimit > 0 ? baseLimit : 0) + trialLimit + bonusLimit;
  const totalUsed = (baseLimit !== null && baseLimit > 0 ? baseUsed : 0) + trialUsed + bonusUsed;
  const remaining = Math.max(0, totalLimit - totalUsed);
  const overageEnabled = isObject(body.overageConfiguration) && String(body.overageConfiguration.overageStatus ?? "").toUpperCase() === "ENABLED";

  const out: ProfileQuota = {
    state: "ok",
    windows,
    detail: null,
    checkedAt: 0,
    credits: {
      hasCredits: remaining > 0 || overageEnabled,
      unlimited: false,
      balance: `${formatKiroCredit(remaining)} / ${formatKiroCredit(totalLimit)}`,
    },
  };
  const plan = kiroPlanTitle(body.subscriptionInfo?.subscriptionTitle);
  if (plan !== undefined) out.plan = plan;
  return out;
}

type KiroRefreshResult = { ok: true } | { ok: false; signedOut?: boolean; detail: string };

/// Runs `kiro-cli whoami --format json` once so `kiro-cli` refreshes an expired token under its own refresh lock.
async function refreshViaKiroCli(
  home: string,
  env: Env,
  isolated: boolean,
  os: string,
  command: string,
  timeoutMs: number,
  explicitHome?: string,
): Promise<KiroRefreshResult> {
  const explicit = typeof explicitHome === "string" ? explicitHome.trim() : "";
  const macHome = kiroMacAuthHome(home);
  const homeOverride = explicit !== "" ? explicit : os === "macos" && isolated && (await pathExists(macHome)) ? macHome : undefined;
  const runEnv: Env = {
    ...env,
    ...(homeOverride !== undefined ? { HOME: homeOverride } : {}),
    KIRO_HOME: kiroHome(home),
    XDG_DATA_HOME: kiroData(home),
    KIRO_DATA_DIR: join(kiroData(home), "kiro-cli"),
    KIRO_NO_AUTO_UPDATE: "1",
    KIRO_DISABLE_TELEMETRY: "1",
  };
  let resolvedEnv: Env;
  let runnable: Awaited<ReturnType<typeof platform.runnableSoon>>;
  try {
    resolvedEnv = await withShellCommand(command, runEnv, env);
    runnable = await platform.runnableSoon(command, ["whoami", "--format", "json"], resolvedEnv as NodeJS.ProcessEnv);
  } catch (e: any) {
    return { ok: false, detail: typeof e?.message === "string" ? e.message : String(e) };
  }
  return await new Promise<KiroRefreshResult>((resolve) => {
    execFile(
      runnable.file,
      runnable.args,
      { env: resolvedEnv as NodeJS.ProcessEnv, timeout: timeoutMs, killSignal: "SIGKILL", windowsVerbatimArguments: runnable.windowsVerbatimArguments },
      (err, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const combined = `${out}${typeof stderr === "string" ? stderr : String(stderr ?? "")}`;
        const saysSignedOut = /not logged in|not authenticated|sign in/i.test(combined);
        if (!err) {
          const parsed = out.trim() !== "" ? kiroWhoami(out) : null;
          if (parsed !== null && !parsed.loggedIn && (saysSignedOut || /"account"\s*:\s*null/.test(out))) {
            resolve({ ok: false, signedOut: true, detail: combined.trim() || "not logged in" });
            return;
          }
          if (parsed?.loggedIn && (parsed.email !== null || parsed.method !== null)) {
            void noteKiroAccount(home, { ...(parsed.email !== null ? { email: parsed.email } : {}), ...(parsed.method !== null ? { method: parsed.method } : {}) })
              .catch(() => {})
              .finally(() => resolve({ ok: true }));
            return;
          }
          resolve({ ok: true });
          return;
        }
        if (!err.killed && err.signal == null && saysSignedOut) {
          resolve({ ok: false, signedOut: true, detail: combined.trim() });
          return;
        }
        resolve({ ok: false, detail: err.message });
      },
    );
  });
}

export function isTokenRejected(status: number, text: string): boolean {
  if (blocked(text)) return false;
  if (status === 401) return true;
  if (status === 403) {
    return /expired|invalid.*token|unauthorized|unauthenticated|bearer/i.test(text);
  }
  return false;
}

/// Queries a Kiro subscription profile's credit balance, monthly usage window, reset date, and subscription tier.
export async function kiroQuota(
  profile: Profile,
  env: Env,
  urls: Urls,
  lang: Lang = stationLang(),
  options: { os?: string; now?: () => number; command?: string; refreshTimeoutMs?: number } = {},
): Promise<ProfileQuota> {
  const os = options.os ?? platform.os;
  const now = options.now ?? (() => wall.now());
  const command = options.command ?? "kiro-cli";
  const refreshTimeoutMs = options.refreshTimeoutMs ?? 20_000;
  const signedOut = (): ProfileQuota => ({ state: "unavailable", windows: [], detail: tr(lang, "station.quota.signInExpired"), checkedAt: 0, signedOut: true });
  const unanswered = (detail: string = tr(lang, "station.quota.unreachable")): ProfileQuota => ({ state: "unavailable", windows: [], detail, checkedAt: 0, unanswered: true });

  const rawExplicitHome = (profile.env as Env | undefined)?.HOME;
  const explicitHome = typeof rawExplicitHome === "string" && rawExplicitHome.trim() !== "" ? rawExplicitHome.trim() : undefined;
  const located = await resolveKiroDb(profile.home, env.HOME, os, explicitHome);
  if (located === null) return signedOut();

  const initial = readKiroAuthResult(located.dbPath);
  if (!initial.ok) return initial.kind === "signed_out" ? signedOut() : unanswered();
  let auth = initial.auth;

  let refreshed = false;
  let refreshFailed = false;
  if (auth.expiresAt !== null && auth.expiresAt <= now() + REFRESH_LEAD_MS) {
    const ref = await refreshViaKiroCli(profile.home, env, located.isolated, os, command, refreshTimeoutMs, explicitHome);
    refreshed = true;
    const after = readKiroAuthResult(located.dbPath);
    if (after.ok && after.auth.accessToken !== auth.accessToken) {
      auth = after.auth;
    } else if (!after.ok) {
      return after.kind === "error" ? unanswered() : signedOut();
    } else if (!ref.ok) {
      if (ref.signedOut) return signedOut();
      refreshFailed = true;
      if (auth.expiresAt <= now()) return unanswered();
    }
  }

  const ask = (current: KiroAuth) =>
    profileFetch(kiroQuotaUrl(current.region, current.profileArn, urls.kiroApi), {
      headers: { authorization: `Bearer ${current.accessToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  let response = await ask(auth);
  if (!response.ok) {
    const firstText = await response.text().catch(() => "");
    if (isTokenRejected(response.status, firstText)) {
      if (refreshed) return refreshFailed ? unanswered() : signedOut();
      const ref = await refreshViaKiroCli(profile.home, env, located.isolated, os, command, refreshTimeoutMs, explicitHome);
      refreshed = true;
      const next = readKiroAuthResult(located.dbPath);
      if (next.ok && next.auth.accessToken !== auth.accessToken) {
        response = await ask(next.auth);
        if (response.ok) return parseKiroQuota(await response.json().catch(() => null), lang);
        const retryText = await response.text().catch(() => "");
        if (isTokenRejected(response.status, retryText)) return signedOut();
        return refused("Kiro ", new Response(retryText, { status: response.status, headers: response.headers }), lang);
      }
      if (!next.ok && next.kind === "error") return unanswered();
      if (!ref.ok && !ref.signedOut) return unanswered();
      return signedOut();
    }
    return refused("Kiro ", new Response(firstText, { status: response.status, headers: response.headers }), lang);
  }
  return parseKiroQuota(await response.json().catch(() => null), lang);
}
