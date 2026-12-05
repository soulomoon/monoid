// Binary archives travel through temporary R2 storage. The run artifact holds only the
// filenames, digests and read receipts. A consumer needs no credentials and installs a file only after verifying it.
// One file with only node: imports: next-mac-cache.yml runs it copied out of the commit, alone.
import { createHash, randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { createReadStream, realpathSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const origin = "https://app.still.fail";
const endpoint = origin + "/releases/ci-natives";
const monoidOrigin = "https://app.monoid.build";
const monoidEndpoint = monoidOrigin + "/releases/ci-natives";
const monoidReceiptPrefix = "monoid/";
const asset = /^[a-z0-9-]+-[a-f0-9]{24}\.tar\.gz$/;
const receipt = /^[0-9]{10}-([0-9a-f]{40})\/[0-9a-f-]{36}$/;
const r2Host = /^[0-9a-f]{32}\.r2\.cloudflarestorage\.com$/;
const redirects = [301, 302, 303, 307, 308];

const log = (line) => process.stderr.write("native-handoff: " + line + "\n");
const reason = (error) => (error?.message ?? String(error)) + (error?.cause?.message ? " (" + error.cause.message + ")" : "");
const isRedirectError = (error) => Boolean(error?.redirect) || error?.cause?.message === "unexpected redirect";

/** The DNS server STILLFAIL_DIRECT_DNS names for release and R2 requests, or "" for the machine's routing. */
function directDns(url) {
  const dns = process.env.STILLFAIL_DIRECT_DNS;
  return dns && url.protocol === "https:" && (url.hostname === "app.still.fail" || url.hostname === "app.monoid.build" || r2Host.test(url.hostname)) ? dns : "";
}

/** Up to two IPv4 addresses of `host` from `dns`, given up after `ms` or when `signal` aborts. */
async function directAddresses(dns, host, ms, signal) {
  signal?.throwIfAborted();
  const resolver = new Resolver({ timeout: 2000, tries: 2 });
  resolver.setServers([dns]);
  // (cancelled, the lookup rejects after the race is decided: handled here, not left to end the process)
  const lookup = resolver.resolve4(host);
  lookup.catch(() => {});
  let timer, stop;
  const given = new Promise((_, fail) => {
    timer = setTimeout(() => { resolver.cancel(); fail(new Error("no answer from " + dns + " in " + ms + " ms")); }, ms);
    stop = () => { resolver.cancel(); fail(signal.reason); };
    signal?.addEventListener("abort", stop, { once: true });
  });
  try {
    return (await Promise.race([lookup, given])).slice(0, 2);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * Build an AbortSignal that aborts after `ms` or when `callerSignal` aborts, using an explicit
 * AbortController + setTimeout instead of `AbortSignal.any([AbortSignal.timeout(ms), callerSignal])`
 * so timeout enforcement never relies on composite-signal retention semantics.
 */
function timeoutSignal(ms, callerSignal, unref = false) {
  const controller = new AbortController();
  let timer = null;
  const onCallerAbort = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    controller.abort(callerSignal.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      timer = null;
      callerSignal?.removeEventListener("abort", onCallerAbort);
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      controller.abort(err);
    }, ms);
    if (unref) timer.unref?.();
  }
  const cleanup = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    callerSignal?.removeEventListener("abort", onCallerAbort);
  };
  return { signal: controller.signal, cleanup };
}

/** Reject promptly when `signal` aborts even if a wedged fetch()/body read ignores the signal. */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => {});
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/** One request to `address` with the URL's own Host and TLS name; any HTTP answer but a redirect is the Response. */
function directRequest(url, address, init, routeMs, idleMs) {
  const headers = Object.fromEntries(new Headers(init.headers));
  headers.host = url.host;
  let body = init.body ?? null;
  if (typeof body === "string") body = Buffer.from(body);
  else if (body !== null && !(body instanceof Uint8Array)) throw new TypeError("Unsupported body for a direct request");
  if (body !== null && headers["content-length"] === undefined) headers["content-length"] = String(body.byteLength);
  const { signal, cleanup } = timeoutSignal(routeMs, init.signal, true);
  return new Promise((ok, fail) => {
    const failClean = (err) => { cleanup(); fail(err); };
    const request = httpsRequest({ hostname: address, port: url.port || 443, servername: url.hostname,
      path: url.pathname + url.search, method: init.method ?? "GET", headers, signal }, (response) => {
      const status = response.statusCode ?? 0;
      if (redirects.includes(status)) {
        response.resume();
        // The server's own answer, as fetch's redirect: "error" would refuse it: no other route is tried.
        const location = r2Host.test(url.hostname) ? "" : " to " + response.headers.location;
        failClean(Object.assign(new Error("HTTP " + status + ": redirected" + location), { status, redirect: true }));
        return;
      }
      // The route's deadline and the caller's signal hold over the body too: a stalled read is cut, not waited on.
      const stop = () => response.destroy(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      response.once("close", () => { signal.removeEventListener("abort", stop); cleanup(); });
      const resultHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) resultHeaders.append(name, item);
        else if (value !== undefined) resultHeaders.set(name, value);
      }
      const nobody = [204, 205, 304].includes(status);
      if (nobody) response.resume();
      ok(new Response(nobody ? null : Readable.toWeb(response), { status, headers: resultHeaders }));
    });
    request.setTimeout(idleMs, () => request.destroy(new Error("no bytes moved in " + idleMs + " ms")));
    request.on("error", failClean);
    request.end(body ?? undefined);
  });
}

