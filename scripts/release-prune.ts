// The releases bucket keeps, of the desktop, Android and Linux apps, the installer each feed names and any newer (a
// release whose files are put but whose feed is not yet, scripts/release-put.sh), and the installers (zip, exe, apk,
// tar.gz) its deltas are from: what the next release's deltas are made from (scripts/release-deltas.ts, up to 10 builds
// back, the betas' as the stable apps'; the owner, 2026-11-11). Not the newest N: Android's APK is put for every main
// commit before its feed, so installers that never were a feed would take the places. Of the betas also 30
// .blockmap/.sig. Other older installers are deleted, and older beta blockmaps; a stable release's blockmaps all stay
// (a few hundred KB each). A desktop app updates from the version it runs by fetching that version's blockmap (when it
// has not kept it) and the new file's changed blocks: no old installer is needed, so a beta up to 30 releases behind
// still updates by difference. A Windows installer's raw form (.raw.zst) stays as long as its installer. A delta
// (….from-<n>.delta) stays while its feed offers it (and when it is newer than what the feed names: being put); the
// station's archives kept under their own names (station/archive/<channel>/…) while their channel's feed names them,
// as its build, a base of its deltas or a release a station may go back to (its `earlier`), or are newer than it, and
// its deltas while it offers them. The web archives
// the beta Electron app took without a new app (made until 2026-10-26, when that app was moved to mbui's): the one its
// feed names, any newer, and the newest 5. What a station's job staged (staged/<when>-<commit>/: scripts/release-put.sh
// --stage) and no put took back and deleted: after two days. An Android release's native symbols (symbols/android/…:
// scripts/release.sh, read by scripts/crash-symbols.ts) once older than 30 days by the time the bucket says it was put
// (its listing's last_modified; the owner, 2026-11-11): one whose time cannot be read stays. The station's readers and
// opt-in Pion station in the prebuilt store (natives/{reader,pion-reader,station-pion}-<platform>-<key>.tar.gz:
// scripts/native.ts store-sync) once older than 14 days by the same word; the store's other parts never. The stations' own names, Node and the feeds are never touched.
// CI runs it after `put` (.github/workflows/pipeline.yml). An old file it could not delete stays for the next run's
// prune: a release already put and told never goes red for it (as scripts/native.ts's prune).
//   node scripts/release-prune.ts [--dry-run] [--ci-natives-only] [--max-seconds <n>]
// Needs CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID, else the token's first account).

import { createHash, createHmac } from "node:crypto";
import { baseFile } from "./release-deltas.ts";
import { tuiReleaseWords, type TuiRelease } from "../shared/release-signed.ts";

const BUCKET = "stillfail-releases";
const TUI_FEEDS = ["tui/latest.json", "tui/beta/latest.json"] as const;
export const FEEDS = [
  "desktop/stillfail-beta-mac.yml", "desktop/stillfail-beta.yml", "android/beta/latest.json",
  "desktop/stillfail-mac.yml", "desktop/stillfail.yml", "android/latest.json", "android/mbui/latest.json", "mac/mbui/latest.json",
  "mac/latest.json", "mac/beta/latest.json", "win/mbui/latest.json", "win/latest.json", "win/beta/latest.json",
  "linux/mbui/latest.json", "linux-arm64/mbui/latest.json", "station.json", "station-beta.json",
  // (Windows on ARM64's: its installers beside x64's, desktop/…-arm64-win.exe and win/stillfail-mbui-…-arm64-win.exe)
  "win-arm64/latest.json", "win-arm64/beta/latest.json", "win-arm64/mbui/latest.json",
  ...TUI_FEEDS,
];
/** An installer: its name before and after the version, and the version; then what goes with it (.blockmap, .sig, its
 * raw form, a delta to it) when it is one. */
const INSTALLER = /^((?:desktop|android|mac|win|linux)\/stillfail-(?:beta-|mbui-)?)(\d+(?:\.\d+\.\d+)?)(-[\w-]+\.(?:zip|dmg|exe|tar\.gz)|\.apk)(\.blockmap|\.sig|\.raw\.zst|\.from-\d+\.delta)?$/;
/** How many of a beta's newest blockmaps and .sigs stay. */
const BETA_BLOCKMAPS = 30;
/** The beta Electron app's web app: its feed, its archives, and how many of the newest stay. */
const WEB_FEED = "desktop/web/stillfail-beta-web.json";
const WEB_ARCHIVE = /^desktop\/web\/stillfail-beta-web-0\.\d+\.(\d+)\.tar\.gz$/;
const WEB_ARCHIVES = 5;
const CI_NATIVE_PREFIX = "staged/ci-natives/";
const CI_NATIVE = /^staged\/ci-natives\/(\d+)-/;
const CI_NATIVE_10_DIGIT = /^staged\/ci-natives\/(\d{10})-/;
const CI_NATIVE_SECONDS = 7 * 86400;

/** A branch's native chunks stay as long as the run's receipts. */
function expiredCiNative(key: string, now: number): boolean | undefined {
  const native = CI_NATIVE.exec(key);
  return native ? Number(native[1]) < now - CI_NATIVE_SECONDS : undefined;
}

