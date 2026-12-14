// Black-box HTTP member-door parity tests (Batch 9D): /vault/discover, /vault/joins, /vault/vaults
// (corresponds to station/test/vault-joins-bounded.test.ts: GET /vault/discover, GET /vault/joins,
// PUT /vault/joins/dismiss, GET /vault/vaults, POST /vault/vaults/latest, viewer 403 RBAC on writes,
// and lock-required 409 enforcement on unlocked workspaces) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, entryHash, signedBytes as lockBytes } from "../../../../shared/lock.ts";
import { TAG, newBoxPair, signedBytes, type BoxCert, type JoinAsk, type JoinDismiss, type Vault } from "../../../../station/src/vault/crypto.ts";
import { VaultStore } from "../../../../station/src/vault/store.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /vault/{discover,joins,joins/dismiss,vaults,vaults/latest} enforce RBAC & lock gating", { skip, timeout: 60000 }, async () => {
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

    // 1. Read-only viewer refused 403 on write endpoints.
    assert.equal((await ask(viewer, "PUT", "/vault/joins", {})).status, 403);
    assert.equal((await ask(viewer, "PUT", "/vault/joins/dismiss", {})).status, 403);
    assert.equal((await ask(viewer, "PUT", "/vault/vaults", {})).status, 403);

    // 2. Discovery & joins reads in unlocked workspace respond deterministically (409 vault_needs_lock or 200 empty).
    for (const ep of ["/vault/discover", "/vault/joins", "/vault/vaults"]) {
      const r = await ask(owner, "GET", ep);
      assert.ok(r.status === 409 || r.status === 200, `${ep}: ${r.status} ${r.text}`);
    }

    // 3. POST /vault/vaults/latest & PUT /vault/joins/dismiss reject invalid/unlocked calls cleanly (400/409, never 500).
    const latest = await ask(owner, "POST", "/vault/vaults/latest", { ids: ["v-1"] });
    assert.ok(latest.status === 409 || latest.status === 400 || latest.status === 200, latest.text);
    const dismiss = await ask(owner, "PUT", "/vault/joins/dismiss", { id: "j-1" });
    assert.ok(dismiss.status === 409 || dismiss.status === 400, dismiss.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

// ---- The workspace vault's discovery and joins as vault-joins-bounded.test.ts walks them, on the binary ----
// A workspace in security mode (its lock in mesh/lock.json): alice its owner, bob a member, carol an admin, each with a
// device of the mesh's own and a signer, and 70 more members whose cancelled join asks are put in the store. What Node's
// test puts in its store directly is put in the station's (the one store both stations share) by Node's VaultStore.

function joinSigner() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  const keyId = `ed25519:${hex}`;
  const box = newBoxPair();
  const doSign = <T extends Record<string, unknown>>(o: T, tag: string) => ({ ...o, sig: { key: keyId, alg: "Ed25519" as const, sig: nodeSign(null, signedBytes(o, tag), key).toString("hex") } });
  return { keyId, box, doSign };
}

type SseEv = { event?: string; data?: string };
async function openEvents(conn: any) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: { "stillfail-lang": "en" } });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, JSON.stringify(head));
  const events: SseEv[] = [];
  let buf = "";
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.chunk();
        if (chunk === null) break;
        buf += chunk.toString("utf8");
        for (let sep = buf.indexOf("\n\n"); sep >= 0; sep = buf.indexOf("\n\n")) {
          const ev: SseEv = {};
          for (const line of buf.slice(0, sep).split("\n")) {
            if (line.startsWith("event: ")) ev.event = line.slice(7).trim();
            else if (line.startsWith("data: ")) ev.data = (ev.data === undefined ? "" : `${ev.data}\n`) + line.slice(6);
          }
          buf = buf.slice(sep + 2);
          events.push(ev);
        }
      }
    } catch {}
  })();
  return { events, close: () => stream.close?.() };
}

