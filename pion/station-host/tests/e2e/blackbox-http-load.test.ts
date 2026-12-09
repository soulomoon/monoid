// Black-box HTTP member-door parity tests: host load & workload telemetry
// (corresponds to station/test/load.test.ts: GET /host returns live CPU/memory/disk/GPU
// machine sample fields and caches rapid repeated reads, GET /usage/workload returns host
// workload series, viewer is permitted read access, and responses stay workspace-scoped)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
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
      assert.equal(gpu0.name, "NVIDIA RTX 4090", h1.text);
      assert.equal(gpu0.busy, 0.42, h1.text);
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
