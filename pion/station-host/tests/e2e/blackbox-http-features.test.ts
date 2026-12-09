// Black-box HTTP member-door parity tests (Batch 7F): features.test.ts
// (GET /overview features graduated list across beta/stable/missing CHANNEL files and config.json
// updateChannel override precedence) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const GRADUATED = ["terminal", "projects", "stationMove", "scheduling"];

test("blackbox HTTP: GET /overview exposes graduated features on every channel and respects updateChannel over CHANNEL", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const appDir = join(a.data, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "BUILD"), "1300\n");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };

  const checkCase = async (channelFile: string | null, configChannel: string | undefined, wantChannel: string) => {
    const channelPath = join(appDir, "CHANNEL");
    if (channelFile === null) rmSync(channelPath, { force: true });
    else writeFileSync(channelPath, `${channelFile}\n`);

    const cfg = readJson(join(a.data, "config.json"));
    if (configChannel === undefined) delete cfg.updateChannel;
    else cfg.updateChannel = configChannel;
    writeFileSync(join(a.data, "config.json"), JSON.stringify(cfg));

    const station = await launch(a.data, appDir, env);
    const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    try {
      const port = await given(`mesh listening (${channelFile}/${configChannel})`, () => station.meshPort(), station.err);
      await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
      assert.ok(owner.helloReply.ok);
      const r = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
      assert.equal(r.status, 200, r.body.toString("utf8"));
      const ov = JSON.parse(r.body.toString("utf8"));
      for (const feat of GRADUATED) {
        assert.ok(Array.isArray(ov.features) && ov.features.includes(feat), `expected ${feat} in features=${JSON.stringify(ov.features)}`);
      }
      const stUpdate = (ov.updates as any[])?.find((u) => u.id === "station");
      assert.ok(stUpdate, `expected station update row in ${JSON.stringify(ov.updates)}`);
      assert.equal(stUpdate.channel, wantChannel, `channelFile=${channelFile} configChannel=${configChannel}`);
    } finally {
      await ep.close();
      await station.stop();
    }
  };

  // 1. CHANNEL=beta with no config override -> beta.
  await checkCase("beta", undefined, "beta");
  // 2. CHANNEL=stable with no config override -> stable.
  await checkCase("stable", undefined, "stable");
  // 3. CHANNEL=stable overridden by config.json updateChannel=beta -> beta.
  await checkCase("stable", "beta", "beta");
  // 4. Missing CHANNEL file (pre-channel install) defaults to stable.
  await checkCase(null, undefined, "stable");
});
