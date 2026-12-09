// The agents' door: /mcp to the endpoint, /jobs/notify to the jobs, /health; closing waits for the calls it has.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { mcpSocket, mcpUnixUrl, openAgentsDoor } from "../src/tools/http.ts";
import { McpEndpoint } from "../src/tools/mcp.ts";
import { settle } from "./hub-fakes.ts";

test("the agents' door answers /mcp, /jobs/notify and /health, and finishes its calls when closed", async () => {
  let release: () => void = () => {};
  const slow = new Promise<void>((r) => (release = r));
  let arrived: () => void = () => {};
  const called = new Promise<void>((r) => (arrived = r));
  const mcp = new McpEndpoint((t) => (t === "tok" ? "s1" : undefined), [
    { name: "wait", description: "", inputSchema: {}, run: async (key) => (arrived(), await slow, `done ${key}`) },
  ]);
  const said: string[] = [];
  const door = await openAgentsDoor({ port: 0 }, mcp, (auth, body) => {
    if (auth !== "Bearer job") return { status: 400, body: { error: "unknown job token" } };
    said.push(body.toString());
    return { status: 200, body: { ok: true } };
  });
  const base = `http://127.0.0.1:${door.port}`;
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true });
  assert.equal((await fetch(`${base}/nothing`)).status, 404);
  const notify = await fetch(`${base}/jobs/notify`, { method: "POST", headers: { authorization: "Bearer job" }, body: "built" });
  assert.deepEqual([notify.status, said], [200, ["built"]]);
  assert.equal((await fetch(`${base}/jobs/notify`, { method: "POST", headers: { authorization: "Bearer job" }, body: "x".repeat(70_000) })).status, 400);
  assert.equal((await fetch(door.url, { method: "POST", body: "{}" })).status, 401);
  const call = fetch(door.url, {
    method: "POST",
    headers: { authorization: "Bearer tok", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait", arguments: {} } }),
  });
  // Closed once the door has the call (not on a guess of how long it takes to get there: a busy machine took longer,
  // and the call came to a door already closed).
  await called;
  let closed = false;
  const closing = door.close().then(() => (closed = true));
  // What is queued runs (closing it with no call under way ends there): still open while the call is.
  await settle();
  assert.equal(closed, false);
  release();
  const answer: any = await (await call).json();
  assert.equal(answer.result.content[0].text, "done s1");
  await closing;
  await assert.rejects(fetch(`${base}/health`));
});

test("a disconnected tool request cancels its waiting read", async () => {
  const called = Promise.withResolvers<AbortSignal | undefined>(), stopped = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>(), controller = new AbortController();
  const mcp = new McpEndpoint(() => "s1", [{ name: "read", description: "", inputSchema: {},
    run: async (_key, _args, signal?: AbortSignal) => {
      signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
      called.resolve(signal);
      await release.promise;
      return "done";
    } }]);
  const door = await openAgentsDoor({ port: 0 }, mcp, () => ({ status: 404, body: undefined }));
  try {
    const call = fetch(door.url, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: {} } }),
      signal: controller.signal });
    const rejected = assert.rejects(call);
    const signal = await called.promise;
    assert.ok(signal, "a waiting tool receives its request's cancellation signal");
    controller.abort();
    await rejected;
    await stopped.promise;
    assert.equal(signal.aborted, true);
  } finally {
    controller.abort();
    release.resolve();
    await door.close();
  }
});