const preferredRoutes = new Map();

function usualRequest(at, init, usualMs) {
  const { signal, cleanup } = timeoutSignal(usualMs, init.signal, true);
  return fetch(at, { ...init, redirect: "error", signal }).catch((err) => { cleanup(); throw err; });
}

/**
 * fetch, but a request to the releases Worker or R2 S3 under STILLFAIL_DIRECT_DNS (the CI Mac) goes
 * to each of that server's first two addresses in turn and then by the machine's own routing, as native.ts's
 * fetchNative and release-put.sh's cf_curl do: through the home network's proxy an upload stalled until its deadline
 * (release/2026-11-25's natives-mac-reader, 45428114521 and 45432440965). A route that answers anything ends it; one
 * that fails is said and the next tried. Once a route succeeds for an origin, later chunks try it first so a multi-part
 * upload does not repeat dead direct timeouts on every chunk (falling back to the other routes if it later fails).
 * Redirects are refused, as fetch's redirect: "error".
 */
export async function fetchHandoff(at, init = {}, options = {}) {
  const { dnsMs = 5_000, routeMs = 15_000, idleMs = 8_000, usualMs = 120_000 } = options;
  const url = new URL(at), dns = directDns(url);
  if (!dns) return fetch(at, init);
  const method = init.method ?? "GET";
  const upload = r2Host.test(url.hostname);
  const destination = upload ? "R2 object" : url.pathname;
  const routeError = upload ? (error) => error?.name ?? "error" : reason;
  const routeKey = dns + "\0" + url.origin;
  const preferred = preferredRoutes.get(routeKey);
  let triedDirect = "", triedUsual = false, lastError = null;
  if (preferred?.kind === "direct") {
    try {
      const response = await directRequest(url, preferred.address, init, routeMs, idleMs);
      if (response.status >= 500) preferredRoutes.delete(routeKey);
      return response;
    } catch (error) {
      if (error?.redirect || init.signal?.aborted) throw error;
      preferredRoutes.delete(routeKey);
      triedDirect = preferred.address;
      lastError = error;
      log(method + " " + destination + " at " + preferred.address + " failed (" + routeError(error) + "); trying the next route");
    }
  } else if (preferred?.kind === "usual") {
    try {
      const response = await usualRequest(at, init, usualMs);
      if (response.status >= 500) preferredRoutes.delete(routeKey);
      return response;
    } catch (error) {
      if (isRedirectError(error) || init.signal?.aborted) throw error;
      preferredRoutes.delete(routeKey);
      triedUsual = true;
      lastError = error;
      log(method + " " + destination + " by the usual route failed (" + routeError(error) + "); trying direct routes");
    }
  }
  let addresses = [];
  try {
    addresses = await directAddresses(dns, url.hostname, dnsMs, init.signal ?? undefined);
    if (!addresses.length) log("no IPv4 address of " + url.hostname + " from " + dns + "; by the usual route");
  } catch (error) {
    if (init.signal?.aborted) throw error;
    log("resolving " + url.hostname + " at " + dns + " failed (" + reason(error) + "); by the usual route");
  }
  for (const address of addresses) {
    if (address === triedDirect) continue;
    try {
      const response = await directRequest(url, address, init, routeMs, idleMs);
      if (response.status < 500) preferredRoutes.set(routeKey, { kind: "direct", address });
      return response;
    } catch (error) {
      if (error?.redirect || init.signal?.aborted) throw error;
      lastError = error;
      log(method + " " + destination + " at " + address + " failed (" + routeError(error) + "); trying the next route");
    }
  }
  if (triedUsual) throw lastError ?? new Error("all handoff routes failed");
  const response = await usualRequest(at, init, usualMs);
  if (response.status < 500) preferredRoutes.set(routeKey, { kind: "usual" });
  return response;
}

