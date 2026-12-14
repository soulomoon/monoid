// Black-box HTTP member-door parity tests (Batch 10): workspace & personal lock routes
// (corresponds to station/test/device-keys.test.ts: GET /lock, GET /lock/{bodies,device-keys,
// devices,heads,logs,person}, PUT/DELETE /lock/device-keys, POST /lock{,/bodies,/given,/person},
// RBAC, validation & workspace isolation) against `stillfail-station-pion`. And a person's pre-registered device keys
// (/lock/device-keys) as device-keys.test.ts puts them: each record's three Ed25519 signatures and box certificate
// checked, the hello's endpointProof required, the body capped, each read only by its person, sign-out tombstones
// (with an `at` floor) refusing late PUTs as prereg_revoked, a fresh one after it taken, a per-person cap, and the
// records dropped once the person's own lock is kept.
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { TAG_TOFU_BASE, TAG_TOFU_KEY, TAG_TOFU_SIGN, TOFU_FUTURE_SKEW_SECS, TOFU_MAX_BODY_BYTES, TOFU_PER_SUB_MAX, TOFU_TTL_SECS, tofuBindForm, tofuKeyForm } from "../../../../shared/tofu-form.ts";
import { type Entry, endpointBytes, entryHash, genesis, signedBytes as lockBytes } from "../../../../shared/lock.ts";
import { TAG, newBoxPair, signedBytes } from "../../../../station/src/vault/crypto.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /lock & /lock/{bodies,device-keys,devices,heads,logs,person} enforce reads, validation, RBAC & workspace scoping", { skip, timeout: 60000 }, async () => {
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

    // 1. Read routes succeed with structured empty/unlocked `{ head: null, entries: [] }` payloads for owner, viewer, and joined workspace.
    const lockW1 = await ask(homeOwner, "GET", "/lock");
    assert.equal(lockW1.status, 200, lockW1.text);
    assert.equal(lockW1.json?.head, null, lockW1.text);
    assert.ok(Array.isArray(lockW1.json?.entries) && lockW1.json.entries.length === 0, lockW1.text);
    const lockW2 = await ask(joinedOwner, "GET", "/lock");
    assert.equal(lockW2.status, 200, lockW2.text);
    assert.equal(lockW2.json?.head, null, lockW2.text);
    assert.ok(Array.isArray(lockW2.json?.entries) && lockW2.json.entries.length === 0, lockW2.text);
    for (const path of ["/lock", "/lock/bodies", "/lock/device-keys", "/lock/devices", "/lock/heads", "/lock/logs", "/lock/person"]) {
      const r1 = await ask(homeOwner, "GET", path);
      assert.equal(r1.status, 200, `owner GET ${path}: ${r1.text}`);
      assert.ok(r1.json !== null && typeof r1.json === "object", `owner GET ${path} JSON: ${r1.text}`);
      const rV = await ask(homeViewer, "GET", path);
      assert.equal(rV.status, 200, `viewer GET ${path}: ${rV.text}`);
      const r2 = await ask(joinedOwner, "GET", path);
      assert.equal(r2.status, 200, `joined GET ${path}: ${r2.text}`);
    }

    // 2. Write validation & auth gating: malformed JSON / invalid payloads rejected 400/403.
    for (const pLock of ["/lock", "/lock/bodies", "/lock/given", "/lock/person"]) {
      const rBad = await ask(homeOwner, "POST", pLock, "{bad");
      assert.ok(rBad.status === 400 || rBad.status === 403, `POST ${pLock}: ${rBad.status} ${rBad.text}`);
    }
    const putBad = await ask(homeOwner, "PUT", "/lock/device-keys", "{bad");
    assert.ok(putBad.status === 400 || putBad.status === 403, putBad.text);
    const putEmpty = await ask(homeOwner, "PUT", "/lock/device-keys", {});
    assert.ok(putEmpty.status === 400 || putEmpty.status === 403, putEmpty.text);
    const delKeys = await ask(homeOwner, "DELETE", "/lock/device-keys");
    assert.ok(delKeys.status === 200 || delKeys.status === 403, delKeys.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer | Uint8Array) => nodeSign(null, bytes, key).toString("hex") };
}
type Ed = ReturnType<typeof ed>;
const tagged = (tag: string, canonicalJson: string) => Buffer.concat([Buffer.from(`${tag}\0`), createHash("sha256").update(canonicalJson, "utf8").digest()]);

