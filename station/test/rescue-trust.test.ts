import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StationKey } from "../src/cloud/key.ts";
import { Cloud } from "../src/cloud/state.ts";
import {
  RESCUE_BIND_PREFIX,
  RESCUE_BIND_V2_PREFIX,
  RescuePeerCache,
  buildTrustSnapshot,
  isValidTrustSnapshot,
  readOwnRescueBinding,
  readOwnRescueDirectAddrs,
  readOwnRescueId,
  RescueRelayToken,
  rescueDirectAddrsPath,
  rescueNodeIdPath,
  rescueRelayToken,
  rescueRelayTokenPath,
  rescueTrustBakPath,
  rescueTrustPath,
  signRescueBinding,
  signRescueBindingV2,
  verifyRescueBinding,
  verifyRescueBindingV2,
  writeTrustSnapshot,
} from "../src/rescue/trust.ts";

function makeTempDir(tag: string): string {
  return mkdtempSync(join(tmpdir(), `sf-rescue-trust-${tag}-`));
}

test("signRescueBinding and verifyRescueBinding use domain-separated Ed25519", () => {
  const keyA = new StationKey(Buffer.alloc(32, 0x11));
  const keyB = new StationKey(Buffer.alloc(32, 0x22));
  const rescueId = "aa".repeat(32);

  assert.equal(RESCUE_BIND_PREFIX, "stillfail-rescue-bind-v1\0");
  const bound = signRescueBinding(keyA, rescueId);
  assert.ok(bound !== null);
  assert.equal(bound.rescueId, rescueId);
  assert.equal(verifyRescueBinding(keyA.id, rescueId, bound.rescueBindSig), true);
  // Wrong station public key, wrong rescueId, or tampered signature must fail.
  assert.equal(verifyRescueBinding(keyB.id, rescueId, bound.rescueBindSig), false);
  assert.equal(verifyRescueBinding(keyA.id, "bb".repeat(32), bound.rescueBindSig), false);
  assert.equal(verifyRescueBinding(keyA.id, rescueId, "00".repeat(64)), false);
  assert.equal(verifyRescueBinding("not-hex", rescueId, bound.rescueBindSig), false);
});

// The station's relay token handed on to its rescue: the same bytes as zzj3720/iroh `iroh_relay::delegate` and Pion
// `station_cloud::rescue_relay_token` (station/native/mesh/src/keep.rs and rescue_trust_test.pion hold this vector).
const RESCUE_ID = "c6822637c7d310ec57627be00ba259d253749f4aaf644470cffbe53a35f73242";
const HANDED = "h.p.s~NaCUPVxwq2YelzcYh2oeS0hC56hmXw5Ej9e4__fA7bl_-XSEwqWzx-Jv4rah_waAgQ0ruNGVO1aOn9CrHg0PAw";