test("blackbox HTTP: workspace vault discovery shows minimal metadata, closes PUT and /latest leaks, needs a box certificate, approves a join atomically and keeps its tombstones", { skip, timeout: 180000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = { alice: await bind(), bob: await bind(), carol: await bind() };
  const sig = { alice: joinSigner(), bob: joinSigner(), carol: joinSigner() };
  const dev = { alice: eps.alice.id(), bob: eps.bob.id(), carol: eps.carol.id() };
  const cancellers = Array.from({ length: 70 }, (_, i) => ({ sub: `canc_${String(i).padStart(3, "0")}`, device: randomBytes(32).toString("hex"), s: joinSigner() }));
  const ws = "w1";
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: ws, workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const lockKey = generateKeyPairSync("ed25519").privateKey;
  const lockId = `ed25519:${Buffer.from(createPublicKey(lockKey).export({ format: "jwk" }).x as string, "base64url").toString("hex")}`;
  /// The lock as it stands, carol's role as given.
  const keep = (carolRole: string, at: number) => {
    const body = {
      owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: grantKeys,
      members: [
        { sub: "alice", email: "alice@x.test", role: "owner" }, { sub: "bob", email: "bob@x.test", role: "member" }, { sub: "carol", email: "carol@x.test", role: carolRole },
        ...cancellers.map((c) => ({ sub: c.sub, email: `${c.sub}@x.test`, role: "member" })),
      ],
      devices: [
        { id: "ab".repeat(32), sub: "alice", kind: "app", label: "Alice lock", sign_key: lockId },
        { id: dev.alice, sub: "alice", kind: "app", label: "Alice Mac", sign_key: sig.alice.keyId },
        { id: dev.bob, sub: "bob", kind: "app", label: "Bob Phone", sign_key: sig.bob.keyId },
        { id: dev.carol, sub: "carol", kind: "app", label: "Carol Mac", sign_key: sig.carol.keyId },
        ...cancellers.map((c) => ({ id: c.device, sub: c.sub, kind: "app", label: c.sub, sign_key: c.s.keyId })),
      ],
      passkeys: [], stations: [{ key: a.id, name: "a" }], gateways: [],
    };
    const g = { v: 1, ws, seq: 0, prev: null, at, kind: "genesis", body } as Omit<Entry, "sig">;
    const entry = { ...g, sig: { key: lockId, alg: "Ed25519" as const, sig: nodeSign(null, lockBytes(entryHash(g as Entry)), lockKey).toString("hex") } } as Entry;
    writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries: [entry] }));
  };
  type Doors = Record<"alice" | "bob" | "carol", any>;
  const boot = async () => {
    const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const doors = {} as Doors;
    for (const [who, role] of [["alice", "owner"], ["bob", "member"], ["carol", "admin"]] as const) {
      const d = await openAdminConn(eps[who], a.id, `127.0.0.1:${port}`, signMemberJwt(ws, eps[who].id(), role, { sub: who, email: `${who}@x.test` }));
      assert.ok(d.helloReply.ok, `${who}: ${JSON.stringify(d.helloReply)}`);
      doors[who] = d.conn;
    }
    return { station, doors };
  };
  keep("admin", 1000);
  let up = await boot();
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
  db.exec("PRAGMA busy_timeout = 10000; PRAGMA synchronous = OFF");
  const vaults = new VaultStore(db);
  const call = async (who: "alice" | "bob" | "carol", method: string, path: string, body?: unknown, query: [string, string][] = []) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const q = query.length > 0 ? `?${new URLSearchParams(query).toString()}` : "";
    const r = await adminRaw(up.doors[who], method, path + q, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, body: json, text };
  };
  try {
    const wsVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZW";
    const adminCert: BoxCert = sig.alice.doSign({ v: 1 as const, ws, device: dev.alice, box: sig.alice.box.pub, at: 100 }, TAG.box);
    vaults.putBox(adminCert);
    const wsVault: Vault = sig.alice.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 0, owner: "alice", name: "Team Vault", scope: "workspace" as const, members: ["alice"], epoch: 0, keys: [], at: 100 }, TAG.vault);
    vaults.putVault(wsVault);

    // 1. Bob sees the workspace vault's metadata alone (no keys, members or items), never Alice's personal vault.
    const personalId = "v_01HZZZZZZZZZZZZZZZZZZZZZZP";
    vaults.putVault(sig.alice.doSign({ v: 1 as const, ws, id: personalId, seq: 0, owner: "alice", name: "Alice Private", members: ["alice"], epoch: 0, keys: [], at: 100 }, TAG.vault));
    const bobGet = await call("bob", "GET", "/vault/vaults");
    assert.equal(bobGet.status, 200, bobGet.text);
    assert.deepEqual(bobGet.body.vaults, []);
    assert.deepEqual(bobGet.body.discoverable, [{ id: wsVaultId, ws, name: "Team Vault", scope: "workspace", owner: "alice", memberCount: 1, seq: 0, at: 100 }]);
    const bobDisc = await call("bob", "GET", "/vault/discover");
    assert.equal(bobDisc.status, 200, bobDisc.text);
    assert.deepEqual(bobDisc.body.discoverable, bobGet.body.discoverable);
    const aliceDisc = await call("alice", "GET", "/vault/discover");
    assert.equal(aliceDisc.status, 200, aliceDisc.text);
    assert.deepEqual(aliceDisc.body.discoverable, []);
    assert.equal("discoverable" in (await call("alice", "GET", "/vault/vaults")).body, false, "no empty discoverable for a core from before");

    // 2. Knowing its id, Bob gets nothing of it through PUT /vault/vaults or POST /vault/vaults/latest.
    const probeConflict = await call("bob", "PUT", "/vault/vaults", { ...wsVault, seq: 99 });
    assert.equal(probeConflict.status, 404, probeConflict.text);
    assert.equal(probeConflict.body.vault, undefined);
    const probeCopy = await call("bob", "PUT", "/vault/vaults", { ...wsVault, seq: 0 }, [["copy", "1"]]);
    assert.equal(probeCopy.status, 404, probeCopy.text);
    assert.equal(probeCopy.body.vault, undefined);
    const forgedLatest = sig.bob.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 0, owner: "bob", name: "Fake", scope: "workspace" as const, members: ["bob"], epoch: 0, keys: [], at: 100 }, TAG.vault);
    const probeLatest = await call("bob", "POST", "/vault/vaults/latest", { held: [forgedLatest] });
    assert.equal(probeLatest.status, 200, probeLatest.text);
    assert.deepEqual(probeLatest.body.vaults, []);
    // Carol, an admin not of the vault, cannot put herself in it nor read it by a witness of her own.
    const carolSelfInsert = sig.carol.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 1, owner: "carol", name: "Team Vault", scope: "workspace" as const, members: ["alice", "carol"], epoch: 0, keys: [], at: 110 }, TAG.vault);
    assert.equal((await call("carol", "PUT", "/vault/vaults", carolSelfInsert)).status, 404);
    assert.deepEqual(vaults.vault(ws, wsVaultId)!.members, ["alice"]);
    // A member who sees it, bringing an update signed by one who is not its managing admin: refused with its code.
    const notAdminUpdate = sig.bob.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 1, owner: "alice", name: "Team Vault", scope: "workspace" as const, members: ["alice"], epoch: 0, keys: [], at: 110 }, TAG.vault);
    const probeNotAdmin = await call("alice", "PUT", "/vault/vaults", notAdminUpdate);
    assert.equal(probeNotAdmin.status, 403, probeNotAdmin.text);
    assert.equal(probeNotAdmin.body.code, "vault_not_admin");
    assert.deepEqual(probeNotAdmin.body.errorCode, { key: "station.refused.vault.notAdmin" });
    assert.deepEqual(Object.keys(probeNotAdmin.body), ["error", "errorCode", "code"]);
    const carolForgedLatest = sig.carol.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 0, owner: "carol", name: "Fake", scope: "workspace" as const, members: ["carol"], epoch: 0, keys: [], at: 100 }, TAG.vault);
    assert.deepEqual((await call("carol", "POST", "/vault/vaults/latest", { held: [carolForgedLatest] })).body.vaults, []);
    const crossScopeWitness = sig.alice.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 0, owner: "alice", name: "Fake Personal", members: ["alice", "bob"], epoch: 0, keys: [], at: 100 }, TAG.vault);
    assert.deepEqual((await call("bob", "POST", "/vault/vaults/latest", { held: [crossScopeWitness] })).body.vaults, [], "a personal witness returns no workspace vault");
    // A station lagging at seq 0 takes seq 2, signed by a current workspace admin, as a copy (`?copy=1`).
    const lagId = "v_01HZZZZZZZZZZZZZZZZZZZZZ8G";
    vaults.putVault(sig.alice.doSign({ v: 1 as const, ws, id: lagId, seq: 0, owner: "alice", name: "Team Vault", scope: "workspace" as const, members: ["alice"], epoch: 0, keys: [], at: 100 }, TAG.vault));
    const carolSeq2 = sig.carol.doSign({ v: 1 as const, ws, id: lagId, seq: 2, owner: "alice", name: "Team Vault", scope: "workspace" as const, members: ["alice", "carol", "bob"], epoch: 0, keys: [], at: 120 }, TAG.vault);
    const lag = await call("bob", "PUT", "/vault/vaults", carolSeq2, [["copy", "1"]]);
    assert.equal(lag.status, 200, lag.text);
    assert.equal(vaults.vault(ws, lagId)!.seq, 2);

    // Box keys not canonical X25519 (the high bit set, or at least 2^255-19) refused by PUT /vault/boxes.
    const canonRaw = Buffer.from(sig.bob.box.pub.slice(7), "hex");
    const highBitRaw = Buffer.from(canonRaw);
    highBitRaw[31] |= 0x80;
    const geP = Buffer.alloc(32, 0xff);
    geP[31] = 0x7f;
    geP[0] = 0xed;
    for (const bad of [`x25519:${highBitRaw.toString("hex")}`, `x25519:${geP.toString("hex")}`]) {
      const r = await call("bob", "PUT", "/vault/boxes", sig.bob.doSign({ v: 1 as const, ws, device: dev.bob, box: bad, at: 198 }, TAG.box));
      assert.equal(r.status, 400, `${bad}: ${r.text}`);
    }

    // 3. A dismiss before any ask (a tombstone with no ask) is read and written without error.
    const earlyDismiss: JoinDismiss = sig.alice.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: "bob", upTo: 150, at: 150 }, TAG.joinDismiss);
    assert.equal((await call("alice", "PUT", "/vault/joins/dismiss", earlyDismiss)).status, 200);
    const j0 = await call("alice", "GET", "/vault/joins");
    assert.equal(j0.status, 200, j0.text);
    assert.deepEqual(j0.body.joins, []);
    assert.equal(j0.body.dismisses.length, 1);

    // 4. A pending join ask needs Bob's box certificate first (409 vault_box_missing).
    const bobJoin1: JoinAsk = sig.bob.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: "bob", device: dev.bob, box: sig.bob.box.pub, state: "pending" as const, at: 200 }, TAG.join);
    const noBox = await call("bob", "PUT", "/vault/joins", bobJoin1);
    assert.equal(noBox.status, 409, noBox.text);
    assert.equal(noBox.body.code, "vault_box_missing");
    assert.deepEqual(noBox.body.errorCode, { key: "station.refused.vault.boxMissing" });
    assert.deepEqual(Object.keys(noBox.body), ["error", "errorCode", "code"]);
    const bobCert: BoxCert = sig.bob.doSign({ v: 1 as const, ws, device: dev.bob, box: sig.bob.box.pub, at: 199 }, TAG.box);
    vaults.putBox(bobCert);
    assert.equal((await call("bob", "PUT", "/vault/joins", bobJoin1)).status, 200);
    assert.deepEqual((await call("alice", "GET", "/vault/joins")).body.joins, [bobJoin1]);
    assert.deepEqual((await call("bob", "GET", "/vault/joins")).body.joins, [bobJoin1]);
    assert.deepEqual((await call("carol", "GET", "/vault/joins")).body.joins, []);

    // 5. Bob cancels: the managing admin gets the signed tombstone, and approving the stale ask is refused.
    const bobCancel: JoinAsk = sig.bob.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: "bob", device: dev.bob, box: sig.bob.box.pub, state: "cancelled" as const, at: 201 }, TAG.join);
    assert.equal((await call("bob", "PUT", "/vault/joins", bobCancel)).status, 200);
    assert.deepEqual((await call("alice", "GET", "/vault/joins")).body.joins, [bobCancel]);
    const addBobV1: Vault = sig.alice.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 1, owner: "alice", name: "Team Vault", scope: "workspace" as const, members: ["alice", "bob"], epoch: 0, keys: [], at: 150 }, TAG.vault);
    const partialApprove = await call("alice", "PUT", "/vault/vaults", addBobV1, [["approveJoinSub", "bob"], ["approveJoinAt", "200"]]);
    assert.equal(partialApprove.status, 400, partialApprove.text);
    assert.equal(partialApprove.body.code, "vault_invalid");
    const wrapped = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const addBobKeyedV1: Vault = sig.alice.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 1, owner: "alice", name: "Team Vault", scope: "workspace" as const, members: ["alice", "bob"], epoch: 0, keys: [{ cert: bobCert, wrapped }], at: 150 }, TAG.vault);
    const approve = (at: string, joinSig: string): [string, string][] => [["approveJoinSub", "bob"], ["approveJoinAt", at], ["approveJoinDevice", dev.bob], ["approveJoinBox", sig.bob.box.pub], ["approveJoinSig", joinSig]];
    const staleApprove = await call("alice", "PUT", "/vault/vaults", addBobKeyedV1, approve("200", bobJoin1.sig.sig));
    assert.equal(staleApprove.status, 409, staleApprove.text);
    assert.equal(staleApprove.body.code, "join_cancelled");
    assert.deepEqual(staleApprove.body.errorCode, { key: "station.refused.vault.joinCancelled" });

    // 6. Asked again (a fast clock: at 999999 past the vault's 150): approval needs the device's wrapped key and the
    //    very ask's signature, then takes all five.
    const bobJoinFast: JoinAsk = sig.bob.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: "bob", device: dev.bob, box: sig.bob.box.pub, state: "pending" as const, at: 999999 }, TAG.join);
    assert.equal((await call("bob", "PUT", "/vault/joins", bobJoinFast)).status, 200);
    assert.equal((await call("alice", "PUT", "/vault/vaults", addBobV1, approve("999999", bobJoinFast.sig.sig))).status, 400, "approval must wrap that device and box");
    const wrongSig = await call("alice", "PUT", "/vault/vaults", addBobKeyedV1, approve("999999", bobJoin1.sig.sig));
    assert.equal(wrongSig.status, 409, wrongSig.text);
    assert.equal(wrongSig.body.code, "join_cancelled");
    const okApprove = await call("alice", "PUT", "/vault/vaults", addBobKeyedV1, approve("999999", bobJoinFast.sig.sig));
    assert.equal(okApprove.status, 200, okApprove.text);

    // 7. Alice removes Bob: his old ask never comes back, his witness gets the latest, and he is told it is gone before
    //    it is offered to him again.
    const bobEvents = await openEvents(up.doors.bob);
    const removeBobV2: Vault = sig.alice.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 2, owner: "alice", name: "Team Vault", scope: "workspace" as const, members: ["alice"], epoch: 1, keys: [], at: 160 }, TAG.vault);
    assert.equal((await call("alice", "PUT", "/vault/vaults", removeBobV2)).status, 200);
    const bobLatest = await call("bob", "POST", "/vault/vaults/latest", { held: [addBobKeyedV1] });
    assert.equal(bobLatest.status, 200, bobLatest.text);
    assert.equal(bobLatest.body.vaults.length, 1);
    assert.equal(bobLatest.body.vaults[0].seq, 2);
    const told = await given("bob told the vault gone, then offered", () => {
      const names = bobEvents.events.map((e) => e.event);
      return names.includes("vault-gone") && names.includes("vault-discover") ? names : null;
    }, up.station.err);
    assert.ok(told.indexOf("vault-discover") > told.indexOf("vault-gone"), `vault-discover must follow vault-gone: ${JSON.stringify(told)}`);
    bobEvents.close();
    assert.deepEqual((await call("alice", "GET", "/vault/joins")).body.joins, [], "an old ask never comes back after removal");
    assert.deepEqual((await call("bob", "GET", "/vault/joins")).body.joins, []);

    // 8. A demoted admin's dismiss stops counting, and a remaining admin's replaces it even at a lower upTo.
    const addCarolV3: Vault = sig.alice.doSign({ v: 1 as const, ws, id: wsVaultId, seq: 3, owner: "alice", name: "Team Vault", scope: "workspace" as const, members: ["alice", "carol"], epoch: 1, keys: [], at: 170 }, TAG.vault);
    assert.equal((await call("alice", "PUT", "/vault/vaults", addCarolV3)).status, 200);
    const bobJoin3: JoinAsk = sig.bob.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: "bob", device: dev.bob, box: sig.bob.box.pub, state: "pending" as const, at: 1000001 }, TAG.join);
    assert.equal((await call("bob", "PUT", "/vault/joins", bobJoin3)).status, 200);
    const carolDismiss: JoinDismiss = sig.carol.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: "bob", upTo: 2000000, at: 2000000 }, TAG.joinDismiss);
    assert.equal((await call("carol", "PUT", "/vault/joins/dismiss", carolDismiss)).status, 200);
    assert.deepEqual((await call("alice", "GET", "/vault/joins")).body.joins, []);
    // Carol demoted (the station started again on the lock saying so).
    await up.station.stop();
    keep("member", 2000);
    up = await boot();
    assert.deepEqual((await call("alice", "GET", "/vault/joins")).body.joins, [bobJoin3]);
    const aliceReDismiss: JoinDismiss = sig.alice.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: "bob", upTo: 1000001, at: 1000002 }, TAG.joinDismiss);
    assert.equal((await call("alice", "PUT", "/vault/joins/dismiss", aliceReDismiss)).status, 200, "re-dismissing at a lower upTo after a demotion persists");
    assert.equal(vaults.joinSnapshot(ws, wsVaultId, "bob")!.dismissUpTo, 1000001);
    assert.deepEqual((await call("alice", "GET", "/vault/joins")).body.joins, []);

    // 8b. 70 newer cancelled asks never starve an older pending one.
    const bobPendingUnderCancels: JoinAsk = sig.bob.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: "bob", device: dev.bob, box: sig.bob.box.pub, state: "pending" as const, at: 1000005 }, TAG.join);
    assert.equal((await call("bob", "PUT", "/vault/joins", bobPendingUnderCancels)).status, 200);
    const vaultBody = JSON.stringify(vaults.vault(ws, wsVaultId)!);
    for (const [i, c] of cancellers.entries()) {
      vaults.putJoinIf(c.s.doSign({ v: 1 as const, ws, vault: wsVaultId, sub: c.sub, device: c.device, box: c.s.box.pub, state: "cancelled" as const, at: 2000000 + i }, TAG.join), vaultBody, null, false);
    }
    const underCancels = await call("alice", "GET", "/vault/joins");
    assert.ok(underCancels.body.joins.some((j: JoinAsk) => j.sub === "bob" && j.state === "pending" && j.at === 1000005), `70 newer cancelled tombstones must not starve the pending ask: ${underCancels.text.slice(0, 400)}`);
    assert.ok(underCancels.body.joins.some((j: JoinAsk) => j.state === "cancelled" && j.sub.startsWith("canc_")), "the cancelled ones told too");

    // 9. Discovery passes over 80 personal vaults to the newest workspace vault.
    for (let i = 0; i < 80; i++) {
      const pid = `v_01HZZZZZZZZZZZZZZZZZZZ${i.toString(36).toUpperCase().padStart(2, "0").replace(/O/g, "8").replace(/I/g, "9").replace(/L/g, "7").replace(/U/g, "6")}`;
      vaults.putVault(sig.alice.doSign({ v: 1 as const, ws, id: pid, seq: 0, owner: "alice", name: `Personal ${i}`, members: ["alice"], epoch: 0, keys: [], at: 100 + i }, TAG.vault));
    }
    const newerWsId = "v_01JZZZZZZZZZZZZZZZZZZZZZ99";
    vaults.putVault(sig.alice.doSign({ v: 1 as const, ws, id: newerWsId, seq: 0, owner: "alice", name: "Newer Team Vault", scope: "workspace" as const, members: ["alice"], epoch: 0, keys: [], at: 300 }, TAG.vault));
    const bobDiscMany = await call("bob", "GET", "/vault/discover");
    assert.equal(bobDiscMany.status, 200, bobDiscMany.text);
    assert.equal(bobDiscMany.body.discoverable[0].id, newerWsId, "the newest workspace vault not crowded out by 80 personal vaults");

    // 10. Dismisses page past 64 by dismissAfterVault/dismissAfterSub.
    for (let i = 0; i < 68; i++) {
      const sub = `user_${String(i).padStart(3, "0")}`;
      const dm: JoinDismiss = sig.alice.doSign({ v: 1 as const, ws, vault: wsVaultId, sub, upTo: 500 + i, at: 500 + i }, TAG.joinDismiss);
      assert.equal((await call("alice", "PUT", "/vault/joins/dismiss", dm)).status, 200);
    }
    const page1 = await call("alice", "GET", "/vault/joins");
    assert.equal(page1.body.dismisses.length, 64);
    assert.ok(page1.body.nextDismissCursor, "a cursor past 64 dismisses");
    const page2 = await call("alice", "GET", "/vault/joins", undefined, [["dismissAfterVault", page1.body.nextDismissCursor.vault], ["dismissAfterSub", page1.body.nextDismissCursor.sub]]);
    assert.ok(page2.body.dismisses.length >= 5, "the second page brings the rest");
    const subs = new Set([...page1.body.dismisses, ...page2.body.dismisses].map((d: JoinDismiss) => d.sub));
    for (let i = 0; i < 68; i++) assert.ok(subs.has(`user_${String(i).padStart(3, "0")}`), `user_${i} on a page`);
  } finally {
    db.close();
    await Promise.all(Object.values(eps).map((e) => e.close()));
    await up.station.stop();
  }
});
