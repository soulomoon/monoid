import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { on, once } from "node:events";
import { readFile, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { askTab } from "../../../station/src/browser/farview-agent.ts";
import { adminCall, LineReader, writeLine } from "./e2e/member-door.ts";

const WebSocket = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");

export async function sitePasskeyFixture(data, events, chrome) {
  const host = "signin.fixture.test";
  const publicFile = join(data, "signin-fixture.crt");
  const privateFile = join(data, "signin-fixture.key");
  execFileSync("openssl", ["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=" + host,
    "-addext", "subjectAltName=DNS:" + host, "-keyout", privateFile, "-out", publicFile], { stdio: "ignore" });
  const cert = await readFile(publicFile);
  const spki = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const wrapper = join(data, "signin-fixture-chrome");
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(wrapper, `#!/bin/sh\nexec ${quote(chrome)} ${quote("--ignore-certificate-errors-spki-list=" + spki)} ${quote("--host-resolver-rules=MAP " + host + " 127.0.0.1")} "$@"\n`, { mode: 0o700 });
  const server = createServer({ cert, key: await readFile(privateFile) }, (req, res) => {
    if (!siteSigninPage(events, req, res)) res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, wrapper, origin: "https://" + host + ":" + server.address().port };
}

export const signInSlack = {
  id: "fixture-slack", kind: "slack", workspace: "team", enabled: true, slack: { botToken: "xoxb-fixture", teamId: "T_FIXTURE" },
};

export function signInSlackPage(events, req, res) {
  if (req.url !== "/slack-api/chat.postMessage") return false;
  assert.equal(req.headers.authorization, "Bearer xoxb-fixture");
  const chunks = [];
  req.on("data", part => chunks.push(part));
  req.once("end", () => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ts: "1700000001.000001" }));
    events.emit("external-signin", new URLSearchParams(Buffer.concat(chunks).toString()));
  });
  return true;
}