const getTimeoutsMs = [20_000, 30_000, 45_000, 60_000];
// Direct routes (STILLFAIL_DIRECT_DNS on Shanghai/Mini1 runners) already abort stalled sockets in idleMs (8 s);
// a healthy 4 MB chunk over evening international egress can stream steadily for 25-40 s, so routeMs starts at 60 s
// instead of aborting healthy streams at 20 s and 30 s (#45632883823, #8703).
const directGetTimeoutsMs = [60_000, 60_000, 90_000];
const writeTimeoutsMs = [60_000, 60_000, 60_000];
const r2UploadTimeoutsMs = [35_000, 35_000, 35_000];
// Presigned R2 PUT URLs expire after 120 s (NATIVE_UPLOAD_TTL_SECONDS): stop retrying before expiry.
const r2UploadDeadlineMs = 95_000;
const knownTargets = [
  "ios-sim-arm64", "android-arm64", "darwin-arm64", "darwin-x64",
  "linux-arm64", "linux-x64", "win32-arm64", "win32-x64", "ios-arm64", "wasm32",
];

/** The `{ part, target, key }` encoded in a native archive filename, or null when unrecognized. */
export function archiveMeta(name) {
  const match = /^([a-z0-9-]+)-([a-f0-9]{24})\.tar\.gz$/.exec(name);
  if (!match) return null;
  const [, stem, key] = match;
  for (const target of knownTargets) {
    if (stem.endsWith("-" + target) && stem.length > target.length + 1) {
      return { part: stem.slice(0, -(target.length + 1)), target, key };
    }
  }
  return null;
}

/** The target triple encoded in a native archive filename, or null when unrecognized. */
export function archiveTarget(name) {
  return archiveMeta(name)?.target ?? null;
}

function resolvePartSet(spec) {
  if (!spec) return null;
  const raw = typeof spec === "string" ? spec.split(",") : Array.from(spec);
  const parts = new Set();
  for (const item of raw) {
    const trimmed = String(item).trim();
    if (trimmed) parts.add(trimmed);
  }
  return parts.size ? parts : null;
}

/** Allowed targets for `restore`, or null to download every archive in the manifests. */
export function resolveTargets(spec, host = `${process.platform}-${process.arch}`) {
  if (!spec || spec === "all") return null;
  const allowed = new Set();
  for (const raw of String(spec).split(",")) {
    const item = raw.trim();
    if (!item) continue;
    if (item === "all") return null;
    if (item === "host") {
      allowed.add(host);
      allowed.add("wasm32");
    } else {
      allowed.add(item);
    }
  }
  return allowed.size ? allowed : null;
}

