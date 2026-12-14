// Black-box HTTP member-door parity tests (Batch 9A): PUT /diagnostics/settings
// (corresponds to station/test/log-export.test.ts: manager-only RBAC 403 for member/viewer,
// validation of boolean `logs`, toggling telemetry.logs off/on while preserving sibling
// telemetry fields in config.json, and overview.diagnostics projection) against
// `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { WebSocket } from "ws";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { record as nodeRecord, scrubText } from "../../../../station/src/ops/log-export.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

class SseWatcher {
  private stream: any;
  private reader: LineReader;
  private buf = "";
  readonly events: SseEvent[] = [];
  private waiters: Array<() => void> = [];
  private closed = false;
  private pump: Promise<void>;

  constructor(stream: any, reader: LineReader) {
    this.stream = stream;
    this.reader = reader;
    this.pump = this.run();
  }

  private async run() {
    try {
      for (;;) {
        const chunk = await this.reader.chunk();
        if (chunk === null) break;
        this.buf += chunk.toString("utf8");
        for (;;) {
          const sep = this.buf.indexOf("\n\n");
          if (sep < 0) break;
          const block = this.buf.slice(0, sep);
          this.buf = this.buf.slice(sep + 2);
          const ev: SseEvent = {};
          for (const rawLine of block.split("\n")) {
            const line = rawLine.replace(/\r$/, "");
            if (line.startsWith("id:")) ev.id = line.slice(3).trim();
            else if (line.startsWith("event:")) ev.event = line.slice(6).trim();
            else if (line.startsWith("data:")) ev.data = ev.data ? `${ev.data}\n${line.slice(5).trim()}` : line.slice(5).trim();
          }
          if (ev.id || ev.event || ev.data) {
            this.events.push(ev);
            for (const w of this.waiters.splice(0)) w();
          }
        }
      }
    } catch {
      // Closed during teardown.
    } finally {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w();
    }
  }

  async waitFor(pred: (ev: SseEvent) => boolean, label: string, timeoutMs = 15000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.events.find(pred);
      if (hit) return hit;
      if (this.closed) throw new Error(`SSE closed before ${label}; seen=${JSON.stringify(this.events)}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`SSE timeout waiting for ${label}; seen=${JSON.stringify(this.events)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 200));
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  async close() {
    try { await this.stream.finish(); } catch {}
    await this.pump.catch(() => {});
  }
}

async function openSse(conn: any) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: { "stillfail-lang": "en" } });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, `expected 200 for /events, got ${JSON.stringify(head)}`);
  return new SseWatcher(stream, reader);
}

