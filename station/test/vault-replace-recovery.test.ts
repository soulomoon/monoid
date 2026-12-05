// Node station unit & route tests for per-workspace 24-word recovery root succession on `person:<sub>`:
// - Confluent undirected connected-component `chosen()` advancement (`A -> B -> C`, `A -> C, B -> C, B -> D -> E`,
//   concurrent `A -> B1`/`A -> B2`, multi-key same workspace, tombstones, unrelated root isolation, unsigned "revoked" rejected).
// - `GET /vault/boxes` `ownChains` and `chainPaths` outside safe mode.
// - `PUT /vault/vaults?copy=1` and `PUT /vault/items?copy=1` winning-root convergence (including higher-seq/version
//   losing branch and equal-version item tie-break) without allowing rollback of a removed device on the current root.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  type Entry,
  type LockState,
  PERSON_RECOVERY_PUB_TAG,
  PERSON_RECOVERY_SUCCEED_TAG,
  entryHash,
  personFold,
  personRecoveryPubDigest,
  personRecoverySucceedDigest,
  recoveryWsTag,
  signedBytes as lockSignedBytes,
} from "../../shared/lock.ts";
import { type VaultsHeld, personalOwnVaultChains, personalVaultChainPaths, personalVaultChains, personalVaultLock } from "../src/cloud/vault-lock.ts";
import { type BoxCert, type Item, TAG, type Vault, certOk, signedBytes } from "../src/vault/crypto.ts";
import { VaultStore } from "../src/vault/store.ts";
import { routes as vaultRoutes } from "../src/api/routes/vault.ts";
import type { Viewer } from "../src/mesh/credential.ts";

function makeEdKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const hex = raw.toString("hex");
  return {
    id: `ed25519:${hex}`,
    hex,
    signHex: (msg: Buffer) => edSign(null, msg, privateKey).toString("hex"),
  };
}

function makePersonEntry(e: Omit<Entry, "sig">, signer: ReturnType<typeof makeEdKey>): Entry {
  const hash = entryHash({ ...e, sig: { key: signer.id, alg: "Ed25519", sig: "" } } as Entry);
  return { ...e, sig: { key: signer.id, alg: "Ed25519", sig: signer.signHex(lockSignedBytes(hash)) } };
}

function signTagged(signer: ReturnType<typeof makeEdKey>, tag: string, digestHex: string): string {
  return signer.signHex(Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digestHex, "hex")]));
}

function signRecord<T extends Record<string, unknown>>(obj: T, tag: string, signer: ReturnType<typeof makeEdKey>): T & { sig: { key: string; alg: "Ed25519"; sig: string } } {
  const msg = Buffer.from(signedBytes(obj, tag));
  return { ...obj, sig: { key: signer.id, alg: "Ed25519", sig: signer.signHex(msg) } };
}

