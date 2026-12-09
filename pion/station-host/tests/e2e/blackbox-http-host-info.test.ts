// Black-box HTTP member-door parity tests (Batch 10): host info route
// (corresponds to station/test/host-info.test.ts: GET /host live sample with stationRssBytes/emberRssBytes/
// hostname/disk, STILLFAIL_TEST_HOST=1 fictional host sample, viewer read access & cross-workspace scoping)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /host returns live host sample, STILLFAIL_TEST_HOST=1 fictional sample, allows viewer & scopes workspaces", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  // Phase 1: live host sample (STILLFAIL_TEST_HOST unset)
  const baseEnv = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  let station = await launch(a.data, a.app, baseEnv);
  let eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening (live)", () => station.meshPort(), station.err);
    await given("online (live)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string) => {
      const r = await adminRaw(c.conn, method, path, { "stillfail-lang": "en" });
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const [liveOwner, liveViewer] = await Promise.all([
      ask(homeOwner, "GET", "/host"),
      ask(homeViewer, "GET", "/host"),
    ]);
    assert.equal(liveOwner.status, 200, liveOwner.text);
    assert.equal(typeof liveOwner.json?.hostname, "string", liveOwner.text);
    assert.ok(liveOwner.json.hostname.length > 0);
    assert.equal(typeof liveOwner.json?.stationRssBytes, "number", liveOwner.text);
    assert.ok(liveOwner.json.stationRssBytes > 0, liveOwner.text);
    assert.equal(liveOwner.json.emberRssBytes, liveOwner.json.stationRssBytes, liveOwner.text);
    assert.ok(liveOwner.json?.disk && typeof liveOwner.json.disk.totalBytes === "number" && liveOwner.json.disk.totalBytes > 0, liveOwner.text);
    assert.equal(typeof liveOwner.json?.cpuBusy, "number", `live GET /host must compute numeric cpuBusy: ${liveOwner.text}`);
    assert.ok(liveOwner.json.cpuBusy >= 0 && liveOwner.json.cpuBusy <= 1, `cpuBusy out of [0,1]: ${liveOwner.text}`);

    // Viewer and joined workspace owner can also read GET /host; wrong method rejected.
    assert.equal(liveViewer.status, 200, liveViewer.text);
    assert.equal(liveViewer.json?.hostname, liveOwner.json.hostname);
    assert.equal(typeof liveViewer.json?.cpuBusy, "number", liveViewer.text);
    const liveJoined = await ask(joinedOwner, "GET", "/host");
    assert.equal(liveJoined.status, 200, liveJoined.text);
    assert.equal((await ask(homeOwner, "POST", "/host")).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // Phase 2: fictional host sample when STILLFAIL_TEST_HOST=1 (must not probe machine GPUs)
  const fakeBin = fresh("fake-gpu-bin");
  const gpuMarker = join(fakeBin, "gpu-probed");
  const fakeSmi = join(fakeBin, "nvidia-smi");
  writeFileSync(fakeSmi, `#!/bin/sh\ntouch "${gpuMarker}"\necho "Private GPU, 8192, 1024, 90"\n`);
  chmodSync(fakeSmi, 0o755);
  station = await launch(a.data, a.app, { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH}`, STILLFAIL_TEST_HOST: "1" });
  eps = [await bound()];
  try {
    const port = await given("mesh listening (fictional)", () => station.meshPort(), station.err);
    await given("online (fictional)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    assert.ok(homeOwner.helloReply.ok);
    const r = await adminRaw(homeOwner.conn, "GET", "/host", { "stillfail-lang": "en" });
    assert.equal(r.status, 200, r.body.toString("utf8"));
    const j = JSON.parse(r.body.toString("utf8"));
    assert.equal(j.hostname, "test-station");
    assert.equal(j.cpuModel, "Test CPU");
    assert.equal(j.disk?.path, "/test-station/data");
    assert.equal(j.cpuBusy, 0.25);
    assert.deepEqual(j.gpus, [{ name: "Test GPU", cores: 4, busy: 0.25 }]);
    assert.equal(existsSync(gpuMarker), false, "STILLFAIL_TEST_HOST=1 must not probe real machine GPUs");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
