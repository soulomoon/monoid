// Black-box HTTP: a Codex subscription's allowance read with an access token that ran out is read again once Codex itself
// renewed its login (`account/read` with `refreshToken`, the app-server the station starts for the profile), for a
// profile's own home and for one on the machine's login, whose own auth.json keeps the renewed login whether Codex
// writes it in place or by a rename; only a renewal refused (or a renewed token refused again) says the login is over,
// as Node's codexFailed says it; one that could not be run says nothing of the login. Against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// A Codex whose app-server renews its login as `account/read {refreshToken}` asks: the login in `$CODEX_HOME/auth.json`
/// renewed only with the refresh token last issued to it (`$FAKE_CODEX/issued-<home>`, a reused one refused as OpenAI
/// refuses it; each home its own, as the station reads others' allowances in the background meanwhile),
/// its turns under way until stopped, written as `$FAKE_CODEX/mode` says at that moment: `inplace` (truncated and written,
/// through a link), `rename` (as Codex writes it, codex-rs login/src/auth/storage_file.rs: a file beside the link's target
/// renamed over the target, the link kept), `replace` (a file renamed over the link itself, which Codex never does: a home
/// holding a login of its own), `refused` (refused), `exit` (the app-server gone at once).
function fakeCodex(clis: string, state: string): void {
  symlinkSync(process.execPath, join(clis, "node"));
  writeFileSync(join(clis, "codex"), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const state = ${JSON.stringify(state)};
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.200.0"); process.exit(0); }
if (a[0] === "login" && a[1] === "status") { console.log("Logged in using ChatGPT"); process.exit(0); }
if (a[0] !== "app-server") process.exit(0);
const mode = fs.readFileSync(path.join(state, "mode"), "utf8").trim();
fs.appendFileSync(path.join(state, "started"), mode + " " + process.pid + " " + process.env.CODEX_HOME + " " + process.ppid + "\\n");
if (mode === "exit") process.exit(1);
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined) continue;
    if (m.method === "initialize") { say({ id: m.id, result: { userAgent: "fake-codex/0.200.0" } }); continue; }
    const tid = m.params?.threadId || "th-" + process.pid;
    if (m.method === "thread/start" || m.method === "thread/resume") { say({ id: m.id, result: { thread: { id: tid } } }); continue; }
    if (m.method === "turn/start") {
      fs.writeFileSync(path.join(state, "turn"), "");
      say({ id: m.id, result: { turn: { id: "tu-1", status: "inProgress", items: [] } } });
      say({ method: "turn/started", params: { threadId: tid, turn: { id: "tu-1", status: "inProgress", items: [] } } });
      continue;
    }
    if (m.method === "model/list") { say({ id: m.id, result: { data: [{ id: "gpt-6.2-sol", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }], nextCursor: null } }); continue; }
    if (m.method !== "account/read") { say({ id: m.id, result: {} }); continue; }
    const file = path.join(process.env.CODEX_HOME, "auth.json");
    const auth = JSON.parse(fs.readFileSync(file, "utf8"));
    const book = path.join(state, "issued-" + path.basename(process.env.CODEX_HOME));
    const issued = Number(fs.readFileSync(book, "utf8"));
    const now = fs.readFileSync(path.join(state, "mode"), "utf8").trim();
    if (now === "refused" || auth.tokens.refresh_token !== "refresh-" + issued) {
      say({ id: m.id, error: { code: -32603, message: "failed to refresh token: 401 Unauthorized: refresh_token_reused" } });
      continue;
    }
    const next = issued + 1;
    const renewed = JSON.stringify({ ...auth, tokens: { ...auth.tokens, access_token: "access-" + next, refresh_token: "refresh-" + next } });
    if (now === "rename") { const target = fs.realpathSync(file); fs.writeFileSync(target + ".tmp", renewed); fs.renameSync(target + ".tmp", target); }
    else if (now === "replace") { fs.writeFileSync(file + ".tmp", renewed); fs.renameSync(file + ".tmp", file); }
    else fs.writeFileSync(file, renewed);
    // (counted once it is written: a test waiting on the count reads what it renewed)
    fs.writeFileSync(book, String(next));
    say({ id: m.id, result: { account: { type: "chatgpt", email: "lin@example.com", planType: "plus" }, requiresOpenaiAuth: true } });
  }
});
`, { mode: 0o755 });
}

const login = (n: number) => JSON.stringify({ tokens: { access_token: `access-${n}`, refresh_token: `refresh-${n}`, account_id: "acct" } });

test("blackbox HTTP: a Codex allowance read with a token that ran out is read again once Codex renewed its login; only a refused renewal says the login is over", { skip, timeout: 120000 }, async () => {
  // The provider: the latest access token issued alone is taken (`accepted`), any other refused 401.
  let accepted = "";
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const ok = req.url?.startsWith("/chatgpt/backend-api/wham/usage") && req.headers.authorization === `Bearer ${accepted}`;
      const [status, body] = ok ? [200, { plan_type: "plus", rate_limit: { primary_window: { used_percent: 21, limit_window_seconds: 18_000 } } }] : [401, { error: { message: "token expired" } }];
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const clis = fresh("clis");
  const state = fresh("codex-state");
  fakeCodex(clis, state);
  const home = fresh("home");
  mkdirSync(join(home, ".codex"), { recursive: true });
  const machineFile = join(home, ".codex", "auth.json");

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "zh",
    profiles: [
      { id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "subscription" }, models: ["gpt-6.2-sol"] },
      { id: "cr", name: "Codex R", runtime: "codex", home: "homes/cr", access: { kind: "subscription" }, models: ["gpt-6.2-sol"] },
      { id: "machine-codex", name: "lin@example.com", runtime: "codex", home: "homes/machine-codex", access: { kind: "subscription" }, machine: true },
    ],
  });
  const ownFile = join(a.data, "homes", "cx", "auth.json");
  const runFile = join(a.data, "homes", "cr", "auth.json");
  mkdirSync(join(a.data, "homes", "cx"), { recursive: true });
  mkdirSync(join(a.data, "homes", "cr"), { recursive: true });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = {
    PATH: `${clis}:${binOf("a-reply")}`,
    HOME: home,
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_CHATGPT_API: `${base}/chatgpt`,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, env);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "zh", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const view = async (id: string) => ((await ask("GET", "/overview")).json?.profiles ?? []).find((x: any) => x.id === id);
    const quota = async (id: string) => {
      const r = await ask("POST", `/profiles/${id}/quota`, {});
      assert.equal(r.status, 200, r.text);
      return r.json;
    };
    const tokensOf = (file: string) => JSON.parse(readFileSync(file, "utf8")).tokens;
    const issued = (home: string) => Number(readFileSync(join(state, `issued-${home}`), "utf8"));
    // Its login issued afresh, the provider taking none of it yet but the latest.
    // (written a minute before: what Codex writes after it is newer whatever the clock's grain)
    const fresh0 = (file: string, home: string) => {
      writeFileSync(file, login(0));
      utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      writeFileSync(join(state, `issued-${home}`), "0");
      accepted = "access-1";
    };

    for (const mode of ["inplace", "rename"]) {
      writeFileSync(join(state, "mode"), mode);
      for (const [id, file] of [["cx", ownFile], ["machine-codex", machineFile]] as const) {
        // ① Its access token ran out, its refresh token good: the allowance read, the login kept good.
        fresh0(file, id);
        const q = await quota(id);
        assert.equal(q.state, "ok", `${mode} ${id}: ${JSON.stringify(q)}`);
        assert.equal(q.windows?.[0]?.usedPercent, 21);
        assert.equal(q.signedOut, undefined);
        assert.equal(issued(id), 1, `${mode} ${id}: renewed once`);
        // The renewed login is where its owner's Codex reads it: the machine's own file, through the home's link.
        assert.deepEqual([tokensOf(file).access_token, tokensOf(file).refresh_token], ["access-1", "refresh-1"], `${mode} ${id}: kept`);
        const v = await view(id);
        assert.notEqual(v.check?.state, "login", `${mode} ${id}: ${JSON.stringify(v.check)}`);
        assert.equal(v.check?.codexRevoked, undefined);
        // Renewed again later (the app-server started anew): it renews with the refresh token issued last, which only a
        // login kept whole has.
        utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
        accepted = "access-2";
        const again = await quota(id);
        assert.equal(again.state, "ok", `${mode} ${id} again: ${JSON.stringify(again)}`);
        assert.deepEqual([tokensOf(file).access_token, issued(id)], ["access-2", 2], `${mode} ${id}: renewed again from what was kept`);
      }
    }
    // (Codex renewed it through the home's link, which it keeps)
    assert.ok(lstatSync(join(a.data, "homes", "machine-codex", "auth.json")).isSymbolicLink(), "the home still links the machine's own");

    // ③ The renewal could not be run (the app-server gone at once): nothing said of the login.
    writeFileSync(join(state, "mode"), "exit");
    fresh0(ownFile, "cx");
    const down = await quota("cx");
    assert.equal(down.signedOut, undefined);
    assert.notEqual(down.state, "ok");
    assert.equal(down.detail, "暂时无法查询 ChatGPT 额度，请稍后重试", JSON.stringify(down));
    const vd = await view("cx");
    assert.notEqual(vd.check?.state, "login", JSON.stringify(vd.check));
    assert.equal(vd.check?.codexRevoked, undefined);

    // ② The renewal refused: the login is over, said as Node says it.
    writeFileSync(join(state, "mode"), "refused");
    fresh0(ownFile, "cx");
    const over = await quota("cx");
    assert.equal(over.state, "unavailable", JSON.stringify(over));
    assert.equal(over.detail, "ChatGPT 登录已失效，请重新登录");
    await given("the check says to sign in again", async () => (await view("cx"))?.check?.state === "login", station.err);

    // ④ Its app-server runs (a chat's turn under way): none other started beside it to renew, which would spend the
    // refresh token the running one holds; the running one asked to renew it, the next read finding it renewed.
    writeFileSync(join(state, "mode"), "inplace");
    fresh0(runFile, "cr");
    // (the chat on this account alone)
    assert.equal((await ask("PUT", "/profiles/cx", { enabled: false })).status, 200);
    assert.equal((await ask("DELETE", "/profiles/machine-codex")).status, 200);
    const made = await ask("POST", "/sessions", { runtime: "codex", profile: "cr" });
    assert.equal(made.status, 200, made.text);
    const posted = await ask("POST", `/threads/${made.json.thread.id}/messages`, { text: "hold on" });
    assert.ok(posted.status < 300, posted.text);
    await given("its turn under way", () => existsSync(join(state, "turn")), station.err);
    const startedNow = () => readFileSync(join(state, "started"), "utf8").trim().split("\n").length;
    const running = startedNow();
    const asked = await quota("cr");
    assert.notEqual(asked.state, "ok");
    assert.equal(asked.signedOut, undefined, JSON.stringify(asked));
    assert.equal(asked.codexRenew, undefined, "kept to itself");
    await given("renewed by the running app-server", () => issued("cr") === 1, station.err);
    assert.equal(startedNow(), running, "no app-server started beside it: " + readFileSync(join(state, "started"), "utf8"));
    const vr = await view("cr");
    assert.notEqual(vr.check?.state, "login", JSON.stringify(vr.check));
    assert.equal(vr.check?.codexRevoked, undefined);
    const next = await quota("cr");
    assert.equal(next.state, "ok", `the next read finds it renewed: ${JSON.stringify(next)} ${readFileSync(runFile, "utf8")}`);
    assert.equal(startedNow(), running);
    assert.equal((await ask("POST", `/threads/${made.json.thread.id}/stop`, {})).status < 500, true);
  } finally {
    await ep.close();
    await station.stop();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

/// A station of one profile on the machine's Codex login (none: `made` false), its home `HOME` (the machine's own login in `$HOME/.codex`), its
/// stand-in Codex's state `state`, the provider at `base`.
async function machineStation(home: string, clis: string, base: string, prepare: (data: string) => void, made = true) {
  const a = stationDir({ language: "zh", profiles: made ? [{ id: "machine-codex", name: "lin@example.com", runtime: "codex", home: "homes/machine-codex", access: { kind: "subscription" }, machine: true, models: ["gpt-6.2-sol"] }] : [] });
  mkdirSync(join(a.data, "homes", "machine-codex"), { recursive: true });
  prepare(a.data);
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = { PATH: `${clis}:${binOf("a-reply")}`, HOME: home, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_CHATGPT_API: `${base}/chatgpt` };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, env);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
  const ask = async (method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "zh", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const quota = async () => {
    const r = await ask("POST", "/profiles/machine-codex/quota", {});
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  return { data: a.data, homeFile: join(a.data, "homes", "machine-codex", "auth.json"), ask, quota, err: station.err, stop: async () => { await ep.close(); await station.stop(); } };
}

test("blackbox HTTP: a machine Codex login's home: a login of its own used as it is, never removed nor written over by the station however old; a running app-server's renewal read next", { skip, timeout: 180000 }, async () => {
  let accepted = "";
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const ok = req.url?.startsWith("/chatgpt/backend-api/wham/usage") && req.headers.authorization === `Bearer ${accepted}`;
      const [status, body] = ok ? [200, { plan_type: "plus", rate_limit: { primary_window: { used_percent: 21, limit_window_seconds: 18_000 } } }] : [401, { error: { message: "token expired" } }];
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clis = fresh("clis");
  const state = fresh("codex-state");
  fakeCodex(clis, state);
  const tokensOf = (file: string) => JSON.parse(readFileSync(file, "utf8")).tokens;
  const issued = () => Number(readFileSync(join(state, "issued-machine-codex"), "utf8"));
  const started = () => (existsSync(join(state, "started")) ? readFileSync(join(state, "started"), "utf8").trim().split("\n").length : 0);
  const ago = (file: string, ms: number) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
  const machineHome = () => { const home = fresh("home"); mkdirSync(join(home, ".codex"), { recursive: true }); return { home, machineFile: join(home, ".codex", "auth.json") }; };

  try {
    // A login of the home's own (left by another tool): the allowance read and renewed with it, it kept a file of its
    // own, the machine's own never written; read again, nothing renewed again.
    {
      const { home, machineFile } = machineHome();
      writeFileSync(join(state, "mode"), "rename");
      writeFileSync(machineFile, login(0));
      ago(machineFile, 60_000);
      const before = statSync(machineFile);
      writeFileSync(join(state, "issued-machine-codex"), "1");
      accepted = "access-2";
      const s = await machineStation(home, clis, base, (data) => writeFileSync(join(data, "homes", "machine-codex", "auth.json"), login(1)));
      try {
        const q = await s.quota();
        assert.equal(q.state, "ok", JSON.stringify(q));
        assert.equal(issued(), 2, "renewed with the refresh token the home's file held");
        assert.ok(!lstatSync(s.homeFile).isSymbolicLink(), "still a file of its own");
        assert.equal(tokensOf(s.homeFile).refresh_token, "refresh-2");
        const after = statSync(machineFile);
        assert.deepEqual([readFileSync(machineFile, "utf8"), after.ino, after.mtimeMs], [login(0), before.ino, before.mtimeMs], "the machine's own never written");
        assert.equal((await s.quota()).state, "ok");
        assert.equal(issued(), 2, "nothing renewed again");
      } finally { await s.stop(); }
    }
    // Its person signed in again on the machine since (the machine's own newer than the home's file): the home's file
    // still neither removed nor made the machine's link by the station, the allowance read with it (Node's shareFile
    // would link it again: kept on purpose, codex_refresh.pion `codex_login_settled`); the machine's own untouched.
    {
      const { home, machineFile } = machineHome();
      writeFileSync(join(state, "mode"), "inplace");
      writeFileSync(machineFile, login(3));
      ago(machineFile, 60_000);
      const machineBefore = statSync(machineFile);
      writeFileSync(join(state, "issued-machine-codex"), "0");
      accepted = "access-0";
      const s = await machineStation(home, clis, base, (data) => {
        const file = join(data, "homes", "machine-codex", "auth.json");
        writeFileSync(file, login(0));
        ago(file, 120_000);
      });
      try {
        const before = lstatSync(s.homeFile);
        const q = await s.quota();
        assert.equal(q.state, "ok", JSON.stringify(q));
        const after = lstatSync(s.homeFile);
        assert.ok(!after.isSymbolicLink(), "still the home's own file");
        assert.deepEqual([readFileSync(s.homeFile, "utf8"), after.ino, after.mtimeMs], [login(0), before.ino, before.mtimeMs], "neither removed nor written");
        assert.equal(issued(), 0, "read with the home's own login as it is");
        const machineAfter = statSync(machineFile);
        assert.deepEqual([readFileSync(machineFile, "utf8"), machineAfter.ino, machineAfter.mtimeMs], [login(3), machineBefore.ino, machineBefore.mtimeMs], "the machine's own never written");
      } finally { await s.stop(); }
    }
    // Its app-server runs (a chat's turn under way) as its token runs out: none other started; the running one asked to
    // renew, and the next read finds what it renewed, wherever Codex wrote it.
    for (const mode of ["rename", "replace"]) {
      const { home, machineFile } = machineHome();
      writeFileSync(join(state, "mode"), mode);
      writeFileSync(machineFile, login(0));
      writeFileSync(join(state, "issued-machine-codex"), "0");
      accepted = "access-0";
      const s = await machineStation(home, clis, base, () => {});
      try {
        assert.equal((await s.quota()).state, "ok", "read with the login as it is");
        const made = await s.ask("POST", "/sessions", { runtime: "codex", profile: "machine-codex" });
        assert.equal(made.status, 200, made.text);
        const posted = await s.ask("POST", `/threads/${made.json.thread.id}/messages`, { text: "hold on" });
        assert.ok(posted.status < 300, posted.text);
        await given("its turn under way", () => existsSync(join(state, "turn")), s.err);
        const running = started();
        accepted = "access-1";
        const asked = await s.quota();
        assert.equal(asked.signedOut, undefined, JSON.stringify(asked));
        await given(`${mode}: renewed by the running app-server`, () => issued() === 1, s.err);
        const next = await s.quota();
        assert.equal(next.state, "ok", `${mode}: the next read finds it: ${JSON.stringify(next)}`);
        assert.deepEqual([started(), issued()], [running, 1], `${mode}: none other started, nothing renewed again`);
        if (mode === "rename") {
          assert.ok(lstatSync(s.homeFile).isSymbolicLink(), "the link kept");
          assert.equal(tokensOf(machineFile).access_token, "access-1", "renewed into the machine's own");
        }
      } finally {
        await s.stop();
        rmSync(join(state, "turn"), { force: true });
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("blackbox HTTP: the machine's Codex login is not made a profile where its home already holds a login of its own, however old", { skip, timeout: 60000 }, async () => {
  const clis = fresh("clis");
  fakeCodex(clis, fresh("codex-state"));
  const home = fresh("home");
  mkdirSync(join(home, ".codex"), { recursive: true });
  const machineFile = join(home, ".codex", "auth.json");
  writeFileSync(machineFile, login(0));
  utimesSync(machineFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  // A login of the home's own, written after the machine's: another login, never taken for the machine's.
  const other = JSON.stringify({ tokens: { access_token: "other-access", refresh_token: "other-refresh", account_id: "other" } });
  const s = await machineStation(home, clis, "http://127.0.0.1:1", (data) => writeFileSync(join(data, "homes", "machine-codex", "auth.json"), other), false);
  try {
    const before = lstatSync(s.homeFile);
    const profiles = () => JSON.parse(readFileSync(join(s.data, "config.json"), "utf8")).profiles ?? [];
    const refused = await s.ask("POST", "/profiles/machine", { runtime: "codex" });
    assert.equal(refused.status, 409, refused.text);
    const after = lstatSync(s.homeFile);
    assert.deepEqual([after.isSymbolicLink(), readFileSync(s.homeFile, "utf8"), after.ino], [false, other, before.ino], "left as it was");
    assert.deepEqual(profiles(), [], "no profile made");
    // One older than the machine's own (its person signed in there since): still not removed, still refused (Node's
    // shareFile would replace it: kept on purpose, codex_refresh.pion `codex_login_settled`).
    utimesSync(s.homeFile, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    const aged = lstatSync(s.homeFile);
    const again = await s.ask("POST", "/profiles/machine", { runtime: "codex" });
    assert.equal(again.status, 409, again.text);
    const kept = lstatSync(s.homeFile);
    assert.deepEqual([kept.isSymbolicLink(), readFileSync(s.homeFile, "utf8"), kept.ino, kept.mtimeMs], [false, other, aged.ino, aged.mtimeMs], "left as it was");
    assert.equal(readFileSync(machineFile, "utf8"), login(0), "the machine's own not written");
    assert.deepEqual(profiles(), [], "no profile made");
  } finally {
    await s.stop();
  }
});