/**
 * R2 lists keys in UTF-8 lexicographical order. Real `staged/ci-natives/` receipts start with a 10-digit Unix
 * timestamp (`cloud/src/index.ts`), so once `now - CI_NATIVE_SECONDS` is a 10-digit timestamp and listing reaches a
 * 10-digit key at or past the cutoff, no later 10-digit key in the prefix can be expired.
 */
export function ciNativePastCutoff(key: string, now: number): boolean {
  const cutoff = now - CI_NATIVE_SECONDS;
  if (cutoff < 1_000_000_000 || cutoff >= 10_000_000_000) return false;
  const m = CI_NATIVE_10_DIGIT.exec(key);
  return m !== null && Number(m[1]) >= cutoff;
}

/** What a station's job staged, by when (seconds since 1970), and how long it may stay there. */
const STAGED = /^staged\/(\d+)-/;
const STAGED_SECONDS = 2 * 24 * 3600;
/** An Android release's symbols, and how long they stay after they were put. */
const SYMBOLS = /^symbols\//;
const SYMBOLS_SECONDS = 30 * 24 * 3600;
/** The station's readers and opt-in Pion station main built, copied into the prebuilt store (scripts/native.ts store-sync), and how long they
 * stay after they were put: a stable release of up to a few days before fetches its own. One main still builds with is
 * copied again by its next run. The store's other parts (prebuilt by hand or shell libraries: shell, shell-apple-station, engine, ghostty-vt…) never go. */
const READER_NATIVE = /^natives\/(?:(?:pion-)?reader|station-pion)-(darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64)-[0-9a-f]{24}\.tar\.gz$/;
const READER_NATIVE_SECONDS = 14 * 24 * 3600;
/** The station's archives under their own names, and their deltas (scripts/release-deltas.ts). */
const STATION_ARCHIVE = /^station\/archive\/(stable|beta)\/(\d+)-([0-9a-f]{64})-([a-z0-9-]+?)(\.tar\.gz|\.zip|\.from-\d+-[0-9a-f]{16}\.delta)$/;
/** The station's signed included-changes manifests (scripts/release-included.ts). */
const STATION_INCLUDED = /^station\/included\/(\d+)-([0-9a-f]{16})\.json$/;
const TUI_ARCHIVE = /^tui\/monoid-tui-(0\.\d+\.\d+)-[0-9a-f]{16}-(darwin-arm64|linux-x64|linux-arm64)\.tar\.gz$/;
const TUI_VERSIONS = 5;
// An older stable release can be republished while beta pruning is running. Leave its new files time to reach the feed.
const TUI_UPLOAD_SECONDS = 15 * 60;