async function transfer(url, options, consume, policy = {}) {
  const direct = directDns(new URL(url));
  const method = options.method ?? "GET";
  const timeouts = policy.timeoutsMs ?? (method === "GET" ? (direct ? directGetTimeoutsMs : getTimeoutsMs) : writeTimeoutsMs);
  const maxAttempts = timeouts.length;
  const backoffMs = policy.backoffMs ?? ((attempt) => attempt * 1000);
  const callerSignal = options.signal;
  for (let attempt = 1; ; attempt++) {
    callerSignal?.throwIfAborted();
    try {
      const timeoutMs = timeouts[Math.min(attempt - 1, timeouts.length - 1)];
      const attemptTimeout = direct ? null : timeoutSignal(timeoutMs, callerSignal);
      const signal = direct ? callerSignal : attemptTimeout.signal;
      try {
        // Directly, pass the escalating attempt deadline to fetchHandoff's routeMs so retries do not stay pinned at 15 s;
        // otherwise GETs cut stalls fast via an explicit AbortController timer (and raceAbort in case fetch ignores abort).
        const fetcher = policy.fetcher ?? fetchHandoff;
        const attemptWork = (async () => {
          const response = await fetcher(
            url,
            { ...options, redirect: "error", ...(signal ? { signal } : {}) },
            direct ? { routeMs: timeoutMs } : undefined,
          );
          if (response.ok) return await consume(response);
          const text = (await response.text().catch(() => "")).trim().slice(0, 200);
          throw Object.assign(new Error("HTTP " + response.status + (text ? ": " + text : "")), { status: response.status });
        })();
        return await raceAbort(attemptWork, signal);
      } finally {
        attemptTimeout?.cleanup();
      }
    } catch (error) {
      const status = error?.status;
      if (direct && !callerSignal?.aborted && !(status && status < 500 && status !== 429)) {
        preferredRoutes.delete(direct + "\0" + new URL(url).origin);
      }
      if (callerSignal?.aborted || attempt >= maxAttempts || (status && status < 500 && status !== 429)) throw error;
      const delay = backoffMs(attempt);
      log(method + " " + new URL(url).pathname + " attempt " + attempt + " failed (" + reason(error) + "); again in " + (delay / 1000) + " s");
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { callerSignal?.removeEventListener("abort", stop); resolve(); }, delay);
        const stop = () => { clearTimeout(timer); reject(callerSignal.reason); };
        callerSignal?.addEventListener("abort", stop, { once: true });
      });
    }
  }
}

/** A new OIDC token of this run's, for the releases Worker. */
async function oidcToken(audience) {
  const oidc = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  oidc.searchParams.set("audience", audience);
  const { value } = await transfer(oidc, { headers: { authorization: "Bearer " + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN } }, (r) => r.json());
  return value;
}

async function requestUpload(bytes, token) {
  try {
    return await transfer(monoidEndpoint, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ length: bytes.byteLength }) }, (response) => response.json());
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

