import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, admit, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import type { Request } from "../src/api/request.ts";
import { routes } from "../src/api/routes/vault.ts";
import { boxPublic, certOk, grantContext, seal, signedBytes, TAG, type BoxCert, type Grant, type Item, type Request as VaultRequest, type Vault } from "../src/vault/crypto.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { vaultWriteGate } from "../src/vault/write-gate.ts";

function fixture() {
  const v = JSON.parse(readFileSync(new URL("./fixtures/vault-vectors.json", import.meta.url), "utf8")) as {
    ws: string; signer: { key: string; seed: string }; device: { id: string }; cert: BoxCert;
  };
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(v.signer.seed, "hex")]), format: "der", type: "pkcs8" });
  const body = { owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "a@x", role: "owner" }],
    devices: [{ id: v.device.id, sub: "alice", kind: "app", label: "alice", sign_key: v.signer.key }], passkeys: [], stations: [], gateways: [] };
  const unsigned = { v: 1, ws: v.ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  const state = genesis({ ...unsigned, sig: { key: v.signer.key, alg: "Ed25519", sig: sign(null, lockBytes(entryHash(unsigned as Entry)), key).toString("hex") } });
  assert.equal(admit(state, { sub: "alice", endpoint: v.device.id }, 0).device.id, v.device.id);
  const makeCert = (at: number, keyByte: number): BoxCert => {
    const { sig: _, ...base } = v.cert;
    const next = { ...base, at, box: boxPublic(new Uint8Array(32).fill(keyByte)) };
    return { ...next, sig: { key: v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(next, TAG.box), key).toString("hex") } };
  };
  const dir = mkdtempSync(join(process.cwd(), "vault-box-version-"));
  const db = new DatabaseSync(join(dir, "data.sqlite")), other = new DatabaseSync(join(dir, "data.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  const vaults = new VaultStore(db), fromOther = new VaultStore(other);
  const request = (cert: BoxCert): Request => ({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(cert)),
    viewer: { sub: "alice", workspace: v.ws, email: "a@x", name: "Alice", role: "owner", device: v.device.id }, lang: "en" });
  let oldClosed = false;
  const closeOther = () => { if (!oldClosed) { other.close(); oldClosed = true; } };
  const close = () => { closeOther(); db.close(); rmSync(dir, { recursive: true, force: true }); };
  return { v, key, db, other, state, makeCert, vaults, fromOther, request, closeOther, close };
}

