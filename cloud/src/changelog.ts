// What changed, for people (scripts/changelog.ts): the changelog CI makes from main's history (scripts/changelog.ts) and
// keeps in the releases bucket as changelog.json, with what each part has released on a channel, so a client can say
// what its version has and what is still to come. Bug reports an entry fixes (`Fixes: FB-<n>`) are marked fixed with
// it, and once the fix is out on the channel the report came on, the station that sent it is told (POST
// /v1/feedback/fixed), for its agent to tell the person who reported it.
import { clock, etagMatches, readText, reply } from "./auth";
import { betaOrigin, header } from "./compat";
import type { Env } from "./env";
import { sharedRelease } from "./install.ts";
import { retryRead, unavailable, type ReleaseBucket } from "./releases";
import { noted, stationSender, type SpanNotes } from "./tracing";

export type Part = "station" | "web" | "android" | "desktop" | "cloud";
export type Channel = "stable" | "beta";

/** One commit's lines (scripts/changelog.ts). */
export interface ChangelogEntry {
  version: number;
  commit: string;
  at: number;
  text: string[];
  fixes: number[];
  /** Empty: it needs no release. */
  parts: Part[];
}

/** Compact fix record extracted from changelog entries for Directory.markFixed / fixedForStation. */
export type ChangelogFix = { number: number; version: number; parts: Part[] };

export function changelogFixesOf(entries: ChangelogEntry[]): ChangelogFix[] {
  return entries.flatMap((e) => e.fixes.map((number) => ({ number, version: e.version, parts: e.parts })));
}

/** The build each part has out on a channel (0.1.<n>: n), null where there is none to read. still.fail cloud is the one deployed: all of it. */
export type Released = Record<Exclude<Part, "cloud">, number | null>;

/** A fixed report, as its station is told it. */
export interface FixedReport {
  id: string;
  number: number;
  title: string;
  /** The version the fix came in, and the parts it is in, with what each has out on the report's channel. */
  version: number;
  parts: Part[];
  released: Released;
  /** The session and thread it was reported from (the station's context). */
  session: string | null;
  thread: string | null;
}

export type PlatformReleases = Released & { macos: number | null; windows: number | null };

type Bucket = ReleaseBucket | undefined;

/**
 * Told of a file that could not be read, which is not one that is not there. Only logged where nobody asks: the reports'
 * marks (fixedFor, api.ts markFixed) go without it on purpose, as no entries unmark nothing and a station is told later.
 */
type Failed = (file: string, error: unknown) => void;
const logged: Failed = (file, error) => console.error(`changelog ${file} unavailable:`, error);

const DEFAULT_CACHE_SECONDS = 300;

/** In-memory cache TTL in seconds for changelog and release feeds; unset or invalid falls back to 300, "0" disables caching. */
export function changelogCacheSeconds(env?: Pick<Env, "CHANGELOG_CACHE_SECONDS">): number {
  const raw = env?.CHANGELOG_CACHE_SECONDS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_CACHE_SECONDS;
  const seconds = Number(raw);
  return Number.isSafeInteger(seconds) ? seconds : DEFAULT_CACHE_SECONDS;
}

/**
 * The newest entries GET /v1/changelog answers: the client core shows at most its newest 200
 * (client/core-ts/src/changelog.ts `SHOWN`), while the beta's whole feed grew past 4,300 (1.2 MB, 2026-11-30), sent
 * whole to every device a release woke. What reports are marked fixed by (`changelog`, ServiceStatus `changelogFixes`)
 * still reads the whole of it.
 */
export const CHANGELOG_RESPONSE_MAX_ENTRIES = 500;

/** The entries GET /v1/changelog answers of a feed (newest first): its newest `CHANGELOG_RESPONSE_MAX_ENTRIES`. */
export function responseEntries(entries: ChangelogEntry[]): ChangelogEntry[] {
  return entries.length > CHANGELOG_RESPONSE_MAX_ENTRIES ? entries.slice(0, CHANGELOG_RESPONSE_MAX_ENTRIES) : entries;
}

/**
 * How long this place (the PoP) may keep a channel's body. Its age never makes it served stale: a body kept is served
 * only once ServiceStatus says its ETag is the one out. Kept no shorter than a day, so it is not dropped every few
 * minutes only to cross from the object again.
 */
export const POP_CACHE_MAX_SECONDS = 86_400;

