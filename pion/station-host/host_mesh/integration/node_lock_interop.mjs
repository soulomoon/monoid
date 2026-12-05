// Real Node (`shared/lock.ts`) <-> Pion (`host_mesh::mesh_lock_crypto`) signing interop test.
// Signs a real Ed25519 genesis + station lock chain and endpoint proof using Node's
// `shared/lock.ts` (`entryHash`, `signedBytes`, `endpointBytes`), plus a 1-bit tampered entry,
// and verifies them directly with `pion/station-host/host_mesh/integration --verify-node-lock`.
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { entryHash, signedBytes, endpointBytes } from "../../../../shared/lock.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const pionc = process.env.PIONC || execFileSync("sh", [resolve(repoRoot, "pion/station/scripts/ensure-pionc.sh"), "--print-path"], { encoding: "utf8" }).trim();

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const jwk = publicKey.export({ format: "jwk" });
const pkHex = Buffer.from(jwk.x, "base64url").toString("hex");
const keyId = `ed25519:${pkHex}`;

const ws = "ws-node-interop";
const stSelf = "0".repeat(64);
const stPeer = "1".repeat(64);
const stAdded = "2".repeat(64);
const endpoint = "3".repeat(64);

function signEntry(unsigned) {
  const hash = entryHash(unsigned);
  const sigHex = sign(null, signedBytes(hash), privateKey).toString("hex");
  return { hash, raw: JSON.stringify({ ...unsigned, sig: { alg: "Ed25519", key: keyId, sig: sigHex } }) };
}

const genesis = signEntry({
  v: 1,
  ws,
  seq: 0,
  prev: null,
  at: 1700000000,
  kind: "genesis",
  body: {
    owner: "u-node",
    rp_id: "still.fail",
    origins: ["https://still.fail"],
    members: [{ sub: "u-node", email: "alice@example.com", role: "owner" }],
    devices: [{ id: pkHex, sub: "u-node", kind: "app", label: "NodeDevice", sign_key: keyId }],
    stations: [
      { key: stSelf, name: "Self" },
      { key: stPeer, name: "Peer" },
    ],
  },
});

const stationAdd = signEntry({
  v: 1,
  ws,
  seq: 1,
  prev: genesis.hash,
  at: 1700000001,
  kind: "station",
  body: { key: stAdded, name: "AddedByNode" },
});

// 1-bit tampered signature on seq=2.
const badUnsigned = {
  v: 1,
  ws,
  seq: 2,
  prev: stationAdd.hash,
  at: 1700000002,
  kind: "station",
  body: { key: "4".repeat(64), name: "Tampered" },
};
const badHash = entryHash(badUnsigned);
const badSigBuf = Buffer.from(sign(null, signedBytes(badHash), privateKey));
badSigBuf[0] ^= 0x01;
const tampered = {
  hash: badHash,
  raw: JSON.stringify({ ...badUnsigned, sig: { alg: "Ed25519", key: keyId, sig: badSigBuf.toString("hex") } }),
};

const epProofHex = sign(null, endpointBytes(ws, endpoint), privateKey).toString("hex");

const tmpFile = `/tmp/host_mesh_node_interop_${process.pid}.json`;
writeFileSync(
  tmpFile,
  JSON.stringify({
    ws,
    stSelf,
    stPeer,
    stAdded,
    baseHex: pkHex,
    endpoint,
    epProofHex,
    genesisHash: genesis.hash,
    genesisRaw: genesis.raw,
    addHash: stationAdd.hash,
    addRaw: stationAdd.raw,
    tamperedHash: tampered.hash,
    tamperedRaw: tampered.raw,
  }),
);

try {
  const out = execFileSync(pionc, ["run", resolve(repoRoot, "pion/station-host/host_mesh/integration"), "--", "--verify-node-lock", tmpFile], {
    encoding: "utf8",
  });
  process.stdout.write(out);
} finally {
  rmSync(tmpFile, { force: true });
}