test("the relay token is handed on to this machine's rescue, written 0600 once it said its id, and again as its id changes", async () => {
  const key = new StationKey(Buffer.alloc(32, 0x44));
  assert.equal(rescueRelayToken(key, RESCUE_ID, "h.p.s"), HANDED);
  const dir = makeTempDir("relaytoken");
  try {
    const rescue = new RescueRelayToken(dir, key);
    assert.equal(await rescue.look(), false, "no token yet: nothing written");
    assert.equal(await rescue.hand("h.p.s"), false, "no rescue here: nothing written");
    // A rescue installed after the token came: handed it as its id is looked at.
    mkdirSync(join(dir, "rescue"), { recursive: true });
    writeFileSync(rescueNodeIdPath(dir), `${RESCUE_ID}\n`);
    assert.equal(await rescue.look(), true);
    assert.equal(readFileSync(rescueRelayTokenPath(dir), "utf8"), `${HANDED}\n`);
    if (process.platform !== "win32") assert.equal(statSync(rescueRelayTokenPath(dir)).mode & 0o777, 0o600);
    assert.equal(await rescue.look(), false, "the same id: nothing written again");
    // The same token again (each presence socket's opening): written again.
    assert.equal(await rescue.hand("h.p.s"), true);
    // A new token replaces it.
    assert.equal(await rescue.hand("h.p.t"), true);
    assert.equal(readFileSync(rescueRelayTokenPath(dir), "utf8"), `${rescueRelayToken(key, RESCUE_ID, "h.p.t")}\n`);
    // The rescue given a new key: handed the token for it.
    const other = "11".repeat(32);
    writeFileSync(rescueNodeIdPath(dir), `${other}\n`);
    assert.equal(await rescue.look(), true);
    assert.equal(readFileSync(rescueRelayTokenPath(dir), "utf8"), `${rescueRelayToken(key, other, "h.p.t")}\n`);
    // A write that fails (the file's place taken): the next hand still runs, and the next look hands it again.
    rmSync(rescueRelayTokenPath(dir));
    mkdirSync(rescueRelayTokenPath(dir));
    await assert.rejects(rescue.hand("h.p.u"));
    rmSync(rescueRelayTokenPath(dir), { recursive: true });
    assert.equal(await rescue.look(), true, "looked at again after a failed write: handed it");
    assert.equal(readFileSync(rescueRelayTokenPath(dir), "utf8"), `${rescueRelayToken(key, other, "h.p.u")}\n`);
    rmSync(rescueRelayTokenPath(dir));
    mkdirSync(rescueRelayTokenPath(dir));
    await assert.rejects(rescue.hand("h.p.v"));
    rmSync(rescueRelayTokenPath(dir), { recursive: true });
    assert.equal(await rescue.hand("h.p.v"), true, "the write after a failed one runs");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readOwnRescueId rejects symlinks and malformed values", async () => {
  const dir = makeTempDir("nodeid");
  try {
    mkdirSync(join(dir, "rescue"), { recursive: true });
    const validId = "0123456789abcdef".repeat(4);
    const target = join(dir, "real-id");
    writeFileSync(target, `${validId}\n`);
    symlinkSync(target, rescueNodeIdPath(dir));
    assert.equal(await readOwnRescueId(dir), null, "symlink node_id must be rejected");

    rmSync(rescueNodeIdPath(dir));
    writeFileSync(rescueNodeIdPath(dir), "not-a-valid-hex-id\n");
    assert.equal(await readOwnRescueId(dir), null);

    writeFileSync(rescueNodeIdPath(dir), `${validId}\n`);
    assert.equal(await readOwnRescueId(dir), validId);

    const key = new StationKey(Buffer.alloc(32, 0x33));
    const bound = await readOwnRescueBinding(dir, key);
    assert.ok(bound !== null);
    assert.equal(verifyRescueBinding(key.id, bound.rescueId, bound.rescueBindSig), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTrustSnapshot sets 0700/0600 and only rotates valid previous snapshots to .bak", async () => {
  const dir = makeTempDir("write");
  try {
    const snap1 = {
      v: 1 as const,
      updatedAt: 1000,
      stationId: "11".repeat(32),
      workspaces: [
        {
          id: "ws-1",
          rig: false,
          safeMode: false,
          allowedPeers: ["22".repeat(32)],
          relays: ["https://relay.example"],
          disabledRelays: [],
        },
      ],
      oursOff: false,
    };
    await writeTrustSnapshot(dir, snap1);
    const parsed1 = JSON.parse(readFileSync(rescueTrustPath(dir), "utf8"));
    assert.deepEqual(parsed1, snap1);
    if (process.platform !== "win32") {
      assert.equal(statSync(join(dir, "rescue")).mode & 0o777, 0o700);
      assert.equal(statSync(rescueTrustPath(dir)).mode & 0o777, 0o600);
    }

    // Second non-empty write rotates valid snap1 into .bak.
    const snap2 = {
      ...snap1,
      updatedAt: 2000,
      workspaces: [{ ...snap1.workspaces[0], allowedPeers: ["33".repeat(32)] }],
    };
    await writeTrustSnapshot(dir, snap2);
    assert.deepEqual(JSON.parse(readFileSync(rescueTrustBakPath(dir), "utf8")), snap1);
    assert.deepEqual(JSON.parse(readFileSync(rescueTrustPath(dir), "utf8")), snap2);

    // Corrupt primary trust.json before a third non-empty write: valid .bak (snap1) must NOT be clobbered!
    writeFileSync(rescueTrustPath(dir), "{broken-json");
    const snap3 = { ...snap1, updatedAt: 3000 };
    await writeTrustSnapshot(dir, snap3);
    assert.deepEqual(JSON.parse(readFileSync(rescueTrustBakPath(dir), "utf8")), snap1);
    assert.deepEqual(JSON.parse(readFileSync(rescueTrustPath(dir), "utf8")), snap3);
    assert.equal(isValidTrustSnapshot(snap3), true);
    assert.equal(isValidTrustSnapshot({ ...snap3, stationId: "" }), false, "empty stationId must fail validation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildTrustSnapshot filters self, refuses rig peers, skips unloaded state, and keeps valid stationId on removal", async () => {
  const dir = makeTempDir("cloud");
  try {
    const selfId = "11".repeat(32);
    const peerOk = "22".repeat(32);
    const peerRig = "33".repeat(32);

    // Unloaded / unenrolled cloud.state === null && !removed(): must return null (skip write).
    const emptyCloud = new Cloud(dir, false);
    assert.equal(buildTrustSnapshot(emptyCloud, selfId, 1000), null);

    mkdirSync(join(dir, "mesh"), { recursive: true });
    writeFileSync(
      join(dir, "mesh", "cloud.json"),
      JSON.stringify({
        origin: "https://app.still.fail",
        station: selfId,
        workspace: "ws-whole",
        workspace_name: "Whole",
        name: "self",
        relay_url: "https://relay-a.still.fail",
        relay_urls: ["https://relay-a.still.fail"],
        grant_keys: {},
        peers: [{ id: selfId, name: "self" }, { id: peerOk, name: "peer-ok" }],
        revocations: [],
        joined: [
          {
            workspace: "ws-rig",
            workspace_name: "RigWs",
            name: "self-rig",
            peers: [{ id: peerRig, name: "peer-rig" }],
            revocations: [],
            rig: { owner: "u1", owner_email: "a@b.c", owner_name: "A", person: "44".repeat(32) },
          },
        ],
      }),
    );

    const cloud = new Cloud(dir, false);
    const snap = buildTrustSnapshot(cloud, selfId, 12345);
    assert.ok(snap !== null);
    assert.equal(snap.stationId, selfId);
    assert.equal(snap.workspaces.length, 2);
    const wholeWs = snap.workspaces.find((w) => w.id === "ws-whole")!;
    assert.equal(wholeWs.rig, false);
    assert.deepEqual(wholeWs.allowedPeers, [peerOk]);
    const rigWs = snap.workspaces.find((w) => w.id === "ws-rig")!;
    assert.equal(rigWs.rig, true);
    assert.deepEqual(rigWs.allowedPeers, []);
    await writeTrustSnapshot(dir, snap);

    // Simulate removal: primary trust.json MUST remain valid (64-hex stationId) with empty workspaces
    // so Rust stillfail-rescue never falls back to a pre-revocation .bak, and .bak is also cleared.
    cloud.state!.removed_at = 9999;
    const removedSnap = buildTrustSnapshot(cloud, selfId, 23456);
    assert.ok(removedSnap !== null);
    assert.equal(removedSnap.stationId, selfId);
    assert.deepEqual(removedSnap.workspaces, []);
    assert.equal(isValidTrustSnapshot(removedSnap), true);
    await writeTrustSnapshot(dir, removedSnap);

    const diskPrimary = JSON.parse(readFileSync(rescueTrustPath(dir), "utf8"));
    const diskBak = JSON.parse(readFileSync(rescueTrustBakPath(dir), "utf8"));
    assert.equal(isValidTrustSnapshot(diskPrimary), true, "removed primary must pass Rust-equivalent validation");
    assert.equal(diskPrimary.stationId, selfId);
    assert.deepEqual(diskPrimary.workspaces, []);
    assert.equal(isValidTrustSnapshot(diskBak), true, "removed .bak must also pass validation and admit zero peers");
    assert.deepEqual(diskBak.workspaces, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RescuePeerCache verifies signatures before caching and reloading from disk", async () => {
  const dir = makeTempDir("peers");
  try {
    const peerKey = new StationKey(Buffer.alloc(32, 0x55));
    const rescueId = "cc".repeat(32);
    const valid = signRescueBinding(peerKey, rescueId)!;

    const cache = new RescuePeerCache(dir);
    // Reject spoofed signature.
    const rejected = await cache.recordFromDescribe(
      peerKey.id,
      "peer-1",
      { rescueId, rescueBindSig: "ff".repeat(64) },
      ["https://relay.example"],
      [],
      1000,
    );
    assert.equal(rejected, false);
    assert.equal(cache.get(peerKey.id), null);

    // Accept valid signature and persist.
    const accepted = await cache.recordFromDescribe(
      peerKey.id,
      "peer-1",
      valid,
      ["https://relay.example"],
      ["https://off.example"],
      2000,
    );
    assert.equal(accepted, true);
    assert.equal(cache.get(peerKey.id)?.rescueId, rescueId);

    // Fresh instance reloads and re-verifies from disk.
    const cache2 = new RescuePeerCache(dir);
    await cache2.load();
    const loaded = cache2.get(peerKey.id);
    assert.ok(loaded !== null);
    assert.equal(loaded.rescueId, rescueId);
    assert.deepEqual(loaded.relays, ["https://relay.example"]);
    assert.deepEqual(loaded.disabledRelays, ["https://off.example"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("binding v2 signs and verifies directAddrs with writtenAtMs expiry, backward-compatible with v1", async () => {
  const dir = makeTempDir("bind-v2");
  try {
    const key = new StationKey(Buffer.alloc(32, 0x66));
    const rescueId = "dd".repeat(32);
    assert.equal(RESCUE_BIND_V2_PREFIX, "stillfail-rescue-bind-v2\0");

    mkdirSync(join(dir, "rescue"), { recursive: true });
    writeFileSync(rescueNodeIdPath(dir), `${rescueId}\n`);
    const writtenAtMs = 1_795_900_000_000;
    writeFileSync(
      rescueDirectAddrsPath(dir),
      JSON.stringify({
        v: 1,
        rescueId,
        writtenAtMs,
        addrs: ["198.51.100.10:4433", "169.254.169.254:4433", "[2001:0db8::10]:4433"],
      }),
    );

    const ownDirect = await readOwnRescueDirectAddrs(dir, rescueId);
    assert.deepEqual(ownDirect, {
      addrs: ["198.51.100.10:4433", "[2001:db8::10]:4433"],
      writtenAtMs,
    });

    const bound1 = await readOwnRescueBinding(dir, key, writtenAtMs + 10_000);
    const bound2 = await readOwnRescueBinding(dir, key, writtenAtMs + 50_000);
    assert.ok(bound1 !== null && bound2 !== null);
    assert.equal(verifyRescueBinding(key.id, bound1.rescueId, bound1.rescueBindSig), true);
    assert.deepEqual(bound1.rescueDirectAddrs, ["198.51.100.10:4433", "[2001:db8::10]:4433"]);
    assert.equal(bound1.rescueDirectExpiryMs, writtenAtMs + 86_400_000);
    assert.equal(bound1.rescueBindV2Sig, bound2.rescueBindV2Sig, "unchanged snapshot must produce stable signature");
    assert.deepEqual(
      verifyRescueBindingV2(key.id, rescueId, bound1.rescueDirectAddrs!, bound1.rescueDirectExpiryMs!, bound1.rescueBindV2Sig!, writtenAtMs + 10_000),
      ["198.51.100.10:4433", "[2001:db8::10]:4433"],
    );
    // Stale direct_addrs.json (> 24h after writtenAtMs) is NOT infinitely renewed; falls back to v1.
    const staleBound = await readOwnRescueBinding(dir, key, writtenAtMs + 86_400_001);
    assert.ok(staleBound !== null);
    assert.equal(staleBound.rescueDirectAddrs, undefined);
    assert.equal(staleBound.rescueBindV2Sig, undefined);

    // Tampered addr or expired timestamp fails v2 verification.
    assert.equal(
      verifyRescueBindingV2(key.id, rescueId, ["198.51.100.99:4433"], bound1.rescueDirectExpiryMs!, bound1.rescueBindV2Sig!, writtenAtMs + 10_000),
      null,
    );
    assert.equal(
      verifyRescueBindingV2(key.id, rescueId, bound1.rescueDirectAddrs!, bound1.rescueDirectExpiryMs!, bound1.rescueBindV2Sig!, bound1.rescueDirectExpiryMs! + 1),
      null,
    );

    // Persists & reloads v2 directAddrs in RescuePeerCache, dropping expired ones on load(nowMs).
    const cache = new RescuePeerCache(dir);
    assert.equal(await cache.recordFromDescribe(key.id, "peer-v2", bound1, ["https://r.example"], [], writtenAtMs + 10_000), true);
    const reloadedFresh = new RescuePeerCache(dir);
    await reloadedFresh.load(writtenAtMs + 20_000);
    assert.deepEqual(reloadedFresh.get(key.id)?.directAddrs, ["198.51.100.10:4433", "[2001:db8::10]:4433"]);
    const reloadedExpired = new RescuePeerCache(dir);
    await reloadedExpired.load(bound1.rescueDirectExpiryMs! + 1);
    assert.equal(reloadedExpired.get(key.id)?.directAddrs, undefined, "expired v2 directAddrs must be dropped on load()");

    // Sign with no valid addrs stays pure v1.
    const v1Only = signRescueBindingV2(key, rescueId, ["169.254.169.254:4433"], 99_999)!;
    assert.equal(v1Only.rescueDirectAddrs, undefined);
    assert.equal(v1Only.rescueBindV2Sig, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