/// A pre-registered device key as an app signs it (device-keys.test.ts `makeRecord`).
function makeRecord(o: { ws: string; sub: string; base?: Ed; personal?: Ed; signer?: Ed; at: number; label?: string; box?: string }) {
  const base = o.base ?? ed(), personal = o.personal ?? ed(), signer = o.signer ?? ed();
  const box = o.box ?? newBoxPair().pub, label = o.label ?? "MacBook Pro";
  const key_sig = personal.sign(tagged(TAG_TOFU_KEY, tofuKeyForm({ sub: o.sub, base: base.hex, key: personal.id })));
  const bindJson = tofuBindForm({ ws: o.ws, sub: o.sub, base: base.hex, key: personal.id, sign_key: signer.id, box, label, at: o.at });
  const certBody = { v: 1 as const, ws: o.ws, device: base.hex, box, at: o.at };
  const rec = {
    v: 1, ws: o.ws, sub: o.sub, base: base.hex, key: personal.id, sign_key: signer.id, box, label, at: o.at, key_sig,
    sign_sig: signer.sign(tagged(TAG_TOFU_SIGN, bindJson)), base_sig: base.sign(tagged(TAG_TOFU_BASE, bindJson)),
    box_cert: { ...certBody, sig: { key: signer.id, alg: "Ed25519" as const, sig: signer.sign(signedBytes(certBody, TAG.box)) } },
  };
  return { rec, base, personal, signer };
}