export function siteSigninPage(events, req, res) {
  if (req.url === "/site-signin") {
    events.emit("site-page");
    res.writeHead(200, { "content-type": "text/html" }).end(
      '<!doctype html><title>Sign-in fixture</title><form action="/site-signin-submit" method="post">' +
      '<input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password">' +
      '<button type="submit">Sign in</button></form>');
    return true;
  }
  if (req.url === "/site-signin-submit") {
    const body = [];
    req.on("data", chunk => body.push(chunk));
    req.on("end", () => {
      const fields = new URLSearchParams(Buffer.concat(body).toString());
      events.emit("site-login", [fields.get("username"), fields.get("password")]);
      res.writeHead(303, { location: "/site-signin-done", "set-cookie": "fixture_session=private-cookie; Path=/; HttpOnly" }).end();
    });
    return true;
  }
  if (req.url === "/site-signin-done" || req.url === "/site-passkey-register") {
    const passkey = req.socket.encrypted ? `<script>
window.fixtureRegister = async () => {
  try {
    const credential = await navigator.credentials.create({ publicKey: {
      rp: { id: location.hostname, name: "Fixture" }, challenge: new Uint8Array(32).fill(5),
      user: { id: new Uint8Array([1,2,3]), name: "fixture@example.com", displayName: "Fixture" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    }, signal: AbortSignal.timeout(2500) });
    await fetch("/site-passkey", { method: "POST", body: credential.id });
  } catch (e) {
    await fetch("/site-passkey", { method: "POST", body: String(e) + " focused=" + document.hasFocus() + " visibility=" + document.visibilityState });
  }
};
debugger;
fixtureRegister();
</script>` : "";
    res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Signed in</title>" + passkey);
    return true;
  }
  if (req.url === "/site-passkey-assert") {
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Passkey assertion fixture</title><script>
window.fixtureAssert = async () => {
  try {
    const credential = await navigator.credentials.get({
      publicKey: { rpId: location.hostname, challenge: new Uint8Array(32).fill(6), userVerification: "required" },
      signal: AbortSignal.timeout(2500),
    });
    await fetch("/site-passkey-asserted", { method: "POST", body: credential.id });
  } catch (e) {
    await fetch("/site-passkey-asserted", { method: "POST", body: e.name });
  }
};
</script>`);
    return true;
  }
  if (req.url === "/site-passkey-asserted") {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(204).end();
      events.emit("site-passkey-asserted", Buffer.concat(chunks).toString());
    });
    return true;
  }
  if (req.url === "/site-signin-held") {
    res.writeHead(200, { "content-type": "text/html" }).end(
      '<!doctype html><title>Held login fixture</title><form action="/site-signin-held-submit" method="post">' +
      '<input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password">' +
      '<button type="submit">Sign in</button></form>');
    return true;
  }
  if (req.url === "/site-signin-held-submit") {
    req.resume();
    req.once("end", () => events.emit("site-login-held", () => {
      if (!res.destroyed) res.writeHead(303, { location: "/site-signin-done" }).end();
    }));
    return true;
  }
  if (req.url === "/site-passkey") {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(204).end();
      events.emit("site-passkey", Buffer.concat(chunks).toString());
    });
    return true;
  }
  return false;
}

async function chromeTab(call, page, { evaluate, focusData, until } = {}) {
  const browser = await call("browser", { engine: "chrome" });
  const link = /DevTools for this chat: (ws:\/\/[^\s]+)/.exec(browser.content[0].text)?.[1];
  assert.ok(link, browser.content[0].text);
  const conn = new WebSocket(link, { handshakeTimeout: 8000 });
  let releaseFocus;
  await once(conn, "open");
  try {
    const replies = on(conn, "message", { signal: AbortSignal.timeout(8000) });
    try {
      conn.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url: "about:blank" } }));
      const command = async (id, method, params, sessionId) => {
        if (method) conn.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        for (;;) {
          const { value: [raw] } = await replies.next();
          const reply = JSON.parse(raw);
          if (reply.id !== id) continue;
          assert.ok(reply.result, JSON.stringify(reply));
          return reply.result;
        }
      };
      const { targetId } = await command(1);
      assert.ok(targetId);
      const { sessionId } = await command(2, "Target.attachToTarget", { targetId, flatten: true });
      await command(3, "Page.enable", {}, sessionId);
      if (focusData) releaseFocus = await focusChromeFixture(focusData, targetId);
      conn.send(JSON.stringify({ id: 4, method: "Page.navigate", params: { url: page }, sessionId }));
      for await (const [raw] of replies) {
        const reply = JSON.parse(raw);
        if (reply.id === 4) assert.ok(reply.result && !reply.result.errorText, JSON.stringify(reply));
        if (reply.method === "Page.loadEventFired" && reply.sessionId === sessionId) {
          if (evaluate) {
            await command(5, "Page.bringToFront", {}, sessionId);
            await command(6, "Runtime.evaluate", { expression: evaluate, awaitPromise: true }, sessionId);
          }
          if (until) await until;
          return targetId;
        }
      }
    } finally { await replies.return(); }
  } finally {
    releaseFocus?.();
    conn.close();
  }
}

function mcp(origin, token) {
  return async (name, args) => {
    const raw = await fetch(origin + "/mcp", { method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    assert.equal(raw.status, 200);
    return (await raw.json()).result;
  };
}

async function verifySharedPasskey(member, db, origin, page, data, call, events, credential) {
  async function assertion(inChat) {
    const heard = once(events, "site-passkey-asserted", { signal: AbortSignal.timeout(9000) });
    const [[id]] = await Promise.all([heard, chromeTab(inChat, page + "/site-passkey-assert", { evaluate: "fixtureAssert()", focusData: data })]);
    return id;
  }
  assert.equal(await assertion(call), credential, "a new tab in the same Chrome context can sign with the passkey");
  const response = await adminCall(member, "POST", "/sessions", {}, Buffer.from(JSON.stringify({ runtime: "claude", profile: "local", title: "Isolated passkey context" })));
  assert.equal(response.status, 200, response.body);
  const { key } = JSON.parse(response.body);
  const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(key);
  assert.match(await assertion(mcp(origin, token)), /^(AbortError|NotAllowedError|TimeoutError)$/, "a different context cannot sign with that passkey");
}

async function chromeCookies(call, update) {
  const browser = await call("browser", { engine: "chrome" });
  const url = /DevTools for this chat: (ws:\/\/[^\s]+)/.exec(browser.content[0].text)?.[1];
  assert.ok(url, browser.content[0].text);
  const socket = new WebSocket(url, { handshakeTimeout: 8000 });
  const received = on(socket, "message", { signal: AbortSignal.timeout(8000) });
  try {
    await once(socket, "open");
    socket.send(JSON.stringify(update
      ? { id: 1, method: "Storage.setCookies", params: { cookies: [update] } }
      : { id: 1, method: "Storage.getCookies" }));
    for await (const [raw] of received) {
      const message = JSON.parse(raw);
      if (message.id === 1) {
        if (update) {
          assert.ok(message.result && !message.error, "Chrome wrote the refreshed fixture cookie");
          return;
        }
        assert.ok(Array.isArray(message.result?.cookies), "Chrome returned the chat's cookies");
        return message.result.cookies;
      }
    }
    throw new Error("Chrome did not answer Storage.getCookies");
  } finally {
    await received.return();
    socket.close();
  }
}

async function farviewCookies(call, update) {
  const browser = await call("browser", { engine: "farview" });
  const port = Number(/\(agent port (\d+)\)/.exec(browser.content[0].text)?.[1]);
  assert.ok(port > 0, browser.content[0].text);
  const response = await askTab(port, { kind: "cookies", verb: update ? "set" : "get", arg: update ? JSON.stringify([update]) : "" });
  assert.equal(response.kind, "value");
  if (update) assert.doesNotMatch(response.value, /^error:/);
  else return JSON.parse(response.value);
}

async function verifyBrowserGrant({ member, other, origin, data, db, site, item, ungranted, engine, events, passkeyPage, credential }) {
  const opened = await adminCall(member, "POST", "/sessions", {}, Buffer.from(JSON.stringify({
    runtime: "claude", profile: "local", title: "Browser grant recipient",
  })));
  assert.equal(opened.status, 200, opened.body);
  const { key: session } = JSON.parse(opened.body);
  const thread = await adminCall(member, "POST", "/threads", {}, Buffer.from(JSON.stringify({ session, title: "Browser grant" })));
  assert.ok(thread.status >= 200 && thread.status < 300, thread.body);
  const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(session);
  const recipient = mcp(origin, token);
  const cookies = engine === "chrome" ? chromeCookies : farviewCookies;
  const signedIn = async () => (await cookies(recipient)).some(cookie => cookie.name === "fixture_session");
  assert.equal(await signedIn(), false, "a fresh chat has none of the saved cookies");
  const ask = async () => {
    const output = await recipient("secret_use", { item, mode: "browser", hosts: [site], reason: "Reuse the local sign-in fixture" });
    assert.equal(output.isError ?? false, false, output.content[0].text);
    const request = /request (r_[A-Z0-9]+)/.exec(output.content[0].text)?.[1];
    assert.ok(request, output.content[0].text);
    return request;
  };
  const approve = (conn, request, timeout) => adminCall(conn, "POST", "/vault/plain/grants", {},
    Buffer.from(JSON.stringify({ request, scope: "hour", ...(timeout ? { timeout } : {}) })));
  const waitClean = async (request) => {
    const path = join(data, "browser", "contexts.json");
    const changes = watch(join(data, "browser"), { signal: AbortSignal.timeout(15000) });
    let next = changes.next();
    try {
      for (;;) {
        const ledger = JSON.parse(await readFile(path, "utf8"));
        if (!(ledger.signedIn[session] ?? []).some(row => row.request === request)) return;
        await next;
        next = changes.next();
      }
    } finally { await changes.return(); }
  };
  const timed = await ask();
  assert.equal((await approve(other, timed)).status, 409);
  assert.equal(await signedIn(), false, "another member cannot install the sign-in");
  const approved = await approve(member, timed, { kind: "fixed", seconds: 5 });
  assert.equal(approved.status, 200, approved.body);
  assert.equal(await signedIn(), true);
  const persisted = JSON.parse(await readFile(join(data, "browser", "contexts.json"), "utf8"));
  assert.deepEqual(persisted.signedIn[session].find(row => row.request === timed).sites, [site]);
  assert.ok(!JSON.stringify(persisted).includes("private-cookie"));
  const shell = await recipient("secret_run", { grant: timed, command: "true" });
  assert.equal(shell.isError, true, "browser authorization cannot run shell commands");
  const stream = await member.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events?noping=1", headers: {} });
  await stream.finish();
  const reader = new LineReader(stream);
  assert.equal((await reader.line()).status, 200);
  const version = db.prepare("SELECT version FROM vault_plain WHERE ws='team' AND id=?").get(item).version;
  await cookies(recipient, { name: "fixture_session", value: "local-renewed", domain: site, path: "/" });
  await waitClean(timed);
  const renewalDeadline = once(AbortSignal.timeout(10000), "abort").then(() => assert.fail("vault renewal was not told to its owner"));
  let buffer = "";
  let event;
  while (!event) {
    const chunk = await Promise.race([reader.chunk(), renewalDeadline]);
    assert.ok(chunk, "vault owner's event stream ended");
    buffer += chunk.toString("utf8");
    let end;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      if (!frame.includes("event: vault-plain")) continue;
      const row = JSON.parse(frame.find(line => line.startsWith("data: ")).slice(6));
      if (row.id === item && row.version === version + 1) event = row;
    }
  }
  assert.equal(event.fields, undefined, "the renewal event carries no credentials");
  assert.deepEqual({ ...db.prepare("SELECT item, session, kind, detail FROM vault_audit WHERE ws='team' AND request=?").get(timed) },
    { item, session, kind: "renewed", detail: "" });
  assert.equal(await signedIn(), false, "expiry removes the granted cookies");
  const renewed = JSON.parse(db.prepare("SELECT json_extract(body,'$.fields.cookies') AS value FROM vault_plain WHERE ws='team' AND id=?").get(item).value);
  assert.equal((renewed.cookies ?? renewed).find(cookie => cookie.name === "fixture_session")?.value, "local-renewed");
  assert.equal((await cookies(ungranted)).some(cookie => cookie.name === "fixture_session"), true,
    "cleanup does not affect the different chat's original state");

  const live = await ask();
  assert.equal((await approve(member, live)).status, 200);
  assert.equal(await signedIn(), true);
  if (engine === "farview") {
    assert.ok((await chromeCookies(recipient)).some(cookie => cookie.name === "fixture_session" && cookie.value === "local-renewed"),
      "a first switch to Chrome restores the chat's still-approved Farview sign-in");
  }
  const challenge = async () => {
    const observed = once(events, "site-passkey-asserted", { signal: AbortSignal.timeout(9000) });
    const [[id]] = await Promise.all([observed,
      chromeTab(recipient, passkeyPage + "/site-passkey-assert", { evaluate: "fixtureAssert()", focusData: data })]);
    return id;
  };
  if (credential) assert.equal(await challenge(), credential, "the recipient's page can use the granted passkey");
  const current = JSON.parse(db.prepare("SELECT body FROM vault_plain WHERE ws='team' AND id=?").get(item).body);
  const deleted = await adminCall(member, "PUT", "/vault/plain", {}, Buffer.from(JSON.stringify({
    id: item, version: current.version + 1, kind: "browser", at: Math.floor(Date.now() / 1000), deleted: true,
  })));
  assert.equal(deleted.status, 200, deleted.body);
  await waitClean(live);
  if (engine === "farview") {
    assert.equal((await chromeCookies(recipient)).some(cookie => cookie.name === "fixture_session"), false,
      "revocation also clears the grant from Chrome");
  }
  assert.equal(await signedIn(), false, "deleting the item revokes the cookies already installed");
  if (credential) assert.match(await challenge(), /^(AbortError|NotAllowedError|TimeoutError)$/,
    "the same browser cannot use the removed passkey");
}

async function verifyArchivedSignin(member, db, data, origin, session, call, page, events) {
  const archive = async () => {
    const response = await fetch(origin + "/admin-api/sessions/" + encodeURIComponent(session) + "/archive", { method: "POST" });
    assert.equal(response.status, 200, await response.text());
  };
  const restore = async () => {
    const response = await adminCall(member, "DELETE", "/sessions/" + encodeURIComponent(session) + "/archive");
    assert.equal(response.status, 200, response.body);
  };
  const ask = async route => {
    const tab = await chromeTab(call, page + route);
    const result = await call("sign_in", { site: new URL(page).hostname, tab, reason: "Archive fixture" });
    assert.equal(result.isError ?? false, false, result.content[0].text);
    return signinState(db, data, session, "pending");
  };
  const ended = async expected => {
    const row = await signinState(db, data, session, "ended");
    assert.equal(row.id, expected.id);
    const card = JSON.parse(row.body);
    assert.ok(db.prepare("SELECT 1 FROM closed_cards c JOIN entries e ON e.thread=c.thread AND e.n=c.n WHERE e.thread=? AND e.ts=?").get(card.thread, card.cardTs));
  };
  const pending = await ask("/site-signin");
  await archive();
  await ended(pending);
  await restore();
  const held = await ask("/site-signin-held");
  assert.notEqual(held.id, pending.id, "restoring the chat does not revive its old request");
  const submitted = once(events, "site-login-held", { signal: AbortSignal.timeout(15000) });
  void submitted.catch(() => {});
  const request = adminCall(member, "POST", "/browser/sign-ins/" + held.id + "/fill", {},
    Buffer.from(JSON.stringify({ username: "fixture", password: "local-only" })));
  const [filled, [release]] = await Promise.all([request, submitted]);
  assert.equal(filled.status, 200, filled.body);
  try {
    await signinState(db, data, session, "filling");
    await archive();
    await ended(held);
  } finally { release(); }
  await restore();
  const newAsk = await ask("/site-signin");
  assert.notEqual(newAsk.id, held.id);
  assert.equal(db.prepare("SELECT status FROM signin_asks WHERE id=?").get(held.id).status, "ended");
}

async function signinState(db, data, session, wanted, ready = () => true) {
  const watcher = watch(data, { signal: AbortSignal.timeout(12000) });
  try {
    for (;;) {
      const row = db.prepare("SELECT id,status,body FROM signin_asks WHERE session=? ORDER BY rowid DESC LIMIT 1").get(session);
      if (row?.status === wanted && ready(row)) return row;
      await watcher.next().catch(err => { throw new Error(`Waiting for ${wanted}, last state ${row?.status}`, { cause: err }); });
    }
  } finally { await watcher.return(); }
}

export async function verifyExternalSignin({ member, other, origin, page, data, events }) {
  const opened = await adminCall(member, "POST", "/sessions", {}, Buffer.from(JSON.stringify({
    runtime: "claude", profile: "local", title: "Slack sign-in fixture",
  })));
  assert.equal(opened.status, 200, opened.body);
  const { key } = JSON.parse(opened.body);
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  try {
    const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(key);
    const via = "slack:" + signInSlack.id + ":U_FIXTURE";
    db.prepare("UPDATE sessions SET created_by=?,connect=? WHERE key=?").run(via, signInSlack.id, key);
    db.prepare("INSERT INTO session_creators(session_key,email_lower,sub) VALUES (?,?,?) ON CONFLICT(session_key) DO UPDATE SET email_lower=excluded.email_lower").run(key, "lin@example.com", "user-lin");
    const thread = db.prepare("INSERT INTO threads(surface,channel,thread_ts,created_by,created_at,home) VALUES ('slack:T_FIXTURE','C_FIXTURE','1700000000.000001',?,?,?) RETURNING id").get(via, Date.now(), key).id;
    db.prepare("INSERT INTO thread_sessions (thread,session,connect,joined_at) VALUES (?,?,?,?)").run(thread, key, signInSlack.id, Date.now());
    const newerThread = db.prepare("INSERT INTO threads(surface,channel,thread_ts,created_by,created_at,home) VALUES ('slack:T_FIXTURE','C_OTHER','1700000000.000002',?,?,?) RETURNING id").get(via, Date.now(), key).id;
    db.prepare("INSERT INTO thread_sessions (thread,session,connect,joined_at) VALUES (?,?,?,?)").run(newerThread, key, signInSlack.id, Date.now() + 1);
    db.prepare("INSERT INTO deliveries(thread,n,session,delivered_at) VALUES (?,1,?,?),(?,1,?,?)").run(newerThread, key, Date.now(), thread, key, Date.now());
    const call = mcp(origin, token);
    const tab = await chromeTab(call, page + "/site-signin");
    const posted = once(events, "external-signin", { signal: AbortSignal.timeout(12000) });
    const [answer, [message]] = await Promise.all([call("sign_in", { site: new URL(page).hostname, tab, reason: "Slack fixture" }), posted]);
    assert.equal(answer.isError ?? false, false, answer.content[0].text);
    assert.match(answer.content[0].text, /Asked lin@example.com/);
    assert.equal(message.get("channel"), "C_FIXTURE");
    assert.equal(message.get("thread_ts"), "1700000000.000001");
    const pages = JSON.parse(await readFile(join(data, "mesh/cloud.json"), "utf8"));
    const link = `${pages.origin}/w/${pages.workspace}/s/${pages.station}/screen/${encodeURIComponent("browser:" + tab)}`;
    assert.match(message.get("text"), /Open this screen in still\.fail/);
    assert.ok(message.get("text").includes(link), message.get("text"));
    assert.equal(message.has("blocks"), false);
    const row = await signinState(db, data, key, "pending");
    assert.equal(JSON.parse(row.body).external, true);
    assert.equal((await adminCall(other, "POST", "/browser/sign-ins/" + row.id + "/deny")).status, 409);
    assert.equal((await adminCall(member, "POST", "/browser/sign-ins/" + row.id + "/deny")).status, 200);
  } finally { db.close(); }
}

// Keep the test page focused through navigation on the isolated fixture Chrome.
// The agents' DevTools gate cannot activate a user's browser tab.
async function focusChromeFixture(data, targetId) {
  const [port] = (await readFile(join(data, "browser", "profile", "DevToolsActivePort"), "utf8")).split("\n");
  const native = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${targetId}`, { handshakeTimeout: 8000 });
  try {
    await once(native, "open");
    const received = once(native, "message", { signal: AbortSignal.timeout(8000) });
    native.send(JSON.stringify({ id: 1, method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } }));
    const [raw] = await received;
    const message = JSON.parse(raw);
    assert.equal(message.id, 1);
    assert.ok(message.result, JSON.stringify(message));
    return () => native.close();
  } catch (error) {
    native.close();
    throw error;
  }
}