test("an older certificate validated before a newer one does not replace it", async () => {
  const f = fixture();
  try {
    const stale = f.makeCert(1100, 4), newer = f.makeCert(1200, 5);
    assert.equal(certOk(f.state, stale), null);
    assert.equal(certOk(f.state, newer), null);
    f.vaults.putBox(f.v.cert);
    let raced = false;
    const interleaved = new Proxy(f.vaults, { get(target, property) {
      if (property === "putBoxIf") return (cert: BoxCert, previous: string | null) => {
        if (!raced) { raced = true; f.fromOther.putBox(newer); }
        return target.putBoxIf(cert, previous);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const boxed: BoxCert[] = [];
    const route = routes({ vaults: interleaved, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    const answer = await route.handle(f.request(stale), []);
    assert.equal(raced, true);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), newer);
    assert.deepEqual(JSON.parse((answer.body as Buffer).toString()).box, newer);
    assert.deepEqual(boxed, [newer], "only the certificate actually held can be reboxed");
  } finally { f.close(); }
});

test("a newer certificate is retried if another connection writes an older one", async () => {
  const f = fixture();
  try {
    const newer = f.makeCert(1200, 5), other = f.makeCert(1100, 4);
    const boxed: BoxCert[] = [];
    let raced = false;
    const interleaved = new Proxy(f.vaults, { get(target, property) {
      if (property === "putBoxIf") return (cert: BoxCert, previous: string | null) => {
        if (!raced) { raced = true; f.fromOther.putBox(other); }
        return target.putBoxIf(cert, previous);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const put = routes({ vaults: interleaved, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    const answer = await put.handle(f.request(newer), []);
    assert.equal(raced, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), newer);
    assert.deepEqual(boxed, [newer]);
  } finally { f.close(); }
});

test("certificates with the same timestamp keep the existing last-write behavior", async () => {
  const f = fixture();
  try {
    const one = f.makeCert(1200, 4), other = f.makeCert(1200, 5);
    f.vaults.putBox(one);
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: f.vaults, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    assert.equal((await put.handle(f.request(other), [])).status, 200);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), other);
    assert.deepEqual(boxed, [other]);
  } finally { f.close(); }
});

test("a certificate waits for old prepared writes, then checks the last one", async () => {
  const f = fixture();
  const previous = Promise.withResolvers<void>();
  const gate = vaultWriteGate(previous.promise);
  try {
    const stale = f.makeCert(1100, 4), newer = f.makeCert(1200, 5);
    f.vaults.putBox(f.v.cert);
    const old = f.other.prepare("INSERT INTO vault_boxes (ws, device, body) VALUES (?, ?, ?) ON CONFLICT (ws, device) DO UPDATE SET body = excluded.body");
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: f.vaults, lock: () => f.state, beforeWrite: () => gate.wait(), boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    let answered = false;
    const pending = put.handle(f.request(stale), []).then((answer) => { answered = true; return answer; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(answered, false);
    old.run(newer.ws, newer.device, JSON.stringify(newer));
    f.closeOther(); previous.resolve();
    const answer = await pending;
    assert.deepEqual(JSON.parse((answer.body as Buffer).toString()).box, newer);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), newer);
    assert.deepEqual(boxed, [newer]);
  } finally { gate.close(); f.close(); }
});

test("a failed certificate write sends no reboxing notification", async () => {
  const f = fixture();
  try {
    f.db.exec("CREATE TRIGGER reject_box BEFORE INSERT ON vault_boxes BEGIN SELECT RAISE(ABORT, 'box write failed'); END");
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: f.vaults, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    await assert.rejects(put.handle(f.request(f.makeCert(1100, 4)), []), /box write failed/);
    assert.equal(f.vaults.box(f.v.ws, f.v.device.id), null);
    assert.deepEqual(boxed, []);
  } finally { f.close(); }
});

test("a reboxing conflict asks the device to retry and can finish with a newer certificate", async () => {
  const f = fixture();
  try {
    const first = f.makeCert(1100, 4), newer = f.makeCert(1200, 5);
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: f.vaults, lock: () => f.state, boxed: (_lock, cert) => {
      boxed.push(cert);
      return boxed.length > 1;
    } }).find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    assert.equal((await put.handle(f.request(first), [])).status, 503);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id), first);
    f.fromOther.putBox(newer);
    const retried = await put.handle(f.request(first), []);
    assert.equal(retried.status, 200);
    assert.deepEqual(JSON.parse((retried.body as Buffer).toString()).box, newer);
    assert.deepEqual(boxed, [first, newer]);
  } finally { f.close(); }
});

test("a stale CAS write does not clobber a newer legacy vault_boxes row written during rolling handover", async () => {
  const f = fixture();
  try {
    const stale = f.makeCert(1100, 4), newer = f.makeCert(1200, 5);
    f.vaults.putBox(f.v.cert);
    let raced = false;
    const oldWrite = f.other.prepare("INSERT INTO vault_boxes (ws, device, body) VALUES (?, ?, ?) ON CONFLICT (ws, device) DO UPDATE SET body = excluded.body");
    const interleaved = new Proxy(f.vaults, { get(target, property) {
      if (property === "putBoxIf") return (cert: BoxCert, previous: string | null) => {
        if (!raced) {
          raced = true;
          // Simulate an older station writing only to legacy `vault_boxes` after our snapshot read.
          oldWrite.run(newer.ws, newer.device, JSON.stringify(newer));
        }
        return target.putBoxIf(cert, previous);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const boxed: BoxCert[] = [];
    const put = routes({ vaults: interleaved, lock: () => f.state, boxed: (_lock, cert) => { boxed.push(cert); } })
      .find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    const answer = await put.handle(f.request(stale), []);
    assert.equal(raced, true);
    assert.equal(answer.status, 200);
    assert.deepEqual(f.vaults.box(f.v.ws, f.v.device.id, f.v.signer.key), newer);
    assert.deepEqual(JSON.parse((answer.body as Buffer).toString()).box, newer);
    assert.deepEqual(boxed, [newer]);
  } finally { f.close(); }
});

test("R7 P1-2: same-at legacy vault_boxes overwrite wins consistently across boxSnapshot, signer snapshot, and boxesFor", () => {
  const f = fixture();
  try {
    const first = f.makeCert(1500, 11);
    const second = f.makeCert(1500, 12);
    f.vaults.putBox(first);
    // Older station writes a different box at the exact same `at` ONLY to legacy `vault_boxes`.
    f.other.prepare("INSERT INTO vault_boxes (ws, device, body) VALUES (?, ?, ?) ON CONFLICT (ws, device) DO UPDATE SET body = excluded.body")
      .run(second.ws, second.device, JSON.stringify(second));
    assert.deepEqual(f.vaults.boxSnapshot(f.v.ws, f.v.device.id)?.value, second, "bare boxSnapshot sees second");
    assert.deepEqual(f.vaults.boxSnapshot(f.v.ws, f.v.device.id, f.v.signer.key)?.value, second, "signer boxSnapshot sees second");
    assert.deepEqual(f.vaults.boxesFor(f.v.ws, [f.v.device.id]), [second], "boxesFor sees second");
  } finally { f.close(); }
});

test("R7 P1-1: Node encrypted grants attribute signer to authenticated viewer and revoke live on member or sign_key removal", async () => {
  const f = fixture();
  const memDb = new DatabaseSync(":memory:");
  const memVaults = new VaultStore(memDb);
  const nowSec = 2000;
  const curLock: typeof f.state | null = f.state;
  const bobDev = "b".repeat(64);
  f.state.members.set("bob", { sub: "bob", email: "b@x", role: "member" });
  f.state.extraDevices = [{
    device: { id: bobDev, sub: "bob", kind: "app", label: "bob", own: true, sign_key: f.v.signer.key },
    signKeys: [f.v.signer.key],
  }];
  const vault: Vault = {
    v: 1, ws: f.v.ws, id: "v_enc", seq: 0, owner: "alice", name: "Team", members: ["alice", "bob"], epoch: 0,
    keys: [], at: 1000, sig: f.v.cert.sig,
  };
  const item: Item = {
    v: 1, ws: f.v.ws, vault: "v_enc", id: "i_1", version: 0, epoch: 0, ct: "AA==",
    listing: { name: "Tok", kind: "token", modes: ["env"], hosts: [] }, at: 1000, sig: f.v.cert.sig,
  };
  memVaults.putVault(vault);
  memVaults.putItem(item);
  const secrets = new Secrets({
    db: memDb, data: ".", now: () => nowSec * 1000, home: () => f.v.ws, lock: () => curLock,
    hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
    proxy: {} as never, vaults: memVaults, plain: {} as never,
  });
  try {
    const reqPub = secrets.keeper.open("r1");
    const req: VaultRequest = {
      ws: f.v.ws, id: "r1", vault: "v_enc", item: "i_1", session: "s1", chat: "c1", mode: "env", hosts: [],
      reason: "use", at: nowSec, box: reqPub, status: "pending",
    };
    const unsignedGrant = {
      v: 1 as const, ws: f.v.ws, request: "r1", vault: "v_enc", item: "i_1", mode: "env" as const,
      hosts: [], scope: "hour" as const, exp: nowSec + 3600,
      secret: seal(reqPub, Buffer.from(JSON.stringify({ kind: "token", name: "Tok", fields: { value: "sk_live" } })), grantContext(f.v.ws, "r1")),
      at: nowSec,
    };
    const grant: Grant = {
      ...unsignedGrant,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedGrant, TAG.grant), f.key).toString("hex") },
    };
    assert.equal(secrets.keeper.accept(f.state, vault, item, req, grant, "bob"), null);
    assert.equal(secrets.keeper.active("s1", "r1"), true, "grant is initially active for bob");

    // Removing alice (not the approving viewer) MUST NOT revoke bob's lease!
    f.state.devices.delete(f.v.device.id);
    f.state.members.delete("alice");
    assert.equal(secrets.keeper.active("s1", "r1"), true, "removing non-approving alice must keep bob's lease active");
    assert.equal(typeof secrets.keeper.usable("s1", "r1"), "object", "bob's lease stays usable after alice leaves");

    // Removing bob's sign_key / extraDevice MUST IMMEDIATELY revoke bob's lease on both usable() and active()!
    f.state.extraDevices = [];
    assert.equal(secrets.keeper.active("s1", "r1"), false, "revoking approving bob's device must immediately revoke lease");
    assert.equal(typeof secrets.keeper.usable("s1", "r1"), "string", "revoked lease must no longer be usable");
  } finally {
    await secrets.close();
    memDb.close();
    f.close();
  }
});

test("Secrets.carry drops unattributed legacy encrypted leases fail-closed while keeping attributed grants", async () => {
  const f = fixture();
  const memDb = new DatabaseSync(":memory:");
  const memVaults = new VaultStore(memDb);
  const nowSec = 3000;
  const secrets = new Secrets({
    db: memDb, data: "/tmp", now: () => nowSec * 1000, home: () => f.v.ws, lock: () => f.state,
    hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
    proxy: {} as never, vaults: memVaults, plain: {} as never,
  });
  try {
    const vaultId = "v_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const unsignedVault = {
      v: 1 as const, ws: f.v.ws, id: vaultId, seq: 0, owner: "alice", name: "Web", members: ["alice"], epoch: 0,
      keys: [], at: 1000,
    };
    const vault: Vault = {
      ...unsignedVault,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedVault, TAG.vault), f.key).toString("hex") },
    };
    const item: Item = {
      v: 1, ws: f.v.ws, vault: vaultId, id: "i_01ARZ3NDEKTSV4RRFFQ69G5FAV", version: 0, epoch: 0, ct: "AA==",
      listing: { name: "Tok", kind: "token", modes: ["env"], hosts: [] }, at: 1000, sig: f.v.cert.sig,
    };
    memVaults.putVault(vault);
    memVaults.putItem(item);
    secrets.carry({
      keeper: {
        boxes: [],
        held: [
          {
            request: { ws: f.v.ws, id: "r_legacy", vault: vaultId, item: item.id, session: "s1", chat: "c1", mode: "env", hosts: [], reason: "x", at: nowSec, box: "", status: "granted" },
            grant: { v: 1, ws: f.v.ws, request: "r_legacy", vault: vaultId, item: item.id, mode: "env", hosts: [], scope: "hour", exp: nowSec + 3600, secret: "", at: nowSec, sig: f.v.cert.sig },
            secret: { kind: "token", name: "Tok", fields: { value: "sk_legacy" } },
            uses: 0,
          },
          {
            request: { ws: f.v.ws, id: "r_attr", vault: vaultId, item: item.id, session: "s1", chat: "c1", mode: "env", hosts: [], reason: "x", at: nowSec, box: "", status: "granted" },
            grant: { v: 1, ws: f.v.ws, request: "r_attr", vault: vaultId, item: item.id, mode: "env", hosts: [], scope: "hour", exp: nowSec + 3600, secret: "", at: nowSec, sig: f.v.cert.sig },
            secret: { kind: "token", name: "Tok", fields: { value: "sk_attr" } },
            uses: 0,
            signer: { sub: "alice", device: f.v.device.id, signKey: f.v.signer.key },
          },
        ],
      },
      unsaved: [],
    });
    assert.equal(secrets.keeper.hasGrant("r_legacy"), false, "unattributed carried encrypted grant must be dropped");
    assert.equal(secrets.keeper.active("s1", "r_attr"), true, "properly attributed carried encrypted grant must stay active");
  } finally {
    await secrets.close();
    memDb.close();
    f.close();
  }
});


