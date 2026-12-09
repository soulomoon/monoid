import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { on, once } from "node:events";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const WebSocket = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const run = promisify(execFile);
const host = "handover.fixture.test";

async function browserSocket(origin, token, use) {
  const reply = await fetch(origin + "/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser", arguments: { engine: "chrome" } } }) });
  assert.equal(reply.status, 200);
  const result = (await reply.json()).result;
  const address = /DevTools for this chat: (ws:\/\/[^\s]+)/.exec(result.content[0].text)?.[1];
  assert.ok(address, result.content[0].text);
  const socket = new WebSocket(address, { handshakeTimeout: 8000 });
  const replies = on(socket, "message", { signal: AbortSignal.timeout(10000) });
  try {
    await once(socket, "open");
    let id = 0;
    return await use(async (method, params = {}) => {
      id++;
      socket.send(JSON.stringify({ id, method, params }));
      for (;;) {
        const { value: [wire] } = await replies.next();
        const message = JSON.parse(wire);
        if (message.id !== id) continue;
        assert.ok(message.result, JSON.stringify(message));
        return message.result;
      }
    });
  } finally {
    await replies.return();
    socket.close();
  }
}

export async function chromeHandoverBefore(origin, data, profile = "local") {
  const response = await fetch(origin + "/admin-api/sessions", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Browser handover fixture", profile, runtime: "claude" }) });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const { key } = JSON.parse(body);
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  let token;
  try { ({ token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(key)); }
  finally { db.close(); }
  const targetId = await browserSocket(origin, token, async send => {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    await send("Storage.setCookies", { cookies: [{ name: "handover_fixture", value: "fixture", domain: host, path: "/" }] });
    return targetId;
  });
  const state = JSON.parse(await readFile(join(data, "browser", "state.json"), "utf8"));
  assert.ok(state.running?.pid > 1 && state.running?.ws);
  return { token, targetId, process: state.running };
}

export async function chromeHandoverAfter(origin, data, before) {
  const state = JSON.parse(await readFile(join(data, "browser", "state.json"), "utf8"));
  assert.equal(state.running.pid, before.process.pid);
  assert.equal(state.running.ws, before.process.ws);
  const live = await fetch(`http://127.0.0.1:${before.process.port}/json/version`, { signal: AbortSignal.timeout(2000) });
  assert.equal(live.status, 200, "Chrome stayed alive while the station handed over");
  assert.equal((await live.json()).webSocketDebuggerUrl, before.process.ws);
  await browserSocket(origin, before.token, async send => {
    const { targetInfos } = await send("Target.getTargets");
    assert.ok(targetInfos.some(target => target.targetId === before.targetId), "the original Chrome tab was adopted");
    const { cookies } = await send("Storage.getCookies");
    assert.ok(cookies.some(cookie => cookie.name === "handover_fixture" && cookie.value === "fixture"), "the chat kept its browser context");
  });
  console.log("Chrome PID, DevTools address, tab ID and scoped cookie survived the launcher handover");
}

export async function closeFixtureChrome(before) {
  if (!before) return;
  // This endpoint was opened by the disposable station launched by this test.
  const socket = new WebSocket(before.process.ws, { handshakeTimeout: 1000 });
  try {
    await once(socket, "open");
    const ended = once(socket, "close", { signal: AbortSignal.timeout(3000) });
    socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    await ended;
  }
  catch (error) { if (error.code !== "ECONNREFUSED") throw error; }
  finally { socket.terminate(); }
  // DevTools closes before Chrome finishes writing profile files. An adopted
  // process is no longer our child, so wait for its exit through the OS.
  const signal = AbortSignal.timeout(5000);
  for (;;) {
    try {
      const { stdout } = await run("ps", ["-o", "stat=", "-p", String(before.process.pid)], { signal });
      if (stdout.trim().startsWith("Z")) return;
    } catch (error) {
      if (error.code === 1) return;
      throw error;
    }
    await delay(25, undefined, { signal });
  }
}
