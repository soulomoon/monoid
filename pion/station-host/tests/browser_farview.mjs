import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createReadStream } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { askTab } from "../../../station/src/browser/farview-agent.ts";
import { FarviewTabs } from "../../../station/src/browser/farview.ts";

const [binary, archive] = process.argv.slice(2);
assert.ok(binary && archive, "pass the compiled station and the pinned Farview release for this platform");
const runFile = promisify(execFile);
const data = await mkdtemp(join(tmpdir(), "pion-browser-farview-"));
const run = join(data, "run");
const cache = join(data, "native-cache");
await mkdir(run);
await writeFile(join(data, "BUILD"), "1\n");
await writeFile(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: join(data, "account") }] }));

const requested = [];
const popupEvents = new EventEmitter();
const server = createServer((req, res) => {
  if (req.url === "/popup") {
    res.writeHead(200, { "content-type": "text/html" }).end(
      `<!doctype html><title>Popup</title><button onclick="window.open('/nested-popup')">Open nested popup</button><script>
        addEventListener('message', e => {
          if (e.origin === location.origin && e.data === 'nested-ready') fetch('/nested-message');
        });
        if (window.opener) window.opener.postMessage("popup-ready", location.origin);
      </script>`);
    return;
  }
  if (req.url === "/nested-popup") {
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Nested popup</title><script>
      if (window.opener) window.opener.postMessage("nested-ready", location.origin);
      else fetch('/nested-no-opener');
    </script>`);
    return;
  }
  if (req.url === "/nested-message" || req.url === "/nested-no-opener") {
    res.writeHead(204).end();
    popupEvents.emit("nested-message", req.url);
    return;
  }
  if (req.url === "/popup-message") {
    res.writeHead(204).end();
    popupEvents.emit("message");
    return;
  }
  if (req.url === "/fixture") {
    res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Farview fixture</title><h1>Farview actually loaded this page</h1><button onclick=\"window.open('/popup')\">Open popup</button><script>addEventListener('message', e => { if (e.data === 'popup-ready') fetch('/popup-message'); });</script>");
    return;
  }
  requested.push(req.url);
  if (req.url.startsWith("/bad/")) {
    res.writeHead(200, { "content-type": "application/gzip" }).end("not the pinned release");
  } else if (req.url.startsWith("/good/")) {
    res.writeHead(200, { "content-type": "application/gzip" });
    createReadStream(resolve(archive)).on("error", error => res.destroy(error)).pipe(res);
  } else {
    res.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const fixture = "http://127.0.0.1:" + server.address().port;
let worker;
let ended;

async function start() {
  const files = watch(run, { signal: AbortSignal.timeout(12000) });
  let event = files.next();
  worker = spawn(binary, ["run", "--data", data, "--app", data], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_FARVIEW_BIN: "", STILLFAIL_NATIVE_CACHE: cache,
      STILLFAIL_FARVIEW_SOURCES: `${fixture}/bad,${fixture}/good` },
    stdio: ["ignore", "ignore", "inherit"],
  });
  ended = once(worker, "exit");
  try {
    for (;;) {
      try {
        const info = JSON.parse(await readFile(join(run, "mcp.json"), "utf8"));
        return "http://127.0.0.1:" + info.port;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await event;
      event = files.next();
    }
  } finally {
    await files.return();
  }
}

async function stop() {
  if (worker?.exitCode === null) {
    worker.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);
  }
}

async function session(origin, title) {
  const response = await fetch(origin + "/admin-api/sessions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, profile: "local", runtime: "claude" }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const { key } = JSON.parse(text);
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try { return { key, token: db.prepare("SELECT token FROM sessions WHERE key=?").get(key).token }; }
  finally { db.close(); }
}

async function call(origin, token, args) {
  const reply = await fetch(origin + "/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser", arguments: args } }),
  });
  const text = await reply.text();
  assert.equal(reply.status, 200, text);
  return JSON.parse(text).result;
}

async function gone(path) {
  const parent = path.slice(0, path.lastIndexOf("/"));
  const stop = new AbortController();
  const events = watch(parent, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(12000)]) });
  let next;
  try {
    next = events.next();
    for (;;) {
      if (!await access(path).then(() => true, error => error.code !== "ENOENT")) return;
      await next;
      next = events.next();
    }
  } finally {
    stop.abort();
    await next?.catch(() => {});
    await events.return();
  }
}

const leftByNode = new Set();
try {
  let origin = await start();
  const { key, token: a } = await session(origin, "Farview A");
  const { key: otherKey, token: b } = await session(origin, "Farview B");
  const good = async args => {
    const r = await call(origin, a, args);
    assert.equal(r.isError ?? false, false, JSON.stringify(r));
    return r.content[0].text;
  };
  assert.match(await good({ action: "status" }), /^Not running/);
  const startText = await good({ engine: "farview" });
  assert.match(startText, /This chat's browser runs: Farview/);
  assert.equal(requested.length, 2);
  assert.match(requested[0], /^\/bad\/farview-/);
  assert.equal(requested[1], requested[0].replace("/bad/", "/good/"));
  const first = /- (fv_[a-f0-9]{24}) about:blank/.exec(startText)?.[1];
  assert.ok(first, startText);
  const pageText = await good({ action: "open", url: fixture + "/fixture" });
  const secondary = new RegExp(`Opened (${first}_\\d+) `).exec(pageText)?.[1];
  assert.ok(secondary, pageText);
  const [, agent, port] = /`(.+\/bin\/agent\.exe) 127\.0\.0\.1 (\d+) <step>\.\.\.`/.exec(pageText) ?? [];
  assert.ok(agent && port, pageText);
  const { stdout } = await runFile(agent, ["127.0.0.1", port, "go:" + fixture + "/fixture", "look"], { timeout: 20000 });
  assert.match(stdout, /Farview actually loaded this page/);
  const popupMessage = once(popupEvents, "message", { signal: AbortSignal.timeout(12000) });
  await Promise.all([popupMessage, runFile(agent, ["127.0.0.1", port, "click:button"], { timeout: 15000 })]);
  const popupTabs = await good({ action: "tabs" });
  const [, popup, popupPort] = new RegExp(String.raw`- (${first}_\d+) ${fixture}/popup \(agent port (\d+)\)`).exec(popupTabs) ?? [];
  assert.ok(popup && popupPort, popupTabs);
  await askTab(Number(popupPort), { kind: "eval", script: "window.close()" }).catch(() => {});
  const popupDir = join(data,"browser","farview",first.slice(3),"tabs",popup.split("_").at(-1));
  await gone(popupDir);
  assert.doesNotMatch(await good({ action: "tabs" }), new RegExp(popup));
  assert.match(await good({ action: "tabs" }), new RegExp(secondary));
  assert.doesNotMatch((await call(origin, b, { action: "tabs" })).content[0].text, new RegExp(first));
  assert.match((await call(origin, a, { action: "close", tab: first })).content[0].text, /first tab stays/);
  assert.match(await good({ action: "close", tab: "browser:" + secondary }), /Closed/);
  assert.doesNotMatch(await good({ action: "tabs" }), new RegExp(secondary));
  await stop();
  origin = await start();
  const endpointPort = text => Number(/\(agent port (\d+)\)/.exec(text)?.[1]);
  async function cookies(port, verb, arg = "") {
    assert.ok(port > 0);
    const response = await askTab(port, { kind: "cookies", verb, arg });
    assert.equal(response.kind, "value");
    assert.doesNotMatch(response.value, /^error:/);
    return verb === "get" ? JSON.parse(response.value) : undefined;
  }
  const reopened = await good({});
  assert.match(reopened, new RegExp(first));
  assert.equal(requested.length, 2, "restart reuses the verified release and the chat's stored engine");
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const cookie = (name, domain) => ({ name, domain, path: "/", value: "fixture", expires });
  await cookies(endpointPort(reopened), "set", JSON.stringify([
    cookie("inherited", "fixture.test"), cookie("unrelated", "elsewhere.test"),
  ]));
  await stop();
  origin = await start();
  const beforeCleanup = await cookies(endpointPort(await good({})), "get");
  assert.deepEqual(beforeCleanup.map(item => item.name).sort(), ["inherited", "unrelated"]);
  await stop();

  const ledger = join(data, "browser", "contexts.json");
  await writeFile(ledger, "{broken");
  origin = await start();
  const refused = await call(origin, a, {});
  assert.equal(refused.isError, true, JSON.stringify(refused));
  assert.match(refused.content[0].text, /sign-in ledger could not be read/);
  assert.equal(await readFile(ledger, "utf8"), "{broken");
  const inherited = { request: "r_fixture", sites: ["fixture.test"], until: expires, engine: "farview" };
  const other = { ...inherited, request: "r_other", engine: "chrome" };
  await writeFile(ledger, JSON.stringify({ ws: "", contexts: {}, signedIn: { [key]: [inherited, other] } }));
  const cleaned = await cookies(endpointPort(await good({})), "get");
  assert.deepEqual(cleaned.map(item => item.name), ["unrelated"]);
  assert.deepEqual(JSON.parse(await readFile(ledger, "utf8")).signedIn[key], [other]);
  assert.match(await good({ action: "status", engine: "chrome" }), /^Not running/);
  assert.match(await good({ action: "tabs" }), /No tabs open/);
  const otherBrowser = await call(origin, b, { engine: "farview" });
  assert.equal(otherBrowser.isError ?? false, false, otherBrowser.content[0].text);
  const otherId = /- fv_([a-f0-9]{24})/.exec(otherBrowser.content[0].text)?.[1];
  assert.ok(otherId);
  await good({ engine: "farview" });
  const folder = join(data, "browser", "farview", first.slice(3));
  const pid = JSON.parse(await readFile(join(folder, "tabs", "0", "host.json"), "utf8")).pid;
  const archive = await fetch(origin + "/admin-api/sessions/" + encodeURIComponent(key) + "/archive", { method: "POST" });
  assert.equal(archive.status, 200, await archive.text());
  await gone(folder);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const otherFolder = join(data, "browser", "farview", otherId);
  assert.equal(await readFile(join(otherFolder, "session"), "utf8"), otherKey);
  const otherPid = JSON.parse(await readFile(join(otherFolder, "tabs", "0", "host.json"), "utf8")).pid;
  process.kill(otherPid, 0);
  assert.match((await call(origin, b, { action: "status" })).content[0].text, /^Running/);

  const oldChat = await session(origin, "Farview Node handover");
  await stop();
  const dir = dirname(dirname(agent));
  const former = new FarviewTabs({
    dir: join(data, "browser", "farview"),
    config: () => ({ dir, host: join(dir, "bin", "host.exe"), agent, engine: "farview", sessions: [] }),
  });
  await former.choose(oldChat.key, "farview");
  const primary = await former.endpoint(oldChat.key);
  const oldTab = await former.open(oldChat.key, fixture + "/fixture");
  const [, hash, tab] = /fv_([a-f0-9]{24})_(\d+)$/.exec(oldTab.id) ?? [];
  assert.ok(hash && tab && primary.pid, oldTab.id);
  const inheritedFolder = join(data, "browser", "farview", hash);
  const primaryRecord = join(inheritedFolder, "tabs", "0", "host.json");
  leftByNode.add(primary.pid);
  leftByNode.add(JSON.parse(await readFile(join(inheritedFolder, "tabs", tab, "host.json"), "utf8")).pid);
  const nodePopupMessage = once(popupEvents, "message", { signal: AbortSignal.timeout(12000) });
  await Promise.all([nodePopupMessage, runFile(agent, ["127.0.0.1", String(oldTab.agent), "click:button"], { timeout: 15000 })]);
  const nodePopup = former.tabs(oldChat.key).find(item => item.id !== oldTab.id && item.url === fixture + "/popup");
  assert.ok(nodePopup, JSON.stringify(former.tabs(oldChat.key)));
  const popupRecord = join(inheritedFolder, "tabs", nodePopup.id.split("_").at(-1), "host.json");
  const nodePopupHost = JSON.parse(await readFile(popupRecord, "utf8"));
  leftByNode.add(nodePopupHost.pid);
  former.close();
  for (const pid of leftByNode) process.kill(pid, 0);
  origin = await start();
  const listing = await call(origin, oldChat.token, { action: "tabs" });
  assert.equal(listing.isError ?? false, false, listing.content[0].text);
  assert.ok(listing.content[0].text.includes(oldTab.id), listing.content[0].text);
  const takenUp = await call(origin, oldChat.token, { engine: "farview", action: "endpoint", tab: oldTab.id });
  assert.equal(takenUp.isError ?? false, false, takenUp.content[0].text);
  const inheritedSecondary = JSON.parse(await readFile(join(inheritedFolder, "tabs", tab, "host.json"), "utf8"));
  assert.ok(takenUp.content[0].text.includes(`127.0.0.1 ${inheritedSecondary.agent}`));
  const { stdout: inheritedPage } = await runFile(agent, ["127.0.0.1", String(inheritedSecondary.agent), "look"], { timeout: 20000 });
  assert.match(inheritedPage, /Farview actually loaded this page/);
  assert.equal(JSON.parse(await readFile(primaryRecord, "utf8")).pid, primary.pid);
  const adoptedPopup = await call(origin, oldChat.token, { engine: "farview", action: "endpoint", tab: nodePopup.id });
  assert.equal(adoptedPopup.isError ?? false, false, adoptedPopup.content[0].text);
  assert.ok(adoptedPopup.content[0].text.includes(`127.0.0.1 ${nodePopupHost.agent}`));
  assert.equal(JSON.parse(await readFile(popupRecord, "utf8")).pid, nodePopupHost.pid);
  const nestedMessage = once(popupEvents, "nested-message", { signal: AbortSignal.timeout(12000) });
  const [nested] = await Promise.all([
    nestedMessage, runFile(agent, ["127.0.0.1", String(nodePopupHost.agent), "click:button"], { timeout: 15000 }),
  ]);
  assert.deepEqual(nested, ["/nested-message"], "the nested popup must post to the Node-created opener after handover");
  const closed = await call(origin, oldChat.token, { action: "close", tab: oldTab.id });
  assert.equal(closed.isError ?? false, false, closed.content[0].text);
  await assert.rejects(access(join(inheritedFolder, "tabs", tab)), { code: "ENOENT" });
  const preserved = await call(origin, b, { engine: "farview" });
  assert.equal(preserved.isError ?? false, false, preserved.content[0].text);
  const otherMetadata = await readFile(join(otherFolder, "tabs", "0", "host.json"));
  const unrelated = JSON.parse(otherMetadata).pid;
  const stale = join(inheritedFolder, "tabs", "99");
  await mkdir(stale);
  await writeFile(join(stale, "host.json"), otherMetadata);
  const archiveInherited = await fetch(origin + "/admin-api/sessions/" + encodeURIComponent(oldChat.key) + "/archive", { method: "POST" });
  assert.equal(archiveInherited.status, 200, await archiveInherited.text());
  await gone(inheritedFolder);
  // The PID can still name a zombie until this Node parent reaps its child.
  for (const pid of leftByNode) {
    const processState = await runFile("ps", ["-o", "stat=", "-p", String(pid)]).then(
      ({ stdout }) => stdout.trim(),
      error => { if (error.code === 1 && !error.stdout && !error.stderr) return ""; throw error; },
    );
    assert.ok(processState === "" || processState.startsWith("Z"), `inherited Farview ${pid} is still running (${processState})`);
    leftByNode.delete(pid);
  }
  process.kill(unrelated, 0);
  assert.equal(await readFile(join(otherFolder, "session"), "utf8"), otherKey);

  const reinstall = await session(origin, "Farview reinstall handover");
  await stop();
  const oldInstall = new FarviewTabs({
    dir: join(data, "browser", "farview"),
    config: () => ({ dir, host: join(dir, "bin", "host.exe"), agent, engine: "farview", sessions: [] }),
  });
  await oldInstall.choose(reinstall.key, "farview");
  const oldHost = await oldInstall.endpoint(reinstall.key);
  assert.ok(oldHost.pid);
  leftByNode.add(oldHost.pid);
  oldInstall.close();
  const binaryPath = join(dir, "bin", "host.exe");
  await copyFile(binaryPath, binaryPath + ".replacement");
  await rename(binaryPath + ".replacement", binaryPath);
  origin = await start();
  const reinstallRefused = await call(origin, reinstall.token, { engine: "farview", action: "endpoint" });
  assert.equal(reinstallRefused.isError, true, reinstallRefused.content[0].text);
  assert.match(reinstallRefused.content[0].text, /could not verify or stop the Farview host/);
  const reinstalled = await fetch(origin + "/admin-api/sessions/" + encodeURIComponent(reinstall.key) + "/archive", { method: "POST" });
  assert.equal(reinstalled.status, 200, await reinstalled.text());
  await call(origin, b, { action: "status" });
  const installHash = createHash("sha256").update(reinstall.key).digest("hex").slice(0, 24);
  const kept = join(data, "browser", "farview", installHash, "tabs", "0", "host.json");
  assert.equal(JSON.parse(await readFile(kept, "utf8")).pid, oldHost.pid);
  process.kill(oldHost.pid, 0);

} finally {
  server.close();
  await stop();
  for (const pid of leftByNode) {
    try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  await rm(data, { force: true, recursive: true });
}