test("Secrets.carry recovers unique verified signer for pre-Wave-6C-1 encrypted leases and enforces live revocation", async () => {
  const f = fixture();
  const memDb = new DatabaseSync(":memory:");
  const memVaults = new VaultStore(memDb);
  const nowSec = 3000;
  const secrets = new Secrets({
    db: memDb, data: "/tmp", now: () => nowSec * 1000, home: () => f.v.ws, lock: () => f.state,
    hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
    proxy: {} as never, vaults: memVaults, plain: {} as never,
  });
  try {
    const vaultId = "v_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const unsignedVault = {
      v: 1 as const, ws: f.v.ws, id: vaultId, seq: 0, owner: "alice", name: "Web", members: ["alice"], epoch: 0,
      keys: [], at: 1000,
    };
    const vault: Vault = {
      ...unsignedVault,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedVault, TAG.vault), f.key).toString("hex") },
    };
    const item: Item = {
      v: 1, ws: f.v.ws, vault: vaultId, id: "i_01ARZ3NDEKTSV4RRFFQ69G5FAV", version: 0, epoch: 0, ct: "AA==",
      listing: { name: "Tok", kind: "token", modes: ["env"], hosts: [] }, at: 1000, sig: f.v.cert.sig,
    };
    memVaults.putVault(vault);
    memVaults.putItem(item);
    const unsignedGrant = {
      v: 1 as const, ws: f.v.ws, request: "r_legacy_valid", vault: vaultId, item: item.id, mode: "env" as const,
      hosts: [], scope: "chat" as const, exp: nowSec + 30 * 86400, secret: "sealed-placeholder", at: nowSec,
    };
    const validGrant: Grant = {
      ...unsignedGrant,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedGrant, TAG.grant), f.key).toString("hex") },
    };
    const unsignedCross = {
      v: 1 as const, ws: f.v.ws, request: "r_legacy_cross", vault: "v_other_ws", item: "i_other_ws", mode: "env" as const,
      hosts: [], scope: "chat" as const, exp: nowSec + 30 * 86400, sourceWs: "ws_source", secret: "sealed-cross", at: nowSec,
    };
    const crossGrant: Grant = {
      ...unsignedCross,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedCross, TAG.grant), f.key).toString("hex") },
    };
    const mismatchedGrant: Grant = {
      ...validGrant,
      request: "r_other",
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes({ ...unsignedGrant, request: "r_other" }, TAG.grant), f.key).toString("hex") },
    };
    secrets.carry({
      keeper: {
        boxes: [],
        held: [
          {
            request: { ws: f.v.ws, id: "r_legacy_valid", vault: vaultId, item: item.id, session: "s1", chat: "c1", mode: "env", hosts: [], reason: "x", at: nowSec, box: "", status: "granted" },
            grant: validGrant,
            secret: { kind: "token", name: "Tok", fields: { value: "sk_valid" } },
            uses: 0,
          },
          {
            request: { ws: f.v.ws, id: "r_legacy_cross", vault: "v_other_ws", item: "i_other_ws", session: "s1", chat: "c1", mode: "env", hosts: [], reason: "x", at: nowSec, box: "", status: "granted", owner: f.state.members.get("alice")!.email.toLowerCase(), cross: { workspace: "ws_source", workspaceName: "Other", vaultName: "Personal" } },
            grant: crossGrant,
            secret: { kind: "token", name: "Cross", fields: { value: "sk_cross" } },
            uses: 0,
          },
          {
            request: { ws: f.v.ws, id: "r_legacy_mismatch", vault: vaultId, item: item.id, session: "s1", chat: "c1", mode: "env", hosts: [], reason: "x", at: nowSec, box: "", status: "granted" },
            grant: mismatchedGrant,
            secret: { kind: "token", name: "Tok", fields: { value: "sk_bad" } },
            uses: 0,
          },
        ],
      },
      unsaved: [],
    });
    assert.equal(secrets.keeper.active("s1", "r_legacy_valid"), true, "verified pre-Wave-6C-1 grant with unique signer must survive upgrade handover");
    assert.equal(secrets.keeper.active("s1", "r_legacy_cross"), true, "verified pre-Wave-6C-1 cross-workspace grant with unique owner signer must survive upgrade handover");
    assert.equal(secrets.keeper.hasGrant("r_legacy_mismatch"), false, "mismatched request/grant id must still drop fail-closed");

    // Re-carried grant now carries explicit signer attribution and enforces live revocation immediately.
    const carriedAgain = secrets.carried().keeper.held.find((h) => h.request.id === "r_legacy_valid");
    assert.deepEqual(carriedAgain?.signer, { sub: "alice", device: f.v.device.id, signKey: f.v.signer.key });
    f.state.devices.delete(f.v.device.id);
    assert.equal(secrets.keeper.active("s1", "r_legacy_valid"), false, "recovered legacy grant must revoke live when signer device is removed");
    assert.equal(secrets.keeper.active("s1", "r_legacy_cross"), false, "recovered cross-workspace grant must revoke live when signer device is removed");
  } finally {
    await secrets.close();
    memDb.close();
    f.close();
  }
});

