// Black-box HTTP member-door parity tests (Batch 4C): renewal-role.test.ts (a renewal
// refused by another workspace's lock leaves prior workspace/role/expiry intact; an admitted
// renewal updates role & expiry; a lock-refused hello returns lock_unconfirmed + entries and
// closes the connection) against `stillfail-station-pion`.
// Full coverage: station/test/renewal-role.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { entryHash, type Entry } from "../../../../shared/lock.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { key as simKey, signed as simSigned } from "../../../../station/test/lock-world-sim.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const WS_A = "01HAAAAAAAAAAAAAAAAAAAAAAA";
const WS_B = "01HBBBBBBBBBBBBBBBBBBBBBBB";

function makeGenesis(ws: string, stationId: string, deviceId: string, n: number, cloudKeys: unknown): Entry {
  const k = simKey(n);
  return simSigned(
    {
      v: 1,
      ws,
      seq: 0,
      prev: null,
      at: 1_800_000_000,
      kind: "genesis",
      body: {
        owner: "alice",
        origins: ["https://stillfail.test"],
        rp_id: "stillfail.test",
        cloud_keys: cloudKeys,
        members: [{ sub: "alice", email: "alice@example.com", role: "owner" }],
        devices: [{ id: deviceId, sub: "alice", kind: "app", label: "alice-mac", sign_key: k.id }],
        passkeys: [],
        stations: [{ key: stationId, name: "s0" }],
        gateways: [],
      },
    },
    k,
  );
}

test("blackbox HTTP: renewal-role (lock-refused renewal preserves prior role/workspace; admitted renewal upgrades; refused hello returns lock_unconfirmed + entries)", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "s0", ips: [] as string[] }];
  const membership = {
    workspace: WS_A, workspace_name: "A", name: "s0", peers, grant_keys: grantKeys,
    joined: [{ workspace: WS_B, workspace_name: "B", name: "s0", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "s0",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;

    // 1. Alice (owner of B) pins B's lock via POST /lock (her device alone is on B's lock).
    const aliceEp = eps[0]!;
    const genesisB = makeGenesis(WS_B, a.id, aliceEp.id(), 41, grantKeys);
    const alice = await openAdminConn(aliceEp, a.id, at, signMemberJwt(WS_B, aliceEp.id(), "owner", { sub: "alice", email: "alice@example.com" }));
    assert.ok(alice.helloReply.ok, JSON.stringify(alice.helloReply));
    const pinRes = await adminRaw(alice.conn, "POST", "/lock", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ entries: [genesisB] })));
    assert.equal(pinRes.status, 200, pinRes.body.toString());

    // 2. Eve connects as a member of unlocked workspace A.
    const eveEp = eps[1]!;
    const eve = await openAdminConn(eveEp, a.id, at, signMemberJwt(WS_A, eveEp.id(), "member", { sub: "eve", email: "eve@example.com" }));
    assert.equal(eve.helloReply.ok, true, JSON.stringify(eve.helloReply));
    assert.equal(eve.helloReply.station, "s0");
    assert.equal(typeof eve.helloReply.expires_at, "number");

    const askEve = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(eve.conn, method, path, { "content-type": "application/json", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      return { status: r.status, text: r.body.toString("utf8"), json: (() => { try { return JSON.parse(r.body.toString("utf8")); } catch { return null; } })() };
    };

    // As member of A: cannot change network settings, sees only A in /workspaces with canJoin=false.
    assert.equal((await askEve("PUT", "/network/settings", { congestion: "cubic" })).status, 403);
    const wsBefore = await askEve("GET", "/workspaces");
    assert.equal(wsBefore.status, 200, wsBefore.text);
    assert.equal(wsBefore.json.canJoin, false);
    assert.deepEqual(wsBefore.json.workspaces.map((w: any) => w.workspace), [WS_A]);

    // 3. Eve sends a renewal claiming owner of B (valid JWT, but B's lock does not name Eve's device).
    await writeLine(eve.ctrl, { credential: signMemberJwt(WS_B, eveEp.id(), "owner", { sub: "eve", email: "eve@example.com" }) });
    const refusedRenew = await eve.ctrlReader.line();
    assert.equal(typeof refusedRenew.error, "string", JSON.stringify(refusedRenew));
    assert.equal(refusedRenew.ok, undefined);
    assert.equal(refusedRenew.expires_at, undefined);

    // Connection MUST remain member of A (never promoted to owner of A or switched to B).
    assert.equal((await askEve("PUT", "/network/settings", { congestion: "cubic" })).status, 403, "still member of A after refused renewal");
    const ownGenesisA = makeGenesis(WS_A, a.id, eveEp.id(), 42, grantKeys);
    assert.equal((await askEve("POST", "/lock", { entries: [ownGenesisA] })).status, 403, "member cannot turn A's lock on");
    const wsAfterRefused = await askEve("GET", "/workspaces");
    assert.equal(wsAfterRefused.status, 200);
    assert.equal(wsAfterRefused.json.canJoin, false);
    assert.deepEqual(wsAfterRefused.json.workspaces.map((w: any) => w.workspace), [WS_A]);

    // 4. Eve sends an admitted renewal as admin of A -> taken whole!
    await writeLine(eve.ctrl, { credential: signMemberJwt(WS_A, eveEp.id(), "admin", { sub: "eve", email: "eve@example.com" }) });
    const okRenew = await eve.ctrlReader.line();
    assert.equal(okRenew.ok, true, JSON.stringify(okRenew));
    assert.equal(typeof okRenew.expires_at, "number");
    assert.equal((await askEve("PUT", "/network/settings", { congestion: "cubic" })).status, 200, "upgraded to admin of A");
    const wsAdmin = await askEve("GET", "/workspaces");
    assert.equal(wsAdmin.status, 200);
    assert.equal(wsAdmin.json.canJoin, true);

    // Another refused renewal (B owner) leaves Eve as admin of A.
    await writeLine(eve.ctrl, { credential: signMemberJwt(WS_B, eveEp.id(), "owner", { sub: "eve", email: "eve@example.com" }) });
    const refusedAgain = await eve.ctrlReader.line();
    assert.equal(typeof refusedAgain.error, "string", JSON.stringify(refusedAgain));
    assert.equal((await askEve("PUT", "/network/settings", { congestion: "bbr" })).status, 200, "stays admin of A after refused renewal");

    // 5. A fresh hello directly to locked B from an unlisted device returns lock_unconfirmed + lock + entries and closes.
    const strangerEp = eps[2]!;
    const strangerConn = await strangerEp.connect({ id: a.id, relays: [], ips: [at] }, Buffer.from("stillfail/admin/1"));
    const sCtrl = await strangerConn.openBi();
    await writeLine(sCtrl, { credential: signMemberJwt(WS_B, strangerEp.id(), "owner", { sub: "eve", email: "eve@example.com" }), protocol: 2 });
    const sReader = new LineReader(sCtrl);
    const refusedHello = await sReader.line();
    assert.equal(typeof refusedHello.error, "string", JSON.stringify(refusedHello));
    assert.equal(refusedHello.code, "lock_unconfirmed", JSON.stringify(refusedHello));
    assert.deepEqual(refusedHello.lock, { seq: 0, hash: entryHash(genesisB), genesis: entryHash(genesisB) });
    assert.deepEqual(refusedHello.entries, [genesisB]);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