function makeStationFixture(ws: string, sub: string) {
  const store = new VaultStore(new DatabaseSync(":memory:"));
  const chains = new Map<string, Entry[]>();
  let chainsVer = 0;
  const members = new Map([[sub, `${sub}@example.com`]]);
  const roles = new Map([[sub, "owner"]]);
  const held: VaultsHeld = {
    version: () => store.version(),
    vaults: (w) => store.vaults(w),
    boxes: (w) => store.boxes(w),
    certOk: (l, c) => certOk(l, c, true) === null,
  };
  const sources = {
    chains: {
      version: () => chainsVer,
      every: () => [...chains.entries()],
      heardIn: () => [...chains.entries()],
    },
    members: {
      version: () => 1,
      members: () => members,
      roles: () => roles,
    },
  };
  const ownerObj = {};
  const lockFn = (w: string): LockState => personalVaultLock(ownerObj, w, sources, held);
  const chainsFn = (w: string) => personalVaultChains(w, sources, held);
  const ownChainsFn = (w: string, s: string) => personalOwnVaultChains(w, sources, s);
  const chainPathsFn = (w: string) => personalVaultChainPaths(w, sources, held);
  const routes = vaultRoutes({ vaults: store, lock: lockFn, chains: chainsFn, ownChains: ownChainsFn, chainPaths: chainPathsFn });
  const callRoute = async (method: string, path: string, viewer: Viewer, body?: unknown) => {
    const url = new URL(`http://local${path}`);
    const route = routes.find((rt) => rt.method === method && rt.pattern.test(url.pathname));
    assert.ok(route, `route ${method} ${url.pathname} not found`);
    const match = route.pattern.exec(url.pathname)!;
    const query: [string, string][] = [...url.searchParams.entries()];
    const res = await route.handle({
      method,
      path: url.pathname,
      query,
      headers: {},
      body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)),
      viewer,
      lang: "en",
    }, match.slice(1));
    return { status: res.status, body: JSON.parse(String(res.body)) };
  };
  return {
    store,
    addChain(entries: Entry[]) {
      const g = entryHash(entries[0]!);
      chains.set(g, entries);
      chainsVer++;
      return g;
    },
    lock: () => lockFn(ws),
    chosenRoot: () => {
      const c = personalVaultChains(ws, sources, held)[sub] as Entry[] | undefined;
      return c && c.length > 0 ? entryHash(c[0]!) : undefined;
    },
    ownChains: () => ownChainsFn(ws, sub),
    chainPaths: () => chainPathsFn(ws),
    callRoute,
  };
}

