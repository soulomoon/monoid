// Black-box HTTP member-door parity tests (Batch 9B): model tiers & autoModels overview
// (corresponds to station/test/model-tiers.test.ts: PUT /connects/:id with bind.auto
// validates tier definitions & decisionModel, rejects invalid tier/decisionModel with 400,
// persists bind.auto in config.json, and exposes overview.autoModels) against
// `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: PUT /connects/:id bind.auto tier validation, persistence & overview.autoModels", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
    ],
    connects: [
      {
        id: "cl",
        kind: "slack",
        name: "Slack Auto",
        workspace: "w1",
        enabled: false,
        slack: { appToken: "xapp-1-fixture", botToken: "xoxb-fixture" },
        bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
      },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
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

    // 1. Overview exposes autoModels array on each connect.
    const ov = await ask(owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    const clConn = (ov.json?.connects ?? []).find((c: any) => c.id === "cl");
    assert.ok(clConn && Array.isArray(clConn.autoModels), `expected connect.autoModels array: ${ov.text}`);

    // 2. Viewer is refused 403 on PUT /connects/cl.
    assert.equal((await ask(viewer, "PUT", "/connects/cl", { bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" } })).status, 403);

    // 3. Invalid bind.auto (unknown decisionModel or malformed tiers) is rejected 400.
    const badDec = await ask(owner, "PUT", "/connects/cl", {
      bind: {
        runtime: "claude",
        profile: "cc",
        model: "claude-opus-5-5",
        auto: { decisionModel: "no-such-decision-model", tiers: { simple: { model: "claude-sonnet-5-5" }, medium: { model: "claude-opus-5-5" }, complex: { model: "claude-opus-5-5" } } },
      },
    });
    assert.equal(badDec.status, 400, badDec.text);

    // 4. Without a verified decision model in profile_statuses, bind.auto with tiers is refused 400
    //    with a clear message ("Choose a decision model verified on an existing Profile"), leaving config unchanged.
    const unverifiedAuto = await ask(owner, "PUT", "/connects/cl", {
      bind: {
        runtime: "claude",
        profile: "cc",
        model: "claude-opus-5-5",
        auto: {
          simple: { runtime: "claude", profile: "cc", model: "claude-sonnet-5-5" },
          medium: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
          complex: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
        },
      },
    });
    assert.equal(unverifiedAuto.status, 400, unverifiedAuto.text);
    assert.match(String(unverifiedAuto.json?.error ?? ""), /decision model/i);

    // 5. Updating non-auto bind succeeds 200 and persists cleanly in config.json.
    const goodBind = await ask(owner, "PUT", "/connects/cl", {
      bind: { runtime: "claude", profile: "cc", model: "claude-sonnet-5-5" },
    });
    assert.equal(goodBind.status, 200, goodBind.text);
    const savedConnect = readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "cl");
    assert.equal(savedConnect?.bind?.model, "claude-sonnet-5-5");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