/** Where a GET /v1/changelog answer came from, noted on its span (index.ts `takeNotes`). */
type Source = "edge" | "pop" | "do_304" | "do_body" | "do_fallback" | "direct";

const CHANGELOG_HEADERS = {
  "content-type": "application/json",
  "cache-control": "public, max-age=300",
  "referrer-policy": "no-referrer",
  vary: "x-stillfail-channel",
};

const ETAG_TOKEN = /^"[0-9a-f]{16}"$/;

/** Computes a strong 16-hex-char SHA-256 ETag (`"<16hex>"`) for a changelog response body. */
export async function etagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i++) hex += bytes[i]!.toString(16).padStart(2, "0");
  return `"${hex}"`;
}

function singleEtagToken(ifNoneMatch: string | null): string | null {
  if (!ifNoneMatch || ifNoneMatch.includes(",")) return null;
  const trimmed = ifNoneMatch.trim();
  if (!trimmed || trimmed === "*") return null;
  const bare = trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
  return ETAG_TOKEN.test(bare) ? bare : null;
}

// Pure-string bounded edge isolate cache (no I/O handles or Promises).
const EDGE_CACHE_MAX = 8;
const edgeChangelogCache = new Map<string, { etag: string; body: string }>();

function putEdgeChangelog(cacheKey: string, etag: string, body: string): void {
  edgeChangelogCache.delete(cacheKey);
  edgeChangelogCache.set(cacheKey, { etag, body });
  if (edgeChangelogCache.size > EDGE_CACHE_MAX) {
    const oldest = edgeChangelogCache.keys().next().value;
    if (oldest !== undefined) edgeChangelogCache.delete(oldest);
  }
}

/** Forgets what this isolate keeps (a test's cold isolate: test/worker.ts `/__test/cold-changelog`). */
export function forgetEdgeChangelog(): void {
  edgeChangelogCache.clear();
}

/**
 * Where this place (the PoP) keeps a channel's changelog, for isolates that do not have it yet: the body is still
 * served only once ServiceStatus says its ETag is the one out (so `/v1/releases/out` is seen at once), but it does not
 * cross from the object again (~1.2 MB on the beta, 2026-11-27). `origin` is the one the request reached this Worker
 * on (`reachedOrigin`): Cloudflare's `caches.default` keeps only URLs of the Worker's own zone, so a made-up host
 * (`.internal`, which Miniflare keeps) is never kept there.
 */
export function popChangelogKey(origin: string, channel: Channel, upstream: string): string {
  return `${origin}/__internal/changelog-cache/${encodeURIComponent(channel)}?upstream=${encodeURIComponent(upstream)}`;
}

/** The origin each request reached this Worker on, before a guest's forwarded origin took its place (guests.ts `served`). */
const reached = new WeakMap<Request, string>();

/** Notes that `request` reached this Worker on `origin` (index.ts, before `served`). */
export function reachedAt(request: Request, origin: string): void {
  reached.set(request, origin);
}

function reachedOrigin(request: Request): string {
  return reached.get(request) ?? new URL(request.url).origin;
}

/** The kept body's ETag as it was put (a cache may weaken its own `etag`). */
const POP_ETAG = "x-stillfail-changelog-etag";

function popCache(): Cache | undefined {
  try {
    return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  } catch {
    return undefined;
  }
}

export type ReadReleaseFileResult =
  | { ok: true; value: string | null; cacheable: boolean }
  | { ok: false; error: unknown };

/**
 * Reads a file from the releases bucket or `upstream` (RELEASES_UPSTREAM) when shared.
 * Distinguishes cacheable 404/missing (`cacheable: true`) from non-404 4xx responses such as 429 (`cacheable: false`)
 * and transient R2/upstream 5xx/network failures (`ok: false`).
 */
export async function readReleaseFile(bucket: Bucket, key: string, upstream?: string): Promise<ReadReleaseFileResult> {
  const got = await retryRead(async () => {
    const object = await bucket?.get(key);
    return object ? await new Response(object.body).text() : null;
  });
  if (!got.ok) return { ok: false, error: got.error };
  if (got.value !== null) return { ok: true, value: got.value, cacheable: true };
  if (!upstream || !sharedRelease(key)) return { ok: true, value: null, cacheable: Boolean(bucket) };
  try {
    const answer = await fetch(`${upstream.replace(/\/+$/, "")}/${key}`);
    if (answer.ok) return { ok: true, value: await answer.text(), cacheable: true };
    await answer.body?.cancel().catch(() => {});
    if (answer.status >= 500) return { ok: false, error: new Error(`upstream ${answer.status}`) };
    return { ok: true, value: null, cacheable: answer.status === 404 };
  } catch (error) {
    return { ok: false, error: new Error("upstream unreachable", { cause: error }) };
  }
}

