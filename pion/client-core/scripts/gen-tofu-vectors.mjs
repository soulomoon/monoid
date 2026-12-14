// A pre-registration of a device as the TypeScript core and the stations sign it (`shared/tofu-form.ts`,
// `client/core-ts/src/tofu.ts`), made with node's own Ed25519 and X25519 over the same canonical texts, with its device
// code, its record digest and its genesis base bytes: the records `packages/vault/src/tofu_test.pion` and
// `packages/sync/src/vault_tofu_test.pion` check.
// node pion/client-core/scripts/gen-tofu-vectors.mjs <at> <ws> <label> <base,key,sign,box seed bytes in hex>
// `--check`: whether each record those tests keep (`KEPT`) is still what this makes of its inputs, with its digest and code.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const canonical = (v) => {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
};
const sha = (b) => crypto.createHash("sha256").update(b).digest();
const tagged = (tag, text) => Buffer.concat([Buffer.from(tag + "\0"), sha(Buffer.from(text))]);
const edKey = (seedHex) => crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" });
const edPub = (seedHex) => crypto.createPublicKey(edKey(seedHex)).export({ format: "der", type: "spki" }).subarray(12).toString("hex");
const sign = (seedHex, msg) => crypto.sign(null, msg, edKey(seedHex)).toString("hex");
const xPub = (seedHex) => crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(12).toString("hex");
const crock = (hash) => { const a = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; let out = "", bits = 0, acc = 0; for (let i = 0; i < 10 && out.length < 16; i++) { acc = (acc << 8) | hash[i]; bits += 8; while (bits >= 5 && out.length < 16) { bits -= 5; out += a[(acc >>> bits) & 31]; } } return `${out.slice(0,4)}-${out.slice(4,8)}-${out.slice(8,12)}-${out.slice(12,16)}`; };
function made(at, ws, label, seeds) {
  const [baseSeed, keySeed, signSeed, boxSeed] = seeds.split(",").map((x) => x.repeat(32));
  const sub = "u-alice";
  const base = edPub(baseSeed), key = `ed25519:${edPub(keySeed)}`, sign_key = `ed25519:${edPub(signSeed)}`, box = `x25519:${xPub(boxSeed)}`;
  const key_sig = sign(keySeed, tagged("stillfail-tofu-key/1", canonical({ v: 1, sub, base, key })));
  const bind = canonical({ v: 1, ws, sub, base, key, sign_key, box, label, at });
  const sign_sig = sign(signSeed, tagged("stillfail-tofu-sign/1", bind));
  const base_sig = sign(baseSeed, tagged("stillfail-tofu-base/1", bind));
  const bcBody = { v: 1, ws, device: base, box, at };
  const box_cert = { ...bcBody, sig: { key: sign_key, alg: "Ed25519", sig: sign(signSeed, tagged("stillfail-vault-box/1", canonical(bcBody))) } };
  const rec = { v: 1, ws, sub, base, key, sign_key, box, label, at, key_sig, sign_sig, base_sig, box_cert };
  const code = crock(sha(Buffer.from(`stillfail-tofu-device/1\0${canonical({ ws, sub, base, key, sign_key, box })}`)));
  const digest = sha(Buffer.from(`stillfail-tofu-digest/1\0${bind}`)).toString("hex");
  const gbb = tagged("stillfail-tofu-genesis-base/1", canonical({ v: 1, sub, base, key, sign_key })).toString("hex");
  return { rec: JSON.stringify(rec), code, digest, gbb };
}

/// The records the tests keep: the file, the record's name there, what it was made of, and its digest's and code's names
/// there (where it keeps them as names) or the texts its checks say (where it writes them out).
const KEPT = [
  { file: "packages/vault/src/tofu_test.pion", name: "TF_REC", of: [1796000000, "ws1", "Bob’s phone", "11,22,33,44"], says: ["digest", "code", "gbb"] },
  { file: "packages/sync/src/vault_tofu_test.pion", name: "TF_B", of: [0, "01BX5ZZKBKACTAV9WEVGEMMVRZ", "Alice Phone", "11,22,33,44"], names: { digest: "TF_B_DIGEST", code: "TF_B_CODE" } },
  { file: "packages/sync/src/vault_tofu_test.pion", name: "TF_C", of: [0, "01BX5ZZKBKACTAV9WEVGEMMVRZ", "Alice iPad", "55,66,77,88"], names: { digest: "TF_C_DIGEST" } },
  { file: "packages/sync/src/vault_tofu_test.pion", name: "TF_B2", of: [0, "01BX5ZZKBKACTAV9WEVGEMMVRZ", "Alice Phone 2", "11,22,33,44"] },
];

if (process.argv.includes("--check")) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const stale = [];
  for (const k of KEPT) {
    const src = fs.readFileSync(path.join(root, k.file), "utf8");
    const kept = (name) => {
      const m = src.match(new RegExp(`^let ${name} : String = (".*")$`, "m"));
      return m ? JSON.parse(m[1]) : undefined;
    };
    const v = made(...k.of);
    if (kept(k.name) !== v.rec) stale.push(`${k.file} ${k.name}`);
    for (const [what, name] of Object.entries(k.names ?? {})) if (kept(name) !== v[what]) stale.push(`${k.file} ${name}`);
    for (const what of k.says ?? []) if (!src.includes(`"${v[what]}"`)) stale.push(`${k.file} ${k.name}'s ${what} ${v[what]}`);
  }
  if (stale.length > 0) {
    console.error(`gen-tofu-vectors: not what node makes of their inputs: ${stale.join(", ")}`);
    process.exit(1);
  }
  console.log(`gen-tofu-vectors: ${KEPT.length} records current`);
} else {
  const a = process.argv;
  console.log(JSON.stringify(made(Number(a[2] ?? 1796000000), a[3] ?? "ws1", a[4] ?? "Bob’s phone", a[5] ?? "11,22,33,44")));
}
