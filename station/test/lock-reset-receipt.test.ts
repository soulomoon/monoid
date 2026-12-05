import assert from "node:assert/strict";
import { createPublicKey, verify as edVerify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { entryHash, lockResetMessage, parseLockResetReceipt, type Entry } from "../../shared/lock.ts";
import { loadKey } from "../src/cloud/key.ts";
import { Cloud, joinedLockPath, lockPath, meshDir, resetReceiptPath, writeState } from "../src/cloud/state.ts";
import { nameJoinedLock, resetJoinedLock } from "../src/cli.ts";
import { lockRoute } from "../src/mesh/serve.ts";
import { key as simKey, signed as simSigned } from "./lock-world-sim.ts";

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

function verifyEd25519Hex(pubHex: string, sigHex: string, message: string): boolean {
  const pub = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pubHex, "hex")]), format: "der", type: "spki" });
  return edVerify(null, Buffer.from(message), pub, Buffer.from(sigHex, "hex"));
}

function makeGenesis(ws: string, stationId: string, n: number): Entry {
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
        owner: "s1",
        origins: ["https://stillfail.test"],
        rp_id: "stillfail.test",
        cloud_keys: { keys: [] },
        members: [{ sub: "s1", email: "a@example.test", role: "owner" }],
        devices: [{ id: "11".repeat(32), sub: "s1", kind: "app", label: "mac", sign_key: k.id }],
        passkeys: [],
        stations: [{ key: stationId, name: "box" }],
        gateways: [],
      },
    },
    k,
  );
}