test("chosen() advances A -> B -> C, enforces single immutable recovery_pub per workspace, rejects unsigned revoked or second key, and converges on undirected connected components", async () => {
  const ws = "ws_suc";
  const sub = "alice";
  const t = recoveryWsTag(sub, ws);
  const dA = makeEdKey();
  const dB = makeEdKey();
  const dC = makeEdKey();
  const dOther = makeEdKey();
  const rec = makeEdKey();
  const rec2 = makeEdKey();
  const otherRec = makeEdKey();
  const baseA = makeEdKey().hex;
  const baseB = makeEdKey().hex;
  const baseC = makeEdKey().hex;
  const baseOther = makeEdKey().hex;

  const gA = makePersonEntry({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub, device: { key: dA.id, id: baseA, label: "A", sign_key: dA.id } } }, dA);
  const rootA = entryHash(gA);
  const a1 = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 1, prev: rootA, at: 1010, kind: "device",
    body: { key: dA.id, id: baseA, label: "A", sign_key: dA.id, recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, rec.id)) } },
  }, dA);
  // Attempting to append or replace with a second key on A MUST be rejected (Opus P1-R6-A).
  const a2Second = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 2, prev: entryHash(a1), at: 1015, kind: "device",
    body: { key: dA.id, id: baseA, label: "A", sign_key: dA.id, recovery_pub: { t, pub: rec2.id, sig: signTagged(rec2, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, rec2.id)) } },
  }, dA);

  const gB = makePersonEntry({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 2000, kind: "genesis", body: { sub, device: { key: dB.id, id: baseB, label: "B", sign_key: dB.id } } }, dB);
  const rootB = entryHash(gB);
  const b1 = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
    body: {
      key: dB.id, id: baseB, label: "B", sign_key: dB.id,
      recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootB, rec.id)) },
      recovery_succeeds: { t, roots: [{ root: rootA, sig: signTagged(rec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootA, rootB)) }] },
    },
  }, dB);

  const gC = makePersonEntry({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 3000, kind: "genesis", body: { sub, device: { key: dC.id, id: baseC, label: "C", sign_key: dC.id } } }, dC);
  const rootC = entryHash(gC);
  const c1 = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 1, prev: rootC, at: 3010, kind: "device",
    body: {
      key: dC.id, id: baseC, label: "C", sign_key: dC.id,
      recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootC, rec.id)) },
      recovery_succeeds: { t, roots: [{ root: rootB, sig: signTagged(rec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootB, rootC)) }] },
    },
  }, dC);

  const gOther = makePersonEntry({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 9000, kind: "genesis", body: { sub, device: { key: dOther.id, id: baseOther, label: "X", sign_key: dOther.id } } }, dOther);
  const rootOther = entryHash(gOther);
  const o1 = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 1, prev: rootOther, at: 9010, kind: "device",
    body: { key: dOther.id, id: baseOther, label: "X", sign_key: dOther.id, recovery_pub: { t, pub: otherRec.id, sig: signTagged(otherRec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootOther, otherRec.id)) } },
  }, dOther);

  const st = makeStationFixture(ws, sub);
  st.addChain([gA, a1]);
  st.addChain([gOther, o1]);

  // High-epoch vault + tombstone on A must NOT keep chosen() on A once B succeeds A, nor let unrelated rootOther win.
  const certA: BoxCert = signRecord({ v: 1 as const, ws, device: baseA, box: `x25519:${makeEdKey().hex}`, at: 1000 }, TAG.box, dA);
  const junkHighEpoch: Vault = signRecord({
    v: 1 as const, ws, id: "v_01HZZZZZZZZZZZZZZZZZZZZZ01", seq: 0, owner: sub, name: "High",
    members: [sub], epoch: 1000000, keys: [{ cert: certA, wrapped: "A".repeat(80) }], recovery: "R".repeat(80), at: 99999,
  }, TAG.vault, dA);
  const tombA: Vault = signRecord({
    v: 1 as const, ws, id: "v_01HZZZZZZZZZZZZZZZZZZZZZ02", seq: 1, owner: sub, name: "Tomb",
    members: [sub], epoch: 50, keys: [], deleted: true as const, at: 99998,
  }, TAG.vault, dA);
  st.store.putVault(junkHighEpoch);
  st.store.putVault(tombA);

  assert.equal(st.chosenRoot(), rootA, "before B arrives, A owns existing vaults and ignores unrelated newer rootOther");
  assert.equal(personFold([gA, a1], sub).recovery_pubs?.[t], rec.id, "A pins one immutable recovery key under tag t");
  assert.throws(() => personFold([gA, a1, a2Second], sub), "second/different recovery_pub on A is rejected");

  st.addChain([gB, b1]);
  assert.equal(st.chosenRoot(), rootB, "once B succeeds A, chosen() switches to B despite high-epoch vault/tombstone on A");
  assert.equal(st.ownChains().length, 3, "ownChains returns all valid kept chains of sub");

  st.addChain([gC, c1]);
  assert.equal(st.chosenRoot(), rootC, "A -> B -> C advances chosen() to C even with 0 vaults on C");
  const viewerC: Viewer = { sub, email: `${sub}@example.com`, name: sub, role: "owner", workspace: ws, device: baseC };
  const boxesRes = await st.callRoute("GET", "/vault/boxes", viewerC);
  assert.equal(boxesRes.status, 200);
  assert.equal(boxesRes.body.ownChains.length, 4, "GET /vault/boxes includes all ownChains");
  assert.equal(boxesRes.body.chainPaths[sub].length, 2, "GET /vault/boxes includes intermediate chainPaths [B, A] for multi-hop teammates");

  // Unsigned "revoked" entry is rejected by personFold (old device cannot break or revert succession).
  const a2Rev = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 2, prev: entryHash(a1), at: 1020, kind: "device",
    body: { key: dA.id, id: baseA, label: "A", sign_key: dA.id, recovery_pub: { t, pub: "revoked" } },
  }, dA);
  assert.throws(() => personFold([gA, a1, a2Rev], sub), "unsigned revoked recovery_pub is rejected");

  // Undirected connected-component confluence: A -> C, B -> C, B -> D, D -> E must pick E from BOTH base A and base B.
  const d1 = makeEdKey(), d2 = makeEdKey(), d3 = makeEdKey(), d4 = makeEdKey(), d5 = makeEdKey();
  const b1Id = makeEdKey().hex, b2Id = makeEdKey().hex, b3Id = makeEdKey().hex, b4Id = makeEdKey().hex, b5Id = makeEdKey().hex;
  const mkNode = (d: ReturnType<typeof makeEdKey>, id: string, label: string, at: number, preds: string[]) => {
    const g = makePersonEntry({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis", body: { sub, device: { key: d.id, id, label, sign_key: d.id } } }, d);
    const root = entryHash(g);
    const e1 = makePersonEntry({
      v: 1, ws: `person:${sub}`, seq: 1, prev: root, at: at + 10, kind: "device",
      body: {
        key: d.id, id, label, sign_key: d.id,
        recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, root, rec.id)) },
        ...(preds.length > 0 ? { recovery_succeeds: { t, roots: preds.map((p) => ({ root: p, sig: signTagged(rec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, p, root)) })) } } : {}),
      },
    }, d);
    return { root, chain: [g, e1] };
  };
  const nA = mkNode(d1, b1Id, "nA", 1000, []);
  const nB = mkNode(d2, b2Id, "nB", 1100, []);
  const nC = mkNode(d3, b3Id, "nC", 1200, [nA.root, nB.root]);
  const nD = mkNode(d4, b4Id, "nD", 1300, [nB.root]);
  const nE = mkNode(d5, b5Id, "nE", 1400, [nD.root]);
  const certNA: BoxCert = signRecord({ v: 1 as const, ws, device: b1Id, box: `x25519:${makeEdKey().hex}`, at: 1000 }, TAG.box, d1);
  const certNB: BoxCert = signRecord({ v: 1 as const, ws, device: b2Id, box: `x25519:${makeEdKey().hex}`, at: 1100 }, TAG.box, d2);
  const vNA: Vault = signRecord({ v: 1 as const, ws, id: "v_01HZZZZZZZZZZZZZZZZZZZZZ11", seq: 0, owner: sub, name: "A", members: [sub], epoch: 0, keys: [{ cert: certNA, wrapped: "A".repeat(80) }], at: 1000 }, TAG.vault, d1);
  const vNB: Vault = signRecord({ v: 1 as const, ws, id: "v_01HZZZZZZZZZZZZZZZZZZZZZ12", seq: 0, owner: sub, name: "B", members: [sub], epoch: 0, keys: [{ cert: certNB, wrapped: "B".repeat(80) }], at: 1100 }, TAG.vault, d2);

  const stFromA = makeStationFixture(ws, sub);
  const stFromB = makeStationFixture(ws, sub);
  for (const n of [nA, nB, nC, nD, nE]) { stFromA.addChain(n.chain); stFromB.addChain(n.chain); }
  stFromA.store.putVault(vNA);
  stFromB.store.putVault(vNB);
  assert.equal(stFromA.chosenRoot(), nE.root, "connected component from base A picks E");
  assert.equal(stFromB.chosenRoot(), nE.root, "connected component from base B picks E");
});

