// Black-box HTTP member-door parity tests (Batch 9D): /vault/asks, /vault/uses & /vault/requests
// (corresponds to station/test/vault-asks-bounded.test.ts: GET /vault/asks, PUT /vault/asks,
// GET /vault/uses?vault=plain, GET /vault/requests, viewer RBAC, lock-gate 409 vault_needs_lock
// on locked routes, and cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, endpointBytes, entryHash, signedBytes as lockBytes } from "../../../../shared/lock.ts";
import { TAG, newBoxPair, signedBytes, type KeyAsk, type Vault } from "../../../../station/src/vault/crypto.ts";
import { VaultStore } from "../../../../station/src/vault/store.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { Log, ed as movedEd, signed as movedSigned } from "../../../../station/test/lock-moved-world.ts";
import { LineReader, adminRaw, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /vault/asks, /vault/uses & /vault/requests enforce RBAC, lock gating & workspace scoping", { skip, timeout: 60000 }, async () => {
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

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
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

    // 1. GET /vault/requests returns 200 empty list for owner, viewer, and joined workspace.
    for (const who of [homeOwner, homeViewer, joinedOwner]) {
      const reqs = await ask(who, "GET", "/vault/requests");
      assert.equal(reqs.status, 200, reqs.text);
      assert.ok(Array.isArray(reqs.json?.requests ?? reqs.json), reqs.text);
    }

    // 2. GET /vault/uses?vault=plain returns 200; unknown/locked vault returns 200 empty uses (no existence leak).
    const plainUses = await ask(homeOwner, "GET", "/vault/uses?vault=plain");
    assert.equal(plainUses.status, 200, plainUses.text);
    const lockedUses = await ask(homeOwner, "GET", "/vault/uses?vault=v-nonexistent");
    assert.equal(lockedUses.status, 200, lockedUses.text);
    assert.deepEqual(lockedUses.json?.uses, []);

    // 3. GET /vault/asks in unlocked workspace returns 409 vault_needs_lock (or 200 empty), never 500.
    const asks = await ask(homeOwner, "GET", "/vault/asks");
    assert.ok(asks.status === 409 || asks.status === 200, asks.text);

    // 4. PUT /vault/asks: viewer is refused 403; owner without lock is refused 400/409.
    assert.equal((await ask(homeViewer, "PUT", "/vault/asks", {})).status, 403);
    const putAsk = await ask(homeOwner, "PUT", "/vault/asks", {});
    assert.ok(putAsk.status === 400 || putAsk.status === 409, putAsk.text);

    // 5. Unknown vault route returns 404 with vault_unknown code.
    const unk = await ask(homeOwner, "GET", "/vault/no-such-endpoint");
    assert.equal(unk.status, 404, unk.text);
    assert.equal(unk.json?.code, "vault_unknown");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

// ---- GET /vault/asks as vault-asks-bounded.test.ts reads it, against the binary's own store ----
// A workspace in security mode (its lock kept in mesh/lock.json) whose devices are the lock's; the asks put in the
// station's store as Node's VaultStore puts them (the store both stations share, byte for byte), then read through the
// member door by the owner's own device.

function edKey() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer | Uint8Array) => nodeSign(null, bytes, key).toString("hex") };
}
type EdKey = ReturnType<typeof edKey>;
const hex64 = (prefix: string, i: number) => `${prefix}${i.toString(16).padStart(64 - prefix.length, "0")}`;

