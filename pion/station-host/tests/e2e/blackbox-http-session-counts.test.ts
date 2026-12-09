// Black-box HTTP member-door parity tests (Batch 5F): session-counts.test.ts
// (GET /overview workspace-scoped session counts across home and joined workspaces as sessions
// are created and deleted, verifying exact per-workspace isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /overview tracks exact workspace-scoped session counts across create and delete", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const home = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-home", email: "home@example.com" }));
    const joined = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-join", email: "join@example.com" }));
    assert.ok(home.helloReply.ok && joined.helloReply.ok);

    const ask = async (c: typeof home, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const totalOf = async (c: typeof home) => {
      const ov = await ask(c, "GET", "/overview");
      assert.equal(ov.status, 200, ov.text);
      return ov.json.counts?.sessions as number;
    };

    // Initially 0 in both workspaces.
    assert.equal(await totalOf(home), 0);
    assert.equal(await totalOf(joined), 0);

    // Create 2 sessions in home (w1) and 1 in joined (w2).
    const h1 = await ask(home, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    const h2 = await ask(home, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    const j1 = await ask(joined, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(h1.status, 200, h1.text);
    assert.equal(h2.status, 200, h2.text);
    assert.equal(j1.status, 200, j1.text);

    assert.equal(await totalOf(home), 2, "home overview must count only home sessions");
    assert.equal(await totalOf(joined), 1, "joined overview must count only joined sessions");

    // Delete 1 home session -> home drops to 1, joined stays 1.
    const delH1 = await ask(home, "DELETE", `/sessions/${encodeURIComponent(h1.json.key)}`);
    assert.equal(delH1.status, 200, delH1.text);
    assert.equal(await totalOf(home), 1, "home count decrements after session delete");
    assert.equal(await totalOf(joined), 1, "joined count unaffected by home delete");

    // Delete joined session -> joined drops to 0, home stays 1.
    const delJ1 = await ask(joined, "DELETE", `/sessions/${encodeURIComponent(j1.json.key)}`);
    assert.equal(delJ1.status, 200, delJ1.text);
    assert.equal(await totalOf(joined), 0);
    assert.equal(await totalOf(home), 1);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
