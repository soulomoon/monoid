// Black-box HTTP member-door parity tests (Batch 7C): ways.test.ts
// (GET/POST /ways initial cloud state, member mutations, viewer 403 refusal, invalid/own/5th/last-relay
// 400 validation errors, mesh:<node> disable surviving URL edits, and restart persistence)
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

const OURS = ["https://app.still.fail", "https://39.105.157.122"];
const MESH_NODE = "c".repeat(64);

test("blackbox HTTP: GET/POST /ways enforces validation, viewer RBAC, mesh:<node> persistence across URL edits, and restart reload", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const meshRelays = [{ node: MESH_NODE, name: "mesh-one", generation: 1, revision: 1, address: { id: MESH_NODE, addrs: [{ Ip: "127.0.0.1:1234" }] } }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [],
    relay_url: OURS[0],
    relay_urls: OURS,
    mesh_relays: meshRelays,
    ways: { relays: [], off: ["tailnet"] },
  };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  let station = await launch(a.data, a.app, env);
  let eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening (phase 1)", () => station.meshPort(), station.err);
    await given("online (phase 1)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-ana", email: "ana@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-ivy", email: "ivy@example.com" }));
    assert.ok(member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof member, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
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

    // 1. Initial GET /ways works for both member and read-only viewer; viewer POST /ways is 403.
    const initMem = await ask(member, "GET", "/ways");
    const initView = await ask(viewer, "GET", "/ways");
    assert.equal(initMem.status, 200, initMem.text);
    assert.equal(initView.status, 200, initView.text);
    assert.deepEqual(initMem.json.relays, []);
    assert.deepEqual(initMem.json.off, ["tailnet"]);

    const viewerPost = await ask(viewer, "POST", "/ways", { way: "lan", on: false });
    assert.equal(viewerPost.status, 403, viewerPost.text);

    // 2. Member sets custom relays (trailing slash normalized, `by` records actor), disables lan and mesh:<node>.
    const set1 = await ask(member, "POST", "/ways", { relays: ["https://relay.pvg.test:8445/"] });
    assert.equal(set1.status, 200, set1.text);
    assert.deepEqual(set1.json.relays, [{ url: "https://relay.pvg.test:8445", by: "Lin" }]);
    assert.equal(set1.json.station, a.id);
    assert.ok(typeof set1.json.at === "number" && set1.json.at > 0, set1.text);

    const offLan = await ask(member, "POST", "/ways", { way: "lan", on: false });
    assert.equal(offLan.status, 200, offLan.text);
    assert.ok(offLan.json.off.includes("lan"), offLan.text);

    const offMesh = await ask(member, "POST", "/ways", { way: `mesh:${MESH_NODE}`, on: false });
    assert.equal(offMesh.status, 200, offMesh.text);
    assert.ok(offMesh.json.off.includes(`mesh:${MESH_NODE}`), offMesh.text);

    // Editing relay URLs preserves mesh:<node> disable and keeps previous `by` on retained URLs.
    const set2 = await ask(member, "POST", "/ways", { relays: ["https://relay.pvg.test:8445", "https://own.example/"] });
    assert.equal(set2.status, 200, set2.text);
    assert.deepEqual(set2.json.relays, [
      { url: "https://relay.pvg.test:8445", by: "Lin" },
      { url: "https://own.example", by: "Lin" },
    ]);
    assert.ok(set2.json.off.includes(`mesh:${MESH_NODE}`), `mesh:<node> off must survive URL edit: ${set2.text}`);

    // 3. Negative controls: invalid URLs (note: http: is allowed when cloud.origin is http: dev plane),
    //    >4 relays, unknown way, unknown mesh node -> 400; disabling last relay -> 409.
    for (const badUrl of ["ftp://x.test", "not a url", "https://u:p@x.test", "https://x.test/?a=1", "https://x.test/#frag"]) {
      const r = await ask(member, "POST", "/ways", { relays: [badUrl] });
      assert.equal(r.status, 400, `expected 400 for bad URL ${badUrl}, got ${r.status}: ${r.text}`);
      assert.ok(typeof r.json?.error === "string" && r.json.error.length > 0, r.text);
    }

    const five = await ask(member, "POST", "/ways", {
      relays: ["https://1.test", "https://2.test", "https://3.test", "https://4.test", "https://5.test"],
    });
    assert.equal(five.status, 400, five.text);
    assert.match(five.json?.error ?? "", /at most 4/i);

    const unknownWay = await ask(member, "POST", "/ways", { way: "https://nowhere.test", on: false });
    assert.equal(unknownWay.status, 400, unknownWay.text);
    assert.match(unknownWay.json?.error ?? "", /no such way/i);

    const unknownMesh = await ask(member, "POST", "/ways", { way: `mesh:${"d".repeat(64)}`, on: false });
    assert.equal(unknownMesh.status, 400, unknownMesh.text);
    assert.match(unknownMesh.json?.error ?? "", /no such way/i);

    // Turn off ours + one custom relay; turning off the last remaining relay must fail 409.
    assert.equal((await ask(member, "POST", "/ways", { way: "ours", on: false })).status, 200);
    assert.equal((await ask(member, "POST", "/ways", { way: "https://relay.pvg.test:8445", on: false })).status, 200);
    const lastOff = await ask(member, "POST", "/ways", { way: "https://own.example", on: false });
    assert.equal(lastOff.status, 409, lastOff.text);
    assert.match(lastOff.json?.error ?? "", /last relay/i);

    // 4. Restart station and verify ways persisted on disk.
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();

    station = await launch(a.data, a.app, env);
    eps = [await bound()];
    const port2 = await given("mesh listening (phase 2)", () => station.meshPort(), station.err);
    await given("online (phase 2)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member2 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-ana", email: "ana@example.com" }));
    assert.ok(member2.helloReply.ok);

    const afterRestart = await ask(member2, "GET", "/ways");
    assert.equal(afterRestart.status, 200, afterRestart.text);
    assert.deepEqual(afterRestart.json.relays, [
      { url: "https://relay.pvg.test:8445", by: "Lin" },
      { url: "https://own.example", by: "Lin" },
    ]);
    assert.ok(afterRestart.json.off.includes("lan"), afterRestart.text);
    assert.ok(afterRestart.json.off.includes("ours"), afterRestart.text);
    assert.ok(afterRestart.json.off.includes(`mesh:${MESH_NODE}`), afterRestart.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