async function read(bucket: Bucket, key: string, upstream?: string, failed: Failed = logged): Promise<string | null> {
  const result = await readReleaseFile(bucket, key, upstream);
  if (!result.ok) {
    failed(key, result.error);
    return null;
  }
  return result.value;
}

export function parseChangelog(text: string | null): ChangelogEntry[] {
  try {
    const value = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(value) ? (value as ChangelogEntry[]).filter((e) => Number.isSafeInteger(e?.version) && Array.isArray(e.text) && Array.isArray(e.parts)) : [];
  } catch {
    return [];
  }
}

/**
 * The changelog as CI last put it; empty before it has. The test channel's (changelog.json) is a commit an entry, and
 * is what reports are marked fixed by; the stable channel's (changelog-stable.json) a release an entry, as written for
 * it (docs/releases): read for the stable channel's apps, with the test channel's until there is one.
 */
export async function changelog(bucket: Bucket, channel: Channel = "beta", failed: Failed = logged): Promise<ChangelogEntry[]> {
  if (channel === "stable") {
    let stableFailed = false;
    const written = await entries(bucket, "changelog-stable.json", (file, error) => {
      stableFailed = true;
      failed(file, error);
    });
    // (one that could not be read is not one there is none of)
    if (written.length || stableFailed) return written;
  }
  return entries(bucket, "changelog.json", failed);
}

async function entries(bucket: Bucket, key: string, failed: Failed = logged): Promise<ChangelogEntry[]> {
  return parseChangelog(await read(bucket, key, undefined, failed));
}