/// A station of workspace w1 in security mode, alice its owner, her device `ep` (signing with `signer`) and `devices`
/// more of hers in the lock; `open` reads GET /vault/asks as that device.
async function lockedStation(devices: { id: string; sign_key: string }[]) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  /// The lock as it stands: alice's device signing with `mine`, and the others.
  const keep = (mine: EdKey, at: number) => {
    const body = {
      owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: grantKeys,
      members: [{ sub: "alice", email: "alice@x.com", role: "owner" }],
      devices: [{ id: ep.id(), sub: "alice", kind: "app", label: "Mac", sign_key: mine.id }, ...devices.map((d, i) => ({ id: d.id, sub: "alice", kind: "app", label: `dev-${i}`, sign_key: d.sign_key }))],
      passkeys: [], stations: [{ key: a.id, name: "a" }], gateways: [],
    };
    const g = { v: 1, ws: "w1", seq: 0, prev: null, at, kind: "genesis", body } as Omit<Entry, "sig">;
    const entry = { ...g, sig: { key: mine.id, alg: "Ed25519" as const, sig: mine.sign(lockBytes(entryHash(g as Entry))) } } as Entry;
    writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries: [entry] }));
  };
  const boot = async () => {
    const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const door = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "alice", email: "alice@x.com" }));
    assert.ok(door.helloReply.ok, JSON.stringify(door.helloReply));
    return { station, door };
  };
  const signer = edKey();
  keep(signer, 1000);
  let up = await boot();
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
  db.exec("PRAGMA busy_timeout = 10000; PRAGMA synchronous = OFF");
  const vaults = new VaultStore(db);
  const box = newBoxPair().pub;
  const vault = (id: string, name: string): Vault => ({ v: 1, ws: "w1", id, seq: 0, owner: "alice", name, members: ["alice"], epoch: 0, keys: [], at: 1000, sig: { key: signer.id, alg: "Ed25519", sig: "00".repeat(64) } });
  const signAsk = (by: EdKey, vaultId: string, device: string, at: number): KeyAsk => {
    const unsigned = { v: 1 as const, ws: "w1", vault: vaultId, device, box, at };
    return { ...unsigned, sig: { key: by.id, alg: "Ed25519", sig: by.sign(signedBytes(unsigned, TAG.ask)) } };
  };
  const ask = async (method: string, path: string, value?: unknown) => {
    const bytes = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
    const r = await adminRaw(up.door.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const read = async () => {
    const r = await ask("GET", "/vault/asks");
    assert.equal(r.status, 200, r.text);
    return r.json.asks as KeyAsk[];
  };
  /// Alice's device signs with `next` from now on: the station started again on the lock saying so.
  const rotate = async (next: EdKey, at: number) => {
    await up.station.stop();
    keep(next, at);
    up = await boot();
  };
  const stop = async () => { db.close(); await ep.close(); await up.station.stop(); };
  return { a, ep, signer, db, vaults, box, vault, signAsk, ask, read, rotate, stop };
}

test("blackbox HTTP: GET /vault/asks returns only the viewer's vaults' asks of active devices, past revoked, stale and rotated-signer rows, with no cliff above 256 devices", { skip, timeout: 120000 }, async () => {
  // Active beside alice's device: 70 `e…` (asking in the second and third vaults) and 299 `c…`, each its own signer.
  const eKeys = Array.from({ length: 70 }, () => edKey());
  const cKeys = Array.from({ length: 299 }, () => edKey());
  const eIds = eKeys.map((_, i) => hex64("e", i));
  const s = await lockedStation([
    ...eKeys.map((k, i) => ({ id: eIds[i]!, sign_key: k.id })),
    ...cKeys.map((k, i) => ({ id: hex64("c", i), sign_key: k.id })),
  ]);
  try {
    const me = s.ep.id();
    const myVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ1";
    s.vaults.putVault(s.vault(myVaultId, "Alice"));
    // 200 asks of vaults she is no member of, 500 of revoked devices in hers with later times.
    for (let i = 0; i < 200; i++) {
      const other = `v_01HZZZZZZZZZZZZZZZZZZZZ${String(i).padStart(3, "0")}`;
      s.vaults.putAsk(s.signAsk(s.signer, other, hex64("a", i), 1000 + i));
    }
    for (let i = 0; i < 500; i++) s.vaults.putAsk(s.signAsk(s.signer, myVaultId, hex64("f", i), 5000 + i));
    const myAsk = s.signAsk(s.signer, myVaultId, me, 2000);
    s.vaults.putAsk(myAsk);
    assert.deepEqual(await s.read(), [myAsk]);

    // A second vault's 5 asks are not cut short by 63 empty vaults of hers, nor by the first vault's.
    const secondVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ2";
    s.vaults.putVault(s.vault(secondVaultId, "Second"));
    const second = [s.signAsk(s.signer, secondVaultId, me, 1900)];
    for (let i = 0; i < 63; i++) {
      const emptyId = `v_01HZZZZZZZZZZZZZZZZZZZZ${i.toString(36).toUpperCase().padStart(3, "0").replace(/O/g, "8").replace(/I/g, "9").replace(/L/g, "7").replace(/U/g, "6")}`;
      s.vaults.putVault(s.vault(emptyId, `Empty-${i}`));
    }
    for (let i = 0; i < 4; i++) second.push(s.signAsk(eKeys[i]!, secondVaultId, eIds[i]!, 1901 + i));
    for (const x of second.slice(1)) s.vaults.putAsk(x);
    s.vaults.putAsk(second[0]!);
    const two = await s.read();
    assert.equal(two.filter((x) => x.vault === secondVaultId).length, 5, "empty vaults must not cap the second vault below its 5 asks");
    assert.deepEqual(two.filter((x) => x.vault === secondVaultId).sort((x, y) => x.at - y.at), second.sort((x, y) => x.at - y.at));
    assert.equal(two.filter((x) => x.vault === myVaultId).length, 1);

    // A third vault: 68 newer asks of active devices whose signatures do not hold (a rotated key) above the one valid ask.
    const thirdVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ3";
    s.vaults.putVault(s.vault(thirdVaultId, "Third"));
    for (let i = 0; i < 68; i++) {
      const bad = s.signAsk(eKeys[i]!, thirdVaultId, eIds[i]!, 9000 + i);
      s.vaults.putAsk({ ...bad, sig: { ...bad.sig, sig: "00".repeat(64) } });
    }
    const validUnderStale = s.signAsk(s.signer, thirdVaultId, me, 1500);
    s.vaults.putAsk(validUnderStale);
    assert.deepEqual((await s.read()).filter((x) => x.vault === thirdVaultId), [validUnderStale], "past 68 stale rotated-key rows to the valid ask");

    // A big vault: 2,000 asks of revoked devices, newer, above hers; 300 active devices in the lock read without a cliff.
    const bigVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ4";
    s.vaults.putVault(s.vault(bigVaultId, "Big"));
    for (let i = 0; i < 2000; i++) s.vaults.putAsk(s.signAsk(s.signer, bigVaultId, hex64("d", i), 20000 + i));
    const bigAsk = s.signAsk(s.signer, bigVaultId, me, 1200);
    s.vaults.putAsk(bigAsk);
    assert.deepEqual((await s.read()).filter((x) => x.vault === bigVaultId), [bigAsk]);

    // 130 asks of her own device by signers the lock no longer names, newer: never crowding out her signer's.
    const rotVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ5";
    s.vaults.putVault(s.vault(rotVaultId, "Rotated"));
    for (let i = 0; i < 130; i++) {
      const stale = { ...s.signAsk(s.signer, rotVaultId, me, 30000 + i), sig: { key: `ed25519:${i.toString(16).padStart(64, "0")}`, alg: "Ed25519" as const, sig: "00".repeat(64) } };
      s.vaults.putAsk(stale);
    }
    const validAfter130 = s.signAsk(s.signer, rotVaultId, me, 1100);
    s.vaults.putAsk(validAfter130);
    const last = await s.read();
    assert.deepEqual(last.filter((x) => x.vault === rotVaultId), [validAfter130], "130 rotated-signer asks must not crowd out the active signer's");
    // And everything before still as it was.
    assert.deepEqual(last.filter((x) => x.vault === myVaultId), [myAsk]);
    assert.deepEqual(last.filter((x) => x.vault === thirdVaultId), [validUnderStale]);
    assert.deepEqual(last.filter((x) => x.vault === bigVaultId), [bigAsk]);
    assert.equal(last.filter((x) => x.vault === secondVaultId).length, 5);
    assert.equal(last.length, 9);
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: GET /vault/asks: 128 rows of rotated-out signers never take the scan budget from the 257th device's ask", { skip, timeout: 120000 }, async () => {
  const dKeys = Array.from({ length: 257 }, () => edKey());
  const dIds = dKeys.map((_, i) => hex64("d", i));
  const s = await lockedStation(dKeys.map((k, i) => ({ id: dIds[i]!, sign_key: k.id })));
  try {
    const legVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ6";
    s.vaults.putVault(s.vault(legVaultId, "LegacyRot257"));
    for (let i = 0; i < 128; i++) {
      const stale: KeyAsk = { v: 1, ws: "w1", vault: legVaultId, device: dIds[i]!, box: s.box, at: 9500 + i, sig: { key: `ed25519:dead${i.toString(16).padStart(60, "0")}`, alg: "Ed25519", sig: "00".repeat(64) } };
      s.vaults.putAsk(stale);
    }
    const valid257 = s.signAsk(dKeys[256]!, legVaultId, dIds[256]!, 2500);
    s.vaults.putAsk(valid257);
    assert.deepEqual((await s.read()).filter((x) => x.vault === legVaultId), [valid257], "rows of rotated signers filtered before the scan budget");
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: after signer rotation only the current ask is visible and both signer slots survive", { skip, timeout: 120000 }, async () => {
  const s = await lockedStation([]);
  try {
    const me = s.ep.id();
    const vaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ7";
    s.vaults.putVault(s.vault(vaultId, "Rotation"));
    const cert = (by: EdKey, at: number) => {
      const unsigned = { v: 1 as const, ws: "w1", device: me, box: s.box, at };
      return { ...unsigned, sig: { key: by.id, alg: "Ed25519" as const, sig: by.sign(signedBytes(unsigned, TAG.box)) } };
    };
    const k0 = s.signer;
    const put0 = await s.ask("PUT", "/vault/boxes", cert(k0, 100));
    assert.equal(put0.status, 200, put0.text);
    const ask0 = await s.ask("PUT", "/vault/asks", s.signAsk(k0, vaultId, me, 100));
    assert.equal(ask0.status, 200, ask0.text);
    const k1 = edKey();
    await s.rotate(k1, 2000);
    const put1 = await s.ask("PUT", "/vault/boxes", cert(k1, 200));
    assert.equal(put1.status, 200, put1.text);
    const ask1 = await s.ask("PUT", "/vault/asks", s.signAsk(k1, vaultId, me, 200));
    assert.equal(ask1.status, 200, ask1.text);
    for (const key of [k0.id, k1.id]) {
      assert.equal(s.vaults.box("w1", me, key)?.sig.key, key);
      assert.equal(s.vaults.askSnapshot("w1", vaultId, me, key)?.value.sig.key, key);
    }
    assert.deepEqual((await s.read()).filter((x) => x.vault === vaultId).map((x) => x.sig.key), [k1.id]);
  } finally {
    await s.stop();
  }
});

// ---- R6 P2-3's collision on the binary: a workspace whose chain moved to its people's own logs (lock-moved-world.ts),
// alice's log and bob's each claiming one device id under a signer of theirs (K1 alice's, K_bob bob's: both active, bob's
// in the state's extra devices). The chain (mesh/lock.json), both logs (mesh/person-chains.json) and alice's statements'
// bodies (mesh/locks/<ws>.bodies.json) put in the files the station keeps them in, and the device's box certificate and
// key ask put through the member door, once as each person. ----

/// An Ed25519 key from its 32-byte seed (the seed an iroh endpoint is bound with), signing as lock-moved-world.ts' keys.
function seedKey(seed: Buffer) {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}

test("blackbox HTTP: two members' devices claiming one device id in a moved workspace: both box certificates and asks survive", { skip, timeout: 120000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const ws = "01HMOVEDCOLLIDECOLLIDECOLL";
  // The one device id both claim: the member door's endpoint, bound with its key's seed.
  const seed = randomBytes(32);
  const base = seedKey(seed);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: seed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  assert.equal(ep.id(), base.hex);
  const k1 = movedEd(), kBob = movedEd();
  const alice = new Log("alice", { key: movedEd(), signer: k1, base });
  const bob = new Log("bob", { key: movedEd(), signer: kBob, base });
  const settings = { origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: grantKeys };
  const body = {
    ...settings, owner: "alice",
    members: [{ sub: "alice", email: "alice@x.com", role: "owner" }],
    devices: [{ id: base.hex, sub: "alice", kind: "app", label: "alice", sign_key: k1.id }],
    passkeys: [], stations: [{ key: a.id, name: "a" }], gateways: [],
  };
  const first = movedSigned({ v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as never, k1);
  const moved = movedSigned({ v: 1, ws, seq: 1, prev: entryHash(first), at: 1000, kind: "moved", body: { root: alice.genesis } } as never, k1);
  alice.say("open", { ...settings, email: "alice@x.com" }, ws);
  alice.say("member", { sub: "bob", email: "bob@x.com", lock: bob.genesis, role: "member" }, ws);
  alice.say("station", { key: a.id }, ws);
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: ws, workspace_name: "Moved", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh", "locks"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries: [first, moved] }));
  writeFileSync(join(a.data, "mesh", "person-chains.json"), JSON.stringify({
    chains: { [alice.genesis]: alice.entries, [bob.genesis]: bob.entries },
    heard: { [alice.genesis]: [ws], [bob.genesis]: [ws] },
  }));
  writeFileSync(join(a.data, "mesh", "locks", `${ws}.bodies.json`), JSON.stringify({ bodies: [...alice.bodies.values()] }));

  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  let db: DatabaseSync | null = null;
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    // Each person's hello names the device by its base key with its proof for this endpoint, as an app's does.
    const proved = { device: base.hex, proof: base.sign(endpointBytes(ws, ep.id())) };
    const door = async (credential: string) => {
      const conn = await ep.connect({ id: a.id, relays: [], ips: [at] }, Buffer.from("stillfail/admin/1"));
      const ctrl = await conn.openBi();
      await writeLine(ctrl, { credential, lock: proved });
      return { conn, ctrl, helloReply: await new LineReader(ctrl).line() };
    };
    const doors = {
      alice: await door(signMemberJwt(ws, ep.id(), "owner", { sub: "alice", email: "alice@x.com" })),
      bob: await door(signMemberJwt(ws, ep.id(), "member", { sub: "bob", email: "bob@x.com" })),
    };
    assert.ok(doors.alice.helloReply.ok, JSON.stringify(doors.alice.helloReply));
    assert.ok(doors.bob.helloReply.ok, JSON.stringify(doors.bob.helloReply));
    const ask = async (who: "alice" | "bob", method: string, path: string, value?: unknown) => {
      const bytes = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
      const r = await adminRaw(doors[who].conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
    const box = newBoxPair().pub;
    const cert = (by: EdKey, at: number) => {
      const unsigned = { v: 1 as const, ws, device: base.hex, box, at };
      return { ...unsigned, sig: { key: by.id, alg: "Ed25519" as const, sig: by.sign(signedBytes(unsigned, TAG.box)) } };
    };
    const keptBox = (signer: string) => (db!.prepare("SELECT body FROM vault_box_signers WHERE ws = ? AND device = ? AND signer = ?").get(ws, base.hex, signer) as { body: string } | undefined)?.body;
    const putA = await ask("alice", "PUT", "/vault/boxes", cert(k1, 200));
    assert.equal(putA.status, 200, putA.text);
    const putB = await ask("bob", "PUT", "/vault/boxes", cert(kBob, 300));
    assert.equal(putB.status, 200, putB.text);
    assert.equal(JSON.parse(keptBox(kBob.id) ?? "null")?.sig?.key, kBob.id, "bob's certificate kept in vault_box_signers");
    assert.equal(JSON.parse(keptBox(k1.id) ?? "null")?.sig?.key, k1.id, "alice's kept beside it");

    // A vault both see, its key asked by the device as each of them.
    const vaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ8";
    new VaultStore(db).putVault({ v: 1, ws, id: vaultId, seq: 0, owner: "alice", name: "Shared", members: ["alice", "bob"], epoch: 0, keys: [], at: 1000, sig: { key: k1.id, alg: "Ed25519", sig: "00".repeat(64) } });
    const keyAsk = (by: EdKey, at: number): KeyAsk => {
      const unsigned = { v: 1 as const, ws, vault: vaultId, device: base.hex, box, at };
      return { ...unsigned, sig: { key: by.id, alg: "Ed25519", sig: by.sign(signedBytes(unsigned, TAG.ask)) } };
    };
    const keptAsk = (signer: string) => (db!.prepare("SELECT body FROM vault_ask_signers WHERE ws = ? AND vault = ? AND device = ? AND signer = ?").get(ws, vaultId, base.hex, signer) as { body: string } | undefined)?.body;
    const askA = await ask("alice", "PUT", "/vault/asks", keyAsk(k1, 200));
    assert.equal(askA.status, 200, askA.text);
    const askB = await ask("bob", "PUT", "/vault/asks", keyAsk(kBob, 300));
    assert.equal(askB.status, 200, askB.text);
    assert.equal(JSON.parse(keptAsk(k1.id) ?? "null")?.sig?.key, k1.id);
    assert.equal(JSON.parse(keptAsk(kBob.id) ?? "null")?.sig?.key, kBob.id, "bob's ask kept in vault_ask_signers");
  } finally {
    db?.close();
    await ep.close();
    await station.stop();
  }
});
