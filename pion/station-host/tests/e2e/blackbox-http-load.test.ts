// Black-box HTTP member-door parity tests: host load & workload telemetry
// (corresponds to station/test/load.test.ts: GET /host returns live CPU/memory/disk/GPU
// machine sample fields and caches rapid repeated reads, GET /usage/workload returns host
// workload series, viewer is permitted read access, and responses stay workspace-scoped)
// against `stillfail-station-pion`. The GPUs come from a fake nvidia-smi on PATH whose answers go by how many times it
// was asked; the load other stations are told is read back through the agents' door (`station_list`).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { summary as nodeSummary } from "../../../../station/src/jobs/load.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /host & GET /usage/workload return live machine telemetry, cache host sample & allow viewer", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const fakeBin = fresh("fake-smi-bin");
  const fakeSmi = join(fakeBin, "nvidia-smi");
  const modeFile = join(fakeBin, "mode");
  writeFileSync(modeFile, "ok");
  writeFileSync(
    fakeSmi,
    `#!/bin/sh\nMODE=$(cat "${modeFile}" 2>/dev/null || echo ok)\nif [ "$MODE" = "fail" ]; then echo "nvidia-smi failed" >&2; exit 1; fi\necho "NVIDIA RTX 4090, 24576, 1024, 42"\n`,
  );
  chmodSync(fakeSmi, 0o755);
  const env = { PATH: `${fakeBin}:${binOf("a-reply")}`, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string) => {
      const r = await adminRaw(c.conn, method, path, { "stillfail-lang": "en" });
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Live GET /host returns numeric cpus, memTotalBytes / memory.totalBytes, checkedAt, cpuBusy in [0,1], and parsed nvidia-smi gpus.
    const h1 = await ask(owner, "GET", "/host");
    assert.equal(h1.status, 200, h1.text);
    assert.ok(typeof h1.json?.cpus === "number" && h1.json.cpus >= 1, h1.text);
    assert.ok(typeof h1.json?.memTotalBytes === "number" && h1.json.memTotalBytes > 0, h1.text);
    assert.equal(h1.json?.memory?.totalBytes, h1.json?.memTotalBytes, h1.text);
    assert.ok(typeof h1.json?.checkedAt === "number" && h1.json.checkedAt > 0, h1.text);
    assert.equal(typeof h1.json?.cpuBusy, "number", h1.text);
    assert.ok(h1.json.cpuBusy >= 0 && h1.json.cpuBusy <= 1, h1.text);
    if (process.platform === "linux") {
      assert.ok(Array.isArray(h1.json?.gpus) && h1.json.gpus.length >= 1, `expected parsed fake nvidia-smi GPU: ${h1.text}`);
      const gpu0 = h1.json.gpus[0];
      assert.deepEqual(h1.json.gpus, [{ name: "NVIDIA RTX 4090", memoryTotalBytes: 24576 * 1024 * 1024, memoryUsedBytes: 1024 * 1024 * 1024, busy: 0.42 }], h1.text);
      assert.equal(gpu0.name, "NVIDIA RTX 4090", h1.text);
    }

    // 2. Failing nvidia-smi does not fail GET /host; rapid second GET /host from viewer succeeds.
    writeFileSync(modeFile, "fail");
    const h2 = await ask(viewer, "GET", "/host");
    assert.equal(h2.status, 200, h2.text);
    assert.equal(h2.json?.cpus, h1.json?.cpus);
    assert.equal(h2.json?.memTotalBytes, h1.json?.memTotalBytes);

    // 3. GET /usage/workload returns 200 with structured workload buckets for both owner and viewer.
    const QUARTER = 15 * 60 * 1000;
    const baseQuarter = Math.floor(Date.now() / QUARTER) * QUARTER - QUARTER * 2;
    const wlQuery = `/usage/workload?from=${baseQuarter}&to=${baseQuarter + QUARTER * 2}&stepMs=${QUARTER}`;
    const wlOwner = await ask(owner, "GET", wlQuery);
    assert.equal(wlOwner.status, 200, wlOwner.text);
    assert.equal(typeof wlOwner.json, "object");
    const wlViewer = await ask(viewer, "GET", wlQuery);
    assert.equal(wlViewer.status, 200, wlViewer.text);

    // 4. Missing or invalid query parameters on /usage/workload are rejected 400.
    const wlMissing = await ask(owner, "GET", "/usage/workload");
    assert.equal(wlMissing.status, 400, wlMissing.text);
    const wlBad = await ask(owner, "GET", "/usage/workload?from=not-a-number&to=1&stepMs=900000");
    assert.equal(wlBad.status, 400, wlBad.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

/// A station in workspace w1 with the fake nvidia-smi `smi` (a shell body) first on PATH, an owner's connection to it,
/// and how many times nvidia-smi was asked.
async function gpuStation(smi: string | null) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const fakeBin = fresh("smi");
  const log = join(fakeBin, "asked");
  if (smi !== null) {
    writeFileSync(join(fakeBin, "nvidia-smi"), `#!/bin/sh\necho x >> "${log}"\nN=$(wc -l < "${log}" | tr -d ' ')\n${smi}\n`);
    chmodSync(join(fakeBin, "nvidia-smi"), 0o755);
  }
  const asked = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").length - 1 : 0);
  const station = await launch(a.data, a.app, { PATH: `${fakeBin}:${binOf("a-reply")}`, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
  assert.ok(owner.helloReply.ok);
  const ask = async (method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const host = async () => {
    const r = await ask("GET", "/host");
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  const stop = async () => {
    await ep.close();
    await station.stop();
  };
  return { a, station, ask, host, asked, stop, bin: fakeBin };
}

const MIB = 1024 * 1024;
const A10 = (usedMib: number, busy: number) => ({ name: "NVIDIA A10", memoryTotalBytes: 23028 * MIB, memoryUsedBytes: usedMib * MIB, busy });
const nvidiaOf = (gpus: any) => (Array.isArray(gpus) ? gpus.filter((g: any) => String(g?.name).startsWith("NVIDIA")) : []);

test("blackbox HTTP: GPUs as nvidia-smi says them (unknown fields left out), kept ten seconds, the last answer given while a slow one is asked, asked again after a failure", { skip: skip || (process.platform !== "linux" ? "nvidia-smi faked on Linux" : false), timeout: 120000 }, async () => {
  const s = await gpuStation([
    `if [ "$N" = 1 ]; then echo "NVIDIA A10, 23028, 0, 0"; echo "Tesla T4, 15360, [N/A], [N/A]"; exit 0; fi`,
    `if [ "$N" = 2 ]; then sleep 1; echo "NVIDIA A10, 23028, 2048, 90"; touch "$(dirname "$0")/answered-2"; exit 0; fi`,
    `if [ "$N" = 3 ]; then echo "nvidia-smi failed" >&2; exit 1; fi`,
    `echo "NVIDIA A10, 23028, 0, 70"`,
  ].join("\n"));
  try {
    // 1. Every row as nvidia-smi prints it; [N/A] fields left out.
    const first = await given("the GPUs read", async () => (nvidiaOf((await s.host()).gpus).length > 0 ? await s.host() : null), s.station.err);
    assert.deepEqual(first.gpus.filter((g: any) => g.name === "NVIDIA A10" || g.name === "Tesla T4"), [A10(0, 0), { name: "Tesla T4", memoryTotalBytes: 15360 * MIB }], JSON.stringify(first.gpus));
    // 2. Kept: reads in a row ask nvidia-smi again at most once (a beat of ten seconds may fall between them).
    const before = s.asked();
    const t0 = Date.now();
    for (let i = 0; i < 6; i++) assert.deepEqual(nvidiaOf((await s.host()).gpus)[0], A10(0, 0));
    assert.ok(s.asked() - before <= 1 + Math.floor((Date.now() - t0) / 10_000), `asked ${s.asked() - before} times over ${Date.now() - t0} ms`);
    // 3. A slow answer (a second): the last one is given meanwhile, promptly, then the new one kept.
    await given("nvidia-smi asked a second time", () => s.asked() >= 2, s.station.err, 30_000);
    const t1 = Date.now();
    const meanwhile = await s.host();
    assert.ok(Date.now() - t1 < 1_000, `the sample waited ${Date.now() - t1} ms for the slow answer`);
    // (read before the slow one has answered: the last answer)
    if (!existsSync(join(s.bin, "answered-2"))) assert.deepEqual(nvidiaOf(meanwhile.gpus)[0], A10(0, 0), "the last answer given while the slow one is asked");
    const slow = await given("the slow answer kept", async () => {
      const g = nvidiaOf((await s.host()).gpus)[0];
      return g?.busy === 0.9 ? g : null;
    }, s.station.err, 30_000);
    assert.deepEqual(slow, A10(2048, 0.9));
    // 4. A failed asking, then asked again later: its answer kept.
    const again = await given("asked again after the failure, its answer kept", async () => {
      const g = nvidiaOf((await s.host()).gpus)[0];
      return s.asked() >= 4 && g?.busy === 0.7 ? g : null;
    }, s.station.err, 40_000);
    assert.deepEqual(again, A10(0, 0.7));
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: a station without nvidia-smi says no NVIDIA GPU, and none at all on a Linux machine without a DRM card", { skip, timeout: 60000 }, async () => {
  const cards = existsSync("/sys/class/drm") ? readdirSync("/sys/class/drm").filter((n) => /^card\d+$/.test(n)) : [];
  const s = await gpuStation(null);
  try {
    for (let i = 0; i < 3; i++) {
      const gpus = (await s.host()).gpus;
      if (process.platform === "linux" && cards.length === 0) assert.equal(gpus, null);
      else assert.deepEqual(nvidiaOf(gpus), [], JSON.stringify(gpus));
    }
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: the load a station tells the others is measured from its host sample (station_list)", { skip, timeout: 60000 }, async () => {
  const s = await gpuStation(`echo "NVIDIA RTX 4090, 24576, 4096, 5"`);
  try {
    const created = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Load" });
    assert.equal(created.status, 200, created.text);
    const mcp = await given("mcp.json written", () => readJson(join(s.a.data, "run", "mcp.json")), s.station.err);
    const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
    const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(created.json.key) as { token: string }).token;
    db.close();
    const list = async (args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "station_list", arguments: args } }),
      });
      assert.equal(res.status, 200);
      const json: any = await res.json();
      assert.ok(!json.error && !json.result?.isError, JSON.stringify(json));
      return JSON.parse(String(json.result.content[0].text));
    };
    const one = await given("this station's load with its GPU", async () => {
      const row = await list({ station: "a" });
      return nvidiaOf(row?.load?.gpus).length > 0 ? row : null;
    }, s.station.err);
    const host = await s.host();
    const load = one.load;
    assert.equal(one.self, true);
    // Said in one line too (load.ts `detailed`), as the Node station's `summary` says the same load.
    assert.equal(typeof one.summary, "string", JSON.stringify(one).slice(0, 400));
    assert.equal(one.summary, nodeSummary(load));
    assert.match(one.summary, /GPU NVIDIA RTX 4090 \(20 GiB of 24 GiB free, 5% busy\)/);
    assert.match(one.summary, /load [\d.]+ \/ [\d.]+ \/ [\d.]+ \(1 \/ 5 \/ 15 min\)/);
    assert.match(one.summary, /running 0 remote tasks, 0 jobs, 0 services, 0 agent turns/);
    // Before the CPUs were followed a while: the host page's own look, said with no span (never nothing).
    assert.ok(load.cpuBusy !== null && typeof load.cpuBusy.share === "number" && load.cpuBusy.share >= 0 && load.cpuBusy.share <= 1, JSON.stringify(load.cpuBusy));
    assert.ok(load.cpuBusy.seconds === null || Number.isInteger(load.cpuBusy.seconds), JSON.stringify(load.cpuBusy));
    assert.equal(load.os, host.os);
    assert.equal(load.arch, host.arch);
    assert.equal(load.cpus, host.cpus);
    assert.equal(load.cpuModel, host.cpuModel);
    assert.ok(Array.isArray(load.loadAvg) && load.loadAvg.length === 3, JSON.stringify(load));
    assert.equal(load.memory.totalBytes, host.memory.totalBytes);
    assert.ok(typeof load.memory.availableBytes === "number" && load.memory.availableBytes > 0 && load.memory.availableBytes <= load.memory.totalBytes, JSON.stringify(load.memory));
    assert.deepEqual(load.disk, { path: host.disk.path, totalBytes: host.disk.totalBytes, freeBytes: load.disk.freeBytes });
    assert.ok(load.disk.freeBytes > 0 && load.disk.freeBytes <= load.disk.totalBytes);
    assert.deepEqual(nvidiaOf(load.gpus), [{ name: "NVIDIA RTX 4090", memoryTotalBytes: 24 * 1024 ** 3, memoryUsedBytes: 4 * 1024 ** 3, busy: 0.05 }]);
    assert.deepEqual(load.running, { remoteTasks: 0, jobs: 0, services: 0, turns: 0 });
    assert.equal(load.relay, null, "off any relay: none");
    assert.equal(typeof load.checkedAt, "number");
    // The CPUs followed a while: busy over the window, said with its span, in the line too.
    const later = await given("the CPUs' business over a window", async () => {
      const row = await list({ station: "a" });
      return row.load.cpuBusy && typeof row.load.cpuBusy.seconds === "number" ? row : null;
    }, s.station.err, 30_000);
    const busy = later.load.cpuBusy;
    assert.ok(busy.share >= 0 && busy.share <= 1 && Number.isInteger(busy.seconds) && busy.seconds > 0 && busy.seconds <= 90, JSON.stringify(busy));
    assert.equal(later.summary, nodeSummary(later.load));
    assert.match(later.summary, new RegExp(`CPU \\d+% busy over the last ${busy.seconds} s`));
    // The whole list says the same station with the same load fields.
    const all = await list({});
    const mine = all.stations.find((r: any) => r.self === true);
    assert.equal(mine.name, "a");
    assert.deepEqual(Object.keys(mine.load).sort(), Object.keys(load).sort());
    assert.equal(mine.summary, undefined, "the whole list says no line (load.ts `detailed` is for one station)");
  } finally {
    await s.stop();
  }
});