/** n of a version said as 0.<m>.<n> (or a bare n). */
function build(said: unknown): number | null {
  const m = /^(?:0\.\d+\.)?(\d+)$/.exec(typeof said === "number" || typeof said === "string" ? String(said).trim() : "");
  return m ? Number(m[1]) : null;
}
const json = (text: string | null): Record<string, unknown> => {
  try {
    return (JSON.parse(text ?? "{}") as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
};

export function parseReleased(station: string | null, android: string | null, mac: string | null, win: string | null, web: string | null): PlatformReleases {
  const macos = build(json(mac).versionCode);
  const windows = build(json(win).versionCode);
  return {
    station: build(json(station).build ?? json(station).version),
    android: build(json(android).versionCode),
    macos, windows,
    desktop: macos !== null && windows !== null ? Math.min(macos, windows) : null,
    web: build(json(web).build ?? json(web).version),
  };
}

/**
 * What each part has out on a channel, from the feeds the updaters read (scripts/release.sh) and the web app's (deploy.py);
 * the station's from `upstream` where the bucket has none (monoid's cloud: its station is still.fail's, index.ts).
 */
export async function released(bucket: Bucket, channel: Channel, upstream?: string, failed: Failed = logged): Promise<PlatformReleases> {
  const beta = channel === "beta";
  const [station, android, mac, win, web] = await Promise.all([
    read(bucket, beta ? "station-beta.json" : "station.json", upstream, failed),
    read(bucket, beta ? "android/beta/latest.json" : "android/latest.json", undefined, failed),
    // (the Mac app's own updater's feed, which every product's has: monoid's never had electron-updater's .yml)
    read(bucket, beta ? "mac/beta/latest.json" : "mac/latest.json", undefined, failed),
    read(bucket, beta ? "win/beta/latest.json" : "win/latest.json", undefined, failed),
    read(bucket, beta ? "web-beta.json" : "web.json", undefined, failed),
  ]);
  return parseReleased(station, android, mac, win, web);
}

/** Whether all of a fix is out: each part it is in has released its version or a later one. */
export function out(entry: { version: number; parts: Part[] }, have: Released): boolean {
  return entry.parts.every((part) => part === "cloud" || (have[part] ?? 0) >= entry.version);
}

const channelOf = (request: Request, env: Env): Channel => (new URL(request.url).origin === betaOrigin(env) || header(request, "channel") === "beta" ? "beta" : "stable");

/**
 * GET /v1/changelog: { entries, released } on the channel of the host (or x-stillfail-channel), the newest
 * `CHANGELOG_RESPONSE_MAX_ENTRIES` entries. Anyone may read it. Unavailable while any of it cannot be read: a client
 * keeps what a 200 says in place of what it has (client/core-ts/src/changelog.ts). With `ctx`, what this place keeps
 * is put after the answer (`waitUntil`), not before it.
 */
export async function serveChangelog(request: Request, env: Env, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  const ttl = changelogCacheSeconds(env);
  const channel = channelOf(request, env);
  const from = (source: Source, response: Response) => noted(response, { "stillfail.changelog.source": source, "stillfail.changelog.channel": channel });
  const clientIfNoneMatch = request.headers.get("if-none-match");
  const notModifiedHeaders = (etag: string) => ({
    "cache-control": CHANGELOG_HEADERS["cache-control"],
    "referrer-policy": CHANGELOG_HEADERS["referrer-policy"],
    vary: CHANGELOG_HEADERS.vary,
    etag,
  });
  if (ttl > 0 && env.SERVICE_STATUS) {
    const upstream = env.RELEASES_UPSTREAM ?? "";
    const cacheKey = `${channel}\0${upstream}`;
    const pop = popCache();
    const popKey = popChangelogKey(reachedOrigin(request), channel, upstream);
    // A body this place keeps, read only once ServiceStatus says its ETag is the one out; cancelled otherwise.
    let popMatch: Response | undefined;
    let popUsed = false;
    const keep = async (etag: string, body: string) => {
      putEdgeChangelog(cacheKey, etag, body);
      if (!pop) return;
      const put = (async () => {
        try {
          const headers = { "content-type": "application/json", etag, [POP_ETAG]: etag, "cache-control": `public, max-age=${Math.max(ttl, POP_CACHE_MAX_SECONDS)}` };
          await pop.put(popKey, new Response(body, { headers }));
        } catch (error) {
          console.error("changelog pop cache put failed:", error);
        }
      })();
      if (ctx) ctx.waitUntil(put);
      else await put;
    };
    const full = (etag: string | undefined, body: string) => new Response(body, { status: 200, headers: etag ? { ...CHANGELOG_HEADERS, etag } : CHANGELOG_HEADERS });
    try {
      const edgeCached = edgeChangelogCache.get(cacheKey);
      if (!edgeCached && pop) {
        try {
          popMatch = await pop.match(popKey);
        } catch (error) {
          console.error("changelog pop cache match failed:", error);
        }
      }
      const popEtag = popMatch?.headers.get(POP_ETAG) ?? null;
      const knownEtag = edgeCached?.etag ?? popEtag ?? singleEtagToken(clientIfNoneMatch);
      const status = env.SERVICE_STATUS.getByName("primary");
      const result = await status.changelogResponse(channel, env.RELEASES_UPSTREAM ?? null, ttl, knownEtag);
      if (!result.ok) return from("do_body", unavailable(result.file, new Error(result.message)));
      if ("notModified" in result && result.notModified) {
        if (etagMatches(clientIfNoneMatch, result.etag)) {
          return from("do_304", new Response(null, { status: 304, headers: notModifiedHeaders(result.etag) }));
        }
        if (edgeCached && edgeCached.etag === result.etag) {
          edgeChangelogCache.delete(cacheKey);
          edgeChangelogCache.set(cacheKey, edgeCached);
          return from("edge", full(result.etag, edgeCached.body));
        }
        if (popMatch && popEtag === result.etag) {
          popUsed = true;
          const body = await popMatch.text();
          putEdgeChangelog(cacheKey, result.etag, body);
          return from("pop", full(result.etag, body));
        }
        // Defensive fallback: if DO returned notModified without a matching edge entry or client ETag match, fetch full body.
        const whole = await status.changelogResponse(channel, env.RELEASES_UPSTREAM ?? null, ttl, null);
        if (!whole.ok) return from("do_fallback", unavailable(whole.file, new Error(whole.message)));
        if ("body" in whole) {
          if (whole.etag) await keep(whole.etag, whole.body);
          return from("do_fallback", full(whole.etag, whole.body));
        }
      } else if ("body" in result) {
        if (result.etag) await keep(result.etag, result.body);
        if (result.etag && etagMatches(clientIfNoneMatch, result.etag)) {
          return from("do_body", new Response(null, { status: 304, headers: notModifiedHeaders(result.etag) }));
        }
        return from("do_body", full(result.etag, result.body));
      }
    } catch (error) {
      console.error("changelog cache unavailable:", error);
    } finally {
      if (popMatch && !popUsed) await popMatch.body?.cancel().catch(() => {});
    }
  }
  let failure = null as { file: string; error: unknown } | null;
  const failed: Failed = (file, error) => {
    failure ??= { file, error };
  };
  const [list, have] = await Promise.all([changelog(env.RELEASES, channel, failed), released(env.RELEASES, channel, env.RELEASES_UPSTREAM, failed)]);
  if (failure) return from("direct", unavailable(failure.file, failure.error));
  // (as ServiceStatus #buildChangelogResponse makes it: the same body, the same ETag)
  const body = JSON.stringify({ entries: responseEntries(list), released: have });
  const etag = await etagOf(body);
  if (etagMatches(clientIfNoneMatch, etag)) {
    return from("direct", new Response(null, { status: 304, headers: notModifiedHeaders(etag) }));
  }
  return from("direct", new Response(body, { status: 200, headers: { ...CHANGELOG_HEADERS, etag } }));
}

/** Marks the reports the changelog fixes, and gives what has been fixed of a station's reports and is out on their channel. */
export async function fixedFor(env: Env, station: string, told: string[], notes?: SpanNotes): Promise<FixedReport[]> {
  const dir = env.DIRECTORY.getByName("primary");
  const ttl = changelogCacheSeconds(env);
  const status = ttl > 0 && env.SERVICE_STATUS ? env.SERVICE_STATUS.getByName("primary") : null;
  const fixesStart = clock.now();
  const fixes = status
    ? await status.changelogFixes(ttl).catch(async (error) => {
        console.error("changelog cache unavailable:", error);
        return changelogFixesOf(await changelog(env.RELEASES));
      })
    : changelogFixesOf(await changelog(env.RELEASES));
  const dirStart = clock.now();
  const reports = await dir.fixedForStation(station, fixes, told);
  const releasedStart = clock.now();
  const have: Partial<Record<Channel, PlatformReleases>> = {};
  const fixed: FixedReport[] = [];
  for (const report of reports) {
    have[report.channel] ??= status
      ? await status.releasedVersions(report.channel, env.RELEASES_UPSTREAM ?? null, ttl).catch((error) => {
          console.error("changelog cache unavailable:", error);
          return released(env.RELEASES, report.channel, env.RELEASES_UPSTREAM);
        })
      : await released(env.RELEASES, report.channel, env.RELEASES_UPSTREAM);
    const { desktopPlatform, ...details } = report;
    const { macos, windows, ...parts } = have[report.channel]!;
    if (desktopPlatform === "macos") parts.desktop = macos;
    if (desktopPlatform === "windows") parts.desktop = windows;
    if (out(details, parts)) fixed.push({ ...details, released: parts });
  }
  const done = clock.now();
  if (notes) {
    notes["stillfail.fixed.fixes_ms"] = Math.max(0, dirStart - fixesStart);
    notes["stillfail.fixed.dir_ms"] = Math.max(0, releasedStart - dirStart);
    notes["stillfail.fixed.released_ms"] = Math.max(0, done - releasedStart);
    notes["stillfail.fixed.reports"] = reports.length;
  }
  return fixed;
}

/**
 * POST /v1/feedback/fixed, from a station, signed like its reports (tag station-feedback-fixed-v1): { told?: [id] } →
 * { fixed: FixedReport[] }: its reports fixed and out, but those it says it has told.
 */
export async function serveFixed(request: Request, env: Env): Promise<Response> {
  let raw: string;
  try {
    raw = await readText(request, 64 * 1024);
  } catch {
    return reply({ error: "too_large" }, 413);
  }
  const authStart = clock.now();
  const station = await stationSender(request, env, raw, "station-feedback-fixed-v1");
  const authMs = Math.max(0, clock.now() - authStart);
  if (!station) return reply({ error: "invalid_session" }, 401);
  let told: string[] = [];
  try {
    const value = JSON.parse(raw || "{}") as { told?: unknown };
    told = Array.isArray(value.told) ? value.told.filter((t): t is string => typeof t === "string" && /^[0-9A-Z]{26}$/.test(t)).slice(0, 100) : [];
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  const notes: SpanNotes = { "stillfail.fixed.auth_ms": authMs };
  const fixed = await fixedFor(env, station, told, notes);
  return noted(reply({ fixed }), notes);
}
