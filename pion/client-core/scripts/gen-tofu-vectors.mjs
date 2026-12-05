// A pre-registration of a device as the TypeScript core and the stations sign it (`shared/tofu-form.ts`,
// `client/core-ts/src/tofu.ts`), made with node's own Ed25519 and X25519 over the same canonical texts, with its device
// code, its record digest and its genesis base bytes: the records `packages/vault/src/tofu_test.pion` and
// `packages/sync/src/vault_tofu_test.pion` check.
// node pion/client-core/scripts/gen-tofu-vectors.mjs <at> <ws> <label> <base,key,sign,box seed bytes in hex>
import crypto from "node:crypto";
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
const [baseSeed, keySeed, signSeed, boxSeed] = (process.argv[5] ?? "11,22,33,44").split(",").map((x) => x.repeat(32));
const ws = process.argv[3] ?? "ws1", sub = "u-alice", label = process.argv[4] ?? "Bob’s phone", at = Number(process.argv[2] ?? 1796000000);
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
console.log(JSON.stringify({ rec: JSON.stringify(rec), code, digest, gbb }));
