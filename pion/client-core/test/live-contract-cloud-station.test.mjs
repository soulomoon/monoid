// Real Cloud & Station live-contract gate: the compiled native Pion `core_runtime` (`core_api.h` + the real Rust
// `libstillfail_shell`, driven over `core_runtime_stdio`) against a loopback still.fail cloud and station that refuse
// exactly what the real ones refuse. What they check is read from the real sources, never written out here a second
// time: `cloud/src/auth.ts` (`validSecret`, `validId`, `APP_REDIRECTS`, `bearerToken`, `readJson`), `cloud/src/login.ts`
// (`googleStart`'s parameters, `exchange`), `cloud/src/index.ts` (`/v1/auth/token`, `/v1/auth/refresh`,
// `/v1/auth/logout`, `/v1/auth/password`), `cloud/src/account.ts` (`refresh`: the retry of the last rotation alone),
// `cloud/src/password.ts` (`passwordAccounts`, `passwordIdentity`, `passwordSignIn`), `cloud/src/api.ts`
// (`socketToken`), `cloud/src/directory/types.ts` (`EVENTS_PROTOCOLS`),
// `station/src/api/oldest.ts` (`OLDEST_CORE`, `buildOf`, `COUNTED_FROM`) and `client/core-ts/src/station/oldest.ts`
// (`OLDEST_STATION`). A field, name or encoding of the core's that drifts from them fails here.
//
// Every wait is on what the core or the loopback servers said (no sleeps, no retries). Needs `pionc` (`PIONC`), the
// Pion runtime (`PION_RT_DIR`) and a `libstillfail_shell` (`client/target/debug`, or `scripts/native.ts`'s prebuilt).

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { applyKeyed } from "../../../client/core-ts/src/collections.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");
const pionRtDir = process.env.PION_RT_DIR || path.join(os.homedir(), ".pion/share/pion/runtime");
const read = (p) => fs.readFileSync(path.join(repoRoot, p), "utf8");

// ── The real contract, read from its sources ──

/// A regular expression literal `/…/flags` as written in a source.
function literal(text) {
  const end = text.lastIndexOf("/");
  return new RegExp(text.slice(1, end), text.slice(end + 1));
}
/// The one regular expression literal on the line that names `anchor` in `source`.
function regexAfter(source, file, anchor) {
  const line = source.split("\n").find((l) => l.includes(anchor));
  assert.ok(line, `${file}: no line names ${anchor}`);
  const m = /(\/\^.*?\$\/[a-z]*)/.exec(line);
  assert.ok(m, `${file}: no regular expression beside ${anchor}`);
  return literal(m[1]);
}
/// A `const NAME = <number>;` of a source.
function numberOf(source, file, name) {
  const m = new RegExp(`(?:const|let) ${name}(?:\\s*:\\s*\\w+)?\\s*=\\s*(\\d+)`).exec(source);
  assert.ok(m, `${file}: no ${name}`);
  return Number(m[1]);
}
/// A `const NAME = [ "…", … ]` string list of a source.
function listOf(source, file, name) {
  const m = new RegExp(`const ${name} = (\\[[^\\]]*\\])`).exec(source);
  assert.ok(m, `${file}: no ${name}`);
  return JSON.parse(m[1]);
}

const authTs = read("cloud/src/auth.ts");
const loginTs = read("cloud/src/login.ts");
const indexTs = read("cloud/src/index.ts");
const apiTs = read("cloud/src/api.ts");
const accountTs = read("cloud/src/account.ts");
const passwordTs = read("cloud/src/password.ts");
const CLOUD = {
  validSecret: regexAfter(authTs, "cloud/src/auth.ts", "export const validSecret"),
  validId: regexAfter(authTs, "cloud/src/auth.ts", "export const validId"),
  bearer: regexAfter(authTs, "cloud/src/auth.ts", "const match = /^Bearer"),
  appRedirects: listOf(authTs, "cloud/src/auth.ts", "APP_REDIRECTS"),
  androidRedirect: regexAfter(authTs, "cloud/src/auth.ts", "const ANDROID_REDIRECT"),
  socketToken: regexAfter(apiTs, "cloud/src/api.ts", "/^stillfail-token"),
  eventsProtocols: listOf(read("cloud/src/directory/types.ts"), "cloud/src/directory/types.ts", "EVENTS_PROTOCOLS"),
};
const STATION = {
  oldestCore: numberOf(read("station/src/api/oldest.ts"), "station/src/api/oldest.ts", "OLDEST_CORE"),
  countedFrom: numberOf(read("station/src/api/oldest.ts"), "station/src/api/oldest.ts", "COUNTED_FROM"),
  buildOf: regexAfter(read("station/src/api/oldest.ts"), "station/src/api/oldest.ts", "const m = /^"),
};
const OLDEST_STATION = numberOf(read("client/core-ts/src/station/oldest.ts"), "client/core-ts/src/station/oldest.ts", "OLDEST_STATION");

// What each route of the real cloud reads, as its source reads it: a route whose source no longer says so fails here
// rather than passing against a contract of the past.
const SAID = [
  ["cloud/src/login.ts", loginTs, ['url.searchParams.get("state")', 'url.searchParams.get("code_challenge")', 'url.searchParams.get("redirect_uri")', 'url.searchParams.get("code_challenge_method") !== "S256"', '(url.searchParams.get("name") ?? cloudProduct().name).slice(0, 80)', "(await digest(verifier)) !== attempt.challenge", "redirectUri !== attempt.redirect", 'finish.searchParams.set("code", `${id}.${secret}`)']],
  ["cloud/src/index.ts", indexTs, ['const [id, secret, extra] = body.code.split(".")', "!validSecret(body.code_verifier)", 'typeof body.redirect_uri !== "string"', "const requestId = body.request_id", "if (!validId(requestId))", 'typeof body.all !== "boolean"', 'verifyToken(env, token, "refresh")']],
  ["cloud/src/index.ts", indexTs, ['if (typeof body.all !== "boolean") return reply({ error: "invalid_request" }, 400);', 'if (path === "/v1/auth/password" && request.method === "POST") return passwordSignIn(env, request);']],
  ["cloud/src/account.ts", accountTs, ['if (all && (!session || session.refreshHash !== hash)) return denied();', 'return reply({ revoked: true, scope: all ? "account" : "session" });', 'await this.revoke(data, all ? undefined : claims.sid, all ? "logout_all" : "logout");', 'if (!session || !data) return outcome(denied(), "no_session"', "if (session.retry?.hash === hash) {", "if (session.refreshHash !== hash || session.generation !== claims.gen) {", 'return outcome(reply({ error: "refresh_reused" }, 401), "reused"', "session.retry = {"]],
  ["cloud/src/password.ts", passwordTs, [
    'a && typeof a.email === "string" && a.email.includes("@") && typeof a.password === "string" && a.password.length >= 12 && (a.name === undefined || typeof a.name === "string")',
    'body = await readJson(request);',
    'if (typeof body.email !== "string" || typeof body.password !== "string" || body.password.length > 256 || (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 80)))',
    'const refused = () => reply({ error: "invalid_credentials" }, 401);',
    'const email = body.email.trim().toLowerCase();',
    "const account = passwordAccounts(env).find((a) => a.email.trim().toLowerCase() === email);",
    "if (!account || (await digest(body.password)) !== (await digest(account.password))) return refused();",
    'sub: `pw-${(await digest(email)).slice(0, 32)}`, email, name: account.name ?? "", picture: ""',
    "((body.name as string | undefined) ?? cloudProduct().name).trim() || cloudProduct().name",
  ]],
  ["cloud/src/api.ts", apiTs, ['if (path === "/v1/push/key" && method === "GET") return pushKey(env);', 'if (path === "/v1/me" && method === "DELETE") {', "await env.ACCOUNTS.getByName(sub).erase();", "return { deleted: true };"]],
  ["cloud/src/push.ts", read("cloud/src/push.ts"), ['return keys ? reply({ vapid: keys.publicKey }) : reply({ error: "push_not_configured" }, 404);']],
  ["cloud/src/auth.ts", authTs, ['export const denied = () => reply({ error: "invalid_session" }, 401);', 'request.headers.get("content-type")?.split(";")[0] !== "application/json"', 'value === `${origin}/auth/callback`', 'url.protocol === "http:" && url.hostname === "127.0.0.1" && Number(url.port) > 0 && url.pathname === "/oauth/callback" && !url.username && !url.password && !url.search && !url.hash']],
];
for (const [file, source, lines] of SAID) {
  for (const l of lines) assert.ok(source.includes(l), `${file} no longer says ${l}: update this contract`);
}

const validSecret = (v) => typeof v === "string" && CLOUD.validSecret.test(v);
const validId = (v) => typeof v === "string" && CLOUD.validId.test(v);
const validRedirect = (v) => CLOUD.appRedirects.includes(v) || CLOUD.androidRedirect.test(v);
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const digest = (text) => b64url(createHash("sha256").update(text, "utf8").digest());
/// A token as the real cloud makes one (a JWT: three base64url parts).
const jwtLike = (kind) => `${b64url(randomBytes(12))}.${b64url(Buffer.from(kind))}.${b64url(randomBytes(24))}`;

/// A wait that ends as `signal` aborts (its test out of time): rejected, so the test's `finally` lets go of all it holds.
function waiting(signal, what, start) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(`stopped waiting for ${what}`));
    const stop = () => reject(new Error(`stopped waiting for ${what}`));
    signal?.addEventListener("abort", stop, { once: true });
    start((v) => {
      signal?.removeEventListener("abort", stop);
      resolve(v);
    }, reject);
  });
}

// ── The core, built as the apps link it ──