test("Secrets.carry still drops unattributed legacy grants fail-closed when sign_key collides across vault members", async () => {
  const f = fixture();
  const memDb = new DatabaseSync(":memory:");
  const memVaults = new VaultStore(memDb);
  const nowSec = 3000;
  f.state.members.set("bob", { sub: "bob", email: "bob@example.test", role: "member" });
  f.state.extraDevices = [
    { device: { id: f.v.device.id, sub: "bob", kind: "app", label: "Bob", own: true, sign_key: f.v.signer.key }, signKeys: [f.v.signer.key] },
  ];
  const secrets = new Secrets({
    db: memDb, data: "/tmp", now: () => nowSec * 1000, home: () => f.v.ws, lock: () => f.state,
    hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
    proxy: {} as never, vaults: memVaults, plain: {} as never,
  });
  try {
    const vaultId = "v_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const unsignedVault = {
      v: 1 as const, ws: f.v.ws, id: vaultId, seq: 0, owner: "alice", name: "Team", members: ["alice", "bob"], epoch: 0,
      keys: [], at: 1000,
    };
    const vault: Vault = {
      ...unsignedVault,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedVault, TAG.vault), f.key).toString("hex") },
    };
    const item: Item = {
      v: 1, ws: f.v.ws, vault: vaultId, id: "i_01ARZ3NDEKTSV4RRFFQ69G5FAV", version: 0, epoch: 0, ct: "AA==",
      listing: { name: "Tok", kind: "token", modes: ["env"], hosts: [] }, at: 1000, sig: f.v.cert.sig,
    };
    memVaults.putVault(vault);
    memVaults.putItem(item);
    const unsignedGrant = {
      v: 1 as const, ws: f.v.ws, request: "r_ambiguous", vault: vaultId, item: item.id, mode: "env" as const,
      hosts: [], scope: "hour" as const, exp: nowSec + 3600, secret: "sealed-ambiguous", at: nowSec,
    };
    const grant: Grant = {
      ...unsignedGrant,
      sig: { key: f.v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsignedGrant, TAG.grant), f.key).toString("hex") },
    };
    secrets.carry({
      keeper: {
        boxes: [],
        held: [
          {
            request: { ws: f.v.ws, id: "r_ambiguous", vault: vaultId, item: item.id, session: "s1", chat: "c1", mode: "env", hosts: [], reason: "x", at: nowSec, box: "", status: "granted" },
            grant,
            secret: { kind: "token", name: "Tok", fields: { value: "sk_ambig" } },
            uses: 0,
          },
        ],
      },
      unsaved: [],
    });
    assert.equal(secrets.keeper.hasGrant("r_ambiguous"), false, "ambiguous colliding sign_key legacy grant must drop fail-closed");
  } finally {
    await secrets.close();
    memDb.close();
    f.close();
  }
});
