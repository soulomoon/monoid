import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setInterval } from "node:timers/promises";
import { loadAddon, type Connection, type Endpoint } from "../../../../station/src/mesh/endpoint.ts";
import { given, setupRetireHarness } from "../e2e/fault-replica-retire-harness.ts";
import { adminCall, LineReader, openAdminConn, writeLine } from "../e2e/member-door.ts";
import { scaledPair } from "./scale.ts";
import { duration, measure } from "./throughput.ts";
import { sample } from "./linux.ts";

setupRetireHarness();

async function subscribe(conn: Connection, delivered: () => void) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: {} });
  await stream.finish();
  const reader = new LineReader(stream);
  assert.equal((await reader.line()).status, 200);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let count = 0;
  let last = 0;
  let failure: unknown;
  const pump = (async () => {
    for (;;) {
      const chunk = await reader.chunk();
      if (!chunk) throw new Error("device stream closed");
      raw += decoder.decode(chunk, { stream: true });
      for (let end; (end = raw.indexOf("\n\n")) >= 0;) {
        const frame = raw.slice(0, end);
        raw = raw.slice(end + 2);
        if (!/^event: overview(?:-patch)?$/m.test(frame)) continue;
        const mark = /steady-mark-(\d+)-end/.exec(frame);
        if (mark && Number(mark[1]) > last) {
          last = Number(mark[1]);
          count++;
          delivered();
        }
      }
    }
  })().catch(e => { failure = e; });
  return { pump, count: () => { if (failure) throw failure; return count; } };
}

type Reading = ReturnType<typeof sample>;
function drift(samples: Reading[], name: "rss" | "data" | "threads") {
  const slopes: number[] = [];
  for (const [i, a] of samples.entries()) {
    for (const b of samples.slice(i + 1)) {
      if (b.ms - a.ms >= 15_000) slopes.push((b[name] - a[name]) * 60_000 / (b.ms - a.ms));
    }
  }
  slopes.sort((a, b) => a - b);
  const perMinute = slopes[Math.floor(slopes.length / 2)]!;
  const peak = Math.max(...samples.map(s => s[name])) - samples[0]![name];
  return { perMinute, peak };
}

// KiB. Limit sustained growth as well as a step or a burst hidden by the median slope.
function bounded(samples: Reading[]) {
  const rss = drift(samples, "rss");
  const data = drift(samples, "data");
  const threads = drift(samples, "threads");
  console.log(JSON.stringify({ rss, data, threads }));
  return rss.perMinute < 8192 && rss.peak < 32768 && data.perMinute < 8192 && data.peak < 65536 &&
    threads.perMinute < 2 && threads.peak < 16;
}

test("steady: flat control passes, linear growth of any single resource fails", () => {
  const flat = Array.from({ length: 61 }, (_, i) => ({ ms: 1000 * i, rss: 1024, data: 4096, threads: 50, ticks: 0 }));
  assert.ok(bounded(flat));
  for (const key of ["rss", "data", "threads"] as const) {
    assert.ok(!bounded(flat.map((s, i) => ({ ...s, [key]: s[key] + (key === "threads" ? Math.floor(i / 10) : 171 * i) }))));
  }
});