export async function uploadToR2(upload, key, bytes, policy = {}) {
  let url;
  try { url = new URL(upload); } catch { throw new Error("Invalid R2 upload URL"); }
  if (url.protocol !== "https:" || !r2Host.test(url.hostname) || url.port || url.username || url.password || url.hash ||
      url.pathname !== "/stillfail-releases/staged/ci-natives/" + key || !url.searchParams.has("X-Amz-Signature")) {
    throw new Error("Invalid R2 upload URL");
  }
  const direct = directDns(url);
  const timeouts = policy.timeoutsMs?.length ? policy.timeoutsMs : r2UploadTimeoutsMs;
  const maxAttempts = timeouts.length;
  const backoffMs = policy.backoffMs ?? ((attempt) => attempt * 1000);
  const fetcher = policy.fetcher ?? fetchHandoff;
  const now = policy.now ?? Date.now;
  const deadline = now() + (policy.deadlineMs ?? r2UploadDeadlineMs);
  for (let attempt = 1; ; attempt++) {
    const remaining = deadline - now();
    const timeoutMs = Math.min(timeouts[Math.min(attempt - 1, timeouts.length - 1)], Math.max(1, remaining));
    const attemptTimeout = timeoutSignal(timeoutMs, null);
    let response;
    try {
      response = await raceAbort(
        fetcher(
          url,
          {
            method: "PUT",
            headers: { "content-length": String(bytes.byteLength), "if-none-match": "*" },
            body: bytes,
            redirect: "error",
            signal: attemptTimeout.signal,
          },
          direct ? { routeMs: Math.min(timeoutMs, 15_000), usualMs: timeoutMs } : undefined,
        ),
        attemptTimeout.signal,
      );
    } catch (error) {
      attemptTimeout.cleanup();
      const redirected = isRedirectError(error);
      if (direct && !redirected) preferredRoutes.delete(direct + "\0" + url.origin);
      const delay = backoffMs(attempt);
      if (redirected || attempt >= maxAttempts || now() + delay >= deadline) {
        throw new Error("The direct R2 upload did not respond");
      }
      log("PUT R2 object attempt " + attempt + " failed (did not respond); again in " + (delay / 1000) + " s");
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    attemptTimeout.cleanup();
    await response.body?.cancel().catch(() => {});
    // Each URL names a fresh, immutable object. A retry can find the preceding route's completed write.
    if (response.ok || response.status === 412) return;
    const retryable = response.status === 429 || response.status >= 500;
    if (direct && retryable) preferredRoutes.delete(direct + "\0" + url.origin);
    const delay = backoffMs(attempt);
    if (!retryable || attempt >= maxAttempts || now() + delay >= deadline) {
      throw new Error("R2 upload returned HTTP " + response.status);
    }
    log("PUT R2 object attempt " + attempt + " failed (HTTP " + response.status + "); again in " + (delay / 1000) + " s");
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

async function put(dir, manifest) {
  const files = await readdir(dir);
  if (!files.length) return;
  let direct = process.env.STILLFAIL_NATIVE_DIRECT_R2 === "1";
  // Keep OIDC tokens and in-flight refreshes isolated per audience so a late direct-route refresh
  // can never overwrite the origin-route token after fallbackToOrigin() flips direct to false.
  const tokens = {
    direct: direct ? await oidcToken(monoidOrigin) : null,
    origin: direct ? null : await oidcToken(origin),
  };
  const refreshes = { direct: null, origin: null };
  let fallbackInit = null;
  const rawConcurrency = Number(process.env.STILLFAIL_NATIVE_PUT_CONCURRENCY ?? 1);
  const concurrency = Number.isFinite(rawConcurrency) ? Math.max(1, Math.min(8, Math.floor(rawConcurrency))) : 1;

  const refreshToken = async (route, failedToken, retry) => {
    if (tokens[route] !== failedToken) return tokens[route];
    if (!refreshes[route]) {
      const targetOrigin = route === "direct" ? monoidOrigin : origin;
      refreshes[route] = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 2000 * (retry + 1)));
        const fresh = await oidcToken(targetOrigin);
        tokens[route] = fresh;
        return fresh;
      })().finally(() => { refreshes[route] = null; });
    }
    return refreshes[route];
  };

  const fallbackToOrigin = async () => {
    if (!direct && !fallbackInit) return;
    if (!fallbackInit) {
      fallbackInit = (async () => {
        if (!direct) return;
        log("monoid has no direct R2 upload configured; using the still.fail upload endpoint");
        tokens.origin = await oidcToken(origin);
        direct = false;
      })().finally(() => { fallbackInit = null; });
    }
    await fallbackInit;
  };

  const uploadChunk = async (bytes) => {
    let part;
    let usedDirect = direct;
    let sentRoute = "origin";
    let sentToken = null;
    for (let retry = 0; ; retry++) {
      if (fallbackInit) await fallbackInit;
      usedDirect = direct;
      try {
        if (usedDirect) {
          sentRoute = "direct";
          sentToken = tokens.direct;
          part = await requestUpload(bytes, sentToken);
        } else {
          part = null;
        }
        if (!part) {
          if (usedDirect) {
            await fallbackToOrigin();
            usedDirect = false;
          }
          sentRoute = "origin";
          sentToken = tokens.origin;
          part = await transfer(endpoint, { method: "PUT", headers: { authorization: "Bearer " + sentToken }, body: bytes }, (r) => r.json());
        }
        break;
      } catch (error) {
        if (error?.status !== 401 || retry === 2) throw error;
        if (sentRoute === "direct" && !direct) continue;
        await refreshToken(sentRoute, sentToken, retry);
      }
    }
    if (receipt.exec(part.receipt)?.[1] !== process.env.GITHUB_SHA) throw new Error("Invalid native upload receipt");
    if (usedDirect) await uploadToR2(part.upload, part.receipt, bytes);
    return usedDirect ? monoidReceiptPrefix + part.receipt : part.receipt;
  };

  const entries = [];
  for (const name of files) {
    if (!asset.test(name)) throw new Error("Unexpected native archive name: " + name);
    const chunks = [];
    const hash = createHash("sha256");
    const inFlight = new Set();
    let firstError = null;
    let index = 0;
    const stream = createReadStream(join(dir, name), { highWaterMark: 4 * 1024 * 1024 });
    try {
      for await (const bytes of stream) {
        if (firstError) break;
        hash.update(bytes);
        const chunkIndex = index++;
        const task = uploadChunk(bytes).then(
          (key) => { chunks[chunkIndex] = key; },
          (err) => { if (!firstError) firstError = err; },
        ).finally(() => { inFlight.delete(task); });
        inFlight.add(task);
        if (inFlight.size >= concurrency) {
          await Promise.race(inFlight);
          if (firstError) break;
        }
      }
    } finally {
      stream.destroy();
      await Promise.allSettled(inFlight);
    }
    if (firstError) throw firstError;
    if (!chunks.length) throw new Error("Empty native archive: " + name);
    entries.push({ name, sha256: hash.digest("hex"), chunks });
    console.log((chunks.every((key) => key.startsWith(monoidReceiptPrefix)) ? "Staged directly in R2: " : "Staged in R2: ") + name);
  }
  await writeFile(manifest, JSON.stringify(entries));
}