test("door.close rejects new keep-alive requests with 503 + Connection: close while draining", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const mcp = new McpEndpoint(() => "s1", [{
    name: "hold",
    description: "",
    inputSchema: {},
    run: async () => {
      calls++;
      started.resolve();
      await release.promise;
      return "ok";
    },
  }]);
  const door = await openAgentsDoor({ port: 0 }, mcp, () => ({ status: 404, body: undefined }));
  const sockA = createConnection({ host: "127.0.0.1", port: door.port });
  const sockB = createConnection({ host: "127.0.0.1", port: door.port });
  try {
    await Promise.all([
      new Promise<void>((resolve, reject) => { sockA.once("connect", resolve); sockA.once("error", reject); }),
      new Promise<void>((resolve, reject) => { sockB.once("connect", resolve); sockB.once("error", reject); }),
    ]);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold", arguments: {} } });
    const req = `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${door.port}\r\nAuthorization: Bearer tok\r\nContent-Type: application/json\r\nConnection: keep-alive\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    let chunksA = "";
    let chunksB = "";
    const doneA = Promise.withResolvers<void>();
    const doneB = Promise.withResolvers<void>();
    sockA.on("data", (d) => { chunksA += d.toString("utf8"); });
    sockA.once("end", () => doneA.resolve());
    sockA.once("close", () => doneA.resolve());
    sockB.on("data", (d) => { chunksB += d.toString("utf8"); });
    sockB.once("end", () => doneB.resolve());
    sockB.once("close", () => doneB.resolve());

    // Start an in-flight call on sockA and a half-sent request on sockB so sockB stays open across closeIdleConnections().
    sockA.write(req);
    await started.promise;
    const split = req.indexOf("\r\n");
    sockB.write(req.slice(0, split));
    await settle();

    const closing = door.close(5_000);
    // Finish sending sockB's request after close() has begun: must get 503 + Connection: close immediately.
    sockB.write(req.slice(split));
    await doneB.promise;
    assert.match(chunksB, /HTTP\/1\.1 503 Service Unavailable[\s\S]*connection: close[\s\S]*station is closing/i);
    assert.equal(calls, 1, "a request arriving after close() must not invoke MCP");

    release.resolve();
    await closing;
    await doneA.promise;
    assert.match(chunksA, /HTTP\/1\.1 200 OK[\s\S]*connection: close/i);
  } finally {
    sockA.destroy();
    sockB.destroy();
    release.resolve();
    await door.close(0);
  }
});

test("door.close aborts a never-returning in-flight MCP call with 503 + Connection: close so handover finishes before launcher kill", async () => {
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const mcp = new McpEndpoint(() => "s1", [{
    name: "hang",
    description: "",
    inputSchema: {},
    run: async (_key, _args, signal?: AbortSignal) => {
      started.resolve();
      signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
      // Never resolves on its own, matching a wedged upstream tool call.
      return await new Promise<string>(() => {});
    },
  }]);
  const door = await openAgentsDoor({ port: 0 }, mcp, () => ({ status: 404, body: undefined }));
  const call = fetch(door.url, {
    method: "POST",
    headers: { authorization: "Bearer tok", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hang", arguments: {} } }),
  });
  await started.promise;

  // Short grace timeout must abort the hanging call, answer the caller with an explicit 503 + Connection: close,
  // and let door.close() resolve even though the tool promise never settles on its own.
  await door.close(50);
  await aborted.promise;

  const res = await call;
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("connection")?.toLowerCase(), "close");
  assert.match(await res.text(), /station is closing/i);
});

test("door.close closes pre-connected sockets immediately when idle", async () => {
  const door = await openAgentsDoor({ port: 0 }, new McpEndpoint(() => "s1", []), () => ({ status: 404, body: undefined }));
  const sock = createConnection({ host: "127.0.0.1", port: door.port });
  try {
    await new Promise<void>((resolve, reject) => { sock.once("connect", resolve); sock.once("error", reject); });
    sock.on("error", () => {});
    await settle();
    const closed = new Promise<void>((resolve) => {
      sock.once("close", () => resolve());
      sock.once("end", () => resolve());
    });
    await door.close(0);
    await wall.within(2_000, closed, "pre-connected socket stayed open after idle door.close()");
  } finally {
    sock.destroy();
    await door.close(0);
  }
});

test("agents' door optional 0o600 Unix socket serves only /mcp, survives handover replacement, and unlinks cleanly on stop", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join("/tmp", "door-unix-"));
  const sockPath = mcpSocket(dir);
  assert.equal(mcpUnixUrl(dir), `unix://${sockPath}`);
  const requestUnix = (path: string, method: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ socketPath: sockPath, path, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(body);
    });
  try {
    const mcp1 = new McpEndpoint((t) => (t === "tok-1" ? "s1" : undefined), [
      { name: "who", description: "", inputSchema: {}, run: async () => "door-1" },
    ]);
    const mcp2 = new McpEndpoint((t) => (t === "tok-2" ? "s2" : undefined), [
      { name: "who", description: "", inputSchema: {}, run: async () => "door-2" },
    ]);
    const door1 = await openAgentsDoor({ port: 0 }, mcp1, () => ({ status: 200, body: { ok: true } }), () => null, () => [], () => ({ status: 200, body: { ok: true } }), sockPath);
    try {
      assert.equal(door1.unixSocket, sockPath);
      assert.equal(lstatSync(sockPath).isSocket(), true);
      assert.equal(statSync(sockPath).mode & 0o777, 0o600, "mcp.sock must be 0o600");

      const callBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "who", arguments: {} } });
      const ok = await requestUnix("/mcp", "POST", { Host: "localhost", Authorization: "Bearer tok-1", "Content-Type": "application/json" }, callBody);
      assert.equal(ok.status, 200);
      assert.equal(JSON.parse(ok.body).result.content[0].text, "door-1");

      // Missing/invalid bearer -> 401; non-/mcp routes -> 404 (never /health, /jobs/*, /peer/*).
      assert.equal((await requestUnix("/mcp", "POST", { Host: "localhost" }, "{}")).status, 401);
      assert.equal((await requestUnix("/health", "GET", { Host: "localhost" })).status, 404);
      assert.equal((await requestUnix("/jobs/notify", "POST", { Host: "localhost" }, "hi")).status, 404);
      assert.equal((await requestUnix("/peer/other/80/x", "GET", { Host: "localhost" })).status, 404);

      // Handover: a successor door atomically replaces mcp.sock; closing the old door must NOT unlink the successor's socket.
      const door2 = await openAgentsDoor({ port: 0 }, mcp2, () => ({ status: 404, body: undefined }), () => null, () => [], () => ({ status: 404, body: undefined }), sockPath);
      try {
        await door1.close(0);
        assert.equal(existsSync(sockPath), true, "retiring door must not unlink successor's mcp.sock");
        const ok2 = await requestUnix("/mcp", "POST", { Host: "localhost", Authorization: "Bearer tok-2", "Content-Type": "application/json" }, callBody);
        assert.equal(ok2.status, 200);
        assert.equal(JSON.parse(ok2.body).result.content[0].text, "door-2");
      } finally {
        await door2.close(0);
      }
      assert.equal(existsSync(sockPath), false, "closing the owning door unlinks its own mcp.sock");
    } finally {
      await door1.close(0);
    }

    // Refuses to replace a non-socket file at mcp.sock and falls back cleanly to TCP-only.
    mkdirSync(dirname(sockPath), { recursive: true });
    writeFileSync(sockPath, "not-a-socket");
    const door3 = await openAgentsDoor({ port: 0 }, mcp1, () => ({ status: 404, body: undefined }), () => null, () => [], () => ({ status: 404, body: undefined }), sockPath);
    try {
      assert.equal(door3.unixSocket, null);
      assert.equal(lstatSync(sockPath).isFile(), true, "non-socket at mcp.sock left untouched");
    } finally {
      await door3.close(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
