// Real Node <-> Pion cryptographic interoperability test for Rig personal lock chains
// (`shared/lock.ts::personFold`) and `SignedRigGrant` (`client/core-ts/src/rig-form.ts`).
// Runs both Node and the compiled Pion `host_devices` verifier against the EXACT same production chain.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signedBytes as rigSignedBytes, wellFormed } from "../../../../client/core-ts/src/rig-form.ts";
import { entryHash, personFold, signedBytes as entryBytes } from "../../../../shared/lock.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../../..");
const pionc = process.env.PIONC || "pionc";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest();

function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return {
    hex,
    id: `ed25519:${hex}`,
    sign: (bytes) => nodeSign(null, bytes, privateKey).toString("hex"),
  };
}

function signEntry(unsigned, signer) {
  const h = entryHash(unsigned);
  return { ...unsigned, sig: { key: signer.id, alg: "Ed25519", sig: signer.sign(entryBytes(h)) } };
}

function signGrant(body, signer) {
  const signed = { body, sig: { key: signer.id, sig: signer.sign(rigSignedBytes("grant", body, sha256)) } };
  assert.equal(wellFormed("grant", signed), true, "Node rig-form wellFormed must accept grant");
  return signed;
}

const sub = "user-lin";
const ws = "ws-interop";
const rig = "a".repeat(64);
const rig2 = "c".repeat(64);
const station = "b".repeat(64);
const device = "0123456789abcdef";
const nowSecs = Math.floor(Date.now() / 1000);

const devA = ed();
const devB = ed();
const devC = ed();

// Production personal lock format (`person:<sub>`, `body.device`, `device`, `device.remove`):
const e0 = signEntry(
  {
    v: 1,
    ws: `person:${sub}`,
    seq: 0,
    prev: null,
    at: nowSecs - 300,
    kind: "genesis",
    body: { sub, device: { key: devA.id, id: ed().hex, label: "Lin Phone A" } },
  },
  devA,
);
const h0 = entryHash(e0);

const e1 = signEntry(
  {
    v: 1,
    ws: `person:${sub}`,
    seq: 1,
    prev: h0,
    at: nowSecs - 200,
    kind: "device",
    body: { key: devB.id, id: ed().hex, label: "Lin Tablet B" },
  },
  devA,
);
const h1 = entryHash(e1);

const e2 = signEntry(
  {
    v: 1,
    ws: `person:${sub}`,
    seq: 2,
    prev: h1,
    at: nowSecs - 100,
    kind: "device.remove",
    body: { key: devB.id },
  },
  devA,
);

const e1Fork = signEntry(
  {
    v: 1,
    ws: `person:${sub}`,
    seq: 1,
    prev: h0,
    at: nowSecs - 150,
    kind: "device",
    body: { key: devC.id, id: ed().hex, label: "Fork Device C" },
  },
  devA,
);

const chain2 = [e0, e1];
const chain3 = [e0, e1, e2];
const forkChain = [e0, e1Fork];

// 1. Verify on Node using real `shared/lock.ts::personFold`:
const folded2 = personFold(chain2, sub);
assert.ok(folded2.devices.some((d) => d.key === devA.id), "Node personFold chain2 must have A");
assert.ok(folded2.devices.some((d) => d.key === devB.id), "Node personFold chain2 must have B");

const folded3 = personFold(chain3, sub);
assert.ok(folded3.devices.some((d) => d.key === devA.id), "Node personFold chain3 must keep A");
assert.ok(!folded3.devices.some((d) => d.key === devB.id), "Node personFold chain3 must remove B");

const grantA = signGrant(
  {
    v: 1,
    sub,
    ws,
    rig,
    station,
    session: "sess-cold",
    chat: "CHAT/1",
    request: "req-interop-a",
    title: "Cold reload check",
    by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 },
    at: nowSecs - 10,
    exp: nowSecs + 3600,
    device,
  },
  devA,
);