test("steady: concurrent requests and overview broadcasts for 60 seconds", { timeout: 150_000 }, async () => {
  const server = (where: string) => ({
    command: process.execPath, args: ["-e", PING], env: { WHERE: where }, shared: where === "beta",
  });
  const { target, signMemberJwt, start, checkOverview } = await scaledPair(2,
    { mcpServers: { tools: server("beta") } },
    { mcpServers: { tools: server("alpha") } },
  );
  const { host, sourceDoor, list, call, stop } = await start();
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE]);
  const eps: Endpoint[] = [];
  const devices: Awaited<ReturnType<typeof subscribe>>[] = [];
  const lanes: Promise<void>[] = [];
  let meter: ReturnType<typeof measure> | undefined;
  let running = true;
  let error: unknown;
  try {
    const port = await given("mesh listening", host.meshPort, host.err);
    const connections: Connection[] = [];
    for (let i = 0; i < 4; i++) {
      const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
      eps.push(ep);
      const jwt = signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" });
      const c = await openAdminConn(ep, target.id, "127.0.0.1:" + port, jwt);
      assert.ok(c.helloReply.ok);
      devices.push(await subscribe(c.conn, () => meter?.delivered(i)));
      connections.push(c.conn);
    }
    const inspect = async () => {
      const r = await adminCall(connections[0]!, "GET", "/overview");
      assert.equal(r.status, 200);
      checkOverview(r.body);
    };
    await inspect();
    const remote = target.id.slice(0, 6) + "_tools__ping";
    await given("peer tool listed", async () => (await list()).some(t => t.name === remote), host.err);
    let reads = 0, writes = 0, calls = 0, tcp = 0;
    // The ordinary health route handles a fresh TCP connection inline. The
    // preview route also hands the socket to the duplex handler on beta.
    const accept = async (path: string, kind: "tcp" | "http" = "tcp") => {
      const started = meter;
      const r = await fetch("http://127.0.0.1:" + host.door + path, {
        headers: { connection: "close" }, signal: AbortSignal.timeout(15000),
      });
      assert.equal(r.status, 200, path);
      assert.equal(await r.text(), "ok\n");
      if (kind === "tcp") tcp++;
      started?.completed(kind);
    };
    const ping = async () => {
      assert.equal(await call(remote, {}), "beta");
      calls++;
      meter?.completed("calls");
    };
    const work = async (conn: Connection, change: boolean) => {
      const body = Buffer.from(JSON.stringify({ env: { STEADY_MARK: "steady-mark-" + (writes + 1) + "-end" } }));
      const r = change
        ? await adminCall(conn, "PUT", "/agent-env", { "content-type": "application/json", "content-length": String(body.length) }, body)
        : await adminCall(conn, "GET", "/overview");
      assert.equal(r.status, 200, r.body.slice(0, 300));
      if (change) writes++;
      else reads++;
      meter?.completed(change ? "writes" : "reads");
    };
    // Offer the same load to each revision. One outstanding batch at most.
    // A constantly nonempty member queue would starve the actor's publication step.
    const drive = async () => {
      let due = performance.now();
      for await (const _ of setInterval(250)) {
        if (!running) return;
        if (performance.now() < due) continue;
        due = performance.now() + 240;
        await Promise.all([
          ...Array.from({ length: 8 }, (_, i) => work(connections[i % 4]!, false)),
          work(connections[0]!, true), ping(), ping(), accept("/health"), accept("/preview/" + sourceDoor + "/health"),
        ]);
      }
    };
    // Separate TCP lane to beta. At most seven new connections in flight.
    // Offer 56/s so timer jitter does not consume the 50/s floor.
    const http = async () => {
      let due = performance.now();
      for await (const _ of setInterval(125)) {
        if (!running) return;
        if (performance.now() < due) continue;
        due = performance.now() + 120;
        await Promise.all(Array.from({ length: 7 }, () => accept("/health", "http")));
      }
    };
    for (const run of [drive, http]) lanes.push(run().catch(e => { error = e; running = false; }));
    const snapshot = () => {
      if (error) throw error;
      return { ...sample(host.child.pid!), reads, writes, calls, tcp, delivered: devices.map(d => d.count()) };
    };
    await given("first marked broadcast on each device", () => {
      if (error) return true;
      return snapshot().delivered.every(n => n > 0);
    }, () => JSON.stringify(snapshot()) + host.err());
    const warm = snapshot();
    const samples: ReturnType<typeof snapshot>[] = [];
    for await (const _ of setInterval(1000)) {
      const s = snapshot();
      if (s.ms - warm.ms < 10_000) continue;
      meter ??= measure(s.ms);
      samples.push(s);
      if (s.ms - samples[0]!.ms >= duration) break;
    }
    running = false;
    await Promise.all(lanes);
    if (error) throw error;
    assert.ok(meter);
    console.log(JSON.stringify({ samples, windows: meter.windows }));
    const stable = bounded(samples);
    await inspect();
    meter.verify();
    assert.ok(stable, "steady resource budget exceeded");
  } finally {
    running = false;
    await Promise.all(eps.map(e => e.close()));
    await Promise.all([...lanes, ...devices.map(d => d.pump)]);
    await stop();
  }
});

// One stdio connection, one remote mcp.call per ping. Alpha has a same-named
// tool so the response proves each call reached beta.
const PING = `
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize"
    ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
    : method === "tools/list"
      ? { tools: [{ name: "ping", description: "Which station", inputSchema: { type: "object", properties: {} } }] }
      : { content: [{ type: "text", text: process.env.WHERE }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;
