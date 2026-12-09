// Cross-engine 1,600-vector differential verification test (parity for `station/test/verify-native.test.ts`):
// Generates 200 iterations x 8 vectors (Ed25519 + P-256 IEEE P1363 + P-256 ASN.1 DER, good & tampered)
// using external `node:crypto`, evaluates both Node's `shared/lock.ts::signatureOk` and Pion's production
// `station_rules_bridge::signature_ok`, and asserts 100% boolean parity across all 1,600 vectors.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { signatureOk } from "../../../shared/lock.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const pionc = process.env.PIONC || execFileSync("sh", ["pion/station/scripts/ensure-pionc.sh", "--print-path"], { cwd: repoRoot, encoding: "utf8" }).trim();

test("parity(verify-native): 1,600-vector cross-engine differential comparison against node:crypto via station_rules_bridge::signature_ok", () => {
  const ed = generateKeyPairSync("ed25519");
  const p = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const edId = `ed25519:${Buffer.from(ed.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex")}`;
  const jwk = p.publicKey.export({ format: "jwk" });
  const pId = `p256:${Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url")}`;

  const cases: [string, Buffer, Buffer, boolean][] = [];
  for (let i = 0; i < 200; i++) {
    const msg = randomBytes(1 + (i % 90));
    const other = Buffer.concat([msg, Buffer.from([i & 255])]);
    const e = sign(null, msg, ed.privateKey);
    const r = sign("sha256", msg, { key: p.privateKey, dsaEncoding: "ieee-p1363" });
    const d = sign("sha256", msg, { key: p.privateKey, dsaEncoding: "der" });
    const broken = (b: Buffer) => Buffer.from(b.map((x, j) => (j === i % b.length ? x ^ 1 : x)));
    cases.push([edId, e, msg, false], [edId, e, other, false], [edId, broken(e), msg, false]);
    cases.push([pId, r, msg, false], [pId, r, other, false], [pId, broken(r), msg, false]);
    cases.push([pId, d, msg, true], [pId, broken(d), msg, true]);
  }
  assert.equal(cases.length, 1600, "exact 1,600 differential vectors");

  const nodeAnswers = cases.map(([id, s, m, der]) => {
    try {
      return signatureOk(id, s, m, der);
    } catch {
      return false;
    }
  });
  assert.ok(nodeAnswers.filter(Boolean).length >= 600 && nodeAnswers.filter((x) => !x).length >= 1000, "both good and bad vectors of each kind");

  const dir = mkdtempSync(join(tmpdir(), "verify-native-diff-"));
  try {
    const vecFile = join(dir, "vectors.tsv");
    const lines = cases.map(([id, s, m, der]) => `${id}\t${s.toString("hex")}\t${m.toString("hex")}\t${der ? "1" : "0"}`);
    writeFileSync(vecFile, `${lines.join("\n")}\n`, "utf8");
    const stdout = execFileSync(pionc, ["run", "pion/station-main/tests/verify_native_diff", "--", vecFile], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    const pionAnswers = stdout.trim().split("\n").map((line) => {
      assert.ok(line === "1" || line === "0", `unexpected output line: ${line}`);
      return line === "1";
    });
    assert.equal(pionAnswers.length, cases.length, "Pion returned an answer for every vector");
    assert.deepEqual(pionAnswers, nodeAnswers, "Pion station_rules_bridge::signature_ok must match node:crypto across all 1,600 vectors");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
