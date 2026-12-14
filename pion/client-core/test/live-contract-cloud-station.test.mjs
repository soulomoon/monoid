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
import { gzipSync, zstdCompressSync } from "node:zlib";
import { registerRestartTests } from "./live-contract-restart.mjs";
import { registerBatchTest } from "./live-contract-batch.mjs";
import { registerArchiveTest } from "./live-contract-archive.mjs";
import { registerMultiAccountTests } from "./live-contract-multi-account.mjs";
import { registerHubTests } from "./live-contract-hub.mjs";
import { digest as rowDigest } from "../../../client/core-ts/src/digest.ts";
import { changed } from "../../../station/src/api/routes/changed.ts";
import { json as stationJson } from "../../../station/src/api/request.ts";
import { runtimeCompatible } from "../../../station/src/api/runtime-compat.ts";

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
/// A `const NAME = [ "…", … ]` (or Pion `let NAME : Array[String] = […]`) string list of a source.
function listOf(source, file, name) {
  const m = new RegExp(`(?:const|let) ${name}(?:\\s*:\\s*[^=]+)?\\s*=\\s*(\\[[^\\]]*\\])`).exec(source);
  assert.ok(m, `${file}: no ${name}`);
  return JSON.parse(m[1]);
}
/// A `const NAME = "…"` string constant of a source.
function stringOf(source, file, name) {
  const m = new RegExp(`(?:const|let) ${name}(?:\\s*:\\s*[^=]+)?\\s*=\\s*("[^"]*")`).exec(source);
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
const runtimeCompatTs = read("station/src/api/runtime-compat.ts");
const agentRuntimeTs = read("station/src/agents/runtime.ts");
const eventRoutesTs = read("station/src/api/routes/events.ts");
const chatRoutes = read("station/src/api/routes/chats.ts");
const stationRequestsTs = read("client/core-ts/src/station/requests.ts");
const stationLinkTs = read("client/core-ts/src/station/link.ts");
const STATION = {
  entries: regexAfter(chatRoutes, "station/src/api/routes/chats.ts", String.raw`\/entries$/`),
  letters: regexAfter(chatRoutes, "station/src/api/routes/chats.ts", String.raw`\/letters$/`),
  oldestCore: numberOf(read("station/src/api/oldest.ts"), "station/src/api/oldest.ts", "OLDEST_CORE"),
  countedFrom: numberOf(read("station/src/api/oldest.ts"), "station/src/api/oldest.ts", "COUNTED_FROM"),
  buildOf: regexAfter(read("station/src/api/oldest.ts"), "station/src/api/oldest.ts", "const m = /^"),
  runtimesHeader: stringOf(runtimeCompatTs, "station/src/api/runtime-compat.ts", "RUNTIMES_HEADER"),
  profileServicesHeader: stringOf(runtimeCompatTs, "station/src/api/runtime-compat.ts", "PROFILE_SERVICES_HEADER"),
  legacyRuntimes: listOf(runtimeCompatTs, "station/src/api/runtime-compat.ts", "LEGACY"),
  runtimeKinds: listOf(agentRuntimeTs, "station/src/agents/runtime.ts", "RUNTIME_KINDS"),
  langHeader: stringOf(stationRequestsTs, "client/core-ts/src/station/requests.ts", "LANG_HEADER"),
  readsHeader: stringOf(stationRequestsTs, "client/core-ts/src/station/requests.ts", "READS"),
};
const hubRoutes = read("station/src/api/routes/hub.ts");
const sessionRoutes = read("station/src/api/routes/sessions.ts");
const openSession = regexAfter(sessionRoutes, "station/src/api/routes/sessions.ts", "([^/]+))?(?:");
const movedRoute = regexAfter(hubRoutes, "station/src/api/routes/hub.ts", "pattern: /^\\/moved");
const markRoutes = read("station/src/mesh/serve.ts");
const paceRoutes = read("station/src/api/routes/accounts.ts");
const presetRoutes = read("station/src/api/routes/presets.ts");
const OLDEST_STATION = numberOf(read("client/core-ts/src/station/oldest.ts"), "client/core-ts/src/station/oldest.ts", "OLDEST_STATION");

// What each route of the real cloud reads, as its source reads it: a route whose source no longer says so fails here
// rather than passing against a contract of the past.
const SAID = [
  ["station/src/api/routes/chats.ts", chatRoutes, [
    'read(r, "entries", { viewer: r.viewer, thread: Number(id), params: r.query })',
    'read(r, "letters", { viewer: r.viewer, thread: Number(id), params: r.query })',
  ]],
  ["pion/station-host/host_sessions/src/scheduling_door.pion", read("pion/station-host/host_sessions/src/scheduling_door.pion"), [
    '("GET","/scheduling/policy") => self.sched_policy_route(w,owner,ask,a)',
    '("POST","/scheduling/explain") | ("POST","/scheduling/simulate") =>',
    '[("ok",base_codec::json_bool(ok)),("lines",base_codec::json_arr(lines)),("decision",prop(out,"decision")),("trace",prop(out,"trace"))]',
  ]],
  ["cloud/src/api.ts", apiTs, ['path === "/v1/telemetry/traces" && method === "POST"', "receiveTraces(request, env, claims?.sub ?? null, ctx)"]],
  ["cloud/src/tracing.ts", read("cloud/src/tracing.ts"), ['request.headers.get("content-type")?.split(";")[0] !== "application/json"', "if (!Array.isArray(value.resourceSpans))"]],

  ["station/src/api/routes/hub.ts", hubRoutes, ['param(r, "after")', 'param(r, "limit") ?? 200', '({ session: h.session, station: h.station, thread: h.thread, there: h.there, at: h.at })', "complete: moved.length < limit"]],
  ["station/src/api/routes/sessions.ts", sessionRoutes, ['if (action === "peek") return peek(', 'if (action === "open") return openFile(', '"stillfail-path"']],
  ["station/src/api/routes/sessions.ts", sessionRoutes, [
    String.raw`method: "POST", pattern: /^\/changed\/threads$/, handle: (r) => changed(read, r, "threads", threadsOf(r), "id")`,
    // (`?archived=0`: the live chats' threads alone, what the core lists first)
    '...(param(r, "archived") === "0" ? { archived: false } : {}),',
  ]],
  ["station/src/api/routes/accounts.ts", paceRoutes, ['v: param(r, "v"),', 'sinceRev: param(r, "sinceRev"),', 'compact: param(r, "compact"),']],
  ["station/src/api/routes/presets.ts", presetRoutes, [
    String.raw`pattern: /^\/presets\/others$/`,
    "records: await presets.others(wsOf(r), askerOf(r))",
    String.raw`pattern: /^\/presets\/kept$/`,
    "records: await presets.kept(wsOf(r), askerOf(r))",
    "export const CARRIED_MOST = 100;",
    "const BODY_MOST = 1_000_000;",
    "records: carried.records, refused: carried.refused",
  ]],
  ["station/src/api/runtime-compat.ts", runtimeCompatTs, [
    'export const RUNTIMES_HEADER = "stillfail-runtimes";',
    'export const PROFILE_SERVICES_HEADER = "stillfail-profile-services";',
    'return new Set(value === undefined ? LEGACY : value.split(",").map(s => s.trim()).filter(s => /^[a-z][a-z0-9-]{0,39}$/.test(s)));',
    'return value?.trim() === "1";',
    'if (view === OMIT && event === "session") {',
    'if (omitSession && evIdx >= 0) out[evIdx] = "event: session-removed";',
    'if (RUNTIME_KINDS.every(k => supported.has(k)) && supportsServices) return answer;',
  ]],
  ["station/src/api/routes/events.ts", eventRoutesTs, [
    'const running = param(r, "running") === "1";',
    'const overviewPatch = param(r, "overviewPatch") === "1";',
    'const profilePatch = overviewPatch && param(r, "profilePatch") === "1";',
    'langOf(param(r, "lang") ?? r.lang)',
  ]],
  ["client/core-ts/src/station/requests.ts", stationRequestsTs, [
    'export const LANG_HEADER = "stillfail-lang";',
    'h.push(["stillfail-runtimes", RUNTIMES.join(",")]);',
    'h.push(["stillfail-profile-services", "1"]);',
  ]],
  ["client/core-ts/src/station/link.ts", stationLinkTs, [
    'const query: string[] = ["running=1", "views=1", "rows=1", "shared=1", "overviewPatch=1", "profilePatch=1"];',
  ]],
  ["station/src/mesh/serve.ts", markRoutes, ['route === "/station-marks" || route === "/station-mark"', 'method === "GET" ? [200, { marks:', 'if (method !== "PUT")', 'marks.change({ name: said.name, emoji: said.emoji, icon: said.icon }']],

  // (a workspace's plugins, an agent's asks and an installed plugin's module, as the Pion station's member door and
  // syncing thread answer them: client/core-ts/src/views/plugins.ts and plugin-module.ts, pion/client-core
  // cc_plugins.pion, cc_plugin_asks.pion and cc_plugin_module.pion)
  ["client/core-ts/src/views/plugin-module.ts", read("client/core-ts/src/views/plugin-module.ts"), ['moduleOf(env, at, `sha256=${c.sha256}`, size, c.sha256, stands)']],
  ["pion/client-core/packages/sync/src/cc_plugin_module.pion", read("pion/client-core/packages/sync/src/cc_plugin_module.pion"), ['self.plugin_module_k(st, f, "sha256=" + a.sha256, size.to_int(), a.sha256,']],
  ["pion/station-host/host_sessions/src/plugins_door.pion", read("pion/station-host/host_sessions/src/plugins_door.pion"), [
    'route == ("GET", "/plugins")',
    'route == ("GET", "/plugins/asks")',
    'route == ("GET", "/plugins/module")',
    'route == ("POST", "/plugins/install")',
    'route == ("POST", "/plugins/clear-quarantine")',
    'let manifest = ask.method == "GET" && of_ask && bits[4] == "manifest"',
    'let reject = ask.method == "POST" && of_ask && bits[4] == "reject"',
    '(Some(id), None) if host_plugins::is_ask_id(id) => PaAsk(host_plugins::Local::Module(true, id, offset, bare))',
    '(None, Some(sha)) if plugin_proto::is_sha256_hex(sha) => PaAsk(host_plugins::Local::Module(false, sha, offset, bare))',
    '(Str(id), Null) if host_plugins::is_ask_id(id) => PaAsk(host_plugins::Local::InstallAsk(text, id, expected, bare))',
  ]],
  ["pion/station-host/host_plugins/src/install.pion", read("pion/station-host/host_plugins/src/install.pion"), [
    '("stillfail-total", total.to_string())',
    '("askClosed", base_codec::json_bool(done.closed))',
  ]],
  ["pion/station-host/host_plugins/src/asks.pion", read("pion/station-host/host_plugins/src/asks.pion"), [
    'refusal(410, "plugin_ask_gone"',
    'refusal(409, "plugin_ask_hash"',
    '("manifestSha256", base_codec::json_str(a.manifest_sha256)),',
    '("wasmSha256", base_codec::json_str(a.wasm_sha256)),',
    '("expectedEpoch", base_codec::json_int64(epoch)),',
  ]],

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
  const host = [`-I${path.join(repoRoot, "pion/client-core/packages/core_abi/native")}`, `-I${path.join(repoRoot, "pion/app/native")}`];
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
  cc("pion/client-core/packages/core_runtime/native/core_runtime_bridge.c", [...strict, "-DPION_CORE_E2E_HOOKS", ...host]);
  const hooksC = path.join(buildDir, "live_contract_hooks.c");
  fs.writeFileSync(hooksC, [
    "#include <pthread.h>",
    "#include <stddef.h>",
    "#include <stdint.h>",
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    "int32_t pion_core_e2e_device_mode(void) { return 0; }",
    "int32_t pion_core_e2e_handover_auto(void) { return 0; }",
    "int32_t pion_core_e2e_handover_by_tests(void) { return 0; }",
    "int32_t pion_core_e2e_trace_requests(void) { return 0; }",
    "int32_t pion_core_e2e_use_mesh(void) { const char *v = getenv(\"STILLFAIL_E2E_USE_MESH\"); return (v && v[0] == '1') ? 1 : 0; }",
    // (the Hub's timers a case shortens: STILLFAIL_E2E_HUB_{REQ,PING,GRACE}_MS, 0 or unset keeps the core's own)
    "int32_t pion_core_e2e_hub_timeout_ms(int32_t which) {",
    "  static const char *const names[] = {\"STILLFAIL_E2E_HUB_REQ_MS\", \"STILLFAIL_E2E_HUB_PING_MS\", \"STILLFAIL_E2E_HUB_GRACE_MS\"};",
    "  if (which < 0 || which > 2) return 0;",
    "  const char *v = getenv(names[which]);",
    "  return v ? atoi(v) : 0;",
    "}",
    "void pion_core_e2e_emit_trace_line(const char *line, int64_t len) { (void)line; (void)len; }",
    // (every `ws.open` the core asks the real shell for, its JSON as the shell is handed it, kept where
    // LIVE_CONTRACT_SHELL_OPS names: `shell_pion.c` is built calling this in the shell's place)
    "extern void sf_shell_call(const void *shell, uint64_t id, const char *op, const uint8_t *json, size_t json_len, const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes);",
    "static pthread_mutex_t lc_ops_lock = PTHREAD_MUTEX_INITIALIZER;",
    "void lc_sf_shell_call(const void *shell, uint64_t id, const char *op, const uint8_t *json, size_t json_len, const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes) {",
    "  const char *at = getenv(\"LIVE_CONTRACT_SHELL_OPS\");",
    "  if (at && at[0] && op && strcmp(op, \"ws.open\") == 0) {",
    "    pthread_mutex_lock(&lc_ops_lock);",
    "    FILE *f = fopen(at, \"a\");",
    "    if (f) { fprintf(f, \"%s\\t%.*s\\n\", op, (int)json_len, (const char *)json); fclose(f); }",
    "    pthread_mutex_unlock(&lc_ops_lock);",
    "  }",
    "  sf_shell_call(shell, id, op, json, json_len, bytes, bytes_len, has_bytes);",
    "}",
    "",
  ].join("\n"));
  cc(hooksC, strict);
  cc("pion/client-core/packages/core_abi/native/core_pion.c", [...strict, ...host, `-I${pionRtDir}`]);
  cc("pion/base/packages/shell/native/shell_pion.c", [...strict, "-Dsf_shell_call=lc_sf_shell_call"]);
  let secureLibs = [];
  if (process.platform === "darwin") {
    cc("pion/client-core/packages/core_runtime/native/core_secure_apple.m", [...strict, "-fobjc-arc", ...host]);
    secureLibs = ["-framework", "Foundation", "-framework", "Security", "-framework", "LocalAuthentication", "-Wl,-U,_mb_perf_on", "-Wl,-U,_mb_perf_note"];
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
  constructor(dataDir, origin, extraEnv = {}) {
    const libDirs = [path.join(repoRoot, "client/target/debug"), shellLibDir].join(":");
    const env = { ...process.env, DYLD_LIBRARY_PATH: libDirs, LD_LIBRARY_PATH: libDirs, MBUI_KEYS_IN_FILES: "1", ...extraEnv };
    if (process.platform === "linux") {
      // Keep the test driver off the host's session bus. D-Bus accepts each UTF-8 byte as %HH.
      const socket = Buffer.from(path.join(buildDir, "no-session-bus")).toString("hex").replace(/../g, "%$&");
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${socket}`;
    }
    this.proc = spawn(driverBin, [dataDir, origin], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    this.buf = "";
    this.messages = [];
    this.waiters = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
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
  /// Ended cleanly so pending deferred SQLite transactions flush before exit.
  async close() {
    this.proc.stdin.end();
    await this.exited;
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
    this.meWorkspaces = new Map(); // sub -> the workspaces its `/v1/me` lists (`{ id, name }`), else the one `WS`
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
    this.stationProfiles = [];
    this.chatResponses = new Map();
    this.sse = new Set(); // { res, send }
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
  /// Station JSON answer projected through the real `station/src/api/runtime-compat.ts` (`runtimeCompatible`).
  #stationJson(req, res, p, raw, status, body, headers = {}) {
    const reqHeaders = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v ?? "")]),
    );
    const adapted = runtimeCompatible(
      { method: req.method, path: p, headers: reqHeaders, query: [], body: Buffer.from(raw, "utf8"), lang: "en" },
      { status, headers: { "content-type": "application/json", ...headers }, body: Buffer.from(JSON.stringify(body)) },
    );
    res.writeHead(adapted.status, adapted.headers);
    res.end(adapted.body);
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
    if (method === "POST" && p === "/v1/telemetry/traces") {
      if (Buffer.byteLength(raw, "utf8") > 524_288) {
        return this.#refuse(res, "/v1/telemetry/traces exceeds 512 KiB", 413, "too_large");
      }
      let body;
      try {
        body = this.#readJson(req, raw);
      } catch (error) {
        return this.#refuse(res, `/v1/telemetry/traces body refused: ${error.message}`, 400, "invalid_request");
      }
      if (!Array.isArray(body?.resourceSpans)) {
        return this.#refuse(res, "/v1/telemetry/traces: no OTLP resources", 400, "invalid_request");
      }
      return this.#json(res, 200, { accepted: true });
    }
    // the account deleted (`api.ts` `DELETE /v1/me`): every session of it ended (`erase`)
    if (method === "DELETE" && p === "/v1/me") {
      for (const [, a] of [...this.sessions]) if (a.sub === account.sub) this.revoke(a.sid);
      this.deleted.push(account.sub);
      return this.#json(res, 200, { deleted: true });
    }
    if (method === "GET" && p === "/v1/me") {
      if (this.meError) return this.#json(res, this.meError.status, { error: this.meError.code });
      const listed = this.meWorkspaces.get(account.sub) ?? [{ id: WS, name: "Contract Workspace" }];
      return this.#json(res, 200, {
        user: { sub: account.sub, email: account.email, name: account.name },
        workspaces: listed.map((w) => ({ id: w.id, name: w.name, role: "owner", created_at: 1700000000, stations: 1, members: 1 })),
        relay_urls: [],
        invitations: [],
      });
    }
    // `account.ts`' `/v1/auth/sessions`: the account's sign-ins, this one `current`
    if (method === "GET" && p === "/v1/auth/sessions") {
      return this.#json(res, 200, { sessions: [{ id: "01J0000000000000000000SESS", name: "Live", created_at: 1700000000, expires_at: 1900000000, refresh_expires_at: 1900000000, current: true }] });
    }
    // (one of the workspaces the account's `/v1/me` lists; none other: `api.ts`' membership check)
    const listedWs = (this.meWorkspaces.get(account.sub) ?? [{ id: WS, name: "Contract Workspace" }]).find((w) => p === `/v1/workspaces/${w.id}`);
    if (method === "GET" && listedWs) {
      return this.#json(res, 200, {
        id: listedWs.id, name: listedWs.name, rev: 1, role: "owner",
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
      // Pipe `/events` frames through the real `station/src/api/runtime-compat.ts` (`runtimeCompatible`).
      let emitRaw = (text) => res.write(text);
      const inner = {
        [Symbol.asyncIterator]() { return inner; },
        next: async () => ({ done: true, value: undefined }),
        return: async () => ({ done: true, value: undefined }),
        relay(send) { emitRaw = send; },
      };
      const reqHeaders = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v ?? "")]),
      );
      const adapted = runtimeCompatible(
        { method: "GET", path: "/events", headers: reqHeaders, query: [], body: Buffer.alloc(0), lang: "en" },
        { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers }, body: inner },
      );
      adapted.body.relay((text) => res.write(text), () => {});
      res.writeHead(200, adapted.headers);
      res.write(": connected\n\n");
      const entry = { res, send: (text) => emitRaw(text) };
      this.sse.add(entry);
      res.on("close", () => this.sse.delete(entry));
      return;
    }
    if (method === "GET" && movedRoute.test(p)) {
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit"));
      if (after === null || !Number.isInteger(limit) || limit < 1 || limit > 500) {
        return this.#refuse(res, `GET ${p}: invalid page ${url.search}`, 400, "bad_request");
      }
      return this.#json(res, 200, { moved: [], complete: true }, headers);
    }
    if (method === "GET" && p === "/station-marks") return this.#json(res, 200, { marks: {} }, headers);
    if (method === "POST" && p === "/copies/compact") {
      if (raw !== "{}") return this.#refuse(res, `POST ${p}: expected an empty JSON object`, 400, "bad_request");
      return this.#json(res, 202, { accepted: true }, headers);
    }
    // the workspace's scheduling policy and what it would decide (pion/station-host scheduling_door.pion), read-only
    if (method === "GET" && p === "/scheduling/policy") {
      return this.#json(res, 200, { ok: true, epoch: 2, policyHash: "a".repeat(64), policy: { version: 1, mode: "shadow", pools: [], rules: [] }, shadowStats: { evaluated: 0, diverged: 0, lastDivergences: [] } }, headers);
    }
    if (method === "POST" && p === "/scheduling/explain") {
      // (asked as a read: never a sleeping station woken for it, never kept as a write)
      if (req.headers[STATION.readsHeader] !== "1" || req.headers["stillfail-wake"] !== undefined) {
        return this.#refuse(res, `POST ${p}: not said as a read`, 400, "bad_request");
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return this.#refuse(res, `POST ${p}: no JSON body`, 400, "bad_request");
      }
      if (typeof body?.request !== "object" || body.request === null || Array.isArray(body.request)) return this.#refuse(res, `POST ${p}: ${raw}`, 400, "bad_request");
      return this.#json(res, 200, { ok: true, lines: ["rule (none) (mode shadow)", "→ reject because no_candidate"], decision: { action: "reject", selected: null, candidates: [], why: "no_candidate" }, trace: { matchedRuleId: null, mode: "shadow", evaluatedTiers: [], filteredOut: [], filteredOutTruncated: false, scored: [], fairShare: null } }, headers);
    }
    if (method === "GET" && p === "/sessions/s-1/files" && this.sessionFiles) {
      const name = url.searchParams.get("name") ?? "";
      const thumb = url.searchParams.get("thumb") ?? "";
      const hit = this.sessionFiles.get(`${name}:${thumb}`) ?? this.sessionFiles.get(name);
      if (!hit) return this.#refuse(res, `GET ${p}: missing session file ${name}`, 404, "not_found");
      res.writeHead(200, { ...headers, "content-type": hit.type, "content-length": String(hit.body.length) });
      res.end(hit.body);
      return;
    }
    if (method === "GET" && p === "/sessions/s-1/parts" && this.sessionFiles) {
      const name = url.searchParams.get("name") ?? "";
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const length = Number(url.searchParams.get("length") ?? 0);
      const hit = this.sessionFiles.get(name);
      if (!hit) return this.#refuse(res, `GET ${p}: missing session file part ${name}`, 404, "not_found");
      const slice = hit.body.subarray(offset, offset + length);
      res.writeHead(200, {
        ...headers,
        "content-type": hit.type,
        "content-length": String(slice.length),
        "stillfail-total": String(hit.body.length),
      });
      res.end(slice);
      return;
    }
    if (method === "GET" && this.fileFixture) {
      const match = openSession.exec(p);
      if (match?.[1] === "s-1" && match[2] === "peek") {
        const file = url.searchParams.get("path");
        if (file !== this.fileFixture.path) {
          return this.#refuse(res, `GET ${p}: wrong Windows path ${file}`, 400, "bad_request");
        }
        const json = JSON.stringify({ kind: "text", path: file, text: "report" });
        const encoding = this.fileFixture.encoding;
        if (!encoding) return this.#json(res, 200, JSON.parse(json), headers);
        const bytes = encoding === "gzip" ? gzipSync(json) : zstdCompressSync(json);
        res.writeHead(200, { ...headers, "content-type": "application/json", "content-encoding": encoding });
        res.end(this.fileFixture.cut ? bytes.subarray(0, -1) : bytes);
        return;
      }
    }
    if (this.revisions && method === "GET") {
      const { thread, page } = this.revisions;
      if (p === "/threads") return this.#json(res, 200, [thread], headers);
      if (p === "/threads/1") return this.#json(res, 200, thread, headers);
      if (p === "/sessions") return this.#json(res, 200, [], headers);
      for (const log of ["entries", "letters"]) {
        if (STATION[log].exec(p)?.[1] !== "1") continue;
        if (url.searchParams.has("revisedAfter")) {
          const through = log === "entries" ? thread.entryRevision : thread.letterRevision;
          if (!through || url.search !== "?revisedAfter=0&limit=8" || req.headers["idempotency-key"] || req.headers["stillfail-wake"]) {
            return this.#refuse(res, "invalid revision read " + p + url.search, 400, "bad_request");
          }
          return this.#json(res, 200, { ...page(log, "new"), revisedThrough: through }, headers);
        }
        if (url.search === "?after=1&limit=50") return this.#json(res, 200, { last: 1, [log]: [] }, headers);
        if (url.search === "?limit=50" || url.search === "?from=1&to=1") return this.#json(res, 200, page(log, "old"), headers);
        return this.#refuse(res, "invalid history read " + p + url.search, 400, "bad_request");
      }
    }
    if (this.history && method === "GET" && p === "/threads") return this.#json(res, 200, this.history.threads, headers);
    if (this.history && method === "POST" && p === "/changed/threads") {
      const read = async (_request, _op, { held, id }) => {
        const order = this.history.threads.map(row => row[id]);
        const rows = this.history.threads.filter(row => held[row[id]] !== rowDigest(row));
        return stationJson(200, JSON.stringify({ order, rows }));
      };
      const request = { method, path: p, headers: req.headers, body: Buffer.from(raw), query: [], lang: "en" };
      changed(read, request, "threads", {}, "id").then(answer => {
        res.writeHead(answer.status, { ...headers, ...answer.headers });
        res.end(answer.body);
      }, err => res.destroy(err));
      return;
    }
    if (this.history && method === "GET" && p === "/sessions") return this.#json(res, 200, [], headers);
    if (this.history && method === "POST" && p === "/batch") {
      const { gets } = JSON.parse(raw);
      const reply = this.history.answer(gets, req.headers);
      res.writeHead(reply.status ?? 200, { ...headers, ...reply.headers });
      if (reply.stream) reply.stream(res);
      else res.end(reply.body);
      return;
    }
    if (method === "GET" && p === "/overview") {
      const overview = { id: STATION_ID, name: "Contract Station", online: true };
      if (this.stationProfiles.length > 0) overview.profiles = this.stationProfiles;
      return this.#stationJson(req, res, p, raw, 200, overview, headers);
    }
    if (method === "GET" && p === "/chats") {
      if (url.searchParams.get("archived") === "1" && this.archive) {
        this.archive(url.searchParams.get("page") ?? "").then(
          page => this.#stationJson(req, res, p, raw, 200, page, headers),
          err => res.destroy(err),
        );
        return;
      }
      const kind = url.searchParams.get("shared") === "1" ? "shared"
        : url.searchParams.get("marks") === "1" && url.searchParams.get("own") === "1" ? "marks" : null;
      if (kind) {
        const answer = () => new Promise((resolve) => {
          res.once("finish", resolve);
          this.#stationJson(req, res, p, raw, 200, kind === "shared" ? this.stationChats : this.stationMarks, headers);
        });
        if (this.chatResponses.has(kind)) this.chatResponses.set(kind, answer);
        else answer();
        return;
      }
    }
    if (method === "GET" && p === "/lock") return this.#json(res, 200, { serves: ["told"], head: null, entries: [] }, headers);
    if (method === "GET" && p === "/threads/1" && this.threadPage) {
      return this.#json(res, 200, { id: 1, last: this.threadPage.last }, headers);
    }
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
    const frame = `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const { send } of this.sse) send(frame);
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

/// A freshly booted core starts its own /v1/me reconcile asynchronously; if that
/// races with an explicit cloud.sync and marks it stale, settle and retry once
/// the startup reconcile has landed.
async function syncFresh(core, server, params) {
  for (let i = 0; i < 4; i++) {
    const res = await core.call(settleIds++, "cloud.sync", params);
    if (!res.ok?.stale) return res;
    await settle(core, server);
  }
  return core.call(settleIds++, "cloud.sync", params);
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
  // The core advertises every runtime the real station runs (`station/src/agents/runtime.ts` `RUNTIME_KINDS`),
  // matching both Node and Pion stations (`runtime_compat.pion` `KNOWN_RUNTIME_KINDS`), never falling back to `LEGACY`.
  const pionRuntimes = listOf(read("pion/client-core/packages/present/src/choose_words.pion"), "choose_words.pion", "CHOOSE_RUNTIMES");
  assert.deepEqual(pionRuntimes, STATION.runtimeKinds, "pion/client-core CHOOSE_RUNTIMES matches station/src/agents/runtime.ts RUNTIME_KINDS");
  const stationPionRuntimes = listOf(
    read("pion/station-host/host_sessions/src/runtime_compat.pion").replace(/,\s*\]/g, "]"),
    "runtime_compat.pion",
    "KNOWN_RUNTIME_KINDS",
  );
  assert.deepEqual(stationPionRuntimes, STATION.runtimeKinds, "pion/station-host KNOWN_RUNTIME_KINDS matches station/src/agents/runtime.ts RUNTIME_KINDS");
  for (const modern of ["hermes", "agy", "pi", "copilot", "kiro", "fx"]) {
    assert.ok(STATION.runtimeKinds.includes(modern) && !STATION.legacyRuntimes.includes(modern), `${modern} requires stillfail-runtimes`);
  }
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
    state.step = "client trace batch";
    await core.call(61, "client.reports", { on: true });
    await core.call(62, "client.wake", { away: 1 });
    const telemetry = await cloud.heard((e) => e.path === "/v1/telemetry/traces"
      && JSON.parse(e.raw).resourceSpans.some((r) => r.scopeSpans.some((s) => s.spans.some((span) => span.name === "client.wake"))));
    assert.equal(telemetry.headers["content-type"], "application/json");
    assert.equal(telemetry.headers.traceparent, undefined);
    assert.equal(cloud.sessions.get(bearerOf(telemetry))?.kind, "access");
    await core.call(63, "client.reports", { on: false });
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

/// A device storage record (`storage.set`'s file under the data directory, `client/shell/src/fs_ops.rs` `storage_path`).
function keepStorage(dataDir, key, value) {
  const name = [...Buffer.from(key)].map((b) => /[A-Za-z0-9_-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0")).join("");
  fs.writeFileSync(path.join(dataDir, name), JSON.stringify(value));
}

/// A second account signed in here after `signedIn`'s, its tokens the server's.
function signedInToo(dataDir, server, account) {
  const access = jwtLike("access");
  const refresh = jwtLike("refresh");
  server.sessions.set(access, { ...account, kind: "access" });
  server.sessions.set(refresh, { ...account, kind: "refresh" });
  server.issued.set(access, { ...account, kind: "access" });
  server.issued.set(refresh, { ...account, kind: "refresh" });
  server.current.set(account.sid, refresh);
  const file = path.join(dataDir, "accounts");
  const accounts = JSON.parse(fs.readFileSync(file, "utf8"));
  accounts.push({ sub: account.sub, email: account.email, name: account.name, picture: "", access, refresh, access_expires: 1900000000, session: "01ARZ3NDEKTSV4RRFFQ69G5FB" + account.sid.toUpperCase() });
  fs.writeFileSync(file, JSON.stringify(accounts));
  return access;
}

test("live contract: a two-account startup reports only the mounted account's completed local reads", { timeout: 60_000 }, async (t) => {
  const cloud = await new Loopback().listen();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-startup-trace-"));
  signedIn(dataDir, cloud);
  const file = path.join(dataDir, "accounts");
  const accounts = JSON.parse(fs.readFileSync(file, "utf8"));
  accounts.push({ ...accounts[0], sub: "u-standby", email: "standby@example.com", name: "Standby" });
  fs.writeFileSync(file, JSON.stringify(accounts));
  // (the workspace in view kept as the mounted account's: the other one opens after its first chats, `core.ts`)
  keepStorage(dataDir, "device/prefs", { device: { workspace: WS } });
  keepStorage(dataDir, "device/choice", { workspaceOwners: { [WS]: "u-live" } });
  const core = new Core(dataDir, cloud.origin);
  const state = { step: "startup telemetry" };
  onAbort(t, core, cloud, state);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    const accountDbs = fs.readdirSync(path.join(dataDir, "databases"))
      .filter((name) => name.startsWith("account-") && name.endsWith(".db"));
    assert.deepEqual(accountDbs, ["account-u-live.db"], "the cold-start handshake only opens the mounted account");
    const reports = await core.call(1, "client.reports", { on: true });
    assert.ok(reports.ok !== undefined, JSON.stringify(reports));
    const startupSpans = (e) => JSON.parse(e.raw).resourceSpans.flatMap((r) =>
      r.scopeSpans.flatMap((s) => s.spans.filter((span) => span.name === "core.start")));
    const report = await cloud.heard((e) => e.path === "/v1/telemetry/traces" && startupSpans(e).length > 0);
    const spans = startupSpans(report);
    assert.equal(spans.length, 1);
    const span = spans[0];
    assert.equal(span.parentSpanId, undefined);
    const attrs = Object.fromEntries(span.attributes.map(({ key, value }) => [key, Object.values(value)[0]]));
    assert.equal(attrs["stillfail.own_lock_read"], true);
    assert.equal(Number(attrs["stillfail.accounts"]), 2);
    for (const key of ["ms.accounts", "ms.db", "ms.install", "ms.attend", "ms.rest", "own_lock_ms", "signer_ms", "box_ms", "start_ms"]) {
      assert.ok(Number(attrs[`stillfail.${key}`]) >= 0, key);
    }
    assert.ok(!JSON.stringify(span).includes("lin@example.com"));
  } finally {
    state.ended = true;
    await core.stop();
    await cloud.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("live contract: device reporting opt-out wins over a populated account prefs doc", { timeout: 60_000 }, async (t) => {
  const cloud = await new Loopback().listen();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-trace-consent-"));
  signedIn(dataDir, cloud);
  let core = new Core(dataDir, cloud.origin);
  core.signal = t.signal;
  const state = { step: "cold-start reporting opt-out" };
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    const saved = await core.call(1, "prefs.set", { language: "en" });
    assert.ok(saved.ok !== undefined, JSON.stringify(saved));
    await core.stop();
    fs.writeFileSync(path.join(dataDir, "device%2Fprefs"), JSON.stringify({ device: { reports: "off" } }));
    core = new Core(dataDir, cloud.origin);
    onAbort(t, core, cloud, state);
    await core.waitFor((m) => m.id === 0 && m.auth);
    await core.call(2, "client.error", { source: "test", message: "before opt-in" });
    await core.call(3, "client.reports", { on: true });
    await core.call(4, "client.wake", { away: 1 });
    const spans = (e) => JSON.parse(e.raw).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
    const report = await cloud.heard((e) => e.path === "/v1/telemetry/traces" && spans(e).some((s) => s.name === "client.wake"));
    const names = spans(report).map((s) => s.name);
    assert.ok(!names.includes("core.start") && !names.includes("client.error"), "cold startup and errors before opt-in stayed out of telemetry");
  } finally {
    state.ended = true;
    await core.stop();
    await cloud.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("live contract: telemetry splits UTF-8 request bodies before the Cloud limit", { timeout: 60_000 }, async (t) => {
  const cloud = await new Loopback().listen();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-trace-batches-"));
  signedIn(dataDir, cloud);
  const core = new Core(dataDir, cloud.origin);
  const state = { step: "bounded telemetry export" };
  onAbort(t, core, cloud, state);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    const reports = await core.call(1, "client.reports", { on: true });
    assert.ok(reports.ok !== undefined, JSON.stringify(reports));
    const count = 240;
    const payload = "观测".repeat(250);
    await Promise.all(Array.from({ length: count }, (_, i) => core.call(10 + i, "client.error", {
      source: "batch-test", message: `${i}:${payload}`,
    })));
    const traceBatches = () => cloud.seen.filter((e) => e.path === "/v1/telemetry/traces");
    const spans = (e) => JSON.parse(e.raw).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
    const errors = () => traceBatches().flatMap(spans).filter((s) => s.name === "client.error");
    await cloud.heard((e) => e.path === "/v1/telemetry/traces" && errors().length >= count);
    assert.ok(traceBatches().length > 1);
    assert.ok(traceBatches().every((e) => Buffer.byteLength(e.raw, "utf8") <= 524_288 && spans(e).length <= 1000));
    assert.deepEqual(errors().map((s) => Number(s.attributes.find((a) => a.key === "exception.message")
      .value.stringValue.split(":")[0])), Array.from({ length: count }, (_, i) => i));
    assert.equal(new Set(errors().map((s) => s.spanId)).size, count);
  } finally {
    state.ended = true;
    await core.stop();
    await cloud.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("live contract: attachment revisions update an open chat and its letters", { timeout: 60_000 }, async (t) => {
  const station = await new Loopback().listen();
  station.cloudDown = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-revisions-"));
  signedIn(dir, station);
  const thread = { id: 1, last: 1, read: 1, unread: 0, letters: 1, lettersLast: 1, sessions: [{ thread: 1, session: "s-1", connect: "ember", joinedAt: 1 }] };
  const entry = { thread: 1, n: 1, kind: "message", ts: "1.0", authorKind: "agent", author: "s-1", text: "[report](a.html)", at: 1 };
  const letter = { ...entry, ts: "l1", letter: { way: "out", title: "Notes", link: null }, text: "Notes\n\nSee attached" };
  const page = (log, version) => {
    const file = log === "entries" ? { name: "a.html", inlinePreview: version } : { name: "note.txt" };
    const attachments = [{ ...file, path: "/" + version + "/" + file.name, size: 3 }];
    return { last: 1, [log]: [{ ...(log === "entries" ? entry : letter), attachments }] };
  };
  station.revisions = { thread, page };
  let core = new Core(dir, "");
  const requests = () => station.seen.filter((e) => e.path.startsWith("/threads")).map((e) => e.path + e.url.search);
  const state = { step: "connect", dump: () => JSON.stringify(requests()) };
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    core.proc.stdin.end();
    await core.exited;
    const db = new DatabaseSync(path.join(dir, "databases", "account-u-live.db"));
    try {
      db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
    } finally { db.close(); }
    core = new Core(dir, station.origin);
    onAbort(t, core, station, state);
    await core.waitFor((m) => m.id === 0 && m.auth);
    assert.ok(!(await core.call(1, "client.device", { app: "desktop", build: BUILD })).error);
    const { ok } = await core.call(2, "station.connect", { station: STATION_ID });
    assert.equal(ok?.connecting, true);
    assert.equal(ok.station, `${WS}/${STATION_ID}`);
    await station.heard((e) => e.path === "/events");
    await station.heard((e) => e.path === "/threads");
    for (const [id, topic] of [[10, "chat"], [11, "chatLetters"]]) {
      core.send({ id, subscribe: { topic, station: ok.station, thread: 1 } });
    }
    const shown = async (version) => {
      for (const [id, name] of [[10, "a.html"], [11, "note.txt"]]) {
        state.step = version + " " + name;
        const path = "/" + version + "/" + name;
        const message = () => {
          const v = viewOf(core, id);
          return id === 10 ? v?.messages?.[0] : v?.chats?.[0]?.letters?.[0];
        };
        const frame = await core.waitFor((m) => m.id === id && (m.error || message()?.attachments?.[0]?.path === path), state.step);
        assert.ok(!frame.error, JSON.stringify(frame));
        assert.equal(message().seq, 1);
        assert.ok(!message().said);
        if (id === 11) assert.equal(message().attachments[0].pv, undefined);
        if (id === 10 && version === "new") {
          const pv = createHash("sha256").update(version).digest().subarray(0, 8).toString("base64").replace(/=$/, "");
          assert.equal(message().attachments[0].pv, pv);
        }
      }
    };
    await shown("old");
    assert.ok(!requests().some((p) => p.includes("revisedAfter")));
    Object.assign(thread, { entryRevision: 11, letterRevision: 19 });
    station.pushSse("chat-changed", { thread: 1 }, "abc.1");
    await shown("new");
    assert.deepEqual(requests().filter((p) => p.includes("revisedAfter")).sort(), [
      "/threads/1/entries?revisedAfter=0&limit=8", "/threads/1/letters?revisedAfter=0&limit=8",
    ]);
    assert.ok(!station.seen.some((e) => /\/(files|parts|peek|open)$/.test(e.path)));
    assert.deepEqual(station.broken, []);
  } finally {
    console.log("revision requests", requests());
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
    const compact = await core.call(11, "copies.compact", { station: STATION_ID });
    assert.deepEqual(compact.ok, { accepted: true }, JSON.stringify(compact));
    await station.heard((e) => e.method === "POST" && e.path === "/copies/compact");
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
    await station.heard((e) => e.path === "/moved");
    await station.heard((e) => e.path === "/station-marks");
    const file = String.raw`C:\work\报告.md`;
    station.fileFixture = { path: file };
    const params = { station: STATION_ID, key: "s-1", path: file };
    const preview = await core.call(18, "file.peek", params);
    assert.equal(preview.ok?.kind, "text", JSON.stringify(preview));
    for (const [i, encoding] of ["gzip", "zstd"].entries()) {
      station.fileFixture = { path: file, encoding, cut: true };
      const cut = await core.call(20 + 2 * i, "file.peek", params);
      assert.ok(cut.error, `a cut ${encoding} reply fails: ${JSON.stringify(cut)}`);
      station.fileFixture.cut = false;
      const whole = await core.call(21 + 2 * i, "file.peek", params);
      assert.equal(whole.ok?.kind, "text", JSON.stringify(whole));
    }
    const fileAsks = station.seen.filter((e) => e.path === "/sessions/s-1/peek");
    assert.equal(fileAsks.length, 5);
    for (const ask of fileAsks) assert.equal(ask.headers["accept-encoding"], "zstd", "regular reads opt into station compression");
    const stationAsks = station.seen.filter((e) => !e.path.startsWith("/v1/"));
    assert.ok(stationAsks.length >= 4);
    for (const e of stationAsks) {
      assert.equal(e.headers["stillfail-build"], BUILD, `${e.method} ${e.path} said the app's build`);
      assert.equal(e.headers[STATION.runtimesHeader], STATION.runtimeKinds.join(","), `${e.method} ${e.path} advertised every station runtime`);
      assert.equal(e.headers[STATION.profileServicesHeader], "1", `${e.method} ${e.path} advertised service profiles`);
      assert.ok(e.headers[STATION.langHeader], `${e.method} ${e.path} carried stillfail-lang`);
    }
    const eventsAsk = stationAsks.find((e) => e.path === "/events");
    assert.ok(eventsAsk, "the stream opened");
    for (const flag of ["running", "views", "rows", "shared", "overviewPatch"]) {
      assert.equal(eventsAsk.url.searchParams.get(flag), "1", `/events carried ${flag}=1`);
    }
    assert.ok(stationAsks.some((e) => e.method === "POST"), "the stream, reads and a write each said it");
    assert.deepEqual(station.broken, [], "every request is one still.fail cloud and the station take");
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("live contract: the workspace's scheduling policy read and what it would decide asked as a read, of its station by its address", { timeout: 60_000 }, async (t) => {
  const station = await new Loopback().listen();
  station.cloudDown = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-sched-"));
  signedIn(dir, station);
  // (a roster kept: the station up is the workspace's by its whole address, as the app names it)
  let core = new Core(dir, "");
  const state = { step: "keep the roster" };
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    core.proc.stdin.end();
    await core.exited;
    const db = new DatabaseSync(path.join(dir, "databases", "account-u-live.db"));
    try {
      db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
    } finally {
      db.close();
    }
    core = new Core(dir, station.origin);
    onAbort(t, core, station, state);
    await core.waitFor((m) => m.id === 0 && m.auth);
    await core.call(1, "client.device", { app: "desktop", build: BUILD });
    const { ok } = await core.call(2, "station.connect", { station: STATION_ID });
    assert.equal(ok?.station, `${WS}/${STATION_ID}`);
    state.step = "scheduling.policy";
    const policy = await core.call(3, "scheduling.policy", { stations: [ok.station] });
    assert.equal(policy.ok?.supported, true, JSON.stringify(policy));
    assert.equal(policy.ok?.station, ok.station);
    assert.equal(policy.ok?.epoch, 2, JSON.stringify(policy));
    assert.equal(policy.ok?.policy?.mode, "shadow", JSON.stringify(policy));
    state.step = "scheduling.explain";
    const explained = await core.call(4, "scheduling.explain", { stations: [ok.station], request: { kind: "chat_placement" } });
    assert.equal(explained.ok?.ok, true, JSON.stringify(explained));
    assert.equal(explained.ok?.decision?.why, "no_candidate", JSON.stringify(explained));
    assert.deepEqual(explained.ok?.lines, ["rule (none) (mode shadow)", "→ reject because no_candidate"]);
    const asks = station.seen.filter((e) => e.path.startsWith("/scheduling/"));
    assert.deepEqual(asks.map((e) => `${e.method} ${e.path}`), ["GET /scheduling/policy", "POST /scheduling/explain"]);
    // (what it would decide is asked as a read: a read-only member may ask it, and a sleeping station is never woken)
    assert.equal(asks[1].headers[STATION.readsHeader], "1");
    assert.equal(asks[1].headers["stillfail-wake"], undefined);
    assert.deepEqual(station.broken, [], "every request is one the station takes");
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("live contract: station.file & station.file.part (uncached thumb, real SQLite file_kept, whole file, streamed part) carry conn+authGen through core_runtime", { timeout: 60_000 }, async (t) => {
  const station = await new Loopback().listen();
  station.cloudDown = true;
  station.sessionFiles = new Map([
    ["photo.png:1", { type: "image/jpeg", body: Buffer.alloc(512, 0x42) }],
    ["big.png:", { type: "image/png", body: Buffer.alloc(1024, 0x5a) }],
    ["doc.pdf", { type: "application/pdf", body: Buffer.alloc(128, 0x37) }],
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-station-file-"));
  signedIn(dir, station);
  let core = new Core(dir, "");
  const state = { step: "seed workspace" };
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    core.proc.stdin.end();
    await core.exited;
    const db = new DatabaseSync(path.join(dir, "databases", "account-u-live.db"));
    try {
      db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
    } finally {
      db.close();
    }
    core = new Core(dir, station.origin);
    onAbort(t, core, station, state);
    const hsMsg = await core.waitFor((m) => m.id === 0 && m.auth);
    const authHandshake = hsMsg.auth;
    assert.ok(authHandshake && typeof authHandshake.conn === "number" && authHandshake.conn > 0, "core emitted auth handshake");
    const wsAuthGen = authHandshake.scopes?.[WS] ?? authHandshake.global;
    assert.ok(typeof wsAuthGen === "number" && wsAuthGen >= 1, `handshake has workspace authGen: ${JSON.stringify(authHandshake)}`);
    await core.call(1, "client.device", { app: "desktop", build: BUILD });
    const { ok } = await core.call(2, "station.connect", { station: STATION_ID });
    assert.equal(ok?.station, `${WS}/${STATION_ID}`);
    state.step = "station.file uncached thumb";
    const thumb1 = await core.call(30, "station.file", { station: ok.station, key: "s-1", name: "photo.png", thumb: true, progress: true });
    assert.equal(thumb1.ok?.type, "image/jpeg", JSON.stringify(thumb1));
    assert.equal(thumb1.conn, authHandshake.conn, `uncached thumb ok must carry conn: ${JSON.stringify(thumb1)}`);
    assert.equal(thumb1.authGen, wsAuthGen, `uncached thumb ok must carry authGen: ${JSON.stringify(thumb1)}`);
    const thumb1Progress = core.messages.filter((m) => m.id === 30 && "value" in m);
    assert.ok(thumb1Progress.length >= 1, "uncached thumb emitted progress frame(s)");
    for (const pf of thumb1Progress) {
      assert.equal(pf.conn, authHandshake.conn, `thumb progress must carry conn: ${JSON.stringify(pf)}`);
      assert.equal(pf.authGen, wsAuthGen, `thumb progress must carry authGen: ${JSON.stringify(pf)}`);
    }
    const thumbHttpCount = () => station.seen.filter((e) => e.path === "/sessions/s-1/files" && e.url?.searchParams.get("name") === "photo.png").length;
    assert.equal(thumbHttpCount(), 1, "uncached thumb made 1 station request");
    state.step = "station.file cached SQLite file_kept";
    const thumb2 = await core.call(31, "station.file", { station: ok.station, key: "s-1", name: "photo.png", thumb: true, progress: true });
    assert.equal(thumb2.ok?.held, true, `second thumb call must hit real SQLite file_kept: ${JSON.stringify(thumb2)}`);
    assert.equal(thumb2.ok?.type, "image/jpeg", JSON.stringify(thumb2));
    assert.equal(thumb2.conn, authHandshake.conn, `cached file_kept ok must carry conn: ${JSON.stringify(thumb2)}`);
    assert.equal(thumb2.authGen, wsAuthGen, `cached file_kept ok must carry authGen: ${JSON.stringify(thumb2)}`);
    assert.equal(thumbHttpCount(), 1, "cached file_kept thumb must NOT hit station a second time");
    state.step = "station.file non-thumb whole bulk";
    const wholeFile = await core.call(32, "station.file", { station: ok.station, key: "s-1", name: "big.png", progress: true });
    assert.equal(wholeFile.ok?.type, "image/png", JSON.stringify(wholeFile));
    assert.equal(wholeFile.conn, authHandshake.conn, `whole station.file ok must carry conn: ${JSON.stringify(wholeFile)}`);
    assert.equal(wholeFile.authGen, wsAuthGen, `whole station.file ok must carry authGen: ${JSON.stringify(wholeFile)}`);
    const wholeProgress = core.messages.filter((m) => m.id === 32 && "value" in m);
    assert.ok(wholeProgress.length >= 1, "whole station.file emitted progress frame(s)");
    for (const pf of wholeProgress) {
      assert.equal(pf.conn, authHandshake.conn, `whole progress must carry conn: ${JSON.stringify(pf)}`);
      assert.equal(pf.authGen, wsAuthGen, `whole progress must carry authGen: ${JSON.stringify(pf)}`);
    }
    const wholeHttp = station.seen.find((e) => e.path === "/sessions/s-1/files" && e.url?.searchParams.get("name") === "big.png");
    assert.ok(wholeHttp, "whole station.file requested station");
    // Streamed `station.file.part` (`stream: true`) through compiled `core_runtime`: chunk value(s) + final ok carry conn+authGen.
    state.step = "station.file.part streamed";
    const partRes = await core.call(33, "station.file.part", { station: ok.station, key: "s-1", name: "doc.pdf", offset: 0, length: 64, stream: true });
    assert.equal(partRes.ok?.type, "application/pdf", JSON.stringify(partRes));
    assert.equal(partRes.conn, authHandshake.conn, `station.file.part ok must carry conn: ${JSON.stringify(partRes)}`);
    assert.equal(partRes.authGen, wsAuthGen, `station.file.part ok must carry authGen: ${JSON.stringify(partRes)}`);
    const partChunks = core.messages.filter((m) => m.id === 33 && "value" in m);
    assert.ok(partChunks.length >= 1, "station.file.part emitted streamed chunk value(s)");
    for (const pc of partChunks) {
      assert.equal(pc.conn, authHandshake.conn, `station.file.part chunk must carry conn: ${JSON.stringify(pc)}`);
      assert.equal(pc.authGen, wsAuthGen, `station.file.part chunk must carry authGen: ${JSON.stringify(pc)}`);
    }
    assert.deepEqual(station.broken, [], "every request is one the station takes");
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("live contract: station runtime-compat headers keep agy/hermes chats and service profiles alive", { timeout: 60_000 }, async (t) => {
  const station = await new Loopback().listen();
  station.cloudDown = true;
  station.stationProfiles = [
    { id: "p-svc", name: "Colab GPU", runtime: "claude", access: { kind: "service", service: "colab" } },
    { id: "p-agy", name: "Antigravity", runtime: "agy", access: { kind: "subscription" } },
  ];
  station.stationChats.push(
    {
      id: "chat-agy", session: "s-agy", thread: 2, runtime: "agy", title: "", lastActiveAt: 1700000000020,
      named: { thread: { title: "AGY 排障" }, firstText: null, channelName: null },
      mineOf: [{ email: "lin@example.com" }],
      said: { n: 2, other: 1, authorKind: "person", author: "lin@example.com" }, ws: null,
    },
    {
      id: "chat-hermes", session: "s-hermes", thread: 3, runtime: "hermes", title: "", lastActiveAt: 1700000000030,
      named: { thread: { title: "Hermes 调研" }, firstText: null, channelName: null },
      mineOf: [{ email: "lin@example.com" }],
      said: { n: 2, other: 1, authorKind: "person", author: "lin@example.com" }, ws: null,
    },
  );
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-runtime-compat-"));
  signedIn(dataDir, station);
  const core = new Core(dataDir, station.origin);
  const state = { step: "runtime-compat" };
  onAbort(t, core, station, state);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    assert.ok(!(await core.call(1, "client.device", { app: "desktop", build: BUILD, locale: "zh" })).error);
    assert.equal((await core.call(2, "station.connect", { station: STATION_ID })).ok?.connecting, true);
    await Promise.all([
      station.heard((e) => e.method === "GET" && e.path === "/events"),
      station.heard((e) => e.method === "GET" && e.path === "/chats" && e.url?.search === "?shared=1"),
    ]);
    core.send({ id: 10, subscribe: { topic: "chats", scope: "" } });
    const titlesOf = (v) => (v?.days ?? []).flatMap((d) => (d.items ?? []).map((item) => item.title));
    await core.waitFor(
      (m) => m.id === 10 && titlesOf(m.value).includes("AGY 排障") && titlesOf(m.value).includes("Hermes 调研"),
      "initial agy and hermes chats loaded",
    );
    // Live `event: overview` + `event: session` updates for modern runtimes & `service` profiles must NOT be
    // filtered or rewritten to `event: session-removed` (which deletes the chats from SQLite). A trailing
    // `chat-shared` sentinel proves every preceding SSE frame was committed.
    station.pushSse("overview", { id: STATION_ID, name: "Contract Station", online: true, profiles: station.stationProfiles }, "rc.0");
    station.pushSse("session", { key: "s-agy", runtime: "agy", process: "running", thread: 2 }, "rc.1");
    station.pushSse("session", { key: "s-hermes", runtime: "hermes", process: "running", thread: 3 }, "rc.2");
    station.pushSse("chat-shared", {
      id: "chat-after-sessions", session: "s-after", thread: 4, title: "After sessions", lastActiveAt: 1700000000040,
    }, "rc.3");
    const afterFrame = await core.waitFor(
      (m) => m.id === 10 && titlesOf(m.value).includes("After sessions"),
      "sentinel chat arrived after live agy/hermes session events",
    );
    const liveTitles = titlesOf(afterFrame.value);
    assert.ok(liveTitles.includes("AGY 排障"), `agy chat deleted after live session event: ${JSON.stringify(liveTitles)}`);
    assert.ok(liveTitles.includes("Hermes 调研"), `hermes chat deleted after live session event: ${JSON.stringify(liveTitles)}`);
    // Changing UI language updates `stillfail-lang` on subsequent station requests.
    assert.ok(!(await core.call(3, "prefs.set", { language: "en" })).error);
    station.fileFixture = { path: "notes.md" };
    const peek = await core.call(4, "file.peek", { station: STATION_ID, key: "s-1", path: "notes.md" });
    assert.equal(peek.ok?.kind, "text", JSON.stringify(peek));
    const peekAsk = station.seen.find((e) => e.path === "/sessions/s-1/peek");
    assert.equal(peekAsk?.headers[STATION.langHeader], "en", "prefs.set updates outgoing stillfail-lang");
    await core.close();
    readAccountDb(dataDir, (db) => {
      const kept = db.prepare("SELECT id FROM chat WHERE archived = 0 ORDER BY id").all().map((r) => r.id);
      assert.ok(kept.includes("chat-agy") && kept.includes("chat-hermes"), `SQLite kept agy/hermes chats: ${JSON.stringify(kept)}`);
      const ov = db.prepare("SELECT json FROM station WHERE address = ? AND kind = 'overview'").get(STATION_ID);
      assert.ok(ov?.json && JSON.parse(ov.json).profiles?.some((p) => p.id === "p-svc"), `service profile survived overview: ${ov?.json}`);
      assert.ok(ov?.json && JSON.parse(ov.json).profiles?.some((p) => p.id === "p-agy"), `agy profile survived overview: ${ov?.json}`);
    });
    assert.deepEqual(station.broken, []);
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

const WS_COMPANY = "01BX5ZZKBKACTAV9WEVGEMMVRZ";

/// What subscription `id` holds now, its whole values and the plain changes said after them (`set`, `append`, `remove`)
/// applied in order.
function viewOf(core, id) {
  let view;
  for (const m of core.messages) {
    if (m.id !== id) continue;
    if ("value" in m) view = structuredClone(m.value);
    else if (Array.isArray(m.delta)) {
      for (const op of m.delta) {
        const at = op.path.slice(0, -1).reduce((o, k) => o?.[k], view);
        const last = op.path.at(-1);
        if ("set" in op) {
          if (op.path.length === 0) view = structuredClone(op.set);
          else at[last] = structuredClone(op.set);
        } else if ("append" in op && typeof op.append === "string") {
          if (op.path.length === 0) view += op.append;
          else at[last] += op.append;
        } else if ("append" in op) (op.path.length === 0 ? view : at[last]).push(...structuredClone(op.append));
        else if (op.remove) delete at[last];
        else throw new Error(`a change not read here: ${JSON.stringify(op)}`);
      }
    }
  }
  return view;
}

for (const kept of [true, false]) {
  test(`live contract: two accounts run at once, each workspace read and its stations told by its own account${kept ? ", the one in view first" : ", none kept: both at once"}`, { timeout: 60_000 }, async (t) => {
    const server = await new Loopback().listen();
    server.cloudDown = false;
    server.stationProfiles = [{ id: "p-agy", name: "Antigravity", runtime: "agy", access: { kind: "subscription" } }];
    server.stationChats.push({
      id: "chat-agy", session: "s-agy", thread: 2, runtime: "agy", title: "", lastActiveAt: 1700000000020,
      named: { thread: { title: "AGY 公司" }, firstText: null, channelName: null },
      mineOf: [{ email: "boss@example.com" }],
      said: { n: 2, other: 1, authorKind: "person", author: "boss@example.com" }, ws: null,
    });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-two-accounts-"));
    signedIn(dataDir, server);
    const company = { sub: "u-company", email: "boss@example.com", name: "Boss", sid: "c" };
    const companyAccess = signedInToo(dataDir, server, company);
    server.meWorkspaces.set("u-live", [{ id: WS, name: "Personal Workspace" }]);
    server.meWorkspaces.set("u-company", [{ id: WS_COMPANY, name: "Company Workspace" }]);
    keepStorage(dataDir, "device/prefs", { device: { workspace: WS_COMPANY } });
    if (kept) keepStorage(dataDir, "device/choice", { workspaceOwners: { [WS_COMPANY]: "u-company", [WS]: "u-live" } });
    const core = new Core(dataDir, server.origin);
    const state = { step: "two accounts start" };
    onAbort(t, core, server, state);
    try {
      await core.waitFor((m) => m.id === 0 && m.auth);
      if (kept) {
        const opened = fs.readdirSync(path.join(dataDir, "databases")).filter((n) => n.startsWith("account-") && n.endsWith(".db"));
        assert.deepEqual(opened, ["account-u-company.db"], "the company account, second signed in, opened first");
      }
      assert.ok(!(await core.call(1, "client.device", { app: "desktop", build: BUILD, locale: "en" })).error);
      state.step = "every account's workspaces";
      core.send({ id: 10, subscribe: { topic: "workspaces" } });
      const entryOf = (v, sub) => (Array.isArray(v) ? v : []).find((e) => e.account?.sub === sub);
      const loaded = () => { const v = viewOf(core, 10); return entryOf(v, "u-live")?.loaded && entryOf(v, "u-company")?.loaded; };
      await core.waitFor((m) => m.id === 10 && loaded(), "both accounts loaded");
      const both = viewOf(core, 10);
      assert.deepEqual(both.map((e) => e.account.sub), ["u-live", "u-company"], "in sign-in order");
      assert.deepEqual(entryOf(both, "u-live").workspaces.map((w) => w.id), [WS]);
      assert.deepEqual(entryOf(both, "u-company").workspaces.map((w) => w.id), [WS_COMPANY]);
      assert.deepEqual(entryOf(both, "u-live").ownedWorkspaces, [WS]);
      assert.deepEqual(entryOf(both, "u-company").ownedWorkspaces, [WS_COMPANY]);
      state.step = "each workspace by its own account";
      core.send({ id: 11, subscribe: { topic: "workspace", workspace: WS_COMPANY } });
      core.send({ id: 12, subscribe: { topic: "workspace", workspace: WS } });
      await core.waitFor((m) => m.id === 11 && viewOf(core, 11)?.name === "Company Workspace", "the company workspace");
      await core.waitFor((m) => m.id === 12 && viewOf(core, 12)?.name === "Personal Workspace", "the personal workspace");
      const mes = server.seen.filter((e) => e.path === "/v1/me" && !e.upgrade);
      assert.ok(mes.some((e) => e.headers.authorization === `Bearer ${companyAccess}`), "the company account read its own /v1/me");
      if (!kept) {
        await core.stop();
        assert.deepEqual(server.broken, []);
        return;
      }
      // (the loopback station is the station the account in view links by itself, as `station.connect` with no
      // workspace links one: the company's, its slot the primary)
      state.step = "the company's station";
      assert.equal((await core.call(2, "station.connect", { station: STATION_ID })).ok?.connecting, true);
      await server.heard((e) => e.method === "GET" && e.path === "/events");
      core.send({ id: 13, subscribe: { topic: "chats", scope: "" } });
      const titlesOf = (v) => (v?.days ?? []).flatMap((d) => (d.items ?? []).map((item) => item.title));
      await core.waitFor((m) => m.id === 13 && titlesOf(m.value).includes("AGY 公司"), "the company's agy chat");
      server.pushSse("session", { key: "s-agy", runtime: "agy", process: "running", thread: 2 }, "two.1");
      server.pushSse("chat-shared", { id: "chat-after", session: "s-after", thread: 4, title: "After", lastActiveAt: 1700000000040 }, "two.2");
      const after = await core.waitFor((m) => m.id === 13 && titlesOf(m.value).includes("After"), "the stream went on");
      assert.ok(titlesOf(after.value).includes("AGY 公司"), "its agy chat kept through runtimeCompatible()");
      const stationAsks = server.seen.filter((e) => !e.path.startsWith("/v1/") && !e.upgrade);
      assert.ok(stationAsks.length >= 2);
      for (const e of stationAsks) {
        assert.equal(e.headers["stillfail-build"], BUILD, `${e.method} ${e.path} said the app's build`);
        assert.equal(e.headers[STATION.runtimesHeader], STATION.runtimeKinds.join(","), `${e.method} ${e.path} advertised every station runtime`);
        assert.equal(e.headers[STATION.langHeader], "en", `${e.method} ${e.path} said the device's language`);
      }
      await core.close();
      // each account's workspaces kept in its own database alone
      const dbs = fs.readdirSync(dataDir, { recursive: true });
      {
        const file = dbs.find((n) => path.basename(n) === "account-u-company.db");
        const db = new DatabaseSync(path.join(dataDir, file), { readOnly: true });
        try {
          const chats = db.prepare("SELECT id FROM chat WHERE archived = 0").all().map((r) => r.id);
          assert.ok(chats.includes("chat-agy"), `the company's agy chat kept in its own database: ${JSON.stringify(chats)}`);
        } finally { db.close(); }
        const personal = dbs.find((n) => path.basename(n) === "account-u-live.db");
        const pdb = new DatabaseSync(path.join(dataDir, personal), { readOnly: true });
        try {
          assert.deepEqual(pdb.prepare("SELECT id FROM chat WHERE id = 'chat-agy'").all(), [], "nothing of it in the personal one");
        } finally { pdb.close(); }
      }
      const wsOf = (name) => {
        const file = dbs.find((n) => path.basename(n) === name);
        assert.ok(file, name);
        const db = new DatabaseSync(path.join(dataDir, file), { readOnly: true });
        try { return db.prepare("SELECT id FROM workspace ORDER BY id").all().map((r) => r.id); } finally { db.close(); }
      };
      assert.deepEqual(wsOf("account-u-live.db"), [WS]);
      assert.deepEqual(wsOf("account-u-company.db"), [WS_COMPANY]);
      assert.deepEqual(server.broken, [], "every request is one still.fail cloud and the station take");
    } finally {
      state.ended = true;
      await core.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

test("live contract: the personal account in view, the company's composer, draft and chat list on its own slot; the personal one refused for good hands the primary on", { timeout: 60_000 }, async (t) => {
  const server = await new Loopback().listen();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-second-slot-"));
  signedIn(dataDir, server);
  const company = { sub: "u-company", email: "boss@example.com", name: "Boss", sid: "c" };
  signedInToo(dataDir, server, company);
  server.meWorkspaces.set("u-live", [{ id: WS, name: "Personal Workspace" }]);
  server.meWorkspaces.set("u-company", [{ id: WS_COMPANY, name: "Company Workspace" }]);
  keepStorage(dataDir, "device/prefs", { device: { workspace: WS } });
  keepStorage(dataDir, "device/choice", { workspaceOwners: { [WS_COMPANY]: "u-company", [WS]: "u-live" } });
  const core = new Core(dataDir, server.origin);
  const state = { step: "personal in view" };
  onAbort(t, core, server, state);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth);
    assert.ok(!(await core.call(1, "client.device", { app: "desktop", build: BUILD, locale: "en" })).error);
    state.step = "the company's workspace and composer";
    core.send({ id: 10, subscribe: { topic: "workspace", workspace: WS_COMPANY } });
    await core.waitFor((m) => m.id === 10 && viewOf(core, 10)?.name === "Company Workspace", "the company's workspace, its slot opened for it");
    const key = `new:${WS_COMPANY}`;
    core.send({ id: 11, subscribe: { topic: "composer", key } });
    await core.waitFor((m) => m.id === 11 && ("value" in m || "error" in m), "the company's composer");
    assert.ok(!("error" in core.messages.find((m) => m.id === 11)), "its composer answered");
    const text = "公司草稿 company draft";
    const wrote = await core.call(2, "composer.text", { key, text });
    assert.ok(!wrote.error, JSON.stringify(wrote));
    core.send({ id: 12, subscribe: { topic: "composer", key } });
    await core.waitFor((m) => m.id === 12 && JSON.stringify(viewOf(core, 12) ?? "").includes("company draft"), "read again with its text");
    state.step = "the company's chat list";
    const window = await core.call(3, "chats.window", { scope: WS_COMPANY, rows: 30 });
    assert.ok(!window.error, JSON.stringify(window));
    core.send({ id: 13, subscribe: { topic: "chats", scope: WS_COMPANY } });
    await core.waitFor((m) => m.id === 13 && ("value" in m || "error" in m), "the company's chat list");
    assert.ok(!("error" in core.messages.find((m) => m.id === 13)), "its chat list answered");
    state.step = "the personal account refused for good";
    server.revoke("s");
    const refreshed = await core.call(4, "auth.refresh", { sub: "u-live" });
    assert.ok(refreshed.error, JSON.stringify(refreshed));
    core.send({ id: 14, subscribe: { topic: "workspaces" } });
    await core.waitFor((m) => m.id === 14 && Array.isArray(viewOf(core, 14)) && viewOf(core, 14).length === 1 && viewOf(core, 14)[0].account?.sub === "u-company" && viewOf(core, 14)[0].loaded, "the company's workspaces said on");
    core.send({ id: 15, subscribe: { topic: "workspace", workspace: WS_COMPANY } });
    await core.waitFor((m) => m.id === 15 && viewOf(core, 15)?.name === "Company Workspace", "the company's page read on");
    await core.close();
    // the company's draft kept in its own database alone, never the personal one's
    const files = fs.readdirSync(dataDir, { recursive: true }).map(String);
    const bytesOf = (base) => files.filter((n) => path.basename(n).startsWith(base)).map((n) => fs.readFileSync(path.join(dataDir, n))).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0));
    assert.ok(bytesOf("account-u-company.db").includes(Buffer.from("company draft")), "kept in the company's database");
    assert.ok(!bytesOf("account-u-live.db").includes(Buffer.from("company draft")), "nothing of it in the personal one's");
    assert.deepEqual(server.broken, []);
  } finally {
    state.ended = true;
    await core.stop();
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function readAccountDb(dir, read) {
  const file = fs.readdirSync(dir, { recursive: true }).find((name) => path.basename(name) === "account-u-live.db");
  assert.ok(file, "the signed-in account's SQLite database");
  const db = new DatabaseSync(path.join(dir, file), { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

test("live contract: POST /changed/threads sends the held digests and applies only the changed rows after missed events", { timeout: 20_000 }, async t => {
  const station = await new Loopback().listen();
  station.cloudDown = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-threads-"));
  signedIn(dir, station);
  let core = new Core(dir, "");
  const state = { step: "keep the roster" };
  try {
    await core.waitFor(m => m.id === 0 && m.auth);
    core.proc.stdin.end();
    await core.exited;
    const db = new DatabaseSync(path.join(dir, "databases", "account-u-live.db"));
    try {
      db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
    } finally {
      db.close();
    }
    const first = [1, 2, 3].map(id => ({ id, title: `讨论 ${id}`, last: 1, sortAt: 1700000000000 + id }));
    station.history = {
      threads: first,
      answer(gets) {
        const answers = gets.map(get => {
          const thread = Number(/^\/threads\/(\d+)\/entries/.exec(get)?.[1]);
          assert.ok(thread > 0, get);
          return { status: 200, body: { last: 1, entries: [{ thread, n: 1, kind: "message", text: "Hello" }] } };
        });
        return { headers: { "content-type": "application/json" }, body: JSON.stringify({ answers }) };
      },
    };
    core = new Core(dir, station.origin);
    onAbort(t, core, station, state);
    await core.waitFor(m => m.id === 0 && m.auth);
    await core.call(1, "client.device", { app: "desktop", build: BUILD });
    const { ok } = await core.call(2, "station.connect", { station: STATION_ID });
    assert.equal(ok?.station, `${WS}/${STATION_ID}`);
    state.step = "the first list was committed and its history requested";
    const list = e => e.path === "/threads" || e.path === "/changed/threads";
    const initial = await station.heard(list);
    assert.equal(`${initial.method} ${initial.path}`, "GET /threads");
    assert.equal(initial.url.search, "?archived=0", "the live chats' threads first");
    await station.heard(e => e.path === "/batch");
    state.step = "read changed threads after a gap";
    station.history.threads = [{ id: 4, title: "New", last: 1 }, { ...first[1], title: "Updated" }, first[0]];
    station.pushSse("missed", {});
    const ask = await station.heard(e => list(e) && e !== initial);
    assert.equal(`${ask.method} ${ask.path}`, "POST /changed/threads");
    assert.equal(ask.url.search, "?archived=0", "what changed of the live chats' threads");
    assert.equal(ask.headers[STATION.readsHeader], "1");
    assert.equal(ask.headers["content-type"], "application/json");
    assert.equal(ask.headers["idempotency-key"], undefined);
    assert.deepEqual(JSON.parse(ask.raw), { held: Object.fromEntries(first.map(row => [row.id, rowDigest(row)])) });
    // Only the committed delta can start a history read for thread 4.
    state.step = "the new thread is listed";
    await station.heard(e => e.path === "/batch" && JSON.parse(e.raw).gets.some(g => g.startsWith("/threads/4/entries")));
    core.proc.stdin.end();
    await core.exited;
    assert.deepEqual(station.seen.filter(list), [initial, ask]);
    assert.deepEqual(readAccountDb(dir, db => db.prepare("SELECT id, listed, json FROM thread WHERE station=? ORDER BY id")
      .all(ok.station).map(row => [row.id, row.listed, JSON.parse(row.json).title])),
      [[1, 1, "讨论 1"], [2, 1, "Updated"], [3, 0, "讨论 3"], [4, 1, "New"]]);
    assert.deepEqual(station.broken, []);
  } finally {
    state.ended = true;
    await core.stop();
    await station.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
      await core.close();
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
    // (kept after the first, in sign-in order, the first running on beside it: `accounts.ts` `#put`)
    assert.equal(kept[0].sub, subOf(REVIEW.email), "the one signed in first stays first");
    assert.equal(kept[1].sub, subOf(SECOND.email), "the one signed in last after it");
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
  // (its own start reads /v1/me too: one answered after this call's makes this one's stale, so wait it out first)
  await settle(restarted, cloud);
  const result = await syncFresh(restarted, cloud);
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
    const synced = await syncFresh(temporary, cloud);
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

registerRestartTests({ Loopback, Core, signedIn, onAbort, settle, viewOf, untilFile, WS, STATION_ID, BUILD });
registerBatchTest({ Loopback, Core, signedIn, onAbort, readAccountDb, STATION_ID, WS, BUILD });
registerArchiveTest({ Loopback, Core, signedIn, onAbort, STATION_ID, WS, BUILD });
registerMultiAccountTests({ Loopback, Core, signedIn, signedInToo, keepStorage, viewOf, onAbort, readAccountDb, settle, WS, WS_COMPANY, STATION_ID, BUILD });
registerHubTests({ Core, viewOf, WS, BUILD });
