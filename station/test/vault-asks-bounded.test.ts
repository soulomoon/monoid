import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Request } from "../src/api/request.ts";
import type { LockState } from "../../shared/lock.ts";
import { routes } from "../src/api/routes/vault.ts";
import { askOk, signedBytes, TAG, type BoxCert, type KeyAsk, type Vault } from "../src/vault/crypto.ts";
import { VaultStore } from "../src/vault/store.ts";

function fixture() {
  const v = JSON.parse(readFileSync(new URL("./fixtures/vault-vectors.json", import.meta.url), "utf8")) as {
    ws: string; signer: { key: string; seed: string }; device: { id: string }; cert: BoxCert;
  };
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(v.signer.seed, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const signAsk = (vault: string, device: string, at: number): KeyAsk => {
    const unsigned = { v: 1 as const, ws: v.ws, vault, device, box: v.cert.box, at };
    return { ...unsigned, sig: { key: v.signer.key, alg: "Ed25519", sig: sign(null, signedBytes(unsigned, TAG.ask), key).toString("hex") } };
  };
  const db = new DatabaseSync(":memory:");
  let inspected = 0;
  db.function("ask_seen", (_id: unknown) => { inspected++; return 0; });
  const observed = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => target.prepare(sql.replace(
          "SELECT at, device, signer, body FROM vault_ask_signers",
          "SELECT at, device, signer, body, ask_seen(device) AS seen FROM vault_ask_signers",
        ));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const vaults = new VaultStore(observed);
  const myVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ1";
  const myVault: Vault = {
    v: 1, ws: v.ws, id: myVaultId, seq: 0, owner: "alice", name: "Alice", members: ["alice"], epoch: 0,
    keys: [], at: 1000, sig: v.cert.sig,
  };
  vaults.putVault(myVault);
  // Seed 200 asks belonging to unrelated vaults that Alice is NOT a member of.
  for (let i = 0; i < 200; i++) {
    const otherVault = `v_01HZZZZZZZZZZZZZZZZZZZZ${String(i).padStart(3, "0").replace(/[^0-9A-HJKMNP-TV-Z]/g, "0")}`;
    vaults.putAsk(signAsk(otherVault, i.toString(16).padStart(64, "0"), 1000 + i));
  }
  // Seed 500 asks for revoked devices in Alice's own vault with higher `at` — PK active-device probe must skip all 500!
  for (let i = 0; i < 500; i++) {
    vaults.putAsk(signAsk(myVaultId, `f${i.toString(16).padStart(63, "0")}`, 5000 + i));
  }
  const myAsk = signAsk(myVaultId, v.device.id, 2000);
  vaults.putAsk(myAsk);

  const device = { id: v.device.id, sub: "alice", kind: "app" as const, label: "Alice", own: true, sign_key: v.signer.key };
  const member = { sub: "alice", email: "a@example.test", role: "owner" as const };
  const state = { ws: v.ws, devices: new Map([[device.id, device]]), members: new Map([[member.sub, member]]), signKeys: new Map() } as LockState;
  const route = routes({ vaults, lock: () => state }).find((r) => r.method === "GET" && r.pattern.test("/vault/asks"))!;
  const request: Request = {
    method: "GET", path: "/vault/asks", query: [], headers: {}, body: Buffer.alloc(0),
    viewer: { sub: "alice", workspace: v.ws, email: "a@example.test", name: "Alice", role: "owner", device: v.device.id },
    lang: "en",
  };
  const read = async () => {
    inspected = 0;
    const answer = await route.handle(request, []);
    return { status: answer.status, body: JSON.parse((answer.body as Buffer).toString()), inspected };
  };
  return { db, vaults, state, myVaultId, myAsk, signAsk, read, inspected: () => inspected };
}

test("GET /vault/asks scans only the viewer's vaults via vault_ask_signers_vault_at index (at DESC, no temp sort) and ignores revoked devices", async () => {
  const f = fixture();
  try {
    assert.equal(askOk(f.state, f.myAsk), null);
    const plan = f.db.prepare(
      "EXPLAIN QUERY PLAN SELECT body FROM vault_ask_signers WHERE ws = ? AND vault = ? AND device IN (SELECT value FROM json_each(?)) ORDER BY at DESC, device ASC, signer ASC LIMIT ?",
    ).all("ws", f.myVaultId, JSON.stringify([f.myAsk.device]), 64) as { detail: string }[];
    assert.ok(
      plan.some((p) => p.detail.includes("USING INDEX vault_ask_signers_vault_at")),
      `expected vault_ask_signers_vault_at index lookup: ${JSON.stringify(plan)}`,
    );
    assert.ok(!plan.some((p) => p.detail.includes("TEMP B-TREE")), `unexpected temp sort: ${JSON.stringify(plan)}`);

    const answer = await f.read();
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.asks, [f.myAsk]);
    assert.equal(answer.inspected, 1, `scanned ${answer.inspected} rows instead of only the active device's ask`);

    // Active device filter stays active above 64 lock devices (no cliff), and a second vault is never starved by the first.
    for (let i = 0; i < 70; i++) {
      const id = `e${i.toString(16).padStart(63, "0")}`;
      f.state.devices.set(id, { id, sub: "alice", kind: "app", label: `dev-${i}`, own: true, sign_key: f.myAsk.sig.key });
    }
    const secondVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ2";
    f.vaults.putVault({
      v: 1, ws: f.myAsk.ws, id: secondVaultId, seq: 0, owner: "alice", name: "Second", members: ["alice"], epoch: 0,
      keys: [], at: 1000, sig: f.myAsk.sig,
    });
    const secondAsk = f.signAsk(secondVaultId, f.myAsk.device, 1900);
    f.vaults.putAsk(secondAsk);
    // Add 63 empty member vaults + 4 more active devices asking on secondVaultId: empty vaults must NOT shrink its per-vault quota!
    for (let i = 0; i < 63; i++) {
      const emptyId = `v_01HZZZZZZZZZZZZZZZZZZZZ${i.toString(36).toUpperCase().padStart(3, "0").replace(/O/g, "8").replace(/I/g, "9").replace(/L/g, "7").replace(/U/g, "6")}`;
      f.vaults.putVault({
        v: 1, ws: f.myAsk.ws, id: emptyId, seq: 0, owner: "alice", name: `Empty-${i}`, members: ["alice"], epoch: 0,
        keys: [], at: 1000, sig: f.myAsk.sig,
      });
    }
    for (let i = 0; i < 4; i++) {
      const devId = `e${i.toString(16).padStart(63, "0")}`;
      f.vaults.putAsk(f.signAsk(secondVaultId, devId, 1901 + i));
    }
    const answer2 = await f.read();
    assert.equal(answer2.status, 200);
    assert.equal(answer2.body.asks.filter((a: KeyAsk) => a.vault === secondVaultId).length, 5, "empty vaults must not cap active vault below its 5 asks");
    assert.equal(answer2.body.asks.filter((a: KeyAsk) => a.vault === f.myVaultId).length, 1);

    // Keyset scan past 68 stale/invalid-signature rows in one vault still reaches the valid ask underneath (bounded <= perVaultScan).
    const thirdVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ3";
    f.vaults.putVault({
      v: 1, ws: f.myAsk.ws, id: thirdVaultId, seq: 0, owner: "alice", name: "Third", members: ["alice"], epoch: 0,
      keys: [], at: 1000, sig: f.myAsk.sig,
    });
    for (let i = 0; i < 68; i++) {
      const devId = `e${i.toString(16).padStart(63, "0")}`;
      const bad = f.signAsk(thirdVaultId, devId, 9000 + i);
      // Corrupt signature (simulating rotated signing key) while keeping device active in lock.
      f.vaults.putAsk({ ...bad, sig: { ...bad.sig, sig: "00".repeat(64) } });
    }
    const validUnderStale = f.signAsk(thirdVaultId, f.myAsk.device, 1500);
    f.vaults.putAsk(validUnderStale);
    const answer3 = await f.read();
    assert.equal(answer3.status, 200);
    assert.deepEqual(
      answer3.body.asks.filter((a: KeyAsk) => a.vault === thirdVaultId),
      [validUnderStale],
      "bounded keyset cursor must advance past 68 stale rotated-key rows to find valid ask",
    );

    // A rejected row can be followed by another signer of the same device at the same time.
    const tied = f.signAsk("tied", f.myAsk.device, 1000);
    for (const key of ["a", "b", "c"]) f.vaults.putAsk({ ...tied, sig: { ...tied.sig, key } });
    const before = f.inspected();
    const page = f.vaults.asksForVaults(tied.ws, ["tied"], 1, { perVaultScan: 2, accept: (ask) => ask.sig.key === "b" });
    assert.equal(page[0]?.sig.key, "b");
    assert.equal(f.inspected() - before, 2);
    assert.deepEqual(f.vaults.asksForVaults(tied.ws, ["tied"], 1, { perVaultScan: 2, accept: (ask) => ask.sig.key === "c" }), []);
    assert.equal(f.inspected() - before, 4);

    // All three cursor queries must seek on vault_ask_signers_vault_at with 0 TEMP B-TREE (no rescan of earlier pages).
    const planSigner = f.db.prepare(
      "EXPLAIN QUERY PLAN SELECT at, device, signer, body FROM vault_ask_signers INDEXED BY vault_ask_signers_vault_at WHERE ws = ? AND vault = ? AND at = ? AND device = ? AND signer > ? ORDER BY at DESC, device ASC, signer ASC LIMIT 64",
    ).all(f.myAsk.ws, thirdVaultId, 9000, "e0", "k") as { detail: string }[];
    assert.ok(planSigner.some((p) => p.detail.includes("USING INDEX vault_ask_signers_vault_at") && p.detail.includes("signer>?")), JSON.stringify(planSigner));
    assert.ok(!planSigner.some((p) => p.detail.includes("TEMP B-TREE")));
    const planSame = f.db.prepare(
      "EXPLAIN QUERY PLAN SELECT at, device, signer, body FROM vault_ask_signers INDEXED BY vault_ask_signers_vault_at WHERE ws = ? AND vault = ? AND at = ? AND device > ? ORDER BY at DESC, device ASC, signer ASC LIMIT 64",
    ).all(f.myAsk.ws, thirdVaultId, 9000, "e0") as { detail: string }[];
    assert.ok(planSame.some((p) => p.detail.includes("USING INDEX vault_ask_signers_vault_at") && p.detail.includes("at=?") && p.detail.includes("device>?")), `expected same-at index seek: ${JSON.stringify(planSame)}`);
    assert.ok(!planSame.some((p) => p.detail.includes("TEMP B-TREE")), `unexpected temp sort: ${JSON.stringify(planSame)}`);
    const planOlder = f.db.prepare(
      "EXPLAIN QUERY PLAN SELECT at, device, signer, body FROM vault_ask_signers WHERE ws = ? AND vault = ? AND at < ? ORDER BY at DESC, device ASC, signer ASC LIMIT 64",
    ).all(f.myAsk.ws, thirdVaultId, 9000) as { detail: string }[];
    assert.ok(planOlder.some((p) => p.detail.includes("USING INDEX vault_ask_signers_vault_at") && p.detail.includes("at<?")), `expected older-at index seek: ${JSON.stringify(planOlder)}`);
    assert.ok(!planOlder.some((p) => p.detail.includes("TEMP B-TREE")), `unexpected temp sort: ${JSON.stringify(planOlder)}`);

    // Above 256 active devices (e.g. 300 active devices), batched PK probes must STILL ignore thousands of revoked
    // historical asks (no cliff back to scanning revoked rows on vault_ask_signers_vault_at).
    const bigVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ4";
    f.vaults.putVault({
      v: 1, ws: f.myAsk.ws, id: bigVaultId, seq: 0, owner: "alice", name: "Big", members: ["alice"], epoch: 0,
      keys: [], at: 1000, sig: f.myAsk.sig,
    });
    for (let i = 0; i < 2000; i++) {
      f.vaults.putAsk(f.signAsk(bigVaultId, `d${i.toString(16).padStart(63, "0")}`, 20000 + i));
    }
    const bigAsk = f.signAsk(bigVaultId, f.myAsk.device, 1200);
    f.vaults.putAsk(bigAsk);
    const active300 = [f.myAsk.device];
    for (let i = 0; i < 299; i++) active300.push(`c${i.toString(16).padStart(63, "0")}`);
    const before200 = f.vaults.asksForVaults(f.myAsk.ws, [bigVaultId], 64, { devices: active300.slice(0, 200) });
    assert.deepEqual(before200, [bigAsk]);
    const above256 = f.vaults.asksForVaults(f.myAsk.ws, [bigVaultId], 64, { devices: active300 });
    assert.deepEqual(above256, [bigAsk]);
    // Verify via GET /vault/asks with 300 active devices in LockState that inspected rows stays strictly bounded (0 revoked rows scanned).
    for (const id of active300) {
      if (!f.state.devices.has(id)) {
        f.state.devices.set(id, { id, sub: "alice", kind: "app", label: id.slice(0, 8), own: true, sign_key: f.myAsk.sig.key });
      }
    }
    const answerBig = await f.read();
    assert.equal(answerBig.status, 200);
    assert.ok(answerBig.body.asks.some((a: KeyAsk) => a.vault === bigVaultId && a.device === f.myAsk.device));
    // Total inspected rows across ALL vaults (1 + 5 + 69 + 1 = 76) — NONE of the 2,500 revoked asks were touched!
    assert.ok(answerBig.inspected < 100, `expected batched PK probes to skip all 2,500 revoked asks, but inspected ${answerBig.inspected} rows`);

    // R5 P2-3: 130 historical rotated-signer asks on the SAME active device ID must NOT crowd out the current valid ask!
    const rotVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ5";
    f.vaults.putVault({
      v: 1, ws: f.myAsk.ws, id: rotVaultId, seq: 0, owner: "alice", name: "Rotated", members: ["alice"], epoch: 0,
      keys: [], at: 1000, sig: f.myAsk.sig,
    });
    for (let i = 0; i < 130; i++) {
      const oldKey = `ed25519:${i.toString(16).padStart(64, "0")}`;
      const stale = { ...f.signAsk(rotVaultId, f.myAsk.device, 30000 + i), sig: { key: oldKey, alg: "Ed25519" as const, sig: "00".repeat(64) } };
      f.vaults.putAsk(stale);
    }
    const validAfter130 = f.signAsk(rotVaultId, f.myAsk.device, 1100);
    f.vaults.putAsk(validAfter130);
    const answerRot = await f.read();
    assert.equal(answerRot.status, 200);
    assert.deepEqual(
      answerRot.body.asks.filter((a: KeyAsk) => a.vault === rotVaultId),
      [validAfter130],
      "130 historical rotated-signer asks on one device must not crowd out the active signer's ask",
    );
  } finally {
    f.db.close();
  }
});