function findShellLib() {
  for (const lib of ["client/target/debug/libstillfail_shell.so", "client/target/debug/libstillfail_shell.dylib"]) {
    if (fs.existsSync(path.join(repoRoot, lib))) return { lib: path.join(repoRoot, lib), extra: [] };
  }
  const kind = process.platform === "darwin" ? "shell-apple" : "shell";
  const target = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const dir = execFileSync(process.execPath, ["scripts/native.ts", "path", kind, target], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  const name = process.platform === "darwin" ? "libstillfail_shell.a" : "libstillfail_shell.so";
  const libsFile = path.join(dir, "libstillfail_shell.libs");
  const extra = process.platform === "darwin"
    ? (fs.existsSync(libsFile) ? fs.readFileSync(libsFile, "utf8").trim().split(/\s+/).filter(Boolean) : ["-framework", "Security", "-framework", "CoreFoundation", "-framework", "SystemConfiguration", "-liconv", "-lresolv"])
    : [];
  return { lib: path.join(dir, name), extra };
}

let buildDir = null;
let driverBin = null;
let shellLibDir = null;

before(() => {
  buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-"));
  const { lib, extra } = findShellLib();
  shellLibDir = path.dirname(lib);
  const host = [`-I${path.join(repoRoot, "client/hermes-host")}`, `-I${path.join(repoRoot, "pion/app/native")}`];
  const staticLib = path.join(buildDir, "libpion_core_runtime.a");
  execFileSync(pioncBin, ["build", "--no-main", "--emit-staticlib", staticLib, "pion/client-core/packages/core_runtime"], { cwd: repoRoot, stdio: "pipe" });
  const objs = [];
  const cc = (src, flags) => {
    const out = path.join(buildDir, `${path.basename(src)}.o`);
    execFileSync("cc", ["-O2", ...flags, "-c", path.join(src.startsWith("/") ? "" : repoRoot, src), "-o", out], { cwd: repoRoot, stdio: "pipe" });
    objs.push(out);
  };
  const strict = ["-Wall", "-Wextra", "-Werror"];
  cc("pion/client-core/packages/core_runtime/native/core_runtime_stdio.c", [...strict, ...host]);
  cc("pion/client-core/packages/core_runtime/native/core_runtime_bridge.c", [...strict, ...host]);
  cc("pion/client-core/packages/core_abi/native/core_pion.c", [...strict, ...host, `-I${pionRtDir}`]);
  cc("pion/base/packages/shell/native/shell_pion.c", strict);
  let secureLibs = [];
  if (process.platform === "darwin") {
    cc("pion/client-core/packages/core_runtime/native/core_secure_apple.m", [...strict, "-fobjc-arc", ...host]);
    secureLibs = ["-framework", "Foundation", "-framework", "Security", "-framework", "LocalAuthentication"];
  } else {
    cc("pion/client-core/packages/core_runtime/native/core_secure_posix.c", strict);
  }
  cc(path.join(pionRtDir, "pion_rt.c"), [`-I${pionRtDir}`]);
  driverBin = path.join(buildDir, "core_runtime_stdio");
  execFileSync("cc", ["-O2", ...objs, staticLib, lib, ...extra, ...secureLibs, "-lpthread", "-lm", "-ldl", "-o", driverBin], { cwd: repoRoot, stdio: "pipe" });
});

after(() => {
  if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
});

class Core {
  constructor(dataDir, origin) {
    const libDirs = [path.join(repoRoot, "client/target/debug"), shellLibDir].join(":");
    this.proc = spawn(driverBin, [dataDir, origin], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, DYLD_LIBRARY_PATH: libDirs, LD_LIBRARY_PATH: libDirs, MBUI_KEYS_IN_FILES: "1" },
    });
    this.buf = "";
    this.messages = [];
    this.waiters = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (process.env.LIVE_CONTRACT_TRACE) console.error(`core< ${line.slice(0, 300)}`);
        this.messages.push(msg);
        this.waiters = this.waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
      }
    });
    this.exited = new Promise((resolve) => this.proc.once("exit", (code, signal) => {
      // (a core that ended answers nothing more: whoever waits is told so at once, with what it said last)
      this.exitError = new Error(`core_runtime_stdio ended (${code ?? signal}): ${this.stderr.slice(-2000)}`);
      for (const w of this.waiters.splice(0)) w.reject(this.exitError);
      resolve();
    }));
  }
  send(obj) {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }
  /// What the core said that `pred` takes, as it comes (the test's own deadline is node:test's).
  waitFor(pred, what = "") {
    this.waiting = what;
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    if (this.exitError) return Promise.reject(this.exitError);
    return waiting(this.signal, `the core: ${what}`, (resolve, reject) => this.waiters.push({ pred, resolve, reject }));
  }
  reply(id) {
    return this.waitFor((m) => m.id === id && ("ok" in m || "error" in m));
  }
  async call(id, call, params = {}) {
    this.send({ id, call, params });
    return this.reply(id);
  }
  /// Ended at once: its data directory is thrown away with it.
  async stop() {
    this.proc.stdin.end();
    this.proc.kill("SIGKILL");
    await this.exited;
  }
}

// ── A loopback still.fail cloud and station, refusing what the real ones refuse ──

const WS = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const STATION_ID = "st-local";