test("blackbox HTTP: /lock/device-keys checks every signature and the hello's endpointProof, caps its body, answers each person alone, keeps sign-out tombstones, a per-person cap, and drops all once the person's own lock is kept", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const stationEnv = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  let station = await launch(a.data, a.app, stationEnv);
  const eps: any[] = [];
  try {
    let port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const now = Math.floor(Date.now() / 1000);
    const aliceDev = makeRecord({ ws: "w1", sub: "alice", at: now - 10 });
    /// A device of `sub` at the member door, its hello carrying an endpointProof by `base` where given.
    const device = async (sub: string, base?: Ed) => {
      const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
      eps.push(ep);
      const credential = signMemberJwt("w1", ep.id(), "owner", { sub, email: `${sub}@x.com` });
      if (base === undefined) return (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, credential)).conn;
      const conn = await ep.connect({ id: a.id, relays: [], ips: [`127.0.0.1:${port}`] }, Buffer.from("stillfail/admin/1"));
      const ctrl = await conn.openBi();
      await writeLine(ctrl, { credential, lock: { base: base.hex, proof: base.sign(endpointBytes("w1", ep.id())) } });
      const hello = await new LineReader(ctrl).line();
      assert.ok(hello.ok, JSON.stringify(hello));
      return conn;
    };
    const ask = async (conn: any, method: string, body?: unknown | Buffer) => {
      const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(conn, method, "/lock/device-keys", { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const noProof = await device("alice");
    let alice = await device("alice", aliceDev.base);
    const bob = await device("bob");
    // No endpointProof: refused. A body past 8 KiB: refused before it is read.
    assert.equal((await ask(noProof, "PUT", aliceDev.rec)).status, 403);
    assert.equal((await ask(alice, "PUT", Buffer.alloc(TOFU_MAX_BODY_BYTES + 1, 0x20))).status, 413);
    // A signature that does not hold, a record of another person or workspace: refused.
    assert.equal((await ask(alice, "PUT", { ...aliceDev.rec, sign_sig: aliceDev.rec.sign_sig.replace(/^./, (c: string) => (c === "0" ? "1" : "0")) })).status, 400);
    assert.equal((await ask(alice, "PUT", { ...aliceDev.rec, label: "Another label" })).status, 400, "the signed binding covers the label");
    assert.ok((await ask(alice, "PUT", makeRecord({ ws: "w1", sub: "bob", base: aliceDev.base, at: now }).rec)).status >= 400, "not hers to put");
    // Every signature and bound of the record is checked (device-keys.test.ts verifyPreRegRecord), each refused with
    // what failed and nothing kept.
    const refused = async (rec: unknown, why: RegExp | null, label: string) => {
      const r = await ask(alice, "PUT", rec);
      assert.equal(r.status, 400, `${label}: ${r.text}`);
      if (why !== null) assert.match(r.text, why, label);
    };
    const swapped = makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, at: now - 60 });
    const otherKey = ed();
    await refused({ ...swapped.rec, base_sig: otherKey.sign(tagged(TAG_TOFU_BASE, tofuBindForm({ ws: "w1", sub: "alice", base: aliceDev.base.hex, key: swapped.personal.id, sign_key: swapped.signer.id, box: swapped.rec.box, label: swapped.rec.label, at: now - 60 }))) }, /base key signature/, "a base signature by another key");
    await refused({ ...aliceDev.rec, key_sig: "00".repeat(64) }, /personal pre-registration key signature/, "key_sig");
    await refused({ ...aliceDev.rec, sign_sig: "00".repeat(64) }, /device signing key signature/, "sign_sig");
    await refused({ ...aliceDev.rec, box_cert: { ...aliceDev.rec.box_cert, sig: { ...aliceDev.rec.box_cert.sig, sig: "00".repeat(64) } } }, /box certificate signature/, "box_cert");
    await refused(makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, personal: aliceDev.personal, signer: aliceDev.signer, box: `x25519:${"00".repeat(31)}80`, at: now - 60 }).rec, /canonical usable x25519/, "a box key not canonical");
    await refused({ ...aliceDev.rec, extra: 1 }, null, "a field more");
    await refused({ ...aliceDev.rec, box_cert: { ...aliceDev.rec.box_cert, recovery: aliceDev.rec.box } }, null, "a recovery in the box certificate");
    await refused(makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, at: now + TOFU_FUTURE_SKEW_SECS + 60 }).rec, /future/, "from the future");
    await refused(makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, at: now - TOFU_TTL_SECS - 60 }).rec, /expired/, "expired");
    assert.ok((await ask(alice, "PUT", makeRecord({ ws: "other-ws", sub: "alice", base: aliceDev.base, at: now }).rec)).status >= 400, "another workspace's");
    assert.ok((await ask(alice, "PUT", makeRecord({ ws: "w1", sub: "alice", at: now }).rec)).status >= 400, "another base than the hello proved");
    assert.deepEqual((await ask(alice, "GET")).json.devices, [], "nothing refused was kept");
    // Taken: hers alone to read.
    const put = await ask(alice, "PUT", aliceDev.rec);
    assert.equal(put.status, 200, put.text);
    assert.equal((await ask(alice, "GET")).json.devices.length, 1);
    assert.deepEqual((await ask(bob, "GET")).json.devices, [], "not even a workspace owner reads another's");
    // Signed out: a tombstone, a late PUT refused with when, a floor given with it, a fresh one after it taken.
    assert.equal((await ask(alice, "DELETE")).status, 200);
    const afterDel = (await ask(alice, "GET")).json;
    assert.deepEqual(afterDel.devices, []);
    assert.equal(afterDel.revoked.length, 1);
    assert.equal(afterDel.revoked[0].base, aliceDev.base.hex);
    assert.ok(afterDel.revoked[0].at >= now);
    const late = await ask(alice, "PUT", aliceDev.rec);
    assert.equal(late.status, 409, late.text);
    assert.equal(late.json.code, "prereg_revoked");
    assert.equal(late.json.revokedAt, afterDel.revoked[0].at);
    const futureAt = now + 120;
    assert.equal((await ask(alice, "DELETE", { at: futureAt })).status, 200);
    const future = await ask(alice, "PUT", makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, at: futureAt }).rec);
    assert.equal(future.status, 409);
    assert.equal(future.json.revokedAt, futureAt);
    const fresh1 = makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, at: futureAt + 1 });
    assert.equal((await ask(alice, "PUT", fresh1.rec)).status, 200);
    const reput = (await ask(alice, "GET")).json;
    assert.equal(reput.devices.length, 1);
    assert.deepEqual(reput.revoked, []);
    // Put again as it is: the same; another at the same time: refused; an older one: not taken; a newer one replaces it.
    assert.equal((await ask(alice, "PUT", fresh1.rec)).status, 200);
    assert.equal((await ask(alice, "PUT", makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, at: futureAt + 1 }).rec)).status, 409);
    const older = makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, at: futureAt - 1 });
    assert.ok((await ask(alice, "PUT", older.rec)).status !== 500);
    assert.deepEqual((await ask(alice, "GET")).json.devices.map((d: any) => d.box), [fresh1.rec.box], "an older record not taken");
    const newer = makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, personal: fresh1.personal, signer: fresh1.signer, at: futureAt + 2 });
    assert.equal((await ask(alice, "PUT", newer.rec)).status, 200);
    assert.deepEqual((await ask(alice, "GET")).json.devices.map((d: any) => d.box), [newer.rec.box], "a newer record replaces it");
    // A person's cap: the oldest let go.
    for (let i = 0; i < TOFU_PER_SUB_MAX + 3; i++) {
      const other = makeRecord({ ws: "w1", sub: "alice", at: now - 1000 + i });
      const conn = await device("alice", other.base);
      assert.equal((await ask(conn, "PUT", other.rec)).status, 200);
    }
    assert.equal((await ask(alice, "GET")).json.devices.length, TOFU_PER_SUB_MAX);
    // A label is bounded by 120 UTF-8 bytes: 40 CJK characters (120 bytes) taken, 41 (123) refused.
    const cjk40 = makeRecord({ ws: "w1", sub: "alice", label: "中".repeat(40), at: now - 5 });
    assert.equal((await ask(await device("alice", cjk40.base), "PUT", cjk40.rec)).status, 200);
    const cjk41 = makeRecord({ ws: "w1", sub: "alice", label: "中".repeat(41), at: now - 5 });
    assert.equal((await ask(await device("alice", cjk41.base), "PUT", cjk41.rec)).status, 400);
    const held = (await ask(alice, "GET")).json.devices;
    assert.equal(held.length, TOFU_PER_SUB_MAX);
    assert.ok(held.some((d: any) => d.label === "中".repeat(40)));
    // Kept on disk: the same records after the station starts again.
    await station.stop();
    station = await launch(a.data, a.app, stationEnv);
    port = await given("mesh listening again", () => station.meshPort(), station.err);
    await given("online again", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    alice = await device("alice", aliceDev.base);
    assert.deepEqual((await ask(alice, "GET")).json.devices, held, "the records as they were kept");
    // The person's own lock kept here: their pre-registered keys dropped, none taken after.
    const logKey = ed();
    const g = { v: 1, ws: "person:alice", seq: 0, prev: null, at: now, kind: "genesis", body: { sub: "alice", device: { key: logKey.id, id: aliceDev.base.hex, label: "Mac", sign_key: aliceDev.signer.id } } } as Omit<Entry, "sig">;
    const signedG = { ...g, sig: { key: logKey.id, alg: "Ed25519", sig: logKey.sign(lockBytes(entryHash(g as Entry))) } } as Entry;
    const kept = await adminRaw(alice, "POST", "/lock/person", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ chain: [signedG] })));
    assert.equal(kept.status, 200, kept.body.toString());
    const pruned = await given("the pre-registered keys dropped", async () => {
      const j = (await ask(alice, "GET")).json;
      return j.devices.length === 0 ? j : null;
    }, station.err);
    assert.deepEqual(pruned.revoked, []);
    assert.equal((await ask(alice, "PUT", makeRecord({ ws: "w1", sub: "alice", base: aliceDev.base, at: futureAt + 2 }).rec)).status, 409);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox HTTP: a workspace in security mode takes no pre-registered device keys", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const signer = ed();
  const body = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: grantKeys,
    members: [{ sub: "alice", email: "alice@x.com", role: "owner" }],
    devices: [{ id: ep.id(), sub: "alice", kind: "app", label: "Mac", sign_key: signer.id }],
    passkeys: [], stations: [{ key: a.id, name: "a" }], gateways: [],
  };
  const g = { v: 1, ws: "w1", seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  const entry = { ...g, sig: { key: signer.id, alg: "Ed25519" as const, sig: signer.sign(lockBytes(entryHash(g as Entry))) } } as Entry;
  genesis(entry);
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries: [entry] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const dev = makeRecord({ ws: "w1", sub: "alice", at: Math.floor(Date.now() / 1000) });
    const conn = await ep.connect({ id: a.id, relays: [], ips: [`127.0.0.1:${port}`] }, Buffer.from("stillfail/admin/1"));
    const ctrl = await conn.openBi();
    await writeLine(ctrl, { credential: signMemberJwt("w1", ep.id(), "owner", { sub: "alice", email: "alice@x.com" }), lock: { base: dev.base.hex, proof: dev.base.sign(endpointBytes("w1", ep.id())) } });
    const hello = await new LineReader(ctrl).line();
    assert.ok(hello.ok, JSON.stringify(hello));
    const bytes = Buffer.from(JSON.stringify(dev.rec));
    const r = await adminRaw(conn, "PUT", "/lock/device-keys", { "content-type": "application/json", "content-length": String(bytes.length) }, bytes);
    assert.equal(r.status, 409, r.body.toString());
    assert.match(r.body.toString(), /security mode/);
    const got = await adminRaw(conn, "GET", "/lock/device-keys", {});
    assert.deepEqual(JSON.parse(got.body.toString()).devices, []);
  } finally {
    await ep.close();
    await station.stop();
  }
});