const older = (a: string, b: string) => {
  const [x, y] = [a.split(".").map(Number), b.split(".").map(Number)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};
/** An installer's group (its name without the version), version, and what it is beside an installer. */
const installer = (key: string) => {
  const m = key.match(INSTALLER);
  // (still.fail mbui's, android/stillfail-mbui-<n>.apk, kept as a beta's)
  return m ? { group: m[1]! + m[3]!, version: m[2]!, beta: m[1]!.endsWith("beta-") || m[1]!.endsWith("mbui-"), extra: m[4] ?? "" } : null;
};


/** Of the apps' feeds: the version each names, by group (the desktop's feeds name the file without its directory),
 * every delta one offers, and the versions of the installers its deltas are from, by group. */
const appFeeds = (feeds: Record<string, string>) => {
  const current = new Map<string, string>();
  const offered = new Set<string>();
  const bases = new Map<string, Set<string>>();
  for (const feed of FEEDS) {
    const text = feeds[feed];
    if (text === undefined || feed.startsWith("station") || feed.startsWith("tui/")) continue;
    // (a name ending there: not a delta's nor a raw form's, which name the installer at their start)
    for (const m of text.matchAll(/[\w.\/-]+?\.(?:zip|dmg|exe|apk|tar\.gz)(?=[^\w.\/-]|$)/g)) {
      const named = installer(m[0].includes("/") ? m[0] : `${feed.split("/")[0]}/${m[0]}`);
      if (named) current.set(named.group, named.version);
    }
    for (const m of text.matchAll(/[\w.\/-]+\.delta/g)) offered.add(m[0]);
    if (!feed.endsWith(".json")) continue;
    let f: any;
    try { f = JSON.parse(text); } catch { continue; }
    if (!Number.isSafeInteger(f?.versionCode) || typeof f.file !== "string" || !Array.isArray(f.deltas)) continue;
    for (const d of f.deltas) {
      const base = Number.isSafeInteger(d?.from) ? installer(baseFile(f.file, f.versionCode, d.from)) : null;
      if (base) bases.set(base.group, (bases.get(base.group) ?? new Set()).add(base.version));
    }
  }
  return { current, offered, bases };
};

/** The installers of `keys` newer than the version their feed names (a release being put, or never to be a feed). */
export function aheadOf(keys: string[], feeds: Record<string, string>): string[] {
  const { current } = appFeeds(feeds);
  return keys.filter((key) => {
    const file = installer(key);
    const named = file?.extra === "" && current.get(file.group);
    return !!named && older(named, file!.version);
  });
}

function tuiRetention(keys: string[], feeds: Record<string, string>) {
  let channels: TuiRelease[];
  try {
    channels = TUI_FEEDS.map((feed) => {
      const outer = JSON.parse(feeds[feed]!);
      const bytes = Buffer.from(outer.release, "base64");
      if (bytes.toString("base64") !== outer.release) throw new Error("invalid TUI feed encoding");
      return tuiReleaseWords(JSON.parse(bytes.toString("utf8")));
    });
  } catch {
    return null;
  }
  const named = new Set(channels.flatMap(({ builds }) => Object.values(builds).map(({ file }) => file)));
  const oldest = `0.1.${Math.min(...channels.map(({ build }) => build))}`;
  const versions = new Set(keys.flatMap((key) => TUI_ARCHIVE.exec(key)?.[1] ?? []));
  const newest = new Set([...versions].sort((a, b) => older(a, b) ? 1 : older(b, a) ? -1 : 0).slice(0, TUI_VERSIONS));
  return { named, oldest, newest };
}

/**
 * Which of the bucket's `keys` go: `feeds` the feeds' text by name (a feed not there: absent), `webNamed` the build the
 * web archives' feed names, `now` seconds since 1970, `putAt` when each key was put by the bucket's word (seconds since
 * 1970; a key without one: not known).
 */
export function doomedOf(keys: string[], feeds: Record<string, string>, webNamed: number | null, now: number, putAt: ReadonlyMap<string, number> = new Map()): string[] {
  const { current, offered, bases } = appFeeds(feeds);
  // The station's feeds: by channel, the build each names, the archives (by sha256) it names as its own or as a base
  // of its deltas, and its deltas.
  const station = new Map<string, { build: number; named: Set<string>; deltas: Set<string> }>();
  const stationIncluded = new Set<string>();
  for (const [feed, channel] of [["station.json", "stable"], ["station-beta.json", "beta"]] as const) {
    const text = feeds[feed];
    if (text === undefined) continue;
    try {
      const f = JSON.parse(text), words = JSON.parse(Buffer.from(f.release, "base64").toString("utf8"));
      const named = new Set<string>(Object.values(words.builds ?? {}).map((b: any) => String(b.sha256)));
      if (typeof words.included?.file === "string") stationIncluded.add(words.included.file);
      const deltas = new Set<string>();
      for (const list of Object.values(f.deltas ?? {})) for (const d of list as any[]) { named.add(String(d.base)); deltas.add(String(d.file)); }
      // (the releases a station may go back to: their archives and included manifests, by their signed words)
      for (const e of Array.isArray(f.earlier) ? f.earlier : []) {
        try {
          const ew = JSON.parse(Buffer.from(e.release, "base64").toString("utf8"));
          for (const b of Object.values<any>(ew.builds ?? {})) named.add(String(b.sha256));
          if (typeof ew.included?.file === "string") stationIncluded.add(ew.included.file);
        } catch {}
      }
      station.set(channel, { build: Number(words.build), named, deltas });
    } catch {
      // (a feed not read as one: nothing of its channel goes)
      station.set(channel, { build: Infinity, named: new Set(), deltas: new Set() });
    }
  }
  const maxStationBuild = station.size === 0 ? Infinity : Math.max(...[...station.values()].map((s) => s.build));

  // The versions of each installer's blockmaps and of its .sigs, newest first.
  const kind = (file: { group: string; extra: string }) => file.group + file.extra;
  const versions = new Map<string, string[]>();
  for (const key of keys) {
    const file = installer(key);
    if (file && (file.extra === ".blockmap" || file.extra === ".sig")) versions.set(kind(file), [...(versions.get(kind(file)) ?? []), file.version]);
  }
  for (const list of versions.values()) list.sort((a, b) => (older(a, b) ? 1 : older(b, a) ? -1 : 0));
  const webBuilds = keys.map((key) => Number(key.match(WEB_ARCHIVE)?.[1])).filter((n) => Number.isSafeInteger(n)).sort((a, b) => b - a);
  const tui = tuiRetention(keys, feeds);

  return keys.filter((key) => {
    const native = expiredCiNative(key, now);
    if (native !== undefined) return native;
    const staged = Number(key.match(STAGED)?.[1]);
    if (Number.isSafeInteger(staged)) return staged < now - STAGED_SECONDS;
    if (SYMBOLS.test(key)) {
      const put = putAt.get(key);
      return put !== undefined && Number.isFinite(put) && put < now - SYMBOLS_SECONDS;
    }
    if (READER_NATIVE.test(key)) {
      const put = putAt.get(key);
      return put !== undefined && Number.isFinite(put) && put < now - READER_NATIVE_SECONDS;
    }
    const web = Number(key.match(WEB_ARCHIVE)?.[1]);
    if (Number.isSafeInteger(web)) return webNamed !== null && web < webNamed && webBuilds.indexOf(web) >= WEB_ARCHIVES;
    const tuiVersion = TUI_ARCHIVE.exec(key)?.[1];
    if (tuiVersion) {
      const uploaded = putAt.get(key);
      // Only prune versions strictly older than both published channels so same-version re-releases never race pruning.
      return !!tui && !tui.named.has(key) && !tui.newest.has(tuiVersion) && older(tuiVersion, tui.oldest) &&
        (uploaded === undefined || uploaded < now - TUI_UPLOAD_SECONDS);
    }
    const archive = key.match(STATION_ARCHIVE);
    if (archive) {
      const feed = station.get(archive[1]!);
      if (!feed || Number(archive[2]) > feed.build) return false;
      return archive[5]!.endsWith(".delta") ? !feed.deltas.has(key) : !feed.named.has(archive[3]!);
    }
    const inc = key.match(STATION_INCLUDED);
    if (inc) {
      if (Number(inc[1]) > maxStationBuild) return false;
      return !stationIncluded.has(key);
    }
    const file = installer(key);
    const named = file && current.get(file.group);
    if (!file || !named || !older(file.version, named)) {
      // (a delta to the build its feed names that the feed does not offer: made by a run before this one's)
      return !!file && !!named && file.extra.endsWith(".delta") && file.version === named && !offered.has(key);
    }
    if (file.extra.endsWith(".delta")) return true;
    if (file.extra === ".blockmap" || file.extra === ".sig") {
      if (!file.beta) return false;
      return versions.get(kind(file))!.indexOf(file.version) >= BETA_BLOCKMAPS;
    }
    // (an installer, and its raw form with it: a base of its feed's deltas stays)
    return !bases.get(file.group)?.has(file.version);
  });
}

/** An object's key as the path of R2's REST API takes it: each segment escaped, its slashes kept. */
export const encodeObjectKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");

/** How long to wait after a 429: its Retry-After in seconds, held to 1..15 s; none read, 5 s. */
export const retryAfterMs = (response: Response): number => {
  const header = response.headers.get("retry-after");
  const seconds = header === null ? NaN : Number(header);
  return Number.isFinite(seconds) ? Math.min(15_000, Math.max(1_000, seconds * 1000)) : 5_000;
};

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Sleep = (ms: number) => Promise<void>;

class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

function remainingBudgetMs(defaultMs: number, deadlineMs: number | undefined, nowMs: () => number): number | null {
  if (deadlineMs === undefined) return defaultMs;
  const remaining = deadlineMs - nowMs();
  if (remaining <= 0) return null;
  return Math.max(1, Math.min(defaultMs, remaining));
}

/**
 * Cloudflare's REST API asked up to three times: a connection reset or a request past its 30 s (thrown), a 429 (after
 * its Retry-After) or another answer neither 2xx nor 404 is asked again; the third answer is returned as it is, the
 * third throw thrown.
 */
export async function apiWithRetry(
  fetchFn: Fetch,
  sleep: Sleep,
  token: string,
  path: string,
  init: RequestInit = {},
  options: { deadlineMs?: number | undefined; nowMs?: () => number } = {},
): Promise<Response> {
  const headers = { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` };
  const nowMs = options.nowMs ?? Date.now;
  for (let attempt = 1; ; attempt++) {
    const timeoutMs = remainingBudgetMs(30_000, options.deadlineMs, nowMs);
    if (timeoutMs === null) throw new BudgetExceededError(`time budget exceeded before requesting ${path}`);
    let response: Response;
    try {
      response = await fetchFn(`https://api.cloudflare.com/client/v4${path}`, {
        ...init, headers, signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const waitMs = 5_000;
      if (options.deadlineMs !== undefined && nowMs() + waitMs >= options.deadlineMs) {
        throw new BudgetExceededError(`time budget exceeded retrying ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (attempt === 3) throw error;
      await sleep(waitMs);
      continue;
    }
    if (response.ok || response.status === 404 || attempt === 3) return response;
    // (the body read and dropped, so that the connection goes back to the pool)
    await response.arrayBuffer().catch(() => {});
    const waitMs = response.status === 429 ? retryAfterMs(response) : 5_000;
    if (options.deadlineMs !== undefined && nowMs() + waitMs >= options.deadlineMs) {
      throw new BudgetExceededError(`time budget exceeded retrying ${path} after HTTP ${response.status}`);
    }
    await sleep(waitMs);
  }
}

export type ListedObject = { key: string; last_modified?: unknown };
export type ListPage = { result: ListedObject[]; result_info?: { cursor?: string; is_truncated?: boolean } };

/**
 * Walks paginated R2 List Objects results, stopping early when `stopAt` matches a key (used by `--ci-natives-only` to
 * skip unexpired keys past the 7-day cutoff) or when `deadlineMs` is reached after at least one page.
 */
export async function listKeys(
  fetchPage: (cursor: string) => Promise<ListPage>,
  options: { stopAt?: (key: string) => boolean; deadlineMs?: number | undefined; nowMs?: () => number } = {},
): Promise<{ keys: string[]; putAt: Map<string, number>; truncatedByBudget: boolean }> {
  const keys: string[] = [];
  const putAt = new Map<string, number>();
  const nowMs = options.nowMs ?? Date.now;
  let pages = 0;
  let truncatedByBudget = false;
  for (let cursor = ""; ;) {
    if (options.deadlineMs !== undefined && pages > 0 && nowMs() >= options.deadlineMs) {
      truncatedByBudget = true;
      break;
    }
    let page: ListPage;
    try {
      page = await fetchPage(cursor);
    } catch (error) {
      if (pages > 0 && (error instanceof BudgetExceededError || (options.deadlineMs !== undefined && nowMs() >= options.deadlineMs))) {
        truncatedByBudget = true;
        break;
      }
      throw error;
    }
    pages++;
    let stopped = false;
    for (const o of page.result) {
      if (options.stopAt?.(o.key)) {
        stopped = true;
        break;
      }
      keys.push(o.key);
      const put = typeof o.last_modified === "string" ? Date.parse(o.last_modified) / 1000 : NaN;
      if (Number.isFinite(put)) putAt.set(o.key, put);
    }
    if (stopped) break;
    cursor = page.result_info?.cursor ?? "";
    if (!page.result_info?.is_truncated || !cursor) break;
  }
  return { keys, putAt, truncatedByBudget };
}

export type R2TempCreds = { accessKeyId: string; secretAccessKey: string; sessionToken: string };

const S3_DELETE_BATCH_SIZE = 1000;
const S3_DELETE_CONCURRENCY = 4;
const BULK_DELETE_THRESHOLD = 16;

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const unescapeXml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|apos);|&#x([0-9a-fA-F]+);|&#(\d+);/g, (m, named, hex, dec) => {
    if (named === "amp") return "&";
    if (named === "lt") return "<";
    if (named === "gt") return ">";
    if (named === "quot") return '"';
    if (named === "apos") return "'";
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : m;
  });

/** Builds an S3 `DeleteObjects` (`POST /<bucket>?delete`) XML request body in quiet mode. */
export function s3DeleteObjectsXml(keys: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2003-03-15/"><Quiet>true</Quiet>${keys.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join("")}</Delete>`;
}

/**
 * Parses an S3 `DeleteObjects` XML response body. Returns `null` when the payload is not a `<DeleteResult>` document,
 * otherwise returns each `<Error>` entry reported for keys that could not be deleted.
 */
export function parseDeleteErrors(xml: string): { key: string; code: string; message: string }[] | null {
  if (!/<DeleteResult(?:\s[^>]*)?\/?>/.test(xml)) return null;
  const errors: { key: string; code: string; message: string }[] = [];
  for (const m of xml.matchAll(/<Error>([\s\S]*?)<\/Error>/g)) {
    const block = m[1]!;
    const tag = (name: string) => {
      const hit = new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`).exec(block);
      return hit ? unescapeXml(hit[1]!) : "";
    };
    errors.push({ key: tag("Key"), code: tag("Code") || "Unknown", message: tag("Message") });
  }
  return errors;
}

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();

/** Signs an S3 `DeleteObjects` (`POST https://<account>.r2.cloudflarestorage.com/<bucket>?delete`) request with AWS SigV4. */
export function signS3DeleteObjects(
  creds: R2TempCreds,
  account: string,
  bucket: string,
  body: string,
  nowDate: Date = new Date(),
): { url: string; headers: Record<string, string> } {
  const host = `${account}.r2.cloudflarestorage.com`;
  const bodyBuf = Buffer.from(body, "utf8");
  const contentMd5 = createHash("md5").update(bodyBuf).digest("base64");
  const payloadHash = sha256Hex(bodyBuf);
  const amzDate = nowDate.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const canonicalHeaders =
    `content-md5:${contentMd5}\n` +
    `content-type:application/xml\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n` +
    `x-amz-security-token:${creds.sessionToken}\n`;
  const signedHeaders = "content-md5;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token";
  const canonicalRequest = `POST\n/${bucket}\ndelete=\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, "auto");
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");
  return {
    url: `https://${host}/${bucket}?delete`,
    headers: {
      "content-md5": contentMd5,
      "content-type": "application/xml",
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      "x-amz-security-token": creds.sessionToken,
      authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

/**
 * Issues short-lived R2 S3 temporary credentials strictly scoped to non-empty `prefixes` for bulk `DeleteObjects`.
 * Refuses empty prefixes so it can never mint bucket-wide credentials; returns `null` when the token cannot verify or
 * issue temp credentials so callers fall back to REST `DELETE`.
 */
export async function issueR2DeleteCredentials(
  fetchFn: Fetch,
  token: string,
  account: string,
  bucket: string,
  prefixes: string[],
  mode: "actions-first" | "permission-only" = "actions-first",
  options: { deadlineMs?: number | undefined; nowMs?: () => number; log?: (line: string) => void } = {},
): Promise<{ creds: R2TempCreds; usedActions: boolean } | null> {
  if (!/^[a-f0-9]{32}$/.test(account) || prefixes.length === 0 || prefixes.some((p) => !p)) return null;
  const nowMs = options.nowMs ?? Date.now;
  const log = options.log ?? console.warn;
  const cfJson = async (path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; result: any }> => {
    const timeoutMs = remainingBudgetMs(15_000, options.deadlineMs, nowMs);
    if (timeoutMs === null) return { ok: false, status: 0, result: null };
    try {
      const response = await fetchFn(`https://api.cloudflare.com/client/v4${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.json().catch(() => null);
      const result = body && typeof body === "object" && body.success ? body.result : null;
      return { ok: response.ok && result !== null, status: response.status, result };
    } catch {
      return { ok: false, status: 0, result: null };
    }
  };
  let verified = await cfJson(`/accounts/${account}/tokens/verify`);
  if (!verified.ok || verified.result?.status !== "active") {
    verified = await cfJson("/user/tokens/verify");
  }
  const parentId = typeof verified.result?.id === "string" ? verified.result.id : "";
  if (!verified.ok || verified.result?.status !== "active" || !/^[a-f0-9]{32}$/.test(parentId)) {
    log(`release-prune: could not verify Cloudflare token for R2 temp credentials (HTTP ${verified.status})`);
    return null;
  }

  const base = { bucket, parentAccessKeyId: parentId, prefixes, ttlSeconds: 900 };
  const attempts: { payload: Record<string, unknown>; usedActions: boolean }[] = mode === "permission-only"
    ? [{ payload: { ...base, permission: "object-read-write" }, usedActions: false }]
    : [
        { payload: { ...base, actions: ["DeleteObject", "DeleteObjects"] }, usedActions: true },
        { payload: { ...base, permission: "object-read-write" }, usedActions: false },
      ];
  let lastStatus = 0;
  for (const { payload, usedActions } of attempts) {
    const granted = await cfJson(`/accounts/${account}/r2/temp-access-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    lastStatus = granted.status;
    if (granted.ok) {
      const { accessKeyId, secretAccessKey, sessionToken } = granted.result ?? {};
      if (typeof accessKeyId === "string" && accessKeyId && typeof secretAccessKey === "string" && secretAccessKey && typeof sessionToken === "string" && sessionToken) {
        return { creds: { accessKeyId, secretAccessKey, sessionToken }, usedActions };
      }
    }
    // Only fall through to the broader permission tier when the endpoint rejects the granular actions payload.
    if (granted.status !== 400 && granted.status !== 422) break;
    if (usedActions) {
      log(`release-prune: R2 temp credentials rejected delete-only actions (HTTP ${granted.status}); retrying with object-read-write`);
    }
  }
  log(`release-prune: could not issue R2 temp credentials (HTTP ${lastStatus}); falling back to per-object REST DELETE`);
  return null;
}

/**
 * Deletes `doomed` keys in batches of 1,000 via R2's S3 `DeleteObjects` API (up to 4 batches concurrently after a
 * single probe batch succeeds). If the probe batch returns a non-transient 400/401/403, returns `fallback: true` so
 * the caller can fall back to per-object REST `DELETE`.
 */
export async function deleteDoomedBulk(
  doomed: string[],
  creds: R2TempCreds,
  account: string,
  bucket: string,
  fetchFn: Fetch,
  sleep: Sleep,
  options: {
    log?: (line: string) => void;
    deadlineMs?: number | undefined;
    nowMs?: () => number;
    nowDate?: () => Date;
    batchSize?: number;
  } = {},
): Promise<{ deleted: number; left: number; stoppedByBudget: boolean; fallback: boolean }> {
  const log = options.log ?? console.error;
  const nowMs = options.nowMs ?? Date.now;
  const nowDate = options.nowDate ?? (() => new Date());
  const batchSize = options.batchSize ?? S3_DELETE_BATCH_SIZE;
  const batches: string[][] = [];
  for (let i = 0; i < doomed.length; i += batchSize) batches.push(doomed.slice(i, i + batchSize));
  if (batches.length === 0) return { deleted: 0, left: 0, stoppedByBudget: false, fallback: false };
  if (options.deadlineMs !== undefined && nowMs() >= options.deadlineMs) {
    return { deleted: 0, left: doomed.length, stoppedByBudget: true, fallback: false };
  }

  const sendBatch = async (batch: string[], probe: boolean): Promise<{ left: number; fallback: boolean; stoppedByBudget: boolean }> => {
    const body = s3DeleteObjectsXml(batch);
    for (let attempt = 1; ; attempt++) {
      const timeoutMs = remainingBudgetMs(30_000, options.deadlineMs, nowMs);
      if (timeoutMs === null) return { left: batch.length, fallback: false, stoppedByBudget: true };
      let response: Response;
      try {
        const { url, headers } = signS3DeleteObjects(creds, account, bucket, body, nowDate());
        response = await fetchFn(url, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        const waitMs = 5_000;
        if (attempt === 3 || (options.deadlineMs !== undefined && nowMs() + waitMs >= options.deadlineMs)) {
          const stopped = options.deadlineMs !== undefined && nowMs() + waitMs >= options.deadlineMs;
          log(`bulk deleting ${batch.length} keys failed (${error instanceof Error ? error.message : String(error)}): the next prune deletes them`);
          return { left: batch.length, fallback: false, stoppedByBudget: stopped };
        }
        await sleep(waitMs);
        continue;
      }
      if (probe && (response.status === 400 || response.status === 401 || response.status === 403)) {
        const text = await response.text().catch(() => "");
        const codeMatch = /<Code>([^<]+)<\/Code>/.exec(text);
        const code = codeMatch ? ` ${unescapeXml(codeMatch[1]!)}` : "";
        log(`release-prune: R2 S3 bulk DeleteObjects probe refused (HTTP ${response.status}${code})`);
        return { left: batch.length, fallback: true, stoppedByBudget: false };
      }
      if (response.ok) {
        const xml = await response.text();
        const errors = parseDeleteErrors(xml);
        if (errors === null) {
          log(`bulk deleting ${batch.length} keys returned an unexpected body: the next prune deletes them`);
          return { left: batch.length, fallback: false, stoppedByBudget: false };
        }
        for (const err of errors) {
          log(`deleting ${err.key || "(unknown key)"} failed (${err.code}): the next prune deletes it`);
        }
        return { left: Math.min(errors.length, batch.length), fallback: false, stoppedByBudget: false };
      }
      if (attempt === 3) {
        await response.arrayBuffer().catch(() => {});
        log(`bulk deleting ${batch.length} keys failed (${response.status}): the next prune deletes them`);
        return { left: batch.length, fallback: false, stoppedByBudget: false };
      }
      await response.arrayBuffer().catch(() => {});
      const waitMs = response.status === 429 ? retryAfterMs(response) : 5_000;
      if (options.deadlineMs !== undefined && nowMs() + waitMs >= options.deadlineMs) {
        log(`bulk deleting ${batch.length} keys stopped at time budget after HTTP ${response.status}: the next prune deletes them`);
        return { left: batch.length, fallback: false, stoppedByBudget: true };
      }
      await sleep(waitMs);
    }
  };

  const first = await sendBatch(batches[0]!, true);
  if (first.fallback) return { deleted: 0, left: doomed.length, stoppedByBudget: false, fallback: true };

  let left = first.left;
  let stoppedByBudget = first.stoppedByBudget;
  let next = 1;
  if (!stoppedByBudget) {
    const worker = async () => {
      while (next < batches.length) {
        if (options.deadlineMs !== undefined && nowMs() >= options.deadlineMs) {
          stoppedByBudget = true;
          return;
        }
        const idx = next++;
        const res = await sendBatch(batches[idx]!, false);
        left += res.left;
        if (res.stoppedByBudget) {
          stoppedByBudget = true;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(S3_DELETE_CONCURRENCY, batches.length - 1) }, () => worker()));
  }
  for (let i = next; i < batches.length; i++) left += batches[i]!.length;
  return { deleted: doomed.length - left, left, stoppedByBudget, fallback: false };
}

/**
 * The doomed keys deleted 8 at a time. One that will not go (its last answer neither 2xx nor 404, or thrown) is said and
 * left for the next prune, which finds it again: old files left a run longer never fail a release that was put.
 */
export async function deleteDoomed(
  doomed: string[],
  del: (key: string) => Promise<Response>,
  log: (line: string) => void = console.error,
  options: { deadlineMs?: number | undefined; nowMs?: () => number } = {},
): Promise<{ deleted: number; left: number; stoppedByBudget: boolean }> {
  let left = 0;
  let stoppedByBudget = false;
  const nowMs = options.nowMs ?? Date.now;
  for (let i = 0; i < doomed.length; i += 8) {
    if (options.deadlineMs !== undefined && i > 0 && nowMs() >= options.deadlineMs) {
      left += doomed.length - i;
      stoppedByBudget = true;
      break;
    }
    await Promise.all(doomed.slice(i, i + 8).map(async (key) => {
      try {
        const response = await del(key);
        if (response.ok || response.status === 404) return;
        left++;
        log(`deleting ${key} failed (${response.status}): the next prune deletes it`);
      } catch (error) {
        left++;
        log(`deleting ${key} failed (${error instanceof Error ? error.message : String(error)}): the next prune deletes it`);
      }
    }));
  }
  return { deleted: doomed.length - left, left, stoppedByBudget };
}

export function parseMaxSeconds(argv: string[]): number | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--max-seconds" || arg.startsWith("--max-seconds=")) {
      const raw = arg === "--max-seconds" ? argv[i + 1] : arg.slice("--max-seconds=".length);
      const parsed = raw === undefined ? NaN : Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`Invalid --max-seconds value: ${raw ?? "(missing)"}`);
      return parsed;
    }
  }
  return undefined;
}

if (import.meta.main) {
  const startedAtMs = Date.now();
  const dryRun = process.argv.includes("--dry-run");
  const ciNativesOnly = process.argv.includes("--ci-natives-only");
  const maxSeconds = parseMaxSeconds(process.argv.slice(2));
  const deadlineMs = maxSeconds === undefined ? undefined : startedAtMs + maxSeconds * 1000;
  // Spend at most half of `--max-seconds` on listing so the second half always makes forward deletion progress.
  const listDeadlineMs = maxSeconds === undefined ? undefined : startedAtMs + (maxSeconds / 2) * 1000;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");

  const sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const api = (path: string, init: RequestInit = {}, reqDeadlineMs: number | undefined = deadlineMs) =>
    apiWithRetry(fetch, sleep, token, path, init, { deadlineMs: reqDeadlineMs });
  const json = async (path: string, reqDeadlineMs: number | undefined = deadlineMs): Promise<any> => {
    const response = await api(path, {}, reqDeadlineMs);
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return response.json();
  };

  let account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) {
    const { result: accounts } = await json("/accounts");
    if (ciNativesOnly && accounts.length !== 1) throw new Error("Expected one Cloudflare account for CI archive cleanup");
    account = accounts[0].id;
  }
  const objects = `/accounts/${account}/r2/buckets/${BUCKET}/objects`;

  const now = Date.now() / 1000;
  // (each object's last_modified, an ISO 8601 time, when it was written: Cloudflare's R2 List Objects; one not read as a
  // time is left out of putAt, and what goes by it stays)
  const { keys, putAt, truncatedByBudget: listTruncated } = await listKeys(
    (cursor) => {
      const query = new URLSearchParams({ per_page: "1000" });
      if (ciNativesOnly) query.set("prefix", CI_NATIVE_PREFIX);
      if (cursor) query.set("cursor", cursor);
      return json(`${objects}?${query}`, listDeadlineMs);
    },
    ciNativesOnly
      ? { stopAt: (key) => ciNativePastCutoff(key, now), deadlineMs: listDeadlineMs }
      : { deadlineMs: listDeadlineMs },
  );

  let doomed: string[];
  if (ciNativesOnly) {
    doomed = keys.filter((key) => expiredCiNative(key, now) === true);
    console.log(`${doomed.length} expired CI chunks to delete${listTruncated ? " (listing paused at time budget)" : ""}`);
  } else {
    const feeds: Record<string, string> = {};
    for (const feed of FEEDS) {
      try {
        const response = await api(`${objects}/${encodeObjectKey(feed)}`);
        if (response.status === 404) continue;
        if (!response.ok) throw new Error(`${feed}: ${response.status}`);
        feeds[feed] = await response.text();
      } catch (error) {
        if (!feed.startsWith("tui/")) throw error;
        console.warn(`release-prune: could not read ${feed}, keeping TUI archives: ${error}`);
      }
    }
    // The web archives: the build the feed names (none: the feed is not out yet, and nothing goes).
    const webFeed = await api(`${objects}/${encodeObjectKey(WEB_FEED)}`);
    if (!webFeed.ok && webFeed.status !== 404) throw new Error(`${WEB_FEED}: ${webFeed.status}`);
    const webNamed = webFeed.ok ? Number((await webFeed.json()).build) : null;

    doomed = doomedOf(keys, feeds, webNamed, now, putAt);
    // (said each, so that what goes can be read from CI's log)
    for (const key of aheadOf(keys, feeds)) console.log(`above its feed: ${key}`);
    console.log(`${keys.length} files, ${doomed.length} old installers, deltas, blockmaps, archives, staged files, symbols and readers to delete`);
  }
  if (ciNativesOnly && doomed.length > 50) {
    for (const key of doomed.slice(0, 20)) console.log(`  ${key}`);
    console.log(`  ... (${doomed.length - 25} more)`);
    for (const key of doomed.slice(-5)) console.log(`  ${key}`);
  } else {
    for (const key of doomed) console.log(`  ${key}`);
  }
  if (dryRun) process.exit(0);

  let deleted = 0;
  let left = doomed.length;
  let stoppedByBudget = false;
  let usedBulk = false;
  let bulkViaActions = false;
  if (ciNativesOnly && doomed.length >= BULK_DELETE_THRESHOLD) {
    const prefixes = [CI_NATIVE_PREFIX];
    let issued = await issueR2DeleteCredentials(fetch, token, account!, BUCKET, prefixes, "actions-first", { deadlineMs });
    while (issued) {
      const bulk = await deleteDoomedBulk(doomed, issued.creds, account!, BUCKET, fetch, sleep, { deadlineMs });
      if (!bulk.fallback) {
        deleted = bulk.deleted;
        left = bulk.left;
        stoppedByBudget = bulk.stoppedByBudget;
        usedBulk = true;
        bulkViaActions = issued.usedActions;
        break;
      }
      if (issued.usedActions) {
        console.warn("release-prune: retrying R2 S3 bulk DeleteObjects with object-read-write temp credentials");
        issued = await issueR2DeleteCredentials(fetch, token, account!, BUCKET, prefixes, "permission-only", { deadlineMs });
        continue;
      }
      console.warn("release-prune: R2 S3 bulk DeleteObjects was refused; falling back to per-object REST DELETE");
      break;
    }
  }
  if (!usedBulk) {
    const res = await deleteDoomed(doomed, (key) => api(`${objects}/${encodeObjectKey(key)}`, { method: "DELETE" }), console.error, { deadlineMs });
    deleted = res.deleted;
    left = res.left;
    stoppedByBudget = res.stoppedByBudget;
  }
  const suffix = stoppedByBudget || listTruncated ? "; time budget reached" : "";
  const via = usedBulk ? ` via R2 S3 bulk DeleteObjects (${bulkViaActions ? "delete-only actions" : "object-read-write"})` : "";
  console.log(`deleted ${deleted}${via} (${left} left for next prune${suffix})`);
}