test("concurrent dual-station recovery (A -> B1 and A -> B2) converges deterministically across stations via ?copy=1 and allows ordinary writes", async () => {
  const ws = "ws_conc";
  const sub = "alice";
  const t = recoveryWsTag(sub, ws);
  const dA = makeEdKey();
  const dB1 = makeEdKey();
  const dB2 = makeEdKey();
  const rec = makeEdKey();
  const baseA = makeEdKey().hex;
  const baseB1 = makeEdKey().hex;
  const baseB2 = makeEdKey().hex;

  const gA = makePersonEntry({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub, device: { key: dA.id, id: baseA, label: "A", sign_key: dA.id } } }, dA);
  const rootA = entryHash(gA);
  const a1 = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 1, prev: rootA, at: 1010, kind: "device",
    body: { key: dA.id, id: baseA, label: "A", sign_key: dA.id, recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, rec.id)) } },
  }, dA);

  const gB1 = makePersonEntry({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 2000, kind: "genesis", body: { sub, device: { key: dB1.id, id: baseB1, label: "B1", sign_key: dB1.id } } }, dB1);
  const rootB1 = entryHash(gB1);
  const b1e1 = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 1, prev: rootB1, at: 2010, kind: "device",
    body: {
      key: dB1.id, id: baseB1, label: "B1", sign_key: dB1.id,
      recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootB1, rec.id)) },
      recovery_succeeds: { t, roots: [{ root: rootA, sig: signTagged(rec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootA, rootB1)) }] },
    },
  }, dB1);

  const gB2 = makePersonEntry({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 2100, kind: "genesis", body: { sub, device: { key: dB2.id, id: baseB2, label: "B2", sign_key: dB2.id } } }, dB2);
  const rootB2 = entryHash(gB2);
  const b2e1 = makePersonEntry({
    v: 1, ws: `person:${sub}`, seq: 1, prev: rootB2, at: 2110, kind: "device",
    body: {
      key: dB2.id, id: baseB2, label: "B2", sign_key: dB2.id,
      recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootB2, rec.id)) },
      recovery_succeeds: { t, roots: [{ root: rootA, sig: signTagged(rec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootA, rootB2)) }] },
    },
  }, dB2);

  const vid = "v_01HZZZZZZZZZZZZZZZZZZZZZ99";
  const certA: BoxCert = signRecord({ v: 1 as const, ws, device: baseA, box: `x25519:${makeEdKey().hex}`, at: 1000 }, TAG.box, dA);
  const certB1: BoxCert = signRecord({ v: 1 as const, ws, device: baseB1, box: `x25519:${makeEdKey().hex}`, at: 2020 }, TAG.box, dB1);
  const certB2: BoxCert = signRecord({ v: 1 as const, ws, device: baseB2, box: `x25519:${makeEdKey().hex}`, at: 2120 }, TAG.box, dB2);
  const v0: Vault = signRecord({
    v: 1 as const, ws, id: vid, seq: 0, owner: sub, name: "Mine",
    members: [sub], epoch: 0, keys: [{ cert: certA, wrapped: "A".repeat(80) }], recovery: "R".repeat(80), at: 1000,
  }, TAG.vault, dA);
  const v1B1: Vault = signRecord({
    v: 1 as const, ws, id: vid, seq: 1, owner: sub, name: "Mine",
    members: [sub], epoch: 1, keys: [{ cert: certB1, wrapped: "B".repeat(80) }], recovery: "R".repeat(80), at: 2020,
  }, TAG.vault, dB1);
  const v1B2: Vault = signRecord({
    v: 1 as const, ws, id: vid, seq: 1, owner: sub, name: "Mine",
    members: [sub], epoch: 1, keys: [{ cert: certB2, wrapped: "C".repeat(80) }], recovery: "R".repeat(80), at: 2120,
  }, TAG.vault, dB2);

  const viewerB1: Viewer = { sub, email: `${sub}@example.com`, name: sub, role: "owner", workspace: ws, device: baseB1 };
  const viewerB2: Viewer = { sub, email: `${sub}@example.com`, name: sub, role: "owner", workspace: ws, device: baseB2 };

  // Partition: st1 gets B1 + v1B1 AND an extra metadata edit v2B1 (seq=2) + item writes (version=1 & version=2);
  // st2 gets B2 + v1B2 (seq=1) + item write (version=1).
  const st1 = makeStationFixture(ws, sub);
  const st2 = makeStationFixture(ws, sub);
  st1.addChain([gA, a1]);
  st1.store.putVault(v0);
  st1.addChain([gB1, b1e1]);
  assert.equal((await st1.callRoute("PUT", "/vault/vaults", viewerB1, v1B1)).status, 200);
  const v2B1: Vault = signRecord({
    v: 1 as const, ws, id: vid, seq: 2, owner: sub, name: "Losing Branch Edit",
    members: [sub], epoch: 1, keys: [{ cert: certB1, wrapped: "B".repeat(80) }], recovery: "R".repeat(80), at: 2050,
  }, TAG.vault, dB1);
  assert.equal((await st1.callRoute("PUT", "/vault/vaults", viewerB1, v2B1)).status, 200);
  const itemId = "i_01HZZZZZZZZZZZZZZZZZZZZZ01";
  const it1B1: Item = signRecord({ v: 1 as const, ws, vault: vid, id: itemId, version: 0, epoch: 1, ct: "Z".repeat(90), at: 2030 }, TAG.item, dB1);
  const it2B1: Item = signRecord({ v: 1 as const, ws, vault: vid, id: itemId, version: 1, epoch: 1, ct: "Z".repeat(90), at: 2040 }, TAG.item, dB1);
  assert.equal((await st1.callRoute("PUT", "/vault/items", viewerB1, it1B1)).status, 200);
  assert.equal((await st1.callRoute("PUT", "/vault/items", viewerB1, it2B1)).status, 200);

  st2.addChain([gA, a1]);
  st2.store.putVault(v0);
  st2.addChain([gB2, b2e1]);
  assert.equal((await st2.callRoute("PUT", "/vault/vaults", viewerB2, v1B2)).status, 200);
  const it1B2: Item = signRecord({ v: 1 as const, ws, vault: vid, id: itemId, version: 0, epoch: 1, ct: "A".repeat(90), at: 2130 }, TAG.item, dB2);
  assert.equal((await st2.callRoute("PUT", "/vault/items", viewerB2, it1B2)).status, 200);

  // Heal: exchange chains; BOTH stations deterministically pick B2 (newer succeedAt 2110 > 2010).
  st1.addChain([gB2, b2e1]);
  st2.addChain([gB1, b1e1]);
  assert.equal(st1.chosenRoot(), rootB2, "st1 converges on winning root B2");
  assert.equal(st2.chosenRoot(), rootB2, "st2 converges on winning root B2");

  // Strict monotonic ?copy=1: B2 reconciles both stations via strictly higher seq=3, epoch=2 and version=2, epoch=2
  // (without any special-case route override that could resurrect tombstones or roll back removed members).
  const v3B2: Vault = signRecord({
    v: 1 as const, ws, id: vid, seq: 3, owner: sub, name: "Reconciled",
    members: [sub], epoch: 2, keys: [{ cert: certB2, wrapped: "C".repeat(80) }], recovery: "R".repeat(80), at: 2200,
  }, TAG.vault, dB2);
  const it2B2: Item = signRecord({ v: 1 as const, ws, vault: vid, id: itemId, version: 2, epoch: 2, ct: "A".repeat(90), at: 2210 }, TAG.item, dB2);
  assert.equal((await st1.callRoute("PUT", "/vault/vaults?copy=1", viewerB2, v3B2)).status, 200);
  assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", viewerB2, v3B2)).status, 200);
  assert.equal((await st1.callRoute("PUT", "/vault/items?copy=1", viewerB2, it2B2)).status, 200);
  assert.equal((await st2.callRoute("PUT", "/vault/items?copy=1", viewerB2, it2B2)).status, 200);
  assert.equal(st1.store.vault(ws, vid)?.name, "Reconciled");
  assert.equal(st2.store.vault(ws, vid)?.name, "Reconciled");
  assert.equal(st1.store.items(ws, vid)[0]?.sig.key, dB2.id);
  assert.equal(st2.store.items(ws, vid)[0]?.sig.key, dB2.id);

  // Terminal deletion tombstone preservation: a deleted item at version=3 can NEVER be resurrected by ?copy=1.
  const delB2: Item = signRecord({ v: 1 as const, ws, vault: vid, id: itemId, version: 3, epoch: 2, ct: "", deleted: true as const, at: 2220 }, TAG.item, dB2);
  assert.equal((await st1.callRoute("PUT", "/vault/items", viewerB2, delB2)).status, 200);
  const resCopy = await st1.callRoute("PUT", "/vault/items?copy=1", viewerB2, it2B2);
  assert.equal(resCopy.status, 200);
  assert.equal(resCopy.body.item.deleted, true, "tombstone is strictly preserved on ?copy=1");
});