const grantB = signGrant(
  {
    v: 1,
    sub,
    ws,
    rig,
    station,
    session: "sess-b",
    chat: "CHAT/2",
    request: "req-interop-b",
    title: "Device B grant",
    by: "lin@example.com",
    timeout: { kind: "fixed", seconds: 3600 },
    at: nowSecs - 10,
    exp: nowSecs + 3600,
    device,
  },
  devB,
);

// Matching request ID for post-restart retry test (proves rejection happens at lock-chain key check, NOT request ID mismatch!).
const grantBRetry = signGrant(
  {
    v: 1,
    sub,
    ws,
    rig,
    station,
    session: "sess-b",
    chat: "CHAT/2",
    request: "req-interop-b-retry",
    title: "Device B retry",
    by: "lin@example.com",
    timeout: { kind: "fixed", seconds: 3600 },
    at: nowSecs - 10,
    exp: nowSecs + 3600,
    device,
  },
  devB,
);

// Matching request ID for second rig (`rig2`) owned by same person: stale chain2 must NOT roll back rig1's chain3!
const grantBRig2 = signGrant(
  {
    v: 1,
    sub,
    ws,
    rig: rig2,
    station,
    session: "sess-b2",
    chat: "CHAT/3",
    request: "req-interop-b-rig2",
    title: "Device B on Rig 2",
    by: "lin@example.com",
    timeout: { kind: "fixed", seconds: 3600 },
    at: nowSecs - 10,
    exp: nowSecs + 3600,
    device,
  },
  devB,
);

// 2. Build and run the Pion verifier against the EXACT same Node-produced JSON:
const dir = mkdtempSync(join(tmpdir(), "host-devices-interop-"));
try {
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ ws, rig, rig2, station, sub, genesis: h0, device }));
  writeFileSync(join(dir, "chain2.json"), JSON.stringify(chain2));
  writeFileSync(join(dir, "chain3.json"), JSON.stringify(chain3));
  writeFileSync(join(dir, "fork_chain.json"), JSON.stringify(forkChain));
  writeFileSync(join(dir, "grant_a.json"), JSON.stringify(grantA));
  writeFileSync(join(dir, "grant_b.json"), JSON.stringify(grantB));
  writeFileSync(join(dir, "grant_b_retry.json"), JSON.stringify(grantBRetry));
  writeFileSync(join(dir, "grant_b_rig2.json"), JSON.stringify(grantBRig2));
  mkdirSync(join(dir, "legacy_node", "rig"), { recursive: true });
  writeFileSync(join(dir, "legacy_node", "rig", "grants.json"), JSON.stringify({ chains: { [h0]: chain3 } }));
  mkdirSync(join(dir, "legacy_top_chain", "rig"), { recursive: true });
  writeFileSync(join(dir, "legacy_top_chain", "rig", "grants.json"), JSON.stringify({ chain: chain3 }));
  mkdirSync(join(dir, "legacy_corrupt", "rig"), { recursive: true });
  writeFileSync(join(dir, "legacy_corrupt", "rig", "grants.json"), "{not-valid-json");
  mkdirSync(join(dir, "legacy_unreadable", "rig"), { recursive: true });
  const unreadPath = join(dir, "legacy_unreadable", "rig", "grants.json");
  writeFileSync(unreadPath, JSON.stringify({ chain: chain3 }));
  chmodSync(unreadPath, 0o000);

  const binPath = join(dir, "rig_interop_check");
  execFileSync(pionc, ["build", join(repoRoot, "pion/station-host/host_devices/tests/rig_interop_check"), "-o", binPath], {
    stdio: "inherit",
  });
  const out = execFileSync(binPath, [], { encoding: "utf8", env: { ...process.env, INTEROP_DIR: dir } });
  process.stdout.write(out);
  assert.ok(out.includes("PASS: Node<->Pion real lock chain & SignedRigGrant interop"));
} finally {
  try {
    chmodSync(join(dir, "legacy_unreadable", "rig", "grants.json"), 0o600);
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}