class Loopback {
  constructor() {
    this.broken = []; // every request the real cloud or station would have refused, and why
    this.seen = []; // `METHOD path` of every request
    this.waiters = [];
    this.logins = new Map(); // id -> attempt (`login.ts` `Attempt`)
    this.sessions = new Map(); // access -> account; refresh -> account, while its session (`sid`) lives
    this.issued = new Map(); // every token given, its session ended or not (its signature still holds)
    this.endedAsked = []; // what was asked with the access token of a session that ended
    this.deleted = []; // the accounts deleted (`DELETE /v1/me`), by sub
    this.rotations = 0;
    this.retries = 0;
    this.current = new Map(); // a session (`sid`) -> its refresh token now (`account.ts` `session.refreshHash`)
    this.retried = new Map(); // a session -> its last rotation alone, `{ token, answer }` (`account.ts` `session.retry`)
    this.passwordAccounts = []; // `password.ts` `passwordAccounts` (REVIEW_ACCOUNTS), as `passwordAccounts` filters it
    this.passwordNames = []; // each password sign-in's session name, as `passwordSignIn` names it
    this.holdPassword = false; // a password sign-in held unanswered (`release()` answers it)
    this.held = [];
    this.expired = new Set(); // access tokens past their time: 401 `token_expired`, as a JWT past `exp` is
    this.inflight = 0;
    this.idleWaiters = [];
    this.cloudDown = false;
    this.stationBuild = "0.1.9999";
    this.stationChats = [{
      id: "chat-1", session: "s-1", thread: 1, title: "", lastActiveAt: 1700000000000,
      named: { thread: { title: "交付排期" }, firstText: null, channelName: null },
      mineOf: [{ email: "lin@example.com" }],
      said: { n: 12, other: 7, authorKind: "person", author: "lin@example.com" }, ws: null,
      answeredBy: [{ seq: 4, answer: "Yes", by: { email: "lin@example.com" } }, { seq: 6, by: { email: "sam@example.com" } }],
      last: { seq: 12, authorKind: "person", author: "local", quotedOnly: true, text: "> earlier" },
      need: { seq: 3 },
    }];
    this.stationMarks = { reads: {}, pins: {}, kept: [], dismissed: [], hidden: [], muted: [], selves: [] };
    this.chatResponses = new Map();
    this.sse = new Set();
    this.posted = [];
    this.sockets = new Set();
    this.server = http.createServer((req, res) => this.#take(req, res));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    this.server.on("upgrade", (req, socket) => this.#upgrade(req, socket));
  }
  listen() {
    return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
      this.origin = `http://127.0.0.1:${this.server.address().port}`;
      resolve(this);
    }));
  }
  close() {
    const closed = new Promise((r) => this.server.close(r));
    for (const socket of this.sockets) socket.destroy();
    return closed;
  }
  /// Whoever waits on these servers is told at once as `core` ends (a core that crashed sends nothing more: never
  /// left waiting till the test's own deadline).
  endWith(core) {
    core.exited.then(() => {
      this.coreGone = core.exitError;
      for (const w of this.waiters.splice(0)) w.reject(core.exitError);
      for (const w of this.idleWaiters.splice(0)) w.reject(core.exitError);
    });
  }
  /// Once no request is open (SSE and sockets are not requests held open here but `/events`, counted as open).
  idle() {
    if (this.inflight === 0) return Promise.resolve();
    if (this.coreGone) return Promise.reject(this.coreGone);
    return waiting(this.signal, "no request open", (resolve, reject) => this.idleWaiters.push({ resolve, reject }));
  }
  /// The request `METHOD path` once it came (or at once where it did).
  heard(pred) {
    const found = this.seen.find(pred);
    if (found) return Promise.resolve(found);
    if (this.coreGone) return Promise.reject(this.coreGone);
    return waiting(this.signal, "a request", (resolve, reject) => this.waiters.push({ pred, resolve, reject }));
  }
  /// Ends a session whole (`account.ts` `revoke`): its tokens taken by nothing more.
  revoke(sid) {
    for (const [t, a] of this.sessions) if (a.sid === sid) this.sessions.delete(t);
    this.current.delete(sid);
    this.retried.delete(sid);
  }
  /// Answers the password sign-ins held.
  release() {
    this.holdPassword = false;
    for (const answer of this.held.splice(0)) answer();
  }
  #note(entry) {
    if (process.env.LIVE_CONTRACT_TRACE) console.error(`srv> ${entry.method} ${entry.path}`);
    this.seen.push(entry);
    this.waiters = this.waiters.filter((w) => (w.pred(entry) ? (w.resolve(entry), false) : true));
  }
  #refuse(res, why, status, error) {
    this.broken.push(why);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error }));
  }
  #json(res, status, body, headers = {}) {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }
  /// `validRedirect` of `cloud/src/auth.ts`: the web app's callback on this cloud's origin, an app's, or a loopback
  /// listener of a command-line client.
  validRedirect(value) {
    if (value === `${this.origin}/auth/callback` || validRedirect(value)) return true;
    try {
      const url = new URL(value);
      return url.protocol === "http:" && url.hostname === "127.0.0.1" && Number(url.port) > 0 && url.pathname === "/oauth/callback" && !url.username && !url.password && !url.search && !url.hash;
    } catch {
      return false;
    }
  }
  /// `bearerToken` of `cloud/src/auth.ts`.
  #bearer(req) {
    const m = CLOUD.bearer.exec(req.headers.authorization ?? "");
    return m?.[1] ?? null;
  }
  /// `readJson` of `cloud/src/auth.ts`.
  #readJson(req, raw) {
    if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new Error("content_type");
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid_body");
    return body;
  }
  #tokens(account) {
    const access = jwtLike("access");
    const refresh = jwtLike("refresh");
    this.sessions.set(access, { ...account, kind: "access" });
    this.sessions.set(refresh, { ...account, kind: "refresh" });
    this.issued.set(access, { ...account, kind: "access" });
    this.issued.set(refresh, { ...account, kind: "refresh" });
    this.lastAccess = access;
    this.lastRefresh = refresh;
    this.current.set(account.sid, refresh);
    const now = Math.floor(Date.now() / 1000);
    // `auth.ts` `Tokens`
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", subject: account.sub, email: account.email, name: account.name, session_id: account.sid, expires_at: now + 3600, session_expires_at: now + 86400 * 30, refresh_expires_at: now + 86400 * 30 };
  }
  #take(req, res) {
    const chunks = [];
    this.inflight += 1;
    res.on("close", () => {
      this.inflight -= 1;
      if (this.inflight === 0) for (const w of this.idleWaiters.splice(0)) w.resolve();
    });
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, this.origin);
      const entry = { method: req.method, path: url.pathname, url, headers: req.headers, raw };
      try {
        if (url.pathname.startsWith("/v1/")) this.#cloud(req, res, entry);
        else this.#station(req, res, entry);
      } finally {
        this.#note(entry);
      }
    });
  }
  #cloud(req, res, { method, path: p, url, raw }) {
    // `login.ts` `googleStart` (the browser's request, made by the test as the browser would)
    if (method === "GET" && p === "/v1/auth/google/start") {
      const state = url.searchParams.get("state") ?? "";
      const challenge = url.searchParams.get("code_challenge") ?? "";
      const callback = url.searchParams.get("redirect_uri") ?? "";
      // (`googleStart`: the name cut to 80 UTF-16 units, never refused for its length)
      const name = (url.searchParams.get("name") ?? "").slice(0, 80);
      if (!this.validRedirect(callback) || !validSecret(state) || !validSecret(challenge) || url.searchParams.get("code_challenge_method") !== "S256") {
        return this.#refuse(res, `google/start refused: state=${state} challenge=${challenge} redirect_uri=${callback}`, 400, "invalid_login");
      }
      // signed in at the provider: back to the app with `code=<id>.<secret>` (`login.ts` `callback`'s `finish`)
      const id = b64url(randomBytes(32));
      const secret = b64url(randomBytes(32));
      this.logins.set(id, { codeHash: digest(secret), challenge, redirect: callback, name, used: false });
      const finish = new URL(callback);
      finish.searchParams.set("state", state);
      finish.searchParams.set("code", `${id}.${secret}`);
      res.writeHead(302, { location: finish.toString() });
      return res.end();
    }
    // `index.ts` `/v1/auth/token` and `login.ts` `exchange`
    if (method === "POST" && p === "/v1/auth/token") {
      let body;
      try {
        body = this.#readJson(req, raw);
      } catch (e) {
        return this.#refuse(res, `/v1/auth/token body refused: ${e.message}`, 400, "invalid_request");
      }
      if (typeof body.code !== "string") return this.#refuse(res, "/v1/auth/token: no code", 401, "unauthorized");
      const [id, secret, extra] = body.code.split(".");
      if (!validSecret(id) || !validSecret(secret) || extra !== undefined || !validSecret(body.code_verifier) || typeof body.redirect_uri !== "string") {
        return this.#refuse(res, `/v1/auth/token refused: code_verifier=${body.code_verifier} redirect_uri=${body.redirect_uri}`, 401, "unauthorized");
      }
      const attempt = this.logins.get(id);
      if (!attempt || attempt.used || digest(secret) !== attempt.codeHash || digest(body.code_verifier) !== attempt.challenge || body.redirect_uri !== attempt.redirect) {
        return this.#refuse(res, "/v1/auth/token: invalid_grant (verifier, code or redirect_uri not the login's)", 401, "invalid_grant");
      }
      attempt.used = true;
      return this.#json(res, 200, this.#tokens({ sub: "u-live", email: "lin@example.com", name: "Lin", sid: b64url(randomBytes(16)) }));
    }
    // `index.ts` `/v1/auth/password` and `password.ts` `passwordSignIn` (its rate limit aside): asked with no account's
    // token and no channel (`accounts.ts` `#post(…, null, …)`)
    if (method === "POST" && p === "/v1/auth/password") {
      if (req.headers.authorization !== undefined) this.broken.push("/v1/auth/password: sent an authorization");
      if (req.headers["x-stillfail-channel"] !== undefined) this.broken.push("/v1/auth/password: sent a channel");
      let body;
      try {
        body = this.#readJson(req, raw);
      } catch (e) {
        return this.#refuse(res, `/v1/auth/password body refused: ${e.message}`, 400, "invalid_request");
      }
      if (typeof body.email !== "string" || typeof body.password !== "string" || body.password.length > 256 || (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 80))) {
        return this.#refuse(res, `/v1/auth/password refused: fields ${Object.keys(body).join(",")}`, 400, "invalid_request");
      }
      const answer = () => {
        const email = body.email.trim().toLowerCase();
        const accounts = this.passwordAccounts.filter((a) => a && typeof a.email === "string" && a.email.includes("@") && typeof a.password === "string" && a.password.length >= 12 && (a.name === undefined || typeof a.name === "string"));
        const account = accounts.find((a) => a.email.trim().toLowerCase() === email);
        // (a wrong password is the person's, not the core's: answered, never counted as a request refused)
        if (!account || digest(body.password) !== digest(account.password)) return this.#json(res, 401, { error: "invalid_credentials" });
        this.passwordNames.push((body.name ?? "still.fail").trim() || "still.fail");
        return this.#json(res, 200, this.#tokens({ sub: `pw-${digest(email).slice(0, 32)}`, email, name: account.name ?? "", sid: b64url(randomBytes(16)) }));
      };
      if (this.holdPassword) return void this.held.push(answer);
      return answer();
    }
    // `index.ts` `/v1/auth/refresh` and `/v1/auth/logout`
    if (method === "POST" && (p === "/v1/auth/refresh" || p === "/v1/auth/logout")) {
      const token = this.#bearer(req);
      const account = token ? this.sessions.get(token) : null;
      const given = token ? this.issued.get(token) : null;
      if ((!account || account.kind !== "refresh") && given?.kind !== "refresh") return this.#refuse(res, `${p}: no refresh token as its bearer`, 401, "unauthorized");
      let body;
      try {
        body = this.#readJson(req, raw);
      } catch (e) {
        return this.#refuse(res, `${p} body refused: ${e.message}`, 400, "invalid_request");
      }
      // (`index.ts`: the body's fields checked before the account's object is asked)
      if (p === "/v1/auth/refresh" && !validId(body.request_id)) return this.#refuse(res, `/v1/auth/refresh: request_id ${body.request_id} is no ULID`, 400, "invalid_request");
      if (p === "/v1/auth/logout" && typeof body.all !== "boolean") return this.#refuse(res, "/v1/auth/logout: all is no boolean", 400, "invalid_request");
      // a refresh token of a session that ended (`account.ts` `session` none): a refresh is `denied`, as is signing
      // every session out; signing its own session out goes through (`logout`: `revoke` of an id no longer there)
      if (!account || account.kind !== "refresh") {
        if (p === "/v1/auth/refresh" || body.all) return this.#json(res, 401, { error: "invalid_session" });
        return this.#json(res, 200, { revoked: true, scope: "session" });
      }
      if (p === "/v1/auth/refresh") {
        // `account.ts` `refresh`: the refresh token that just rotated, asked again (a refresh raced by another, an
        // answer lost), is answered the same credentials, never taken as reuse; that one rotation alone, kept by its
        // session
        const retry = this.retried.get(account.sid);
        if (retry?.token === token) {
          this.retries += 1;
          return this.#json(res, 200, retry.answer);
        }
        // any older one of the session (two rotations back or more) is reuse: the session is ended, `refresh_reused`
        if (this.current.get(account.sid) !== token) {
          this.revoke(account.sid);
          return this.#refuse(res, `/v1/auth/refresh: a refresh token of ${account.sid} older than its last rotation (reuse)`, 401, "refresh_reused");
        }
        // (the refresh token rotates, its access token stays expired)
        this.rotations += 1;
        const tokens = this.#tokens(account);
        this.retried.set(account.sid, { token, answer: tokens });
        return this.#json(res, 200, tokens);
      }
      // (`account.ts` `logout`: the session ended whole, its access tokens with it; every session of the account where
      // `all`, asked only by its refresh token now)
      if (body.all) {
        if (this.current.get(account.sid) !== token) return this.#json(res, 401, { error: "invalid_session" });
        for (const sid of new Set([...this.sessions.values()].filter((a) => a.sub === account.sub).map((a) => a.sid))) this.revoke(sid);
        return this.#json(res, 200, { revoked: true, scope: "account" });
      }
      this.revoke(account.sid);
      return this.#json(res, 200, { revoked: true, scope: "session" });
    }
    // still.fail's changelog is anyone's (`api.ts` `serveChangelog`)
    if (method === "GET" && p === "/v1/changelog") return this.#json(res, 200, { entries: [] });
    // the key a browser subscribes to pushes with is anyone's (`push.ts` `pushKey`)
    if (method === "GET" && p === "/v1/push/key") return this.#json(res, 200, { vapid: "BLoopbackVapidKey" });
    // every other route is an account's: its access token (`api.ts`)
    const token = this.#bearer(req);
    const account = token ? this.sessions.get(token) : null;
    // (an access token of a session that ended: `api.ts` `account`'s `denied`, a session's end the core learns of so)
    if (!account && token && this.issued.get(token)?.kind === "access") {
      this.endedAsked.push(`${method} ${p}`);
      return this.#json(res, 401, { error: "invalid_session" });
    }
    if (!account || account.kind !== "access") return this.#refuse(res, `${method} ${p}: no access token as its bearer`, 401, "unauthorized");
    if (this.expired.has(token)) return this.#json(res, 401, { error: "token_expired" });
    // (the cloud down: chats go on over the stations all the same, the root AGENTS.md)
    if (this.cloudDown) return this.#json(res, 503, { error: "unavailable" });
    // the account deleted (`api.ts` `DELETE /v1/me`): every session of it ended (`erase`)
    if (method === "DELETE" && p === "/v1/me") {
      for (const [, a] of [...this.sessions]) if (a.sub === account.sub) this.revoke(a.sid);
      this.deleted.push(account.sub);
      return this.#json(res, 200, { deleted: true });
    }
    if (method === "GET" && p === "/v1/me") {
      if (this.meError) return this.#json(res, this.meError.status, { error: this.meError.code });
      return this.#json(res, 200, {
        user: { sub: account.sub, email: account.email, name: account.name },
        workspaces: [{ id: WS, name: "Contract Workspace", role: "owner", created_at: 1700000000, stations: 1, members: 1 }],
        relay_urls: [],
        invitations: [],
      });
    }
    // `account.ts`' `/v1/auth/sessions`: the account's sign-ins, this one `current`
    if (method === "GET" && p === "/v1/auth/sessions") {
      return this.#json(res, 200, { sessions: [{ id: "01J0000000000000000000SESS", name: "Live", created_at: 1700000000, expires_at: 1900000000, refresh_expires_at: 1900000000, current: true }] });
    }
    if (method === "GET" && p === `/v1/workspaces/${WS}`) {
      return this.#json(res, 200, {
        id: WS, name: "Contract Workspace", rev: 1, role: "owner",
        members: [{ sub: account.sub, email: account.email, role: "owner" }],
        stations: [{ id: STATION_ID, name: "Contract Station", online: true }],
      });
    }
    return this.#json(res, 404, { error: "not_found" });
  }
  // `api.ts` `socketToken`: `stillfail-events` beside `stillfail-token.<access>`
  #upgrade(req, socket) {
    const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
    const protocol = CLOUD.eventsProtocols.find((p) => offered.includes(p));
    const m = offered.map((p) => CLOUD.socketToken.exec(p)).find(Boolean);
    const account = m?.[1] ? this.sessions.get(m[1]) : null;
    this.#note({ method: "GET", path: new URL(req.url, this.origin).pathname, headers: req.headers, upgrade: true });
    // (an access token of a session that ended: `denied`, as any call's)
    const ended = m?.[1] && !account && this.issued.get(m[1])?.kind === "access";
    if (protocol && ended) {
      this.endedAsked.push(`GET /v1/events of ${this.issued.get(m[1]).email}`);
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    if (!protocol || !account || account.kind !== "access") {
      this.broken.push(`/v1/events refused: offered ${offered.join(", ")}`);
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`);
    socket.on("error", () => {});
  }
  // A station's own routes (`station/src/mesh/serve.ts`), each answer saying the station's build
  #station(req, res, { method, path: p, url, raw }) {
    // `station/src/api/oldest.ts` `coreTooOld`: a counted build under OLDEST_CORE is told to update
    const said = req.headers["stillfail-build"];
    const m = STATION.buildOf.exec(String(said ?? "").trim());
    const build = m ? Number(m[1]) : null;
    if (said === undefined) this.broken.push(`${method} ${p}: said no stillfail-build`);
    if (build !== null && build >= STATION.countedFrom && build < STATION.oldestCore) {
      return this.#refuse(res, `${method} ${p}: core build ${said} is under OLDEST_CORE ${STATION.oldestCore}`, 426, "core_too_old");
    }
    const headers = { "stillfail-build": this.stationBuild };
    if (method === "GET" && p === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
      res.write(": connected\n\n");
      this.sse.add(res);
      res.on("close", () => this.sse.delete(res));
      return;
    }
    if (method === "GET" && p === "/overview") return this.#json(res, 200, { id: STATION_ID, name: "Contract Station", online: true }, headers);
    if (method === "GET" && p === "/chats") {
      const kind = url.searchParams.get("shared") === "1" ? "shared"
        : url.searchParams.get("marks") === "1" && url.searchParams.get("own") === "1" ? "marks" : null;
      if (kind) {
        const answer = () => new Promise((resolve) => {
          res.once("finish", resolve);
          this.#json(res, 200, kind === "shared" ? this.stationChats : this.stationMarks, headers);
        });
        if (this.chatResponses.has(kind)) this.chatResponses.set(kind, answer);
        else answer();
        return;
      }
    }
    if (method === "GET" && p === "/lock") return this.#json(res, 200, { serves: ["told"], head: null, entries: [] }, headers);
    if (method === "GET" && p === "/threads/1/entries" && this.threadPage) {
      return this.#json(res, 200, this.threadPage, headers);
    }
    if (method === "POST" && p === "/threads/1/messages") {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return this.#refuse(res, "POST /threads/1/messages: no JSON body", 400, "bad_request");
      }
      if (typeof body.text !== "string" || typeof (body.clientKey ?? body.idem) !== "string") return this.#refuse(res, `POST /threads/1/messages: ${raw}`, 400, "bad_request");
      this.posted.push(body);
      this.#json(res, 200, { ok: true, n: 1, clientKey: body.clientKey ?? body.idem }, headers);
      this.pushSse("thread", { id: 1, entries: [{ id: 1, n: 1, thread: 1, kind: "message", ts: 1700000001000, authorKind: "human", author: "u-live", authorName: "Lin", text: body.text, attachments: [], quotes: [], at: 1700000001000, clientKey: body.clientKey ?? body.idem }] }, "ev-1");
      return;
    }
    return this.#json(res, 404, { error: "no route" }, headers);
  }
  pushSse(event, data, id) {
    const payload = `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sse) res.write(payload);
  }
}