function receiptLocation(key) {
  return key.startsWith(monoidReceiptPrefix)
    ? { endpoint: monoidEndpoint, receipt: key.slice(monoidReceiptPrefix.length) }
    : { endpoint, receipt: key };
}

/** Default native cache directory (matching scripts/native.ts); explicit STILLFAIL_NATIVE_CACHE="" disables it. */
export function defaultNativeCache(platform = process.platform, env = process.env, home = homedir()) {
  if (env.STILLFAIL_NATIVE_CACHE !== undefined) return env.STILLFAIL_NATIVE_CACHE;
  if (platform === "darwin") return join(home, "Library/Caches/stillfail-native");
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData/Local"), "stillfail-native");
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "stillfail-native");
}

export async function restore(dir, sha, options = {}) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Missing source commit for native artifacts");
  const allowed = resolveTargets(options.targets, options.host);
  const excludedParts = resolvePartSet(options.excludeParts);
  const cacheDir = options.cacheDir !== undefined ? String(options.cacheDir) : defaultNativeCache();
  const rawConcurrency = options.concurrency ?? 4;
  const concurrency = Number.isFinite(rawConcurrency) ? Math.max(1, Math.floor(rawConcurrency)) : 4;
  const policy = {
    ...(options.getTimeoutsMs ? { timeoutsMs: options.getTimeoutsMs } : {}),
    ...(options.backoffMs ? { backoffMs: options.backoffMs } : {}),
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
  };
  const restored = new Set();
  const files = await readdir(dir).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  for (const manifest of files.filter((f) => /^natives(?:-mac(?:-reader|-shell-station|-station-pion)?|-win-reader|-harness|-(?:linux-x64|linux-arm64|win32-x64|win32-arm64|android-arm64|wasm32)(?:-(?:shell|mesh|rescue|other|readers))?)?\.r2\.json$/.test(f))) {
    const entries = JSON.parse(await readFile(join(dir, manifest), "utf8"));
    for (const { name, sha256, chunks } of entries) {
      if (!asset.test(name) || !/^[a-f0-9]{64}$/.test(sha256) || !Array.isArray(chunks) || !chunks.length ||
          !chunks.every((key) => typeof key === "string" && receipt.exec(receiptLocation(key).receipt)?.[1] === sha)) throw new Error("Invalid native manifest");
      const meta = archiveMeta(name);
      if (allowed && meta && !allowed.has(meta.target)) continue;
      if (excludedParts && meta && excludedParts.has(meta.part)) continue;
      if (restored.has(name)) continue;
      // scripts/native.ts checks the local native cache ($STILLFAIL_NATIVE_CACHE on ci-1, or the OS default cache
      // such as ~/Library/Caches/stillfail-native on Mini1) before STILLFAIL_NATIVE_INBOX. Skip re-downloading via R2
      // if the entry is already complete and unlocked: touch .access first (so a concurrent trimCache sees fresh mtime
      // before deleting), then verify no .lock is held and manifest is still present.
      if (cacheDir && meta) {
        const entryDir = join(cacheDir, meta.part, `${meta.target}-${meta.key}`);
        const cachedManifest = join(entryDir, "manifest.json");
        if ((await stat(cachedManifest).catch(() => null))?.isFile()) {
          const access = join(cacheDir, ".access", meta.part, `${meta.target}-${meta.key}`);
          await mkdir(dirname(access), { recursive: true }).then(() => writeFile(access, "")).catch(() => {});
          const locked = Boolean(await stat(`${entryDir}.lock`).catch(() => null));
          if (!locked && (await stat(cachedManifest).catch(() => null))?.isFile()) {
            restored.add(name);
            console.log("Already in native cache: " + name);
            continue;
          }
        }
      }
      const results = new Array(chunks.length);
      let next = 0;
      let firstError = null;
      const abort = new AbortController();
      const worker = async () => {
        while (firstError === null) {
          const index = next++;
          if (index >= chunks.length) break;
          const { endpoint: host, receipt: key } = receiptLocation(chunks[index]);
          try {
            results[index] = Buffer.from(await transfer(host + "/" + key, { signal: abort.signal }, (r) => r.arrayBuffer(), policy));
          } catch (error) {
            if (firstError === null) {
              firstError = error;
              abort.abort(error);
            }
            break;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
      if (firstError !== null) throw firstError;
      const tmp = join(dir, randomUUID() + ".part");
      try {
        const hash = createHash("sha256");
        const file = await open(tmp, "wx");
        try {
          for (const bytes of results) {
            hash.update(bytes);
            await file.writeFile(bytes);
          }
        } finally { await file.close(); }
        if (hash.digest("hex") !== sha256) throw new Error("Native archive failed SHA-256 verification: " + name);
        await rename(tmp, join(dir, name));
        restored.add(name);
        console.log("Verified from R2: " + name);
      } finally { await rm(tmp, { force: true }); }
    }
  }
}

/** Whether this file is the program run (also copied alone, next-mac-cache.yml), not imported by a test. */
function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isMain()) {
  const [op, dir, arg, ...rest] = process.argv.slice(2);
  if (op === "put" && rest.length === 0) await put(dir, arg);
  else if (op === "get") {
    let targets, excludeParts;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--targets" && i + 1 < rest.length) targets = rest[++i];
      else if (rest[i] === "--exclude-parts" && i + 1 < rest.length) excludeParts = rest[++i];
      else throw new Error("Usage: native-handoff.mjs put DIR MANIFEST | get DIR COMMIT [--targets SPEC] [--exclude-parts PARTS]");
    }
    await restore(dir, arg, { targets, excludeParts });
  } else throw new Error("Usage: native-handoff.mjs put DIR MANIFEST | get DIR COMMIT [--targets SPEC] [--exclude-parts PARTS]");
  // Exit promptly once all output is flushed so a wedged HTTP socket left behind by a timed-out
  // fetch attempt cannot pin the Node event loop until the job timeout.
  await new Promise((resolve) => process.stdout.write("", () => process.stderr.write("", resolve)));
  process.exit(0);
}