test("blackbox HTTP: PUT /diagnostics/settings enforces manager RBAC, validates boolean & preserves sibling telemetry", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    telemetry: { traces: true },
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };

  // Local control plane + mock OTLP receiver at POST /v1/telemetry/logs:
  // First OTLP attempt returns 503 to verify retry; subsequent attempts return 200 and capture parsed batches.
  const otlpAttempts: Array<{ status: number; raw: string; json: any }> = [];
  const sockets = new Set<WebSocket>();
  const server = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/telemetry/logs") {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try { json = JSON.parse(raw); } catch {}
        const status = otlpAttempts.length === 0 ? 503 : 200;
        otlpAttempts.push({ status, raw, json });
        res.writeHead(status, { "content-type": "application/json" }).end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.on("error", () => sockets.delete(ws));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...membership, workspaces: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin, revocations: [] }));
  mkdirSync(join(a.data, "run"), { recursive: true });
  writeFileSync(
    join(a.data, "run", "launcher-events.jsonl"),
    JSON.stringify({ kind: "node_crashed", reason: "simulated-crash", pid: 4242 }) + "\n",
  );

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound(), await bound()];
  const streams: SseWatcher[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const admin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "admin", { sub: "u-a", email: "a@example.com" }));
    const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && admin.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 0. Wait for real OTLP batch delivery: 1st attempt returns 503, 2nd retries and succeeds 200 with valid OTLP resource + >=2 records.
    await given("OTLP batch retried after 503 and accepted 200", () => otlpAttempts.length >= 2 && otlpAttempts[1]!.status === 200, station.err, 20000);
    await given("the 503 said", () => station.said().includes("WARN telemetry: the station's log not sent error=still.fail cloud answered 503\n"), station.err);
    const okBatch = otlpAttempts[1]!.json;
    assert.ok(Array.isArray(okBatch?.resourceLogs) && okBatch.resourceLogs.length >= 1, `expected OTLP resourceLogs: ${otlpAttempts[1]!.raw}`);
    const resAttrs = Object.fromEntries(
      (okBatch.resourceLogs[0].resource?.attributes ?? []).map((x: any) => [x.key, x.value?.stringValue]),
    );
    assert.equal(resAttrs["service.name"], "stillfail-station", JSON.stringify(resAttrs));
    assert.equal(resAttrs["stillfail.station"], a.id, JSON.stringify(resAttrs));
    assert.equal(resAttrs["process.runtime.name"], "pion", JSON.stringify(resAttrs));
    assert.equal(resAttrs["stillfail.role"], "station", JSON.stringify(resAttrs));
    const records = okBatch.resourceLogs[0].scopeLogs?.[0]?.logRecords ?? [];
    assert.ok(records.length >= 2, `expected at least 2 OTLP logRecords in one batch, got ${records.length}: ${otlpAttempts[1]!.raw}`);
    const bodies = records.map((r: any) => r?.body?.stringValue);
    const idxCrash = bodies.indexOf("node_crashed");
    const idxUp = bodies.indexOf("station up");
    assert.ok(
      idxCrash >= 0 && idxUp > idxCrash,
      `expected ordered [node_crashed, station up] in the same OTLP batch, got ${JSON.stringify(bodies)}`,
    );

    // 0b. The mesh's lines leave too (main.ts `hearLines -> stationLog.add`): the members' connections, scrubbed.
    const meshRecords = () => otlpAttempts.filter((x) => x.status === 200).flatMap((x) => x.json?.resourceLogs?.[0]?.scopeLogs?.[0]?.logRecords ?? [])
      .filter((r: any) => r?.body?.stringValue === "client connected" && r.attributes?.some((x: any) => x.key === "log.target" && x.value?.stringValue === "mesh"));
    await given("mesh client connected lines exported", () => meshRecords().length >= 4, station.err, 20000);
    const meshEmails = meshRecords().map((r: any) => r.attributes.find((x: any) => x.key === "log.email")?.value?.stringValue);
    assert.deepEqual([...new Set(meshEmails)], ["<email>"], `members' emails scrubbed: ${JSON.stringify(meshEmails)}`);
    assert.ok(!otlpAttempts.some((x) => x.raw.includes("o@example.com")), "no member's email leaves");

    // 1. Default diagnostics.logs is true in overview; open SSE stream to verify changed() broadcasts.
    const sse = await openSse(owner.conn);
    streams.push(sse);
    await sse.waitFor((e) => typeof e.id === "string" && e.id.includes("."), "initial SSE cursor");
    const ov0 = await ask(owner, "GET", "/overview");
    assert.equal(ov0.status, 200, ov0.text);
    assert.deepEqual(ov0.json?.diagnostics, { logs: true });

    // 2. RBAC: member and viewer are refused 403 (must not trigger diagnostics=false).
    assert.equal((await ask(member, "PUT", "/diagnostics/settings", { logs: false })).status, 403);
    assert.equal((await ask(viewer, "PUT", "/diagnostics/settings", { logs: false })).status, 403);

    // 3. Validation: non-boolean logs and invalid JSON -> 400 (must not trigger diagnostics=false).
    assert.equal((await ask(owner, "PUT", "/diagnostics/settings", { logs: "no" })).status, 400);
    assert.equal((await ask(owner, "PUT", "/diagnostics/settings", "{bad")).status, 400);
    assert.equal(
      sse.events.some((e) => e.event === "overview" && e.data?.includes('"diagnostics":{"logs":false}') === true),
      false,
      "refused PUTs must not broadcast diagnostics.logs=false",
    );

    // 4. Admin turns logs off -> 200, config.json preserves sibling telemetry.traces=true, SSE overview carries diagnostics.logs=false.
    const off = await ask(admin, "PUT", "/diagnostics/settings", { logs: false });
    assert.equal(off.status, 200, off.text);
    assert.deepEqual(off.json, { logs: false });
    assert.deepEqual(readJson(join(a.data, "config.json"))?.telemetry, { traces: true, logs: false });
    const ov1 = await ask(owner, "GET", "/overview");
    assert.deepEqual(ov1.json?.diagnostics, { logs: false });
    await sse.waitFor(
      (e) => e.event === "overview" && e.data?.includes('"diagnostics":{"logs":false}') === true,
      "overview SSE after diagnostics logs=false",
    );
    const offIdx = sse.events.findLastIndex((e) => e.event === "overview" && e.data?.includes('"diagnostics":{"logs":false}') === true);
    assert.ok(offIdx >= 0);

    // 5. Owner turns logs back on -> 200, telemetry.logs removed while traces=true preserved, SSE overview carries diagnostics.logs=true.
    const on = await ask(owner, "PUT", "/diagnostics/settings", { logs: true });
    assert.equal(on.status, 200, on.text);
    assert.deepEqual(on.json, { logs: true });
    assert.deepEqual(readJson(join(a.data, "config.json"))?.telemetry, { traces: true });
    const ov2 = await ask(owner, "GET", "/overview");
    assert.deepEqual(ov2.json?.diagnostics, { logs: true });
    await sse.waitFor(
      (e) => sse.events.indexOf(e) > offIdx && e.event === "overview" && e.data?.includes('"diagnostics":{"logs":true}') === true,
      "overview SSE after diagnostics logs=true",
    );

    // 6. Disable logs right before shutdown -> shutdown flush must NOT send any new OTLP batch while disabled.
    assert.equal((await ask(admin, "PUT", "/diagnostics/settings", { logs: false })).status, 200);
    const countWhenDisabled = otlpAttempts.length;
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await Promise.all(streams.map((s) => s.close()));
    assert.equal(otlpAttempts.length, countWhenDisabled, "shutdown must not export logs while telemetry.logs=false");
  } finally {
    await Promise.all(eps.map((e) => e.close())).catch(() => {});
    await station.stop().catch(() => {});
    await Promise.all(streams.map((s) => s.close())).catch(() => {});
    for (const s of sockets) s.terminate();
    sockets.clear();
    wss.close();
    server.closeAllConnections();
    server.close();
  }
});