let settleIds = 9000;
/// Until the core asks the cloud nothing more of itself: no request open, and none begun across two round trips to
/// the core (what it was about to send by then is sent).
async function settle(core, server) {
  for (;;) {
    await server.idle();
    const before = server.seen.length;
    await core.call(settleIds++, "prefs.get", {});
    await core.call(settleIds++, "prefs.get", {});
    if (server.seen.length === before && server.inflight === 0) return;
  }
}

/// Once the file at `file` says what `pred` takes, read again after each round trip to the core (the core writes it on
/// its own thread, so each answer of a call is a turn of it past). Never a watch: macOS's file events start only some
/// time after `fs.watch` returns, so a write just then is never told (it hung here 2 runs in 48 under load).
async function untilFile(file, pred, core) {
  const holds = () => {
    try {
      return pred(fs.readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  };
  while (!holds()) await core.call(settleIds++, "prefs.get", {});
}

const bearerOf = (e) => /^Bearer (.+)$/.exec(e.headers?.authorization ?? "")?.[1] ?? null;

/// The browser's part of a sign-in: open the URL the core gave, follow still.fail cloud to the app's callback.
async function browse(url) {
  const res = await fetch(url, { redirect: "manual" });
  const location = res.headers.get("location");
  return { status: res.status, query: location ? new URL(location).search : null };
}

test("live contract: the contract read from the cloud's and station's sources", () => {
  assert.equal(CLOUD.validSecret.source, "^[A-Za-z0-9_-]{43}$");
  assert.ok(validId("01ARZ3NDEKTSV4RRFFQ69G5FAV") && !validId("81ARZ3NDEKTSV4RRFFQ69G5FAV"));
  assert.ok(CLOUD.appRedirects.includes("stillfail://auth/callback"));
  assert.deepEqual(CLOUD.eventsProtocols, ["stillfail-events"]);
  // The core keeps the same floor for stations as the TypeScript core (`station_build.pion` `OLDEST_STATION`).
  const pionOldest = numberOf(read("pion/client-core/packages/sync/src/station_build.pion"), "station_build.pion", "OLDEST_STATION");
  assert.equal(pionOldest, OLDEST_STATION, "pion/client-core OLDEST_STATION follows client/core-ts/src/station/oldest.ts");
});

/// What a test that ran out of time was at: its step, what the servers heard and the core said last; every wait of
/// its core and servers ends with it (`waiting`), so its `finally` lets go of them.
function onAbort(t, core, server, state) {
  core.signal = t.signal;
  server.signal = t.signal;
  server.endWith(core);
  t.signal.addEventListener("abort", () => {
    // (its signal aborts as it ends too: said only of one stopped short)
    if (state.ended) return;
    const heard = server.seen.slice(-25).map((e) => `${e.method} ${e.path}${e.upgrade ? " (upgrade)" : ""} bearer=${(bearerOf(e) ?? "").slice(0, 12)}`);
    console.error(`[live contract] stopped at: ${state.step}\n  heard:\n    ${heard.join("\n    ")}\n  said:\n    ${core.messages.slice(-12).map((m) => JSON.stringify(m).slice(0, 240)).join("\n    ")}\n  inflight=${server.inflight} broken=${JSON.stringify(server.broken)}\n  stderr: ${core.stderr.slice(-1500)}\n  state: ${state.dump?.() ?? ""}`);
  });
}

test("live contract: sign-in, /v1/me, a workspace, refresh, /v1/events and sign-out as still.fail cloud takes them", { timeout: 60_000 }, async (t) => {
  const cloud = await new Loopback().listen();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-cloud-"));
  const core = new Core(dataDir, cloud.origin);
  const state = {
    step: "start",
    dump: () => {
      let kept = "";
      try {
        kept = fs.readFileSync(path.join(dataDir, "accounts"), "utf8").replace(/"(access|refresh)":"([^"]{12})[^"]*"/g, '"$1":"$2…"');
      } catch (e) {
        kept = String(e);
      }
      return `last refresh given ${String(cloud.lastRefresh).slice(0, 12)}…, rotations ${cloud.rotations}, retries ${cloud.retries}; <dir>/accounts: ${kept}`;
    },
  };
  onAbort(t, core, cloud, state);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    // auth.begin: the URL to open, as `accounts.ts` `beginSignIn` makes it
    const begun = await core.call(1, "auth.begin", { redirect_uri: "stillfail://auth/callback", return_to: "/", name: "Lin's Mac & Co" });
    assert.ok(begun.ok?.url, JSON.stringify(begun));
    const start = new URL(begun.ok.url);
    assert.equal(start.origin + start.pathname, `${cloud.origin}/v1/auth/google/start`);
    assert.deepEqual([...start.searchParams.keys()], ["state", "code_challenge", "code_challenge_method", "redirect_uri", "name"]);
    assert.ok(validSecret(begun.ok.state), `state ${begun.ok.state} is a secret cloud takes`);
    assert.equal(start.searchParams.get("state"), begun.ok.state);
    assert.equal(start.searchParams.get("name"), "Lin's Mac & Co");
    assert.ok(!begun.ok.url.includes("://auth/callback"), "redirect_uri goes percent-encoded");
    // the browser: still.fail cloud takes the start and sends it back with a code
    const back = await browse(begun.ok.url);
    assert.equal(back.status, 302, `google/start refused: ${cloud.broken.join("; ")}`);
    // auth.complete: the code exchanged at /v1/auth/token with the verifier begun
    const done = await core.call(2, "auth.complete", { query: back.query });
    assert.equal(done.ok?.account?.email, "lin@example.com", `${JSON.stringify(done)} ${cloud.broken.join("; ")}`);
    const signedInRefresh = cloud.lastRefresh;
    // /v1/me and the workspace with the access token, once what the sign-in reads of itself is read (a `/v1/me` of
    // the core's own answered after this one's would leave this one `stale`)
    state.step = "settle after sign-in";
    await settle(core, cloud);
    // cloud.sync: /v1/me and the workspace again, the account's sign-ins read with it (`refreshAccount`)
    const synced = await core.call(3, "cloud.sync", { workspace: WS });
    assert.equal(synced.ok?.email, "lin@example.com", JSON.stringify(synced));
    const sessions = await cloud.heard((e) => e.path === "/v1/auth/sessions");
    assert.ok(cloud.sessions.get(bearerOf(sessions))?.kind === "access", "its sign-ins read as the account");
    state.step = "events socket";
    // the account's events socket: `stillfail-events` beside `stillfail-token.<access>`
    await cloud.heard((e) => e.upgrade && e.path === "/v1/events");
    state.step = "settle before expiry";
    // what the socket's opening reads (`/v1/me`, the workspaces linked) done with, the access token expires
    await settle(core, cloud);
    const first = cloud.lastAccess;
    cloud.expired.add(first);
    const rotated = cloud.rotations;
    state.step = "401 and refresh";
    // a 401: refreshed with the refresh token as bearer and a ULID request_id (checked as `index.ts` does)
    await core.call(4, "cloud.sync", { workspace: WS });
    await cloud.heard((e) => e.path === "/v1/auth/refresh");
    assert.equal(cloud.rotations, rotated + 1, `refreshed once: ${cloud.broken.join("; ")}`);
    const fresh = cloud.lastAccess;
    assert.notEqual(fresh, first);
    state.step = "rotated tokens kept in <dir>/accounts";
    // the core took the new tokens: kept in `<dir>/accounts` in the turn they are installed in, so what is asked of
    // the core after that is asked of it with them
    await untilFile(path.join(dataDir, "accounts"), (text) => text.includes(cloud.lastRefresh), core);
    state.step = "settle after refresh";
    await settle(core, cloud);
    state.step = "cloud.sync with the new token";
    const from = cloud.seen.length;
    const again = await core.call(5, "cloud.sync", { workspace: WS });
    assert.equal(again.ok?.stations, 1, `the workspace read with the new token and committed: ${JSON.stringify(again)}`);
    const read = cloud.seen.slice(from).filter((e) => e.path === "/v1/me" || e.path === `/v1/workspaces/${WS}`);
    assert.ok(read.some((e) => e.path === "/v1/me") && read.some((e) => e.path === `/v1/workspaces/${WS}`), "both read");
    // (with a token a refresh gave: the first, or one after it where a read that met the old token refreshed again)
    for (const e of read) {
      const bearer = bearerOf(e);
      assert.ok(bearer !== first && !cloud.expired.has(bearer) && cloud.sessions.get(bearer)?.kind === "access", `${e.path} with a token a refresh gave`);
    }
    state.step = "expired token refused";
    // the expired token stays refused (an old bearer answered 401 `token_expired`, never taken)
    const old = await fetch(`${cloud.origin}/v1/me`, { headers: { authorization: `Bearer ${first}` } });
    assert.equal(old.status, 401);
    const refreshed = await core.call(6, "auth.refresh", {});
    assert.ok(refreshed.ok !== undefined, JSON.stringify(refreshed));
    state.step = "a refresh token two rotations back";
    // the cloud keeps the last rotation alone to answer again: the refresh token signed in with, two rotations back,
    // is reuse (`refresh_reused`), and its session ends whole (asked of the live session, the core idle meanwhile)
    await settle(core, cloud);
    assert.ok(cloud.rotations >= 2, `rotated twice: ${cloud.rotations}`);
    assert.deepEqual(cloud.broken, [], "every request is one still.fail cloud takes");
    const reused = await fetch(`${cloud.origin}/v1/auth/refresh`, { method: "POST", headers: { authorization: `Bearer ${signedInRefresh}`, "content-type": "application/json" }, body: JSON.stringify({ request_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }) });
    assert.equal(reused.status, 401);
    assert.equal((await reused.json()).error, "refresh_reused");
    assert.equal(cloud.broken.length, 1, "the reuse refused");
    cloud.broken.length = 0;
    // (the session ended whole: its latest refresh token is `invalid_session` now, `auth.ts` `denied`)
    const lastRefresh = cloud.lastRefresh;
    const ended = await fetch(`${cloud.origin}/v1/auth/refresh`, { method: "POST", headers: { authorization: `Bearer ${lastRefresh}`, "content-type": "application/json" }, body: JSON.stringify({ request_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW" }) });
    assert.equal(ended.status, 401);
    assert.equal((await ended.json()).error, "invalid_session");
    state.step = "push key";
    // `push.key`: asked as nobody (`account-provider.ts` `pushKey`), its `vapid` answered
    const key = await core.call(17, "push.key", {});
    assert.deepEqual(key.ok, { vapid: "BLoopbackVapidKey" }, JSON.stringify(key));
    const keyAsk = await cloud.heard((e) => e.path === "/v1/push/key");
    assert.equal(keyAsk.headers.authorization, undefined, "no token sent for it");
    state.step = "sign-out";
    // sign-out: /v1/auth/logout with the refresh token, `{ all: false }` (its session's end taken as `account.ts`
    // `logout` takes it: a session already ended signs out all the same)
    const out = await core.call(7, "auth.signOut", { account: "u-live" });
    assert.ok(out.ok !== undefined, JSON.stringify(out));
    const logout = await cloud.heard((e) => e.path === "/v1/auth/logout");
    assert.equal(JSON.parse(logout.raw).all, false, "one session signed out, not all");
    assert.equal(bearerOf(logout), lastRefresh, "signed out with the last refresh token");
    assert.deepEqual(cloud.broken, [], "every request is one still.fail cloud takes");
  } finally {
    state.ended = true;
    await core.stop();
    await cloud.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/// A release's build, counted and over every floor (`oldest.ts` `COUNTED_FROM`, `OLDEST_CORE`).
const BUILD = "0.1.99999";

/// A device signed in already, its tokens ones the loopback cloud gave.
function signedIn(dataDir, server) {
  const access = jwtLike("access");
  const refresh = jwtLike("refresh");
  const account = { sub: "u-live", email: "lin@example.com", name: "Lin", sid: "s" };
  server.sessions.set(access, { ...account, kind: "access" });
  server.sessions.set(refresh, { ...account, kind: "refresh" });
  server.issued.set(access, { ...account, kind: "access" });
  server.issued.set(refresh, { ...account, kind: "refresh" });
  server.current.set(account.sid, refresh);
  fs.writeFileSync(path.join(dataDir, "accounts"), JSON.stringify([{ sub: "u-live", email: "lin@example.com", name: "Lin", picture: "", access, refresh, access_expires: 1900000000, session: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }]));
}

test("live contract: a station's stream, chats, lock and a message sent, each saying the build both ways", { timeout: 60_000 }, async (t) => {
  const station = await new Loopback().listen();
  station.cloudDown = true;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-station-"));
  signedIn(dataDir, station);
  const core = new Core(dataDir, station.origin);
  const state = { step: "station" };
  onAbort(t, core, station, state);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    // the host says the app's build (`client.device`), which every station request says on
    const device = await core.call(9, "client.device", { app: "desktop", build: BUILD });
    assert.ok(!device.error, JSON.stringify(device));
    const connect = await core.call(1, "station.connect", { station: STATION_ID });
    assert.equal(connect.ok?.connecting, true, JSON.stringify(connect));
    // its stream, then what a stream opening reads: the chats and the lock (`GET /lock?after=`)
    await station.heard((e) => e.method === "GET" && e.path === "/events");
    await station.heard((e) => e.method === "GET" && e.path === "/chats" && e.url?.search === "?shared=1");
    const lock = await station.heard((e) => e.method === "GET" && e.path === "/lock");
    assert.equal(lock.url.searchParams.get("after"), "-1");
    // a message to the chat the station listed (once the core holds its list: `chats` subscription), posted once, as
    // the station takes it
    core.send({ id: 10, subscribe: { topic: "chats", scope: "" } });
    await core.waitFor(
      (m) => m.id === 10 && m.value !== undefined && (m.value.days ?? []).some((d) => d.items?.some((item) => item.title === "交付排期")),
      "the station's chats held",
    );
    const sent = await core.call(2, "chat.send", { station: STATION_ID, session: "s-1", text: "contract hello" });
    assert.ok(!sent.error, JSON.stringify(sent));
    await station.heard((e) => e.method === "POST" && e.path === "/threads/1/messages");
    assert.equal(station.posted.length, 1);
    assert.equal(station.posted[0].text, "contract hello");
    // every station request said this core's build (`stillfail-build`), and none was under OLDEST_CORE
    const stationAsks = station.seen.filter((e) => !e.path.startsWith("/v1/"));
    assert.ok(stationAsks.length >= 4);
    for (const e of stationAsks) assert.equal(e.headers["stillfail-build"], BUILD, `${e.method} ${e.path} said the app's build`);
    assert.ok(stationAsks.some((e) => e.path === "/events") && stationAsks.some((e) => e.method === "POST"), "the stream, reads and a write each said it");
    assert.deepEqual(station.broken, [], "every request is one still.fail cloud and the station take");
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function readAccountDb(dir, read) {
  const file = fs.readdirSync(dir, { recursive: true }).find((name) => path.basename(name) === "account-u-live.db");
  assert.ok(file, "the signed-in account's SQLite database");
  const db = new DatabaseSync(path.join(dir, file), { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

for (const scenario of ["shared", "marks", "stream", "retell"]) {
  const testName = scenario === "stream" ? "shared SSE rewords an already saved chat as the language changes"
    : scenario === "retell" ? "a held marks reply cannot overwrite a newer hidden event"
    : `first connection projects shared chats and viewer marks with ${scenario} first`;
  test(`live contract: ${testName}`, { timeout: 60_000 }, async (t) => {
    const station = await new Loopback().listen();
    station.cloudDown = true;
    station.chatResponses.set("shared", null);
    station.chatResponses.set("marks", null);
    station.stationChats.push({
      id: "chat-hidden", session: "s-hidden", thread: 2, title: "", lastActiveAt: 1700000000010,
      named: { thread: { surface: "ember" }, firstText: null, channelName: null },
      mineOf: [],
      said: { n: 12, authorKind: "agent", author: "s-hidden" },
    });
    station.stationMarks = {
      reads: { 1: 10, 2: 4 }, pins: { "chat-1": 1700000000420 }, hidden: scenario === "retell" ? [] : [2], muted: [1], kept: [1], dismissed: ["1:3"], selves: [],
    };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-shared-"));
    signedIn(dataDir, station);
    const core = new Core(dataDir, station.origin);
    const state = { step: scenario };
    const first = scenario === "shared" || scenario === "retell" ? "shared" : "marks";
    onAbort(t, core, station, state);
    const row = (db, id) => db.prepare("SELECT json, title, pinned_at, hidden, unread FROM chat WHERE id = ? AND archived = 0").get(id);
    const release = (kind) => {
      const respond = station.chatResponses.get(kind);
      assert.equal(typeof respond, "function");
      station.chatResponses.delete(kind);
      return respond();
    };
    try {
      await core.waitFor((m) => m.id === 0 && m.auth);
      await core.call(9, "client.device", { app: "desktop", build: BUILD, locale: "zh" });
      assert.equal((await core.call(1, "station.connect", { station: STATION_ID })).ok?.connecting, true);
      await Promise.all([
        station.heard((e) => e.method === "GET" && e.url?.search === "?shared=1"),
        station.heard((e) => e.method === "GET" && e.url?.search === "?marks=1&own=1"),
      ]);
      core.send({ id: 10, subscribe: { topic: "chats", scope: "" } });
      await core.waitFor((m) => m.id === 10 && m.value, "empty sidebar subscription");
      await release(first);
      if (scenario === "retell") {
        // The legacy row passes through while the shared list waits. Its frame acknowledges both ordered SSE events.
        station.pushSse("hidden", { thread: 2, hidden: true }, "abc.1");
        station.pushSse("chat-shared", { id: "legacy", session: "legacy", thread: 3, title: "Marks event received", lastActiveAt: 1700000000011 }, "abc.2");
        await core.waitFor((m) => m.id === 10 && m.value?.days?.some((day) => day.items.some((item) => item.title === "Marks event received")), "SSE processed while marks reply is held");
      }
      await release(first === "shared" ? "marks" : "shared");
      const listHas = (m, id, title) => m.id === id && m.value?.days?.some((d) => d.daysAgo === -1 && d.items?.some((r) => r.title === title));
      core.send({ id: 11, subscribe: { topic: "chats", scope: "" } });
      const list = await core.waitFor((m) => listHas(m, 11, "交付排期"), "pinned shared title in sidebar");
      const shown = list.value.days.flatMap((day) => day.items).find((r) => r.title === "交付排期");
      assert.equal(shown.unread, false, "viewer wrote message 12 after read 10, preceding other message was 7");
      for (const frame of core.messages.filter((m) => m.id === 10)) {
        assert.ok(!JSON.stringify(frame).includes("s-hidden"), "the hidden chat never appears in the ordinary list");
      }
      assert.equal(station.seen.filter((e) => e.url?.search === "?shared=1").length, 1);

      const named = scenario === "stream" ? { thread: { title: "新的排期" } } : station.stationChats[0].named;
      if (scenario === "stream") {
        station.pushSse("chat-shared", { ...station.stationChats[0], ws: WS, named }, "abc.1");
        await core.waitFor((m) => listHas(m, 11, named.thread.title), "updated shared title");
        const language = await core.call(14, "prefs.set", { language: "en" });
        assert.ok(!language.error, JSON.stringify(language));
      }
      await core.stop();
      readAccountDb(dataDir, (db) => {
        const saved = row(db, "chat-1");
        assert.equal(saved.title, named.thread.title);
        assert.equal(saved.unread, 0);
        assert.equal(saved.pinned_at, 1700000000420);
        const projected = JSON.parse(saved.json);
        assert.equal(projected.title, named.thread.title);
        assert.equal(projected.mine, true);
        assert.equal(projected.pinned, 1700000000420);
        assert.equal(projected.muted, true);
        assert.equal(projected.archiveReminderDismissed, true);
        assert.equal(projected.need.dismissed, true);
        assert.deepEqual(projected.answered, [{ seq: 4, answer: "Yes" }]);
        for (const field of ["mineOf", "said", "answeredBy", "ws", "named", "digest"]) assert.ok(!(field in projected), field);
        assert.ok(!("quotedOnly" in projected.last));
        assert.match(projected.last.text, scenario === "stream" ? /quot/i : /引用/);
        assert.match(projected.last.authorName, scenario === "stream" ? /admin/i : /管理员/);
        const hidden = row(db, "chat-hidden");
        assert.equal(hidden.hidden, 1);
        assert.equal(JSON.parse(hidden.json).hidden, true);
        assert.equal(db.prepare("SELECT v FROM shared_mark WHERE kind = 'hidden' AND k = '2'").get()?.v, "1");
        assert.equal(hidden.unread, 1);
        assert.equal(hidden.title, scenario === "stream" ? "New chat" : "新对话");
        const sidecar = db.prepare("SELECT digest, named, quoted_only, local_admin FROM shared_sidecar WHERE id = 'chat-1'").get();
        assert.ok(sidecar.digest);
        assert.deepEqual(JSON.parse(sidecar.named), named);
        assert.equal(sidecar.quoted_only, 1);
        assert.equal(sidecar.local_admin, 1);
      });
    } finally {
      state.ended = true;
      await core.stop();
      await station.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

test("live contract: a station under OLDEST_STATION is refused as too old (426 station_too_old)", { timeout: 60_000 }, async (t) => {
  const station = await new Loopback().listen();
  station.stationBuild = `0.1.${OLDEST_STATION - 1}`;
  station.cloudDown = true;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-old-"));
  signedIn(dataDir, station);
  const core = new Core(dataDir, station.origin);
  const state = { step: "station" };
  onAbort(t, core, station, state);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    await core.call(1, "station.connect", { station: STATION_ID });
    await station.heard((e) => e.method === "GET" && e.path === "/events");
    const read = await core.call(2, "tools.access", { station: STATION_ID });
    assert.equal(read.error?.code, "station_too_old", JSON.stringify(read));
    // nothing it said was taken: its stream is refused and opened again later, never read
    await station.heard(() => station.seen.filter((e) => e.method === "GET" && e.path === "/events").length >= 2);
    assert.ok(!station.seen.some((e) => e.path === "/chats"), "a station too old is read nothing of");
    assert.deepEqual(station.broken, []);
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/// Every file under `dir`, its bytes.
function filesUnder(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p);
    if (st.isDirectory()) out.push(...filesUnder(p));
    else if (st.isFile()) out.push([p, fs.readFileSync(p)]);
  }
  return out;
}

test("live contract: auth.password signs in as /v1/auth/password takes it, the password said nowhere", { timeout: 60_000 }, async (t) => {
  const cloud = await new Loopback().listen();
  const REVIEW = { email: "review@example.com", password: "review-pass-0123456789", name: "App Review" };
  const SECOND = { email: "second@example.com", password: "second-pass-9876543210" };
  const WRONG = "wrong-pass-5555555555";
  cloud.passwordAccounts = [REVIEW, SECOND, { email: "short@example.com", password: "too-short" }];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-password-"));
  const core = new Core(dataDir, cloud.origin);
  const state = { step: "start" };
  onAbort(t, core, cloud, state);
  const passwordAsks = () => cloud.seen.filter((e) => e.method === "POST" && e.path === "/v1/auth/password");
  const accountsKept = () => (fs.existsSync(path.join(dataDir, "accounts")) ? fs.readFileSync(path.join(dataDir, "accounts"), "utf8") : "");
  const subOf = (email) => `pw-${digest(email).slice(0, 32)}`;
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    state.step = "a password that is no string";
    // refused before anything is sent, the value not said back (`params.ts` `what` would say it)
    const typed = await core.call(1, "auth.password", { email: REVIEW.email, password: 987654321012345 });
    assert.equal(typed.error?.code, "invalid_params", JSON.stringify(typed));
    assert.ok(!JSON.stringify(typed).includes("987654321012345"), "the password said back");
    const bare = await core.call(21, "auth.password", REVIEW.password);
    assert.equal(bare.error?.code, "invalid_params", JSON.stringify(bare));
    assert.ok(!JSON.stringify(bare).includes(REVIEW.password), "params that are the password said back");
    const missing = await core.call(2, "auth.password", { email: REVIEW.email });
    assert.equal(missing.error?.code, "invalid_params", JSON.stringify(missing));
    assert.equal(passwordAsks().length, 0, "nothing asked of the cloud");

    state.step = "a wrong password";
    // 401: `login_wrong_password`, the request `{email, password, name}` alone with no token or channel
    const wrong = await core.call(3, "auth.password", { email: " Review@Example.com ", password: WRONG, device_name: "Lin's iPad" });
    assert.equal(wrong.error?.code, "login_wrong_password", JSON.stringify(wrong));
    const asked = passwordAsks()[0];
    assert.deepEqual(Object.keys(JSON.parse(asked.raw)), ["email", "password", "name"]);
    assert.deepEqual(JSON.parse(asked.raw), { email: " Review@Example.com ", password: WRONG, name: "Lin's iPad" });
    assert.equal(asked.headers.authorization, undefined);
    assert.equal(asked.headers["x-stillfail-channel"], undefined);
    assert.equal(accountsKept(), "", "nothing kept of a refusal");

    state.step = "a name the cloud refuses";
    // any refusal but 401 is `login_failed` (`password.ts`: a name over 80 is `invalid_request`)
    const long = await core.call(4, "auth.password", { email: REVIEW.email, password: REVIEW.password, device_name: "x".repeat(81) });
    assert.equal(long.error?.code, "login_failed", JSON.stringify(long));
    assert.deepEqual(cloud.broken, ["/v1/auth/password refused: fields email,password,name"]);
    cloud.broken.length = 0;

    state.step = "a sign-in given up as another begins";
    // what the cloud answers after `auth.begin` moved the login on is taken by nothing (`login_gen`)
    cloud.holdPassword = true;
    const heldFrom = passwordAsks().length;
    core.send({ id: 5, call: "auth.password", params: { email: REVIEW.email, password: REVIEW.password } });
    await cloud.heard((e) => e.method === "POST" && e.path === "/v1/auth/password" && passwordAsks().indexOf(e) >= heldFrom);
    const begun = await core.call(6, "auth.begin", { redirect_uri: "stillfail://auth/callback", return_to: "/" });
    assert.ok(begun.ok?.url, JSON.stringify(begun));
    cloud.release();
    const fenced = await core.reply(5);
    assert.equal(fenced.error?.code, "login_expired", JSON.stringify(fenced));
    await settle(core, cloud);
    assert.ok(!accountsKept().includes(subOf(REVIEW.email)), "a sign-in given up keeps nothing");

    state.step = "signed in";
    // 200: kept and mounted, answered `{ account }` alone; the session named as the device is, else the product as
    // `brand.ts` `name()` says it: the driver runs the product's own app on the test channel (`mb_core_start`'s beta),
    // so its test channel's name
    const done = await core.call(7, "auth.password", { email: REVIEW.email, password: REVIEW.password });
    assert.deepEqual(Object.keys(done.ok ?? {}), ["account"], JSON.stringify(done));
    assert.deepEqual(done.ok.account, { sub: subOf(REVIEW.email), email: REVIEW.email, name: "App Review", picture: "" });
    assert.equal(cloud.passwordNames.at(-1), "youdid.wtf", "no device name: the product's test channel's");
    await untilFile(path.join(dataDir, "accounts"), (text) => text.includes(subOf(REVIEW.email)), core);
    state.step = "/v1/me with its token";
    // (once what the sign-in reads of itself is read: a `/v1/me` of the core's own answered after this one's would
    // leave this one `stale`)
    await settle(core, cloud);
    const synced = await core.call(8, "cloud.sync", { workspace: WS });
    assert.equal(synced.ok?.email, REVIEW.email, JSON.stringify(synced));
    const me = cloud.seen.filter((e) => e.path === "/v1/me").at(-1);
    const reviewAccess = bearerOf(me);
    assert.equal(cloud.sessions.get(reviewAccess)?.sub, subOf(REVIEW.email), "/v1/me with the password sign-in's token");

    state.step = "another account signed in beside it";
    // no device name asked: the device's as `client.device` said it (`prefs.ts` `deviceName`)
    const device = await core.call(22, "client.device", { app: "desktop", build: BUILD, machine: "Lin's Mac" });
    assert.ok(!device.error, JSON.stringify(device));
    const added = await core.call(9, "auth.password", { email: SECOND.email, password: SECOND.password });
    assert.equal(added.ok?.account?.email, SECOND.email, JSON.stringify(added));
    assert.deepEqual(Object.keys(added.ok), ["account"]);
    const named = JSON.parse(passwordAsks().at(-1).raw).name;
    assert.ok(named.includes("Lin's Mac") && named !== "still.fail", `named as the device: ${named}`);
    const secondRefresh = cloud.lastRefresh;
    await untilFile(path.join(dataDir, "accounts"), (text) => text.includes(subOf(SECOND.email)) && text.includes(subOf(REVIEW.email)), core);
    const kept = JSON.parse(accountsKept());
    assert.equal(kept[0].sub, subOf(SECOND.email), "the one signed in last mounted, first");
    assert.deepEqual(kept.map((a) => a.sub).sort(), [subOf(REVIEW.email), subOf(SECOND.email)].sort(), "both kept");

    state.step = "the second account signed out";
    // `/v1/auth/logout` ends its session whole (`account.ts` `logout`): its refresh and access tokens refused after,
    // the first account's session going on
    const out = await core.call(23, "auth.signOut", { account: subOf(SECOND.email) });
    assert.ok(out.ok !== undefined, JSON.stringify(out));
    const logout = await cloud.heard((e) => e.path === "/v1/auth/logout");
    assert.equal(bearerOf(logout), secondRefresh);
    assert.equal(JSON.parse(logout.raw).all, false, "its one session signed out, not all");
    await settle(core, cloud);
    const gone = await fetch(`${cloud.origin}/v1/auth/refresh`, { method: "POST", headers: { authorization: `Bearer ${secondRefresh}`, "content-type": "application/json" }, body: JSON.stringify({ request_id: "01ARZ3NDEKTSV4RRFFQ69G5FAX" }) });
    assert.equal(gone.status, 401);
    assert.equal((await gone.json()).error, "invalid_session");
    const accessOf = (email) => [...cloud.sessions].filter(([, a]) => a.kind === "access" && a.email === email).map(([tok]) => tok);
    assert.deepEqual(accessOf(SECOND.email), [], "its access tokens ended with it");
    assert.ok(accessOf(REVIEW.email).length > 0, "the first account's session goes on");
    const stillMe = await fetch(`${cloud.origin}/v1/me`, { headers: { authorization: `Bearer ${reviewAccess}` } });
    assert.equal(stillMe.status, 200, "the first account's own token, the one its /v1/me went with, still taken");
    state.step = "the second account signed in again and deleted";
    // `DELETE /v1/me` as it (`execute.ts` `deleteAccount`), then signed out as `auth.signOut` signs out
    const again = await core.call(24, "auth.password", { email: SECOND.email, password: SECOND.password });
    assert.equal(again.ok?.account?.email, SECOND.email, JSON.stringify(again));
    await untilFile(path.join(dataDir, "accounts"), (text) => text.includes(subOf(SECOND.email)), core);
    const deleted = await core.call(25, "auth.deleteAccount", { account: subOf(SECOND.email) });
    assert.equal(deleted.ok, null, JSON.stringify(deleted));
    assert.deepEqual(cloud.deleted, [subOf(SECOND.email)], "deleted at the cloud as itself");
    await untilFile(path.join(dataDir, "accounts"), (text) => !text.includes(subOf(SECOND.email)) && text.includes(subOf(REVIEW.email)), core);
    assert.deepEqual(accessOf(SECOND.email), [], "its sessions ended with it");
    await settle(core, cloud);
    state.step = "a password that is too short to be an account's";
    const short = await core.call(10, "auth.password", { email: "short@example.com", password: "too-short" });
    assert.equal(short.error?.code, "login_wrong_password", JSON.stringify(short));
    await settle(core, cloud);

    state.step = "said nowhere";
    // Finish pending atomic writes before looking through the files the core kept.
    core.proc.stdin.end();
    await core.exited;
    const keptFiles = filesUnder(dataDir);
    // no password in anything the core said, logged or kept; no token in anything it said
    const said = JSON.stringify(core.messages);
    for (const secret of [REVIEW.password, SECOND.password, WRONG, "too-short"]) {
      assert.ok(!said.includes(secret), `the core said a password: ${secret}`);
      assert.ok(!core.stderr.includes(secret), `the core logged a password: ${secret}`);
      for (const [file, bytes] of keptFiles) assert.ok(!bytes.includes(Buffer.from(secret)), `${file} keeps a password`);
    }
    // (every token given a password sign-in, of a session ended since too)
    for (const [token, a] of cloud.issued) {
      if (!a.sub.startsWith("pw-")) continue;
      assert.ok(!said.includes(token), `the core said a ${a.kind} token`);
    }
    assert.deepEqual(cloud.broken, [], "every request is one still.fail cloud takes");
    state.step = "every session signed out";
    // (the loopback cloud's own sign-out of all, as `index.ts` and `account.ts` `logout` take it: `all` a boolean, and
    // every session of the account ended, asked by its refresh token now)
    const reviewRefresh = cloud.current.get(cloud.issued.get(reviewAccess).sid);
    const logoutAs = (all) => fetch(`${cloud.origin}/v1/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${reviewRefresh}`, "content-type": "application/json" }, body: JSON.stringify({ all }) });
    const badAll = await logoutAs("yes");
    assert.equal(badAll.status, 400);
    assert.equal((await badAll.json()).error, "invalid_request");
    const all = await logoutAs(true);
    assert.equal(all.status, 200);
    assert.deepEqual(await all.json(), { revoked: true, scope: "account" });
    const gonePw = await fetch(`${cloud.origin}/v1/me`, { headers: { authorization: `Bearer ${reviewAccess}` } });
    assert.equal(gonePw.status, 401);
    assert.equal((await gonePw.json()).error, "invalid_session");
  } finally {
    state.ended = true;
    await core.stop();
    await cloud.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an external SQLite writer leaves the account temporary while the runtime owns its directory", { timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-account-busy-"));
  const procs = [];
  let external;
  t.after(async () => {
    await Promise.all(procs.map(p => p.stop()));
    external?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const start = () => {
    const p = new Core(dir, "");
    procs.push(p);
    return p;
  };
  signedIn(dir, new Loopback());
  fs.mkdirSync(path.join(dir, "databases"));
  const file = path.join(dir, "databases", "account-u-live.db");
  external = new DatabaseSync(file);
  external.exec("CREATE TABLE sentinel(value); INSERT INTO sentinel VALUES (42); BEGIN EXCLUSIVE");
  const first = start();
  const initial = await first.waitFor(m => m.fatal || m.auth);
  assert.ok(initial.auth, JSON.stringify(initial));
  assert.ok(!(await first.call(1, "prefs.get")).error);
  assert.deepEqual(external.prepare("SELECT name FROM sqlite_master").all().map(r => r.name), ["sentinel"]);
  const second = start();
  assert.match((await second.waitFor(m => m.fatal || m.auth)).fatal, /data_dir_locked/);
  external.exec("COMMIT");
  external.close();
  external = undefined;
  first.proc.stdin.end();
  await first.exited;
  const restarted = start();
  assert.ok((await restarted.waitFor(m => m.fatal || m.auth)).auth);
  restarted.proc.stdin.end();
  await restarted.exited;
  external = new DatabaseSync(file);
  assert.equal(external.prepare("SELECT value FROM sentinel").get().value, 42);
  assert.ok(external.prepare("SELECT sql FROM sqlite_master WHERE name='outbox'").get());
});

test("a new directory owner signs the same account in again after a refused second instance", { timeout: 40_000 }, async (t) => {
  const cloud = await new Loopback().listen();
  const account = { email: "lin@example.com", password: "example-password-012345", name: "Lin" };
  cloud.passwordAccounts = [account];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-relogin-"));
  const procs = [];
  t.after(async () => {
    await Promise.all(procs.map(p => p.stop()));
    await cloud.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const start = () => { const p = new Core(dir, cloud.origin); procs.push(p); return p; };
  const first = start();
  assert.ok((await first.waitFor(m => m.auth || m.fatal)).auth);
  const signIn = p => p.call(1, "auth.password", { email: account.email, password: account.password });
  const login = await signIn(first);
  assert.equal(login.ok?.account?.email, account.email);
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, "accounts"), "utf8"))[0];
  const earlier = saved();
  const second = start();
  assert.match((await second.waitFor(m => m.fatal || m.auth)).fatal, /data_dir_locked/);
  assert.deepEqual(saved(), earlier);
  assert.ok(!(await first.call(2, "auth.signOut", { account: earlier.sub })).error);
  first.proc.stdin.end();
  await first.exited;
  const next = start();
  assert.ok((await next.waitFor(m => m.auth || m.fatal)).auth);
  assert.equal((await signIn(next)).ok?.account?.sub, earlier.sub);
  const later = saved();
  assert.ok(later.session && later.session !== earlier.session);
  next.proc.stdin.end();
  await next.exited;
  const restarted = start();
  assert.ok((await restarted.waitFor(m => m.auth || m.fatal)).auth);
  const result = await restarted.call(3, "cloud.sync");
  assert.equal(result.ok?.email, account.email, JSON.stringify(result));
  assert.equal(saved().session, later.session);
});

test("runtime SQLite corruption rebuilds the account with its six local tables, and NOTADB opens anew", { timeout: 40_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-account-damaged-"));
  const procs = [];
  const file = path.join(dir, "databases", "account-u-live.db");
  const marker = path.join(dir, "db-damaged%2Faccount-u-live");
  t.after(async () => {
    await Promise.all(procs.map(p => p.stop()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const boot = async () => {
    const p = new Core(dir, "");
    procs.push(p);
    const frame = await p.waitFor(m => m.fatal || m.auth);
    assert.ok(frame.auth, JSON.stringify(frame));
    return p;
  };
  const close = async p => { p.proc.stdin.end(); await p.exited; };
  signedIn(dir, new Loopback());
  await close(await boot());
  const tables = new Map([
    ["outbox", ["station", "thread"]], ["pending", ["key", "station"]], ["first", ["station", "session"]],
    ["changing", ["station", "id"]], ["draft", ["station", "chat"]], ["workspace_pref", ["workspace", "key"]],
  ]);
  const doc = '{"text":"made on this device"}';
  let db = new DatabaseSync(file);
  for (const [table, [a, b]] of tables) {
    db.prepare(`INSERT INTO ${table} (${a},${b},json) VALUES (?,?,?)`).run("1", 2, doc);
  }
  db.prepare("INSERT INTO meta(key,value) VALUES ('from-old-file','1')").run();
  const root = db.prepare("SELECT rootpage FROM sqlite_master WHERE name='account_doc'").get().rootpage;
  const page = db.prepare("PRAGMA page_size").get().page_size;
  db.close();
  const fd = fs.openSync(file, "r+");
  try { fs.writeSync(fd, Buffer.of(0xff), 0, 1, (root - 1) * page); } finally { fs.closeSync(fd); }
  const damaged = new Core(dir, "");
  procs.push(damaged);
  await damaged.waitFor(m => m.fatal || m.auth);
  await close(damaged);
  assert.match(fs.readFileSync(marker, "utf8"), /malformed|CORRUPT/);
  await close(await boot());
  assert.equal(fs.existsSync(marker), false);
  db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='imported'").get().value, "made again");
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='from-old-file'").get(), undefined);
    for (const table of tables.keys()) assert.equal(db.prepare(`SELECT json FROM ${table} WHERE json=?`).get(doc)?.json, doc, table);
  } finally { db.close(); }
  // A damage flag left after recovery refers to the current database.
  db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE draft SET json=? WHERE json=?").run("edited after recovery", doc);
    db.exec("INSERT INTO draft VALUES ('st','new','new draft')");
    db.exec("DELETE FROM pending");
    db.exec("INSERT INTO outbox VALUES ('st','bad thread','invalid')");
  } finally { db.close(); }
  fs.writeFileSync(marker, JSON.stringify({error: "database disk image is malformed"}));
  await close(await boot());
  assert.equal(fs.existsSync(marker), false);
  db = new DatabaseSync(file);
  try {
    assert.deepEqual(db.prepare("SELECT json FROM draft ORDER BY json").all().map(r => r.json), ["edited after recovery", "new draft"]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM pending").get().n, 0);
    assert.deepEqual(db.prepare("SELECT json FROM outbox").all().map(r => r.json), [doc]);
  } finally { db.close(); }
  fs.writeFileSync(file, Buffer.alloc(4096, 0x7f));
  await close(await boot());
  db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='imported'").get().value, "made again");
  } finally { db.close(); }
});

for (const refused of [false, true]) {
  test(`a temporary account keeps its ${refused ? "NOT_BETA tombstone" : "live memberships"} until offline disk recovery`, { timeout: 45_000 }, async (t) => {
    const cloud = await new Loopback().listen();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-me-recovery-"));
    const procs = [];
    let external;
    t.after(async () => {
      await Promise.all(procs.map(p => p.stop()));
      external?.close();
      await cloud.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    signedIn(dir, cloud);
    const boot = async origin => {
      const core = new Core(dir, origin);
      procs.push(core);
      const first = await core.waitFor(m => m.auth || m.fatal);
      assert.ok(first.auth, JSON.stringify(first));
      return core;
    };
    const close = async core => { core.proc.stdin.end(); await core.exited; };
    const file = path.join(dir, "databases", "account-u-live.db");
    const choice = () => JSON.parse(fs.readFileSync(path.join(dir, "device%2Fchoice"), "utf8"));
    await close(await boot(""));
    external = new DatabaseSync(file);
    const old = { sub: "u-live", workspaces: [{ id: "old", name: "Old", role: "owner" }] };
    external.prepare("INSERT OR REPLACE INTO account_doc(name,json) VALUES ('me',?)").run(JSON.stringify(old));
    external.exec("BEGIN EXCLUSIVE");
    const temporary = await boot(cloud.origin);
    await settle(temporary, cloud);
    const synced = await temporary.call(1, "cloud.sync");
    assert.equal(synced.ok?.email, "lin@example.com", JSON.stringify(synced));
    assert.equal(choice().pendingMe["u-live"].workspaces[0].id, WS);
    if (refused) {
      cloud.meError = { status: 403, code: "not_beta" };
      const candidate = jwtLike("candidate");
      cloud.sessions.set(candidate, { sub: "candidate", sid: "other", kind: "access" });
      const before = choice();
      assert.ok((await temporary.call(4, "cloud.sync", {token:candidate})).error);
      assert.deepEqual(choice(),before);
      assert.ok((await temporary.call(2, "cloud.sync")).error);
      assert.equal(choice().pendingMe["u-live"], null);
      cloud.meError = { status: 503, code: "temporarily_unavailable" };
      assert.ok((await temporary.call(3, "cloud.sync")).error);
      assert.equal(choice().pendingMe["u-live"], null);
    }
    assert.equal(choice().pendingMeSessions["u-live"], WS);
    await close(temporary);
    assert.deepEqual(JSON.parse(external.prepare("SELECT json FROM account_doc WHERE name='me'").get().json), old);
    external.exec("COMMIT");
    external.close();
    external = null;
    await close(await boot(""));
    const db = new DatabaseSync(file);
    try {
      const got = db.prepare("SELECT json FROM account_doc WHERE name='me'").get();
      if (refused) assert.equal(got, undefined);
      else assert.deepEqual(JSON.parse(got.json).workspaces.map(w => w.id), [WS]);
    } finally { db.close(); }
    assert.equal(choice().pendingMe?.["u-live"], undefined);
  });
}

test("a sign-out queues each former credential and a signed-out restart retries the refused key", { timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-credential-delete-"));
  const cloud = await new Loopback().listen();
  const procs = [];
  t.after(async () => {
    await Promise.all(procs.map(p => p.stop()));
    await cloud.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  signedIn(dir, cloud);
  const key = "credential/u-live/old";
  const file = k => path.join(dir, encodeURIComponent(k));
  const choice = file("device/choice");
  fs.writeFileSync(choice, JSON.stringify({ "credWorkspaces/u-live": ["old"], keep: 9 }));
  fs.mkdirSync(file(key));
  fs.writeFileSync(file(key + "/others"), "old record");
  const start = async () => {
    const core = new Core(dir, cloud.origin);
    procs.push(core);
    assert.ok((await core.waitFor(m => m.auth || m.fatal)).auth);
    return core;
  };
  const first = await start();
  assert.ok(!(await first.call(1, "auth.signOut", { account: "u-live" })).error);
  first.proc.stdin.end();
  await first.exited;
  assert.equal(fs.existsSync(file(key + "/others")), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(choice)).pendingCredentialDeletes, [key]);
  fs.rmdirSync(file(key));
  fs.writeFileSync(file(key), "old record");
  const next = await start();
  next.proc.stdin.end();
  await next.exited;
  assert.equal(fs.existsSync(file(key)), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(choice)), { keep: 9 });
});

import { formerAccountCases } from "./former-account-cases.mjs";
test("confirmed 401 eviction deletes the former credentials in the running process", {timeout:30_000}, async t => {
  const cloud = await new Loopback().listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"pion-401-cleanup-"));
  signedIn(dir,cloud);
  const core = new Core(dir,cloud.origin);
  t.after(async () => { await core.stop(); await cloud.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  assert.ok((await core.waitFor(m => m.auth || m.fatal)).auth);
  await settle(core, cloud);
  assert.equal((await core.call(1, "cloud.sync")).ok?.email, "lin@example.com");
  const name = encodeURIComponent("credential/u-live/" + WS);
  const file = path.join(dir,name);
  fs.writeFileSync(file,"old");
  cloud.revoke("s");
  assert.ok((await core.call(2,"auth.refresh")).error);
  await untilFile(path.join(dir, "accounts"), () => !fs.existsSync(file), core);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,"accounts"))),[]);
});

formerAccountCases(Core, Loopback, signedIn, untilFile, WS);

test("live contract: a subscribed tail follows entries after a temporary gap closes", { timeout: 60_000 }, async t => {
  const station = await new Loopback().listen();
  station.cloudDown = true;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-tail-"));
  signedIn(dataDir, station);
  const core = new Core(dataDir, station.origin);
  const state = { step: "connect" };
  onAbort(t, core, station, state);
  try {
    await core.waitFor(m => m.id === 0 && m.auth);
    await core.call(9, "client.device", { app: "desktop", build: BUILD });
    assert.equal((await core.call(1, "station.connect", { station: STATION_ID })).ok?.connecting, true);
    await station.heard(e => e.path === "/events");
    const seqs = last => Array.from({ length: last }, (_, i) => i + 1);
    core.send({ id: 10, subscribe: { topic: "chat", station: STATION_ID, thread: 1 } });
    const initial = await core.waitFor(m => m.id === 10 && m.value, "open chat");
    let value = initial.value;
    let cursor = core.messages.indexOf(initial) + 1;
    for (const [ns, last, newer] of [[seqs(50), 50, false], [[52], 50, true], [[51, 53], 53, false]]) {
      const newest = ns.at(-1);
      state.step = "commit through " + newest;
      station.threadPage = { last: newest, entries: ns.map(n => ({ thread: 1, n, kind: "message", text: "Line " + n })) };
      station.pushSse("chat-changed", { thread: 1 }, "abc." + newest);
      while (value.lastEntry !== last || value.newer !== newer) {
        const frame = await core.waitFor(m => m.id === 10 && core.messages.indexOf(m) >= cursor, state.step);
        cursor = core.messages.indexOf(frame) + 1;
        value = frame.value ?? applyKeyed(value, frame.delta);
      }
      assert.deepEqual(value.messages.map(m => m.seq), seqs(last));
    }
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("live contract: a bounded chat keeps its saved anchor and fills the window after a gap closes", { timeout: 60_000 }, async t => {
  const station = await new Loopback().listen();
  station.cloudDown = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-anchor-"));
  signedIn(dir, station);
  let core = new Core(dir, "");
  const state = { step: "seed the thread summary" };
  try {
    await core.waitFor(m => m.id === 0 && m.auth);
    core.proc.stdin.end();
    await core.exited;
    const db = new DatabaseSync(path.join(dir, "databases", "account-u-live.db"));
    try {
      db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
      db.prepare("INSERT INTO thread(station,id,listed,last,json) VALUES (?,1,1,400,?)")
        .run(WS + "/" + STATION_ID, JSON.stringify({ id: 1, last: 400 }));
    } finally { db.close(); }
    core = new Core(dir, station.origin);
    onAbort(t, core, station, state);
    await core.waitFor(m => m.id === 0 && m.auth);
    await core.call(1, "client.device", { app: "desktop", build: BUILD });
    const { ok } = await core.call(2, "station.connect", { station: STATION_ID });
    const target = { station: ok.station, thread: 1 };
    assert.equal(target.station, WS + "/" + STATION_ID);
    await station.heard(e => e.path === "/events");
    const seqs = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
    const commit = async (ns, held) => {
      state.step = "commit " + ns[0] + " through " + ns.at(-1);
      station.threadPage = { last: 400, entries: ns.map(n => ({ thread: 1, n, kind: "message", text: "Line " + n })) };
      station.pushSse("chat-changed", { thread: 1 }, "abc." + held);
      // Wait until the core itself sees this batch in SQLite before replacing the station reply.
      for (;;) {
        const reply = await core.call(settleIds++, "chat.find", { ...target, query: "" });
        assert.ok(reply.ok, JSON.stringify(reply));
        if (reply.ok.held === held) break;
      }
    };
    await commit(seqs(50, 110), 61);
    assert.equal((await core.call(3, "chat.place", { ...target, seq: 100, offset: 2 })).ok, null);
    const subscribe = id => core.send({ id, subscribe: { topic: "chat", ...target } });
    subscribe(10);
    const opening = await core.waitFor(m => m.id === 10 && m.value);
    const check = (value, last) => {
      assert.equal(value.at, 100);
      assert.deepEqual(value.messages.map(m => m.seq), seqs(50, last));
    };
    check(opening.value, 110);
    await commit(seqs(112, 149), 99);
    await commit([111], 100);
    // A round trip lets the runtime drain the commit before we inspect the active subscription.
    await core.call(settleIds++, "prefs.get");
    const active = core.messages.slice(core.messages.indexOf(opening) + 1).filter(m => m.id === 10)
      .reduce((value, frame) => frame.value ?? applyKeyed(value, frame.delta), opening.value);
    check(active, 149);
    subscribe(11);
    check((await core.waitFor(m => m.id === 11 && m.value)).value, 149);
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