test("Rotated signers do not consume the scan budget and colliding signers retain separate certificates and asks", async () => {
  const f = fixture();
  try {
    // 257 active devices where the first 128 have rows from rotated-out signers MUST NOT
    // consume the 128-row per-vault scan budget and hide device #257's active ask!
    const legVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ6";
    const legVault: Vault = {
      v: 1, ws: f.state.ws, id: legVaultId, seq: 0, owner: "alice", name: "LegacyRot257", members: ["alice"], epoch: 0,
      keys: [], at: 1000, sig: f.myAsk.sig,
    };
    f.vaults.putVault(legVault);
    const activeDev257 = `d${(256).toString(16).padStart(63, "0")}`;
    for (let i = 0; i < 257; i++) {
      const devId = `d${i.toString(16).padStart(63, "0")}`;
      f.state.devices.set(devId, {
        id: devId, sub: "alice", kind: "app", label: `A${i}`, own: true,
        sign_key: i === 256 ? f.myAsk.sig.key : `ed25519:${(i + 1).toString(16).padStart(64, "0")}`,
      });
      if (i < 128) {
        const oldSigner = `ed25519:dead${i.toString(16).padStart(60, "0")}`;
        const staleAsk: KeyAsk = {
          v: 1, ws: f.state.ws, vault: legVaultId, device: devId, box: f.myAsk.box, at: 9500 + i,
          sig: { key: oldSigner, alg: "Ed25519", sig: "00".repeat(64) },
        };
        f.vaults.putAsk(staleAsk);
      }
    }
    const validDev257Ask = f.signAsk(legVaultId, activeDev257, 2500);
    f.vaults.putAsk(validDev257Ask);
    const answerLeg = await f.read();
    assert.equal(answerLeg.status, 200);
    assert.deepEqual(
      answerLeg.body.asks.filter((a: KeyAsk) => a.vault === legVaultId),
      [validDev257Ask],
      "rows from rotated signers must be filtered before scan budget so device #257 is returned",
    );

    const rotDev = `e${"1".repeat(63)}`;
    const k0 = `ed25519:${"a".repeat(64)}`;
    const k1 = `ed25519:${"b".repeat(64)}`;
    const kBob = `ed25519:${"c".repeat(64)}`;
    const certK0: BoxCert = { v: 1, ws: f.state.ws, device: rotDev, box: f.myAsk.box, at: 100, sig: { key: k0, alg: "Ed25519", sig: "00".repeat(64) } };
    const certK1: BoxCert = { v: 1, ws: f.state.ws, device: rotDev, box: f.myAsk.box, at: 200, sig: { key: k1, alg: "Ed25519", sig: "00".repeat(64) } };
    const certBob: BoxCert = { v: 1, ws: f.state.ws, device: rotDev, box: f.myAsk.box, at: 300, sig: { key: kBob, alg: "Ed25519", sig: "00".repeat(64) } };
    assert.equal(f.vaults.putBoxIf(certK0, null), true);
    assert.equal(f.vaults.putBoxIf(certK1, null), true);
    assert.equal(f.vaults.putBoxIf(certBob, null), true);
    assert.equal(f.vaults.boxSnapshot(f.state.ws, rotDev, kBob)?.value.sig.key, kBob, "Bob's cert stored in vault_box_signers");

    assert.deepEqual(f.vaults.box(f.state.ws, rotDev, k1), certK1);
    const legVaultBody = f.vaults.vaultSnapshot(f.state.ws, legVaultId)!.body;
    const askK0: KeyAsk = { v: 1, ws: f.state.ws, vault: legVaultId, device: rotDev, box: f.myAsk.box, at: 100, sig: { key: k0, alg: "Ed25519", sig: "00".repeat(64) } };
    const askK1: KeyAsk = { v: 1, ws: f.state.ws, vault: legVaultId, device: rotDev, box: f.myAsk.box, at: 200, sig: { key: k1, alg: "Ed25519", sig: "00".repeat(64) } };
    const askBob: KeyAsk = { v: 1, ws: f.state.ws, vault: legVaultId, device: rotDev, box: f.myAsk.box, at: 300, sig: { key: kBob, alg: "Ed25519", sig: "00".repeat(64) } };
    assert.equal(f.vaults.putAskIf(askK0, legVaultBody, null), true);
    assert.equal(f.vaults.putAskIf(askK1, legVaultBody, null), true);
    assert.equal(f.vaults.putAskIf(askBob, legVaultBody, null), true);
    assert.deepEqual(f.vaults.askSnapshot(f.state.ws, legVaultId, rotDev, k1)?.value, askK1);
    assert.deepEqual(f.vaults.askSnapshot(f.state.ws, legVaultId, rotDev, kBob)?.value, askBob);
  } finally {
    f.db.close();
  }
});