test("blackbox HTTP: what leaves is scrubbed of home, email, keys and quoted text, as Node's record says; a refused batch is dropped; past what waits the oldest go first, counted, in batches of 500", { skip, timeout: 60000 }, async () => {
  const { grantKeys } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    telemetry: { traces: true },
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  // The control plane: the second batch it is sent refused (400), every other taken.
  const attempts: Array<{ status: number; json: any }> = [];
  const sockets = new Set<WebSocket>();
  const server = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/telemetry/logs") {
        const status = attempts.length === 1 ? 400 : 200;
        attempts.push({ status, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        res.writeHead(status, { "content-type": "application/json" }).end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...membership, workspaces: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = realpathSync(fresh("home"));
  // 5,010 launcher warnings told at once as the station starts (past the 5,000 kept while none has gone yet), and a
  // previous process's fatal error whose words carry what must not leave.
  const N = 5010;
  mkdirSync(join(a.data, "run"), { recursive: true });
  writeFileSync(join(a.data, "run", "launcher-events.jsonl"), Array.from({ length: N }, (_, i) => JSON.stringify({ kind: `n${i}`, uptimeMs: 12, reason: `at ${home}/x`, level: "warn" })).join("\n") + "\n");
  const said = [
    `open ${home}/.stillfail/run/x.json`,
    "client connected by bob@example.com",
    "profile alice-example-com crashed",
    "token sk-ant-api03-abcdefghijklmnopqrstuv refused",
    "bearer eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJhbGljZSJ9.c2ln",
    "proxy http://alice:s3cret@proxy.example:8080 failed",
    `Unexpected token, "my secret plan" is not valid JSON`,
    "workspace peer roster is not current; waiting for the control plane",
  ].join(" | ");
  writeFileSync(join(a.data, "run", "node-crash.json"), JSON.stringify({ at: 1700000000000, pid: 4242, version: "0.1.1", origin: `uncaught at ${home}/main.js`, error: said }));

  const station = await launch(a.data, a.app, { HOME: home, PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  let stopped = false;
  try {
    // Not in a workspace yet: what it logged waits for the control plane, sent once the station is enrolled.
    assert.equal(attempts.length, 0);
    mkdirSync(join(a.data, "mesh"), { recursive: true });
    writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin, revocations: [] }));
    const records = (x: { json: any }) => x.json.resourceLogs[0].scopeLogs[0].logRecords as any[];
    const bodies = (x: { json: any }) => records(x).map((r) => r.body.stringValue as string);
    // Every launcher warning that waited has gone (or was refused) once the last of them is in an accepted batch.
    const lastIn = (x: { json: any }) => bodies(x).includes(`n${N - 1}`);
    await given("the burst sent after a refused batch", () => attempts.length >= 3 && attempts.some((x) => x.status === 200 && lastIn(x) && x !== attempts[1]), station.err, 40000);
    assert.equal(attempts[1]!.status, 400);
    // Why it was not sent is said on stderr as Node's describeError says a plain error: its own words.
    await given("the refusal said", () => station.said().includes("WARN telemetry: the station's log not sent error=still.fail cloud answered 400\n"), station.err);
    // Each batch at most 500 lines, and the count of those let go.
    for (const x of attempts) assert.ok(records(x).length <= 501, `a batch of ${records(x).length}`);
    const DROPPED = "log lines dropped before they could be sent";
    const dropped = attempts.flatMap(records).filter((r) => r.body.stringValue === DROPPED);
    assert.equal(dropped.length, 1, "said once, in the batch after they were let go");
    const droppedN = Number(dropped[0].attributes.find((x: any) => x.key === "log.dropped")?.value.intValue);
    // The oldest went first: what was sent (refused too) is n<k>..n<N-1> in order, each once.
    const told = attempts.flatMap(bodies).filter((b) => /^n\d+$/.test(b));
    const k = Number(told[0]!.slice(1));
    assert.ok(k >= N - 5000, `the oldest let go first, from n${k}`);
    assert.deepEqual(told, Array.from({ length: N - k }, (_, i) => `n${k + i}`));
    assert.ok(droppedN >= k, `counted ${droppedN}, at least the ${k} launcher lines let go`);
    // Past what waits an INFO line goes before any warning or error: "station up" was said (before the station was
    // enrolled, its queue full of warnings) and is not sent, while the fatal error after the warnings is.
    assert.match(station.said(), / INFO station: station up/);
    assert.ok(!attempts.flatMap(bodies).includes("station up"), "an INFO line past what waits goes first");
    // A refused batch is not sent again.
    const refused = new Set(bodies(attempts[1]!).filter((b) => /^n\d+$/.test(b)));
    assert.ok(refused.size > 0);
    for (const x of attempts.slice(2)) for (const b of bodies(x)) assert.ok(!refused.has(b), `${b} sent again after it was refused`);
    // What leaves, as Node's record of the same line says it (scrubbed home, email, keys, quoted text; numbers as
    // integers; severity), and the fatal error's words as Node scrubs them.
    const attrs = (r: any) => Object.fromEntries(r.attributes.map((x: any) => [x.key, x.value]));
    const accepted = attempts.filter((x) => x.status === 200).flatMap(records);
    const crash = accepted.find((r) => r.body.stringValue === "previous process ended with fatal error");
    assert.ok(crash, "the fatal error sent");
    const crashLine = { ms: 1, level: "ERROR" as const, at: "station", message: "previous process ended with fatal error", fields: { at: 1700000000000, pid: 4242, version: "0.1.1", origin: `uncaught at ${home}/main.js`, error: said } };
    const crashNode = nodeRecord(crashLine, home);
    assert.deepEqual([crash.severityText, crash.severityNumber], [crashNode.severityText, crashNode.severityNumber]);
    assert.deepEqual(attrs(crash), attrs(crashNode));
    assert.equal(attrs(crash)["log.error"].stringValue, scrubText(said, home));
    assert.equal(attrs(crash)["log.error"].stringValue, [
      "open ~/.stillfail/run/x.json",
      "client connected by <email>",
      "profile <email> crashed",
      "token <secret> refused",
      "bearer <secret>",
      "proxy http://<secret>@proxy.example:8080 failed",
      `Unexpected token, "…" is not valid JSON`,
      "workspace peer roster is not current; waiting for the control plane",
    ].join(" | "));
    assert.equal(attrs(crash)["log.origin"].stringValue, "uncaught at ~/main.js");
    const warn = accepted.find((r) => r.body.stringValue === `n${N - 1}`);
    const warnNode = nodeRecord({ ms: 1, level: "WARN", at: "launcher", message: `n${N - 1}`, fields: { kind: `n${N - 1}`, uptimeMs: 12, reason: `at ${home}/x` } }, home);
    assert.deepEqual([warn.severityText, warn.severityNumber], [warnNode.severityText, warnNode.severityNumber]);
    assert.deepEqual(attrs(warn), attrs(warnNode));
    assert.deepEqual(attrs(warn)["log.uptimeMs"], { intValue: "12" });
    // Nothing of the home, the email or the keys anywhere it sent.
    const sent = JSON.stringify(attempts.map((x) => x.json));
    for (const secret of [home, "bob@example.com", "alice-example-com", "sk-ant-api03", "eyJhbGciOiJFZERTQSJ9", "s3cret", "my secret plan"]) assert.ok(!sent.includes(secret), `${secret} left the station`);
    // Each batch goes with the station it is of, as Node's says one.
    for (const x of attempts) {
      const resource = Object.fromEntries(x.json.resourceLogs[0].resource.attributes.map((r: any) => [r.key, r.value.stringValue]));
      assert.deepEqual(Object.keys(resource).sort(), ["host.arch", "os.type", "process.runtime.name", "service.name", "service.version", "stillfail.role", "stillfail.station"]);
      assert.deepEqual([resource["service.name"], resource["stillfail.station"], resource["os.type"], resource["host.arch"], resource["stillfail.role"]], ["stillfail-station", a.id, process.platform, process.arch, "station"]);
      assert.match(resource["service.version"], /^\d+\.\d+\.\d+/);
    }
    // Its stderr gone (the terminal it was started from closed): writing to it fails, and the station goes on; as it
    // stops, what it said last is sent before it ends, and it ends cleanly.
    const before = attempts.length;
    station.child.stdout!.destroy();
    station.child.stderr!.destroy();
    stopped = true;
    await station.stop();
    const after = attempts.slice(before).filter((x) => x.status === 200).flatMap(bodies);
    assert.ok(after.includes("stopping"), `the last lines sent as it stopped: ${JSON.stringify(after)}`);
  } finally {
    if (!stopped) await station.stop();
    for (const s of sockets) s.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  }
});