test("stillfail lock reset emits signed reset receipt for home & joined locks, served only while unpinned and cleared on repin", () => {
  const data = mkdtempSync(join(tmpdir(), "stillfail-reset-receipt-"));
  try {
    mkdirSync(meshDir(data), { recursive: true });
    const stKey = loadKey(data);
    writeState(data, {
      origin: "https://stillfail.test",
      station: stKey.id,
      workspace: "ws_home",
      workspace_name: "Home",
      name: "box",
      relay_url: "",
      relay_urls: [],
      grant_keys: null,
      peers: [],
      revocations: [],
      joined: [{ workspace: "ws_join", workspace_name: "Join", name: "box", peers: [], revocations: [] }],
    });

    const cloud = new Cloud(data, false);
    const gHome = makeGenesis("ws_home", stKey.id, 9101);
    const gHomeHash = entryHash(gHome);
    const gJoin = makeGenesis("ws_join", stKey.id, 9102);
    const gJoinHash = entryHash(gJoin);

    cloud.takeLock([gHome], null);
    cloud.takeLock([gJoin], "ws_join");

    // While pinned, GET /lock returns head !== null and NO reset receipt.
    const viewerHome = { sub: "s1", email: "a@example.test", name: "Alice", role: "owner" as const, workspace: "ws_home", device: "11".repeat(32) };
    const viewerJoin = { sub: "s1", email: "a@example.test", name: "Alice", role: "owner" as const, workspace: "ws_join", device: "11".repeat(32) };
    const [stPinned, bodyPinned] = lockRoute(cloud, "GET", [], Buffer.alloc(0), viewerHome) as [number, any];
    assert.equal(stPinned, 200);
    assert.equal(bodyPinned.head?.genesis, gHomeHash);
    assert.equal(bodyPinned.reset, undefined);

    // Home `stillfail lock reset` emits signed receipt BEFORE renaming lock.json aside.
    assert.equal(Cloud.resetLock(data), true);
    assert.equal(existsSync(lockPath(data)), false);
    assert.equal(existsSync(resetReceiptPath(lockPath(data))), true);
    const rawHomeReceipt = parseLockResetReceipt(JSON.parse(readFileSync(resetReceiptPath(lockPath(data)), "utf8")));
    assert.ok(rawHomeReceipt !== null);
    assert.equal(rawHomeReceipt.ws, "ws_home");
    assert.equal(rawHomeReceipt.station, stKey.id);
    assert.equal(rawHomeReceipt.genesis, gHomeHash);
    assert.equal(
      verifyEd25519Hex(stKey.id, rawHomeReceipt.sig, lockResetMessage("ws_home", stKey.id, gHomeHash, rawHomeReceipt.at)),
      true,
      "home reset receipt Ed25519 signature verifies",
    );

    cloud.reloadLock();
    const [stReset, bodyReset] = lockRoute(cloud, "GET", [], Buffer.alloc(0), viewerHome) as [number, any];
    assert.equal(stReset, 200);
    assert.equal(bodyReset.head, null);
    assert.deepEqual(bodyReset.reset, rawHomeReceipt);

    // Joined `stillfail lock reset --workspace ws_join` emits signed receipt for ws_join.
    assert.equal(resetJoinedLock(data, "ws_join"), true);
    assert.equal(existsSync(joinedLockPath(data, "ws_join")), false);
    assert.equal(existsSync(resetReceiptPath(joinedLockPath(data, "ws_join"))), true);
    const rawJoinReceipt = parseLockResetReceipt(JSON.parse(readFileSync(resetReceiptPath(joinedLockPath(data, "ws_join")), "utf8")));
    assert.ok(rawJoinReceipt !== null);
    assert.equal(rawJoinReceipt.ws, "ws_join");
    assert.equal(rawJoinReceipt.station, stKey.id);
    assert.equal(rawJoinReceipt.genesis, gJoinHash);
    assert.equal(
      verifyEd25519Hex(stKey.id, rawJoinReceipt.sig, lockResetMessage("ws_join", stKey.id, gJoinHash, rawJoinReceipt.at)),
      true,
      "joined reset receipt Ed25519 signature verifies",
    );

    cloud.reloadJoined();
    const [stJoinReset, bodyJoinReset] = lockRoute(cloud, "GET", [], Buffer.alloc(0), viewerJoin) as [number, any];
    assert.equal(stJoinReset, 200);
    assert.equal(bodyJoinReset.head, null);
    assert.deepEqual(bodyJoinReset.reset, rawJoinReceipt);

    // Home promotion (`succeed`) moves reset receipts alongside lock files.
    assert.equal(cloud.succeed("ws_join", true), true);
    assert.equal(existsSync(resetReceiptPath(lockPath(data))), true);
    assert.equal(existsSync(resetReceiptPath(joinedLockPath(data, "ws_home"))), true);
    const promotedHomeReceipt = parseLockResetReceipt(JSON.parse(readFileSync(resetReceiptPath(lockPath(data)), "utf8")));
    assert.equal(promotedHomeReceipt?.ws, "ws_join");

    // Repinning immediately clears the reset receipt on disk and omits it from GET /lock.
    cloud.update((s) => {
      s.workspace = "ws_join";
      s.joined = [{ workspace: "ws_home", workspace_name: "Home", name: "box", peers: [], revocations: [] }];
    });
    const gJoin2 = makeGenesis("ws_join", stKey.id, 9103);
    cloud.takeLock([gJoin2], null);
    assert.equal(existsSync(resetReceiptPath(lockPath(data))), false);
    assert.equal(cloud.lockReset(null), null);
    const [, bodyRepinned] = lockRoute(cloud, "GET", [], Buffer.alloc(0), viewerJoin) as [number, any];
    assert.equal(bodyRepinned.head?.genesis, entryHash(gJoin2));
    assert.equal(bodyRepinned.reset, undefined);

    // Corrupt lock.json still resets cleanly without failing.
    writeFileSync(lockPath(data), "{not json");
    assert.equal(Cloud.resetLock(data), true);
    assert.equal(existsSync(lockPath(data)), false);
    assert.equal(existsSync(resetReceiptPath(lockPath(data))), false);
    cloud.reloadLock();

    // Valid lock whose receipt path cannot be written (e.g. colliding directory) aborts reset and preserves lock.json for retry.
    const gRetry = makeGenesis("ws_join", stKey.id, 9104);
    cloud.takeLock([gRetry], null);
    mkdirSync(resetReceiptPath(lockPath(data)), { recursive: true });
    assert.throws(() => Cloud.resetLock(data));
    assert.equal(existsSync(lockPath(data)), true, "valid lock.json preserved when receipt write fails");
    rmSync(resetReceiptPath(lockPath(data)), { recursive: true, force: true });
    assert.equal(Cloud.resetLock(data), true, "retry succeeds once write error clears");
    assert.equal(existsSync(resetReceiptPath(lockPath(data))), true);

    // atMachine `nameJoinedLock` setting aside an existing joined lock also emits a signed reset receipt.
    const gJoinedOld = makeGenesis("ws_home", stKey.id, 9105);
    const gJoinedNew = makeGenesis("ws_home", stKey.id, 9106);
    cloud.takeLock([gJoinedOld], "ws_home");
    assert.equal(nameJoinedLock(data, "ws_home", entryHash(gJoinedNew), true), "set aside");
    const asideReceipt = parseLockResetReceipt(JSON.parse(readFileSync(resetReceiptPath(joinedLockPath(data, "ws_home")), "utf8")));
    assert.ok(asideReceipt !== null && asideReceipt.ws === "ws_home" && asideReceipt.genesis === entryHash(gJoinedOld));
    assert.equal(verifyEd25519Hex(stKey.id, asideReceipt.sig, lockResetMessage("ws_home", stKey.id, asideReceipt.genesis, asideReceipt.at)), true);

    cloud.close();
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