async function verifyOrdinaryPasskeys(member, origin, page, data, events) {
  const response = await adminCall(member, "POST", "/sessions", {}, Buffer.from(JSON.stringify({
    runtime: "claude", profile: "local", title: "Passkey before sign-in",
  })));
  assert.equal(response.status, 200, response.body);
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try {
    const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(JSON.parse(response.body).key);
    const call = mcp(origin, token);
    const registered = once(events, "site-passkey", { signal: AbortSignal.timeout(9000) });
    const [[credential]] = await Promise.all([registered, chromeTab(call, page + "/site-passkey-register", { focusData: data, until: registered })]);
    assert.match(credential, /^[A-Za-z0-9_-]{16,}$/, "a visible Chrome page can register while it loads before sign_in");
    await verifySharedPasskey(member, db, origin, page, data, call, events, credential);
  } finally { db.close(); }
}

export async function verifySiteSignin({ member, other, origin, page: httpPage, passkeyOrigin, data, events, farview }) {
  if (passkeyOrigin) await verifyOrdinaryPasskeys(member, origin, passkeyOrigin, data, events);
  for (const engine of farview ? ["chrome", "farview"] : ["chrome"]) {
    const passkeyExpected = engine === "chrome" && !!passkeyOrigin;
    const page = passkeyExpected ? passkeyOrigin : httpPage;
    const opened = await adminCall(member, "POST", "/sessions", { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ runtime: "claude", profile: "local", title: engine + " sign-in fixture" })));
    assert.equal(opened.status, 200, opened.body);
    const { key: session } = JSON.parse(opened.body);
    const thread = await adminCall(member, "POST", "/threads", { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ session, title: "Sign-in fixture" })));
    assert.ok(thread.status >= 200 && thread.status < 300, thread.body);
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(session);
    const call = mcp(origin, token);
    let releaseFocus;
    try {
      const sawPage = once(events, "site-page", { signal: AbortSignal.timeout(8000) });
      void sawPage.catch(() => {});
      const tab = engine === "chrome"
        ? await chromeTab(call, page + "/site-signin")
        : /Opened (fv_[a-z0-9_]+) on/.exec((await call("browser", { engine, action: "open", url: page + "/site-signin" })).content[0].text)?.[1];
      assert.ok(tab);
      const request = { site: new URL(page).hostname, tab, reason: "Sign in to the local fixture" };
      await sawPage.catch(err => { throw new Error(`No page load in ${engine} on tab ${tab}`, { cause: err }); });
      const asked = await call("sign_in", request);
      assert.equal(asked.isError ?? false, false, asked.content[0].text);
      assert.match(asked.content[0].text, /Asked lin@example.com to sign in/);
      const row = await signinState(db, data, session, "pending");
      const saved = JSON.parse(row.body);
      assert.equal(saved.tab, tab);
      assert.equal(saved.origin, page);
      const selected = db.prepare("SELECT card FROM entries WHERE thread=? AND ts=?").get(saved.thread, saved.cardTs);
      assert.deepEqual(JSON.parse(selected.card).signin.screen, "browser:" + tab);
      const path = "/browser/sign-ins/" + row.id;
      const action = (conn, verb, args) => adminCall(conn, "POST", path + "/" + verb,
        { "content-type": "application/json" }, Buffer.from(JSON.stringify(args)));
      assert.equal((await action(other, "deny", {})).status, 409);
      assert.equal((await call("sign_in", { site: request.site, stuck: "Use the card", tab })).isError ?? false, false);
      await signinState(db, data, session, "person");
      if (engine === "farview") {
        const rule = await action(member, "fill-for", { site: page, rule: { uri: page, match: 1 }, password: "unused" });
        assert.equal(rule.status, 409, rule.body);
        assert.equal(JSON.parse(rule.body).code, "signin_farview_unsupported");
      }
      const submitted = once(events, "site-login", { signal: AbortSignal.timeout(18000) });
      void submitted.catch(() => {});
      const registered = passkeyExpected ? once(events, "site-passkey", { signal: AbortSignal.timeout(12000) }) : null;
      void registered?.catch(() => {});
      if (passkeyExpected) releaseFocus = await focusChromeFixture(data, tab);
      const keep = engine === "chrome";
      const filled = await action(member, engine === "chrome" ? "fill-for" : "fill", {
        username: "fixture", password: "local-only", keep, site: page, rule: { uri: page, match: 1 },
      });
      assert.equal(filled.status, 200, filled.body);
      const [payload] = await submitted.catch(err => {
        const ask = db.prepare("SELECT status, json_extract(body, '$.why') AS why FROM signin_asks WHERE id=?").get(row.id);
        throw new Error(`No form submission in ${engine}, request is ${ask?.status} (${ask?.why})`, { cause: err });
      });
      assert.deepEqual(payload, ["fixture", "local-only"]);
      const credential = registered ? (await registered)[0] : "";
      releaseFocus?.();
      if (passkeyExpected) {
        assert.match(credential, /^[a-zA-Z0-9_-]{20,}$/);
        await verifySharedPasskey(member, db, origin, page, data, call, events, credential);
      }
      const finished = await signinState(db, data, session, "left");
      assert.doesNotMatch(finished.body, /local-only/);
      const done = await call("sign_in", { site: request.site, done: true });
      assert.equal(done.isError ?? false, false, done.content[0].text);
      const closed = await signinState(db, data, session, "done");
      if (keep) {
        const { save: approval } = JSON.parse(closed.body);
        assert.match(approval, /^r_/);
        const pending = db.prepare("SELECT body FROM vault_requests WHERE ws=? AND id=?").get("team", approval);
        assert.doesNotMatch(pending.body, /private-cookie|local-only|privateKey/);
        const approve = conn => adminCall(conn, "POST", "/vault/plain/saves",
          { "content-type": "application/json" }, Buffer.from(JSON.stringify({ request: approval })));
        assert.equal((await approve(other)).status, 409);
        const approved = await approve(member);
        assert.equal(approved.status, 200, approved.body);
        await signinState(db, data, session, "done", row => {
          if (row.id !== closed.id || JSON.parse(row.body).kept !== "granted") return false;
          const stored = JSON.parse(row.body);
          const latest = db.prepare("SELECT card FROM entries WHERE thread=? AND kind='edit' AND target=(SELECT n FROM entries WHERE thread=? AND ts=?) ORDER BY n DESC LIMIT 1").get(stored.thread, stored.thread, stored.cardTs);
          return latest && JSON.parse(latest.card).signin.outcome.kept === "granted";
        });
        const items = db.prepare("SELECT json_extract(body,'$.fields') AS fields FROM vault_plain WHERE ws=? AND owner=?").all("team", "lin@example.com");
        const fields = items.map(item => JSON.parse(item.fields)).find(item => item.cookies);
        const state = JSON.parse(fields.cookies);
        const cookies = Array.isArray(state) ? state : state.cookies;
        assert.ok(cookies.some(cookie => cookie.name === "fixture_session" && cookie.value === "private-cookie"));
        if (passkeyExpected) {
          assert.equal(state.passkeys.length, 1);
          assert.equal(state.passkeys[0].rpId, request.site);
          assert.equal(state.passkeys[0].credentialId.replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_"), credential);
        }
      }
      const direct = { kind: "browser", name: "Browser save fixture", about: "Local test site", reason: "Keep the current sign-in", hosts: [request.site] };
      const supplied = await call("secret_save", { ...direct, value: "this tool cannot supply cookie data" });
      assert.equal(supplied.isError, true, supplied.content[0].text);
      assert.match(supplied.content[0].text, /read from the browser/);
      const save = await call("secret_save", direct);
      assert.equal(save.isError ?? false, false, `${engine}: ${save.content[0].text}`);
      const approval = /request (r_[A-Z0-9]+)/.exec(save.content[0].text)?.[1];
      assert.ok(approval, save.content[0].text);
      const pending = db.prepare("SELECT body FROM vault_requests WHERE ws='team' AND id=?").get(approval);
      assert.doesNotMatch(pending.body, /private-cookie|local-only|privateKey/);
      assert.equal(JSON.parse(pending.body).save.typed, undefined);
      const denied = await adminCall(other, "POST", "/vault/plain/saves", {}, Buffer.from(JSON.stringify({ request: approval })));
      assert.equal(denied.status, 409, denied.body);
      const approved = await adminCall(member, "POST", "/vault/plain/saves", {}, Buffer.from(JSON.stringify({ request: approval })));
      assert.equal(approved.status, 200, approved.body);
      const kept = db.prepare("SELECT id, json_extract(body,'$.fields.cookies') AS value FROM vault_plain WHERE ws='team' AND owner=? AND json_extract(body,'$.name')=? ORDER BY rowid DESC LIMIT 1").get("lin@example.com", direct.name);
      const snapshot = JSON.parse(kept.value);
      assert.ok((snapshot.cookies ?? snapshot).some(cookie => cookie.name === "fixture_session" && cookie.value === "private-cookie"));
      await verifyBrowserGrant({ member, other, origin, data, db, site: request.site, item: kept.id, ungranted: call, engine,
        events, passkeyPage: page, credential });
      if (engine === "chrome") {
        await verifyArchivedSignin(member, db, data, origin, session, call, page, events);
      }
    } finally {
      releaseFocus?.();
      db.close();
    }
  }
}
