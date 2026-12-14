// `vault_core` (`pion/client-core/packages/vault`) against the live TypeScript core: `client/core-ts/src/vault/crypto.ts`,
// `lock-check.ts` (its private `sigValid`, `validKeyId` and `point`, read from the file as it is), `verified.ts`,
// `oauth.ts` (`begin` and `complete` run whole over a stood-in core) and `views/vault.ts` `parseVaultRecoveryState`
// (read from the file as it is). Every value is made here by a seeded generator or a fixed vector, asked of both, and
// compared byte for byte; no expected value is written down but the refusals where this core is stricter on purpose.
//
//   node --test pion/client-core/test/parity-vault.test.mjs   (PIONC=<pionc> to pick the compiler)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect } from "../../../client/core-ts/node_modules/effect/dist/index.js";
import { ed25519 } from "../../../client/core-ts/node_modules/@noble/curves/ed25519.js";
import { p256 } from "../../../client/core-ts/node_modules/@noble/curves/nist.js";
import { sha256 } from "../../../client/core-ts/node_modules/@noble/hashes/sha2.js";
import * as crypto from "../../../client/core-ts/src/vault/crypto.ts";
import * as oauth from "../../../client/core-ts/src/vault/oauth.ts";
import * as verified from "../../../client/core-ts/src/vault/verified.ts";
import { encodeComponent, parseQuery } from "../../../client/core-ts/src/accounts.ts";
import { fromBase64 } from "../../../client/core-ts/src/util.ts";
import { setCurrent } from "../../../client/core-ts/src/i18n.ts";
import * as words from "../../../client/core-ts/src/vault-words.ts";
import { checkChain, crypto as personCrypto, personRules } from "../../../client/core-ts/src/personal-lock.ts";
import { entryHash, signedBytes as lockSignedBytes } from "../../../client/core-ts/src/lock.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");
const vaultSrc = path.join(repoRoot, "client/core-ts/src/vault");

const toHex = (u8) => Buffer.from(u8).toString("hex");
const fromHex = (h) => new Uint8Array(Buffer.from(h, "hex"));
const utf8 = (s) => new TextEncoder().encode(s);
const b64u = (u8) => Buffer.from(u8).toString("base64url");

function makeRng(seed) {
  let a = seed >>> 0;
  return {
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(lo, hi) {
      return lo + Math.floor(this.next() * (hi - lo + 1));
    },
    pick(arr) {
      return arr[this.int(0, arr.length - 1)];
    },
    bytes(n) {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = this.int(0, 255);
      return out;
    },
  };
}

class Rpc {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.queue = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d));
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        this.queue.shift()?.(JSON.parse(line));
      }
    });
  }
  raw(op, args) {
    return new Promise((resolve) => {
      this.queue.push(resolve);
      this.proc.stdin.write(JSON.stringify({ op, args }) + "\n");
    });
  }
  async ok(op, args) {
    const r = await this.raw(op, args);
    if ("err" in r) throw new Error(`${op}: ${r.err}\n${this.stderr}`);
    return r.ok;
  }
  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let rpc;
let bin;
let lockCheck;
let lockCheckCopy;
let parseRecoveryState;
const counts = { crypto: 0, lockCheck: 0, personLock: 0, asks: 0, verified: 0, oauth: 0, disk: 0 };

before(async () => {
  // (one build shared by the suites a run takes together, `PION_PARITY_BIN`, else its own)
  if (process.env.PION_PARITY_BIN) bin = process.env.PION_PARITY_BIN;
  else {
    bin = path.join(os.tmpdir(), `pion-vault-parity-${process.pid}`);
    execFileSync(pioncBin, ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "pipe" });
  }
  rpc = new Rpc(bin);
  // lock-check.ts as it is, its private checks exported (a copy beside it, so its imports resolve as they do)
  const src = fs.readFileSync(path.join(vaultSrc, "lock-check.ts"), "utf8");
  const opened = src
    .replace(/\nfunction point\(/, "\nexport function point(")
    .replace(/\nfunction sigValid\(/, "\nexport function sigValid(")
    .replace(/\nfunction validKeyId\(/, "\nexport function validKeyId(");
  assert.equal((opened.match(/\nexport function (point|sigValid|validKeyId)\(/g) ?? []).length, 3, "lock-check.ts's checks found");
  lockCheckCopy = path.join(vaultSrc, `.parity-lock-check-${process.pid}.ts`);
  fs.writeFileSync(lockCheckCopy, opened);
  lockCheck = await import(pathToFileURL(lockCheckCopy).href);
  // views/vault.ts `parseVaultRecoveryState` as it is
  const vaultTs = fs.readFileSync(path.join(repoRoot, "client/core-ts/src/views/vault.ts"), "utf8");
  const at = vaultTs.indexOf("const parseVaultRecoveryState =");
  assert.ok(at > 0, "parseVaultRecoveryState found");
  const end = vaultTs.indexOf("\n};\n", at) + 3;
  const js = module.stripTypeScriptTypes(`type J = any; type VaultRecoveryState = any;\n${vaultTs.slice(at, end)}\n`);
  parseRecoveryState = new Function(`${js}\nreturn parseVaultRecoveryState;`)();
});

after(() => {
  rpc?.close();
  if (lockCheckCopy) fs.rmSync(lockCheckCopy, { force: true });
  if (bin && bin !== process.env.PION_PARITY_BIN) fs.rmSync(bin, { force: true });
  console.log("vault parity checks (0 diffs):", counts);
});

const tsTry = (f) => {
  try {
    return { ok: f() };
  } catch (e) {
    return { err: e };
  }
};

test("crypto.ts: contexts, box keys, seals and items, both ways, byte for byte", async () => {
  const rng = makeRng(9914);
  for (let i = 0; i < 40; i++) {
    const ws = rng.pick(["ws1", "01HZZZZZZZZZZZZZZZZZZZZZZZ", "中文", "a\u0000b"]);
    const vault = `v_${rng.int(0, 99)}`;
    const epoch = rng.int(0, 2 ** 40);
    const version = rng.int(0, 1000);
    const ctxs = await rpc.ok("vc.contexts", { ws, vault, epoch: String(epoch), version: String(version), item: `i${i}`, request: `r${i}` });
    assert.deepEqual(ctxs, [
      toHex(utf8(crypto.keyContext(ws, vault, epoch))),
      toHex(utf8(crypto.itemContext(ws, vault, `i${i}`, version, epoch))),
      toHex(utf8(crypto.grantContext(ws, `r${i}`))),
      toHex(utf8(crypto.saveContext(ws, `r${i}`))),
    ]);
    const priv = rng.bytes(32);
    const eph = rng.bytes(32);
    const plain = rng.bytes(rng.int(0, 300));
    const context = crypto.keyContext(ws, vault, epoch);
    const pub = crypto.boxPublic(priv);
    assert.equal(await rpc.ok("vc.boxPublic", { privHex: toHex(priv) }), pub);
    const tsSealed = crypto.sealWith(pub, plain, context, eph);
    assert.equal(await rpc.ok("vc.sealWith", { pub, plainHex: toHex(plain), context, ephHex: toHex(eph) }), tsSealed);
    assert.equal(await rpc.ok("vc.trySealWith", { pub, plainHex: toHex(plain), context, ephHex: toHex(eph) }), crypto.trySealWith(pub, plain, context, eph));
    assert.equal(await rpc.ok("vc.openSeal", { privHex: toHex(priv), sealed: tsSealed, context }), toHex(plain));
    // a byte changed anywhere: neither opens it
    const raw = Buffer.from(tsSealed, "base64url");
    raw[rng.int(0, raw.length - 1)] ^= 1 << rng.int(0, 7);
    const bad = raw.toString("base64url");
    assert.ok("err" in tsTry(() => crypto.openSeal(priv, bad, context)));
    assert.ok("err" in (await rpc.raw("vc.openSeal", { privHex: toHex(priv), sealed: bad, context })));
    const key = rng.bytes(32);
    const nonce = rng.bytes(12);
    const tsCt = crypto.encryptWith(key, plain, context, nonce);
    assert.equal(await rpc.ok("vc.encryptWith", { keyHex: toHex(key), plainHex: toHex(plain), context, nonceHex: toHex(nonce) }), tsCt);
    assert.equal(await rpc.ok("vc.decrypt", { keyHex: toHex(key), ct: tsCt, context }), toHex(plain));
    const ctRaw = Buffer.from(tsCt, "base64url");
    ctRaw[rng.int(0, ctRaw.length - 1)] ^= 1;
    assert.ok("err" in tsTry(() => crypto.decrypt(key, ctRaw.toString("base64url"), context)));
    assert.ok("err" in (await rpc.raw("vc.decrypt", { keyHex: toHex(key), ct: ctRaw.toString("base64url"), context })));
    counts.crypto += 9;
  }
  // box keys: random, low order, not canonical, not hex
  const P = (1n << 255n) - 19n;
  const le = (n) => {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = Number((n >> BigInt(8 * i)) & 255n);
    return out;
  };
  const special = [0n, 1n, P - 1n, P, P + 1n, (1n << 255n) - 1n, 325606250916557431795983626356110631294008115727848805560023387167927233504n];
  const keys = special.map((n) => `x25519:${toHex(le(n))}`);
  for (let i = 0; i < 40; i++) keys.push(`x25519:${toHex(rng.bytes(32))}`);
  keys.push("x25519:AB", `x25519:${"A".repeat(64)}`, "ed25519:" + "0".repeat(64), "");
  for (const k of keys) {
    assert.equal(await rpc.ok("vc.usableBoxKey", { pub: k }), crypto.usableBoxKey(k), `usableBoxKey ${k}`);
    counts.crypto++;
  }
  // base64url as the formats read it
  const alphabet = "AZaz09-_+/=. ";
  for (let i = 0; i < 300; i++) {
    const text = Array.from({ length: rng.int(0, 12) }, () => alphabet[rng.int(0, alphabet.length - 1)]).join("");
    const ts = crypto.fromB64url(text);
    assert.equal(await rpc.ok("vc.fromB64url", { text }), ts === null ? null : toHex(ts), `fromB64url ${JSON.stringify(text)}`);
    counts.crypto++;
  }
});

test("crypto.ts: the recovery words and everything #9914 makes of them", async () => {
  const rng = makeRng(24);
  for (let i = 0; i < 40; i++) {
    const entropy = i === 0 ? new Uint8Array(32) : i === 1 ? new Uint8Array(32).fill(255) : rng.bytes(32);
    const pair = crypto.recoveryPair(entropy);
    assert.deepEqual(await rpc.ok("vc.recoveryPair", { entropyHex: toHex(entropy) }), { pub: pair.pub, privHex: toHex(pair.priv) });
    const sp = crypto.recoverySignPair(entropy);
    assert.deepEqual(await rpc.ok("vc.recoverySignPair", { entropyHex: toHex(entropy) }), { pub: sp.pub, seedHex: toHex(sp.seed) });
    const sub = rng.pick(["lin@example.com", "alice@example.com", "中文@example.com"]);
    const ws = `ws${i}`;
    const tag = crypto.recoveryWsTag(sub, ws);
    assert.equal(await rpc.ok("vc.recoveryWsTag", { sub, ws }), tag);
    const genesis = toHex(rng.bytes(32));
    assert.equal(await rpc.ok("vc.signPersonRecoveryPub", { seedHex: toHex(sp.seed), sub, wsTag: tag, genesis }), crypto.signPersonRecoveryPub(sp.seed, sub, tag, genesis));
    const next = toHex(rng.bytes(32));
    assert.equal(
      await rpc.ok("vc.signPersonSucceed", { seedHex: toHex(sp.seed), sub, wsTag: tag, prevRoot: genesis, newRoot: next }),
      crypto.signPersonSucceed(sp.seed, sub, tag, genesis, next),
    );
    const oldKey = rng.bytes(32);
    const epoch = rng.int(1, 2 ** 31);
    assert.equal(
      await rpc.ok("vc.recoveryNextKey", { entropyHex: toHex(entropy), oldHex: toHex(oldKey), ws, vault: `v_${i}`, epoch: String(epoch) }),
      toHex(crypto.recoveryNextKey(entropy, oldKey, ws, `v_${i}`, epoch)),
    );
    const words = crypto.toWords(entropy);
    assert.equal(await rpc.ok("vc.toWords", { entropyHex: toHex(entropy) }), words);
    assert.equal(await rpc.ok("vc.fromWords", { words }), toHex(crypto.fromWords(words)));
    counts.crypto += 8;
    // the words as a person types them, or gets them wrong
    const list = words.split(" ");
    const variants = [
      `  ${words.toUpperCase()}\n`,
      list.join("　"),
      list.join(" \t  "),
      list.slice(0, 23).join(" "),
      [...list, "abandon"].join(" "),
      [list[1], list[0], ...list.slice(2)].join(" "),
      ["zzzz", ...list.slice(1)].join(" "),
      [list[0].slice(0, 3), ...list.slice(1)].join(" "),
      list.map((w, k) => (k === 23 ? rng.pick(["abandon", "zoo", "ability"]) : w)).join(" "),
      "",
      "Ábandon ".repeat(24),
      // (as a person wrote them down: counted, a line each of either kind, commas of either width)
      list.map((w, k) => `${k + 1}. ${w}`).join("\r\n"),
      list.map((w, k) => `${k + 1})${w}`).join("，"),
      list.map((w, k) => `${String(k + 1).padStart(2, "0")}：${w}`).join("、 "),
      list.map((w, k) => `${k + 1}）${w}`).join("；"),
      list.map((w, k) => `${k + 1}．${w}`).join(" "),
      // (read once: a count joined to a count leaves no word)
      list.map((w, k) => `1.${k + 1}.${w}`).join(" "),
      list.join(", "),
      list.join(";\t"),
      "1. 2. 3.",
      list.map((w, k) => `${k + 100}.${w}`).join(" "),
    ];
    for (const v of variants) {
      const ts = tsTry(() => crypto.fromWords(v));
      const pi = await rpc.raw("vc.fromWords", { words: v });
      if ("err" in ts) {
        assert.ok("err" in pi, `fromWords should refuse ${JSON.stringify(v)}`);
        assert.equal(pi.err, `${ts.err.code}: ${ts.err.message}`, "the same refusal");
      } else {
        assert.equal(pi.ok, toHex(ts.ok), `fromWords ${JSON.stringify(v)}`);
      }
      counts.crypto++;
    }
  }
  assert.ok("err" in (await rpc.raw("vc.toWords", { entropyHex: "00".repeat(31) })));
  assert.ok("err" in tsTry(() => crypto.toWords(new Uint8Array(31))));
});

test("crypto.ts: records signed, their shapes, and signatures over them (Ed25519 and ES256)", async () => {
  const rng = makeRng(77);
  const tags = Object.values(crypto.TAG);
  for (let i = 0; i < 40; i++) {
    const seed = rng.bytes(32);
    const signer = { id: `ed25519:${toHex(ed25519.getPublicKey(seed))}`, signBytes: (b) => toHex(ed25519.sign(b, seed)) };
    const tag = rng.pick(tags);
    const record = { v: 1, ws: `ws${i}`, id: `v_${i}`, seq: rng.int(0, 1000), name: rng.pick(["a", "中文", "😀", 'q"w']), at: rng.int(0, 2 ** 40) };
    const tsSigned = crypto.sign(record, tag, signer);
    const piSigned = await rpc.ok("vc.signRecord", { seedHex: toHex(seed), tag, record });
    assert.deepEqual(piSigned, tsSigned);
    assert.equal(await rpc.ok("vc.signedBytes", { record: tsSigned, tag }), toHex(crypto.signedBytes(tsSigned, tag)));
    for (const t of [tag, rng.pick(tags)]) {
      for (const r of [tsSigned, { ...tsSigned, seq: tsSigned.seq + 1 }, { ...tsSigned, sig: { ...tsSigned.sig, key: `ed25519:${"0".repeat(64)}` } }]) {
        assert.equal(await rpc.ok("vc.signedOk", { record: r, tag: t }), crypto.signedOk(r, t));
        counts.crypto++;
      }
    }
    // ES256 by a P-256 key: the record's signature and the rules' check of it
    const p = p256.utils.randomSecretKey(rng.bytes(48));
    const point = p256.getPublicKey(p, false);
    const bytes = crypto.signedBytes(record, tag);
    const compact = p256.sign(bytes, p, { prehash: true, lowS: rng.next() < 0.5 });
    const es = { key: `p256:${b64u(point)}`, alg: "ES256", sig: b64u(compact) };
    const text = (await import("../../../client/core-ts/src/lock.ts")).canonical(record);
    for (const s of [es, { ...es, alg: "Ed25519" }, { ...es, sig: b64u(rng.bytes(64)) }, { ...es, key: `p256:${b64u(point.slice(0, 64))}` }, tsSigned.sig]) {
      assert.equal(await rpc.ok("vc.sigOver", { sig: s, bytesHex: toHex(bytes) }), crypto.rulesCrypto.recordSigValid(s, tag, text), `sigOver ${JSON.stringify(s)}`);
      assert.equal(await rpc.ok("vc.recordSigValid", { sig: s, tag, text }), crypto.rulesCrypto.recordSigValid(s, tag, text));
      counts.crypto += 2;
    }
  }
  // shapes of a signature as an ask says it
  const shapes = [
    { key: `ed25519:${"a".repeat(64)}`, alg: "Ed25519", sig: "b".repeat(128) },
    { key: `ed25519:${"a".repeat(64)}`, alg: "Ed25519", sig: "B".repeat(128) },
    { key: `ed25519:${"a".repeat(64)}`, alg: "Ed25519", sig: "b".repeat(126) },
    { key: `ed25519:${"a".repeat(64)}`, alg: "Ed25519", sig: "b".repeat(128), x: 1 },
    { key: `ed25519:${"a".repeat(64)}`, alg: "ES256", sig: "b".repeat(128) },
    { key: "p256:AAAA", alg: "ES256", sig: "AAAA" },
    { key: "p256:A", alg: "ES256", sig: "AAAA" },
    { key: "p256:", alg: "ES256", sig: "AAAA" },
    { key: "p256:AAAA", alg: "ES256", sig: "AAA=" },
    { key: `p256:${"A".repeat(200)}`, alg: "ES256", sig: "AAAA" },
    { key: "p256:AAAA", alg: "ES256", sig: "A".repeat(257) },
    { key: 1, alg: "ES256", sig: "AAAA" },
    { alg: "ES256", sig: "AAAA", key: "p256:AAAA" },
    [],
    null,
  ];
  // (sigShapeOk is private to crypto.ts: it decides askOk's `a key ask's sig is invalid`, checked there below)
  for (const s of shapes) {
    const raw = { v: 1, ws: "ws1", vault: "v_01HZZZZZZZZZZZZZZZZZZZZZZZ", device: "a".repeat(64), box: `x25519:${"c".repeat(64)}`, at: 1, sig: s };
    const lock = { ws: "ws1", members: new Map(), devices: new Map(), signKeys: new Map() };
    assert.equal(await rpc.ok("vc.askOk", { lock: { ws: "ws1", members: {}, devices: [], signKeys: {}, extraDevices: [] }, raw, ever: "0" }), crypto.askOk(lock, raw));
    counts.crypto++;
  }
});

/// A WebAuthn assertion over `hash` by the P-256 key `priv`, as a passkey gives it, with what a test changes.
function assertion(priv, hash, { origin = "https://app.still.fail", rpId = "still.fail", type = "webauthn.get", flags = 1, challenge, extra = {} } = {}) {
  const client = utf8(JSON.stringify({ type, challenge: challenge ?? b64u(fromHex(hash)), origin, ...extra }));
  const auth = new Uint8Array(37);
  auth.set(sha256(utf8(rpId)));
  auth[32] = flags;
  const signed = new Uint8Array(auth.length + 32);
  signed.set(auth);
  signed.set(sha256(client), auth.length);
  const der = p256.sign(signed, priv, { prehash: true, format: "der" });
  return {
    key: `p256:${b64u(p256.getPublicKey(priv, false))}`,
    alg: "webauthn",
    sig: b64u(der),
    client_data: b64u(client),
    authenticator_data: b64u(auth),
  };
}

test("lock-check.ts: a lock entry's signature (Ed25519, ES256, a passkey's WebAuthn) and the keys it takes", async () => {
  const rng = makeRng(143);
  const origins = ["https://app.still.fail", "https://app.youdid.wtf"];
  for (let i = 0; i < 30; i++) {
    const hash = toHex(rng.bytes(32));
    const other = toHex(rng.bytes(32));
    const seed = rng.bytes(32);
    const bytes = new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...fromHex(hash)]);
    const ed = { key: `ed25519:${toHex(ed25519.getPublicKey(seed))}`, alg: "Ed25519", sig: toHex(ed25519.sign(bytes, seed)) };
    const priv = p256.utils.randomSecretKey(rng.bytes(48));
    const es = { key: `p256:${b64u(p256.getPublicKey(priv, false))}`, alg: "ES256", sig: b64u(p256.sign(bytes, priv, { prehash: true })) };
    const wa = assertion(priv, hash);
    const cases = [
      [ed, hash, false], [ed, hash, true], [ed, other, false], [{ ...ed, sig: ed.sig.toUpperCase() }, hash, false], [{ ...ed, sig: `${ed.sig}z` }, hash, false],
      [{ ...ed, sig: `${ed.sig.slice(0, 126)}+${ed.sig[127]}` }, hash, false], [{ ...ed, sig: ` ${ed.sig.slice(1)}` }, hash, false], [ed, "x", false],
      [es, hash, false], [es, hash, true], [es, other, false], [{ ...es, key: `p256:${b64u(p256.getPublicKey(priv, true))}` }, hash, false],
      [wa, hash, true], [wa, hash, false], [wa, other, true],
      [assertion(priv, hash, { origin: "https://evil.example" }), hash, true],
      [assertion(priv, hash, { rpId: "evil.example" }), hash, true],
      [assertion(priv, hash, { flags: 4 }), hash, true],
      [assertion(priv, hash, { type: "webauthn.create" }), hash, true],
      [assertion(priv, hash, { challenge: b64u(fromHex(hash)) + "A" }), hash, true],
      [assertion(priv, hash, { extra: { crossOrigin: false } }), hash, true],
      [{ ...wa, authenticator_data: b64u(fromHex("00".repeat(36))) }, hash, true],
      [{ ...wa, client_data: "e30" }, hash, true],
      [{ ...wa, sig: es.sig }, hash, true],
      [{ ...wa, key: ed.key }, hash, true],
      [{ alg: "Ed25519" }, hash, false],
      [{ ...ed, alg: "RS256" }, hash, false],
    ];
    for (const [sig, h, passkey] of cases) {
      assert.equal(
        await rpc.ok("vc.entrySigValid", { sig, hash: h, origins, rpId: "still.fail", passkey }),
        lockCheck.sigValid(sig, h, origins, "still.fail", passkey),
        `sigValid #${i} ${JSON.stringify(sig).slice(0, 80)} passkey=${passkey}`,
      );
      counts.lockCheck++;
    }
    const ids = [
      ed.key, es.key, `p256:${b64u(p256.getPublicKey(priv, true))}`, `ed25519:${"A".repeat(64)}`, `ed25519:${"a".repeat(63)}`,
      `p256:${b64u(new Uint8Array([4, ...rng.bytes(64)]))}`, `p256:${b64u(rng.bytes(65))}`, "p256:", "", `p256:${"A".repeat(300)}`,
    ];
    for (const id of ids) {
      assert.equal(await rpc.ok("vc.validKeyId", { id }), lockCheck.validKeyId(id), `validKeyId ${id}`);
      counts.lockCheck++;
    }
  }
});

function lockOf(rng, n) {
  const subs = ["lin@example.com", "alice@example.com", "bob@example.com"];
  const members = {};
  for (const s of subs.slice(0, 2)) members[s] = rng.pick(["owner", "admin", "member"]);
  const devices = [];
  const signKeys = {};
  const seeds = [];
  for (let i = 0; i < n; i++) {
    const seed = rng.bytes(32);
    const key = `ed25519:${toHex(ed25519.getPublicKey(seed))}`;
    const id = i === n - 1 && n > 1 ? devices[0].id : toHex(rng.bytes(32));
    const d = { id, sub: rng.pick(subs), kind: rng.next() < 0.8 ? "app" : "web", own: rng.next() < 0.7, ...(rng.next() < 0.9 ? { sign_key: key } : {}) };
    seeds.push({ seed, key, device: d });
    if (i === n - 1 && n > 1) continue;
    devices.push(d);
    signKeys[id] = rng.next() < 0.5 ? [key] : [`ed25519:${toHex(rng.bytes(32))}`, key];
  }
  const extraDevices = n > 1 ? [{ device: seeds[n - 1].device, signKeys: [seeds[n - 1].key] }] : [];
  const wire = { ws: "ws1", members, devices, signKeys, extraDevices };
  const ts = {
    ws: "ws1",
    members: new Map(Object.entries(members)),
    devices: new Map(devices.map((d) => [d.id, d])),
    signKeys: new Map(Object.entries(signKeys)),
    extraDevices,
  };
  return { wire, ts, seeds };
}

test("crypto.ts: key asks, join asks and dismissals against a lock, every refusal in its words", async () => {
  const rng = makeRng(5150);
  const vaultId = () => `v_${Array.from({ length: 26 }, () => rng.pick([..."0123456789ABCDEFGHJKMNPQRSTVWXYZ"])).join("")}`;
  const goodBox = crypto.boxPublic(new Uint8Array(32).fill(2));
  for (let i = 0; i < 60; i++) {
    const { wire, ts, seeds } = lockOf(rng, rng.int(1, 4));
    const who = rng.pick(seeds);
    const signer = { id: who.key, signBytes: (b) => toHex(ed25519.sign(b, who.seed)) };
    const vault = vaultId();
    const base = { v: 1, ws: "ws1", vault, device: who.device.id, box: goodBox, at: rng.int(0, 1000) };
    const mutate = (o) => {
      const k = rng.int(0, 9);
      if (k === 0) return { ...o, ws: "ws2" };
      if (k === 1) return { ...o, vault: vault.replace(/.$/, "I") };
      if (k === 2) return { ...o, box: `x25519:${"0".repeat(64)}` };
      if (k === 3) return { ...o, at: -1 };
      if (k === 4) return { ...o, device: "x" };
      if (k === 5) return { ...o, v: 2 };
      if (k === 6) return { ...o, extra: true };
      return o;
    };
    const tag = rng.next() < 0.85 ? crypto.TAG.ask : crypto.TAG.join;
    const ask = crypto.sign(mutate(base), tag, signer);
    for (const ever of [false, true]) {
      const e = ever ? "1" : "0";
      assert.equal(await rpc.ok("vc.askOk", { lock: wire, raw: ask, ever: e }), crypto.askOk(ts, ask, ever), `askOk #${i} ${ever}`);
      assert.deepEqual(await rpc.ok("vc.askOwners", { lock: wire, raw: ask, ever: e }), crypto.askOwners(ts, ask, ever), `askOwners #${i}`);
      counts.asks += 2;
    }
    const join = crypto.sign(
      mutate({ ...base, sub: rng.next() < 0.8 ? who.device.sub : "zed@example.com", state: rng.pick(["pending", "cancelled", "done"]) }),
      rng.next() < 0.85 ? crypto.TAG.join : crypto.TAG.ask,
      signer,
    );
    for (const ever of [false, true]) {
      assert.equal(await rpc.ok("vc.joinAskOk", { lock: wire, raw: join, ever: ever ? "1" : "0" }), crypto.joinAskOk(ts, join, ever), `joinAskOk #${i}`);
      counts.asks++;
    }
    const vrec = {
      id: vault,
      ...(rng.next() < 0.85 ? { scope: "workspace" } : {}),
      ...(rng.next() < 0.1 ? { deleted: true } : {}),
      members: Object.keys(wire.members).filter(() => rng.next() < 0.8),
    };
    const dismiss = crypto.sign(
      mutate({ v: 1, ws: "ws1", vault, sub: "bob@example.com", upTo: rng.int(0, 100), at: rng.int(0, 100) }),
      rng.next() < 0.85 ? crypto.TAG.joinDismiss : crypto.TAG.join,
      signer,
    );
    const admins = Object.entries(wire.members).filter(([, r]) => r === "owner" || r === "admin").map(([s]) => s);
    assert.equal(
      await rpc.ok("vc.joinDismissOk", { lock: wire, vault: vrec, raw: dismiss, admins }),
      crypto.joinDismissOk(ts, vrec, dismiss, (s) => admins.includes(s)),
      `joinDismissOk #${i}`,
    );
    counts.asks++;
  }
});

test("verified.ts: a signature's check kept by the same key, once", async () => {
  const rng = makeRng(4096);
  const put = [];
  verified.keepVerified({ get: () => undefined, put: (k, ok) => put.push([k, ok]) });
  try {
    for (let i = 0; i < 20; i++) {
      verified.forgetVerifiedHere();
      put.length = 0;
      const seed = rng.bytes(32);
      const pub = ed25519.getPublicKey(seed);
      const msg = rng.bytes(rng.int(0, 64));
      const sig = ed25519.sign(msg, seed);
      verified.ed25519Ok(sig, msg, pub);
      verified.ed25519StrictOk(sig, msg, pub);
      const priv = p256.utils.randomSecretKey(rng.bytes(48));
      const ppub = p256.getPublicKey(priv, false);
      const psig = p256.sign(msg, priv, { prehash: true });
      verified.p256Ok(psig, msg, ppub);
      verified.p256Ok(psig, msg, ppub, true);
      const want = await Promise.all([
        rpc.ok("vc.verifiedKey", { alg: "Ed25519", pubHex: toHex(pub), sigHex: toHex(sig), msgHex: toHex(msg) }),
        rpc.ok("vc.verifiedKey", { alg: "Ed25519-strict", pubHex: toHex(pub), sigHex: toHex(sig), msgHex: toHex(msg) }),
        rpc.ok("vc.verifiedKey", { alg: "ES256", pubHex: toHex(ppub), sigHex: toHex(psig), msgHex: toHex(msg) }),
        rpc.ok("vc.verifiedKey", { alg: "ES256-der", pubHex: toHex(ppub), sigHex: toHex(psig), msgHex: toHex(msg) }),
      ]);
      assert.deepEqual(put.map(([k]) => k), want, `kept by the same keys #${i}`);
      counts.verified += 4;
    }
  } finally {
    verified.keepVerified(null);
    verified.forgetVerifiedHere();
  }
});

test("verified.ts: the device's kept verdicts bounded alike, the oldest written let go first", async () => {
  assert.equal(await rpc.ok("vc.keptMost", {}), verified.VERIFIED_KEPT_MOST, "the same bound");
  const rng = makeRng(4097);
  for (let i = 0; i < 300; i++) {
    const most = rng.int(1, 6);
    const names = Array.from({ length: rng.int(1, 12) }, (_, j) => toHex(sha256(utf8(`${i}/${j}`))));
    const read = Array.from({ length: rng.int(0, 9) }, () => rng.pick(names));
    const written = Array.from({ length: rng.int(0, 16) }, () => rng.pick(names));
    // the device's table as `Data` keeps it: a JavaScript object, read from storage, then written by `boundedKept`
    const table = {};
    for (const k of read) table[k] = true;
    const kept = verified.boundedKept({ get: (k) => table[k], put: (k, ok) => (ok === undefined ? delete table[k] : (table[k] = ok)), keys: () => Object.keys(table) }, most);
    for (const k of written) kept.put(k, rng.int(0, 1) === 1);
    assert.deepEqual(await rpc.ok("vc.keptOrder", { most, read, written }), Object.keys(table), `kept alike #${i}`);
    counts.verified++;
  }
});

/// A core of the TypeScript core's as `oauth.ts` reads it: the device's `prefs`, the clock, random bytes and fetch.
function stoodIn(rng, now, answers) {
  const device = new Map();
  const sent = [];
  return {
    device,
    sent,
    inner: {
      data: { device: { get: (t, k) => device.get(`${t}/${k}`), put: (t, k, v) => device.set(`${t}/${k}`, v) } },
      host: {
        nowMs: () => now.ms,
        randomBytes: (b) => b.set(rng.bytes(b.length)),
        cloudOrigin: () => "https://app.still.fail",
        fetch: (req) => {
          sent.push(req);
          return Effect.succeed(answers(req));
        },
      },
    },
  };
}

test("oauth.ts: where a code may go, the state, the sign-in's page, and what its coming back decides", async () => {
  const rng = makeRng(2026);
  const backs = [
    "web", "http://127.0.0.1:8080/cb", "http://127.0.0.1:1/", "http://127.0.0.1:123456/x", "http://127.0.0.1:80", "http://127.0.0.1:80/a?b",
    "http://127.0.0.1:80/a b", "stillfail", "stillfail-beta", "stillfail-", "stillfail-Beta", "monoid", "monoid-x", "fail.still.android",
    "fail.still.", "build.monoid.ios", "https://evil.example", "evil", "", "web ", "stillfail\n",
  ];
  for (const b of backs) {
    assert.equal(await rpc.ok("vc.oauthBackOk", { back: b }), oauth.backOk(b), `backOk ${JSON.stringify(b)}`);
    const state = oauth.stateText(`n${rng.int(0, 9)}`, rng.pick(["ws1", "中文", 'q"w']), b);
    assert.equal(await rpc.ok("vc.oauthStateText", { n: JSON.parse(Buffer.from(state, "base64url").toString()).n, w: JSON.parse(Buffer.from(state, "base64url").toString()).w, b }), state);
    assert.deepEqual(await rpc.ok("vc.oauthStateOf", { state }), oauth.stateOf(state));
    assert.equal(await rpc.ok("vc.oauthHandedTo", { back: b, query: "code=1&state=x" }), oauth.handedTo(b, "code=1&state=x"));
    counts.oauth += 4;
  }
  const states = [
    "", "e30", "eyJuIjoxfQ", "bm90IGpzb24", "!!!", "eyJuIjoiYSIsInciOiJiIiwiYiI6IndlYiJ9", "eyJuIjoiYSIsInciOiJiIiwiYiI6IndlYiJ9=",
    Buffer.from('{"n":"a","w":"b","b":"web","n":"z"}').toString("base64url"), Buffer.from('["a"]').toString("base64url"),
    Buffer.from([0xff, 0xfe]).toString("base64url"), Buffer.from('﻿{"n":"a","w":"b","b":"web"}').toString("base64url"),
    Buffer.from('{"n":"a","w":"b","b":"web","x":01}').toString("base64url"), Buffer.from('{"n":"a\u0001","w":"b","b":"web"}').toString("base64url"),
    Buffer.from('{"n":"a","w":"b","b":"web",}').toString("base64url"), Buffer.from('{"n":"a","w":"b","b":"web","x":{"$__pion_num__":"Inf"}}').toString("base64url"),
  ];
  for (const s of states) {
    assert.deepEqual(await rpc.ok("vc.oauthStateOf", { state: s }), oauth.stateOf(s), `stateOf ${s}`);
    counts.oauth++;
  }
  for (let i = 0; i < 100; i++) {
    const text = Array.from({ length: rng.int(0, 8) }, () => rng.pick(["a", "Z", "0", "-", "_", ".", "~", " ", "/", "?", "&", "=", "+", "%", "中", "😀", "é"])).join("");
    assert.equal(await rpc.ok("vc.oauthEncode", { text }), encodeComponent(text));
    const query = Array.from({ length: rng.int(0, 6) }, () => rng.pick(["?", "a=1", "&", "b", "=", "%41", "%zz", "+", "%e4%b8%ad", "%ff", "c=%"])).join("");
    assert.deepEqual(await rpc.ok("vc.oauthParseQuery", { query }), parseQuery(query), `parseQuery ${query}`);
    counts.oauth += 2;
  }
  // begin, then the browser back: the TypeScript core's `begin` and `complete`, run whole
  const now = { ms: 1_800_000_000_000 };
  const slack = (req) => {
    if (req.url.endsWith("auth.test")) return { status: 200, body: utf8(JSON.stringify({ ok: true, user: "lin" })) };
    return { status: 200, body: utf8(JSON.stringify({ ok: true, authed_user: { id: "U1", access_token: "xoxp-test" }, team: { name: "T" } })) };
  };
  for (let round = 0; round < 12; round++) {
    const core = stoodIn(rng, now, slack);
    const begun = [];
    for (let k = 0; k < rng.int(1, 10); k++) {
      now.ms += rng.int(0, 20 * 60_000);
      const back = rng.pick(["web", "stillfail", "http://127.0.0.1:9/cb"]);
      const { url } = await Effect.runPromise(oauth.begin(core.inner, "ws1", "v1", "slack", back));
      const kept = core.device.get("prefs/vaultOauth");
      const [nonce, p] = Object.entries(kept).sort((a, b) => b[1].at - a[1].at)[0];
      begun.push({ nonce, p });
      assert.equal(await rpc.ok("vc.oauthAuthorizeUrl", { provider: "slack", origin: "https://app.still.fail", state: p.state, verifier: p.verifier }), url);
      counts.oauth++;
    }
    const all = core.device.get("prefs/vaultOauth");
    const pick = rng.pick(begun);
    const ws = rng.next() < 0.85 ? "ws1" : "ws2";
    const kind = rng.int(0, 4);
    const query =
      kind === 0 ? `state=${pick.p.state}&error=access_denied`
      : kind === 1 ? `state=${pick.p.state}`
      : kind === 2 ? `state=${oauth.stateText("nobody", "ws1", "web")}&code=c`
      : `state=${pick.p.state}&code=c${round}`;
    now.ms += rng.next() < 0.2 ? 61 * 60_000 : rng.int(0, 60_000);
    const before = JSON.stringify(all);
    const ts = await Effect.runPromise(
      Effect.catch(
        oauth.complete(core.inner, ws, query, () => Effect.succeed(null), () => Effect.succeed(null)),
        (e) => Effect.succeed({ err: e.code }),
      ),
    );
    const after = core.device.get("prefs/vaultOauth");
    const pi = await rpc.ok("vc.oauthCame", { query, ws, all, now: String(now.ms) });
    const tsCode = ts.err ?? "exchange";
    assert.equal(pi.code, tsCode, `came #${round} ${query}`);
    if (pi.kept === null) assert.equal(JSON.stringify(after), before, "nothing written");
    else assert.deepEqual(pi.kept, after, "what is kept after");
    if (tsCode === "exchange") {
      const tokenReq = core.sent.find((r) => r.url === "https://slack.com/api/oauth.v2.access");
      assert.equal(
        await rpc.ok("vc.oauthTokenBody", { provider: "slack", origin: "https://app.still.fail", code: pi.authCode, verifier: pi.verifier }),
        new TextDecoder().decode(tokenReq.body),
      );
    }
    counts.oauth += 2;
  }
  const answers = [
    { ok: true, authed_user: { id: "U1", access_token: "xoxp-1", expires_in: 43200 }, team: { name: "T" } },
    { ok: true, authed_user: { access_token: "xoxp-1" } },
    { ok: true, authed_user: {} },
    { ok: true, authed_user: [] },
    { ok: false, error: "invalid_code" },
    { ok: false, error: 7 },
    { ok: "true" },
    [],
    null,
    "x",
  ];
  for (const v of answers) {
    assert.deepEqual(await rpc.ok("vc.oauthSlackAnswer", { v }), oauth.slackAnswer(v), `slackAnswer ${JSON.stringify(v)}`);
    counts.oauth++;
  }
});

test("views/vault.ts: the recovery state as the TypeScript core keeps it, read back fail-closed", async () => {
  const sub = "lin@example.com";
  const written = [
    { v: 1, ws: "ws1", byVault: { v1: "x25519:aa" }, pending: [{ vaultId: "v1", recoveryPub: "x25519:aa" }] },
    { v: 1, ws: "ws1", byVault: { v1: "x25519:aa", v2: "x25519:bb" }, pending: [] },
    { v: 1, ws: "ws1", byVault: {}, pending: [] },
  ];
  for (const st of written) {
    const text = JSON.stringify(st);
    const ts = parseRecoveryState(utf8(text), "ws1");
    assert.equal(await rpc.ok("vc.recoveryStateOf", { sub, ws: "ws1", raw: text }), JSON.stringify(ts), "read back and written as it was");
    counts.disk++;
  }
  // the shape before (`{vaultId, recoveryPub}` with `v: 1`): both read it the same
  const legacy = JSON.stringify({ v: 1, ws: "ws1", vaultId: "v1", recoveryPub: "x25519:aa" });
  assert.equal(await rpc.ok("vc.recoveryStateOf", { sub, ws: "ws1", raw: legacy }), JSON.stringify(parseRecoveryState(utf8(legacy), "ws1")));
  assert.equal(await rpc.ok("vc.recoveryStateOf", { sub, ws: "ws1" }), null);
  assert.equal(parseRecoveryState(null, "ws1"), null);
  counts.disk += 2;
  // what the TypeScript core reads as none (and would write over), this core refuses, naming the record
  const corrupt = [
    "{", "[]", "null", '{"v":01,"ws":"ws1","vaultId":"v1","recoveryPub":"x"}', JSON.stringify({ v: 2, ws: "ws1", byVault: {}, pending: [] }),
    JSON.stringify({ v: 1, ws: "ws2", byVault: {}, pending: [] }), JSON.stringify({ v: 1, ws: "ws1" }),
  ];
  for (const text of corrupt) {
    assert.equal(parseRecoveryState(utf8(text), "ws1"), null, "the TypeScript core reads none");
    const pi = await rpc.raw("vc.recoveryStateOf", { sub, ws: "ws1", raw: text });
    assert.ok("err" in pi && pi.err.startsWith("vault_disk_unreadable: vault-pending-rec-cert-"), `refused: ${text}`);
    counts.disk++;
  }
  // entries the TypeScript core drops one by one: this core refuses the record whole
  const partial = JSON.stringify({ v: 1, ws: "ws1", byVault: { v1: 3, v2: "x25519:bb" }, pending: [{ vaultId: "v1" }] });
  assert.deepEqual(parseRecoveryState(utf8(partial), "ws1"), { v: 1, ws: "ws1", byVault: { v2: "x25519:bb" }, pending: [] });
  assert.ok("err" in (await rpc.raw("vc.recoveryStateOf", { sub, ws: "ws1", raw: partial })));
  counts.disk++;
  // the shape written beside the one before, the shape written broken: the TypeScript core falls back to the one before
  // (and drops the shape written's map); this core refuses the record whole
  const mixed = JSON.stringify({ v: 1, ws: "ws1", byVault: 7, pending: [], vaultId: "v1", recoveryPub: "x25519:aa" });
  assert.deepEqual(parseRecoveryState(utf8(mixed), "ws1"), { v: 1, ws: "ws1", byVault: { v1: "x25519:aa" }, pending: [{ vaultId: "v1", recoveryPub: "x25519:aa" }] });
  assert.ok("err" in (await rpc.raw("vc.recoveryStateOf", { sub, ws: "ws1", raw: mixed })));
  counts.disk++;
  // fromBase64 (`util.ts`) as the state reads it: the strict decoder this core has of it
  for (const t of ["", "AA==", "AB==", "AAA=", "AAB=", "AAAA", "A===", "====", "AA=A", "QUJD"]) {
    const ts = fromBase64(t);
    const state = t.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (ts !== null && t.endsWith("=")) {
      // (`stateOf` adds the padding back itself)
      assert.deepEqual(await rpc.ok("vc.oauthStateOf", { state }), oauth.stateOf(state));
    }
  }
});

test("vault-words.ts: an item's words, its fields, a file's content and the settings' row, in five languages", async () => {
  const rng = makeRng(150);
  const kinds = [undefined, "token", "ssh_key", "login", "file", "browser", "other"];
  const modes = ["proxy", "env", "ssh", "file", "browser", "odd"];
  const files = [
    Buffer.from("hello\nworld").toString("base64"),
    Buffer.from("中文 text\t").toString("base64"),
    Buffer.from([0, 1, 2, 3]).toString("base64"),
    Buffer.from(new Uint8Array(3000).fill(0xff)).toString("base64"),
    Buffer.from("\ufeffbom").toString("base64"),
    Buffer.from([0xe4, 0xb8]).toString("base64"),
    "abc",
    "ab=c",
    "a===",
    "",
    "QQ",
    "QQ==",
  ];
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"]) {
    setCurrent(lang);
    for (let i = 0; i < 40; i++) {
      const kind = rng.pick(kinds);
      const ms = modes.filter(() => rng.next() < 0.4);
      const hosts = ["api.github.com", "github.com", "slack.com"].filter(() => rng.next() < 0.5);
      const env = rng.pick([undefined, "", "GH_TOKEN"]);
      const lasts = rng.pick([undefined, "", "once", "hour", "chat", "year"]);
      const vaultLasts = rng.pick([undefined, "once", "hour", "chat", "bad"]);
      const lastUse = rng.pick([undefined, { at: { ago: "昨天" } }, { at: { ago: "3m" }, chatTitle: "修 CI" }, { at: { ago: "1h" }, chatTitle: "" }]);
      const listed = rng.next() < 0.7;
      const fields = {};
      for (const k of ["value", "private_key", "public_key", "username", "password", "totp", "cookies", "filename", "content"]) {
        if (rng.next() < 0.5) fields[k] = k === "content" ? rng.pick(files) : rng.pick(["", "x", "秘密"]);
      }
      const d = { name: rng.pick(["a", "b"]), about: rng.pick(["", "for CI"]), wasAbout: rng.pick(["", "for CI", "old"]) };
      const wasName = rng.pick(["a", "b"]);
      const items = Array.from({ length: rng.int(0, 3) }, () => ({ items: rng.pick([0, 3, 12, undefined]) }));
      const requests = Array.from({ length: rng.pick([0, 0, 1, 2]) }, () => ({}));
      const content = rng.pick(files);
      const tsWords = words.itemWords({ kind, listed, modes: ms, hosts, env, lasts, lastUse }, vaultLasts);
      const tsFile = words.fileText(content);
      const want = {
        ...tsWords,
        shown: words.shownFields({ kind, fields }),
        describe: words.describeText(wasName, d),
        about: words.aboutText(d.about),
        status: words.statusWords(items, requests),
        file: tsFile,
      };
      const got = await rpc.ok("vc.words", {
        lang, ...(kind !== undefined ? { kind } : {}), listed: listed ? "1" : "0", modes: ms, hosts, ...(env !== undefined ? { env } : {}),
        ...(lasts !== undefined ? { lasts } : {}), ...(vaultLasts !== undefined ? { vaultLasts } : {}),
        ...(lastUse !== undefined ? { when: lastUse.at.ago, ...(lastUse.chatTitle !== undefined ? { chat: lastUse.chatTitle } : {}) } : {}),
        fields, wasName, ...d, items: items.map((x) => x.items ?? null), requests, content,
      });
      assert.deepEqual(got, want, `words ${lang} #${i}`);
      counts.words = (counts.words ?? 0) + 1;
    }
  }
  setCurrent("zh");
});

/// A person-log entry signed by `seed` (`lock.ts` `entryHash`, `signedBytes`), its signature's hex made by `hexOf`.
function personEntry(seed, ws, seq, prev, kind, body, hexOf = (h) => h) {
  const e = { v: 1, ws, seq, prev, at: 1000 + seq, kind, body };
  const hash = entryHash(e);
  return { ...e, sig: { key: `ed25519:${toHex(ed25519.getPublicKey(seed))}`, alg: "Ed25519", sig: hexOf(toHex(ed25519.sign(lockSignedBytes(hash), seed))) } };
}

test("personal-lock.ts: a person's own lock checked as its crypto checks it, folded and chosen as its rules do", async () => {
  const rng = makeRng(173);
  for (let i = 0; i < 30; i++) {
    const seed = rng.bytes(32);
    const key = `ed25519:${toHex(ed25519.getPublicKey(seed))}`;
    const hash = toHex(rng.bytes(32));
    const good = toHex(ed25519.sign(lockSignedBytes(hash), seed));
    const priv = p256.utils.randomSecretKey(rng.bytes(48));
    const es = { key: `p256:${b64u(p256.getPublicKey(priv, false))}`, alg: "ES256", sig: b64u(p256.sign(lockSignedBytes(hash), priv, { prehash: true })) };
    const sigs = [
      { key, alg: "Ed25519", sig: good }, { key, alg: "Ed25519", sig: good.toUpperCase() }, { key, alg: "Ed25519", sig: `${good}0` },
      { key, alg: "Ed25519", sig: good.slice(0, 126) }, { key: key.toUpperCase(), alg: "Ed25519", sig: good }, es, { ...es, alg: "Ed25519" },
      { key, alg: "ES256", sig: good }, { key, sig: good }, { key, alg: "Ed25519", sig: ` ${good.slice(1)}` },
    ];
    for (const sig of sigs) {
      assert.equal(await rpc.ok("vc.personSig", { sig, hash }), personCrypto.sigValid(sig, hash), `person sigValid ${JSON.stringify(sig).slice(0, 90)}`);
      counts.personLock++;
    }
    for (const id of [key, key.toUpperCase(), es.key, `ed25519:${"a".repeat(63)}`, ""]) {
      assert.equal(await rpc.ok("vc.personKeyId", { id }), personCrypto.validKeyId(id));
      counts.personLock++;
    }
    const digest = toHex(rng.bytes(32));
    const tsig = toHex(ed25519.sign(new Uint8Array([...utf8("t/1\0"), ...fromHex(digest)]), seed));
    for (const [s2, d2, t2] of [[tsig, digest, "t/1"], [tsig.toUpperCase(), digest, "t/1"], [tsig, digest, "t/2"], [tsig, digest.toUpperCase(), "t/1"]]) {
      assert.equal(await rpc.ok("vc.personTagged", { key, sig: s2, tag: t2, digest: d2 }), personCrypto.taggedSigValid(key, s2, t2, d2));
      counts.personLock++;
    }
    // a real log: its genesis, a device put on, each signed as written or with its signature's hex changed
    const sub = rng.pick(["lin@example.com", "alice@example.com"]);
    const ws = `person:${sub}`;
    const dev = (s) => ({ key: `ed25519:${toHex(ed25519.getPublicKey(s))}`, id: toHex(rng.bytes(32)), label: "Lin's Mac" });
    const hexOf = rng.pick([(h) => h, (h) => h.toUpperCase(), (h) => h]);
    const g = personEntry(seed, ws, 0, null, "genesis", { sub, device: dev(seed) });
    const root = entryHash(g);
    const second = rng.bytes(32);
    const d1 = personEntry(seed, ws, 1, root, "device", dev(second), hexOf);
    for (const entries of [[g], [g, d1], [d1], [g, { ...d1, sig: { ...d1.sig, alg: "ES256" } }]]) {
      const ts = checkChain(entries, sub);
      const pi = await rpc.ok("vc.foldPerson", { entries, sub });
      assert.equal(pi === null ? null : pi.head, ts === null ? null : ts.hash, `fold #${i} of ${entries.length}`);
      let tsChain;
      try {
        tsChain = personRules(sub, root).chain(entries).hashes;
      } catch {
        tsChain = null;
      }
      const piChain = await rpc.raw("vc.personChain", { entries, root });
      assert.deepEqual("err" in piChain ? null : piChain.ok, tsChain, `person chain #${i}`);
      counts.personLock += 2;
    }
  }
});

// `views/vault.ts`'s own decisions of an agent's request and a vault to join, read from the file as it is: `GRANT_SECS`,
// `approve`'s timeout check, `requestGone`, `fileProblem` + `typedFields` and `validDiscoverable` (Core Wave 6B-2).
test("views/vault.ts: grants' times, an approval's timeout, a request gone, what is typed and a vault to join, as the TypeScript core decides them", async () => {
  const vaultTs = fs.readFileSync(path.join(repoRoot, "client/core-ts/src/views/vault.ts"), "utf8");
  const take = (start, endMark) => {
    const at = vaultTs.indexOf(start);
    assert.ok(at >= 0, `${start} found`);
    return vaultTs.slice(at, vaultTs.indexOf(endMark, at) + endMark.length);
  };
  const timeoutLine = take("      if (timeout !== undefined && (timeout === null", "return yield* Effect.fail(CoreError.invalid(\"invalid timeout\"));");
  const cond = timeoutLine.slice(timeoutLine.indexOf("if (") + 4, timeoutLine.lastIndexOf(") return yield*"));
  const src = [
    take("const GRANT_SECS", ";\n"),
    take("const FILE_MOST =", ";\n"),
    take("const requestGone =", ";\n"),
    take("function fileProblem(", "\n}\n"),
    take("function typedFields(", "\n}\n"),
    take("function validDiscoverable(", "\n}\n"),
    `function timeoutRefused(timeout, scope) { return ${cond}; }`,
  ].join("\n");
  class CoreError { constructor(code, message) { this.code = code; this.message = message; } static invalid(m) { return new CoreError("invalid_params", m); } }
  const js = `${module.stripTypeScriptTypes(`type J = any; type Scope = any; type Save = any; type DiscoverableVault = any; type Plain = any;\n${src}\n`)}\nreturn { GRANT_SECS, requestGone, typedFields, validDiscoverable, timeoutRefused };`;
  const ts = new Function("CoreError", "t", "fileBytes", "isObject", js)(CoreError, (k) => k, words.fileBytes, (v) => typeof v === "object" && v !== null && !Array.isArray(v));
  let n = 0;
  for (const s of ["once", "hour", "chat"]) {
    assert.equal(await rpc.ok("vc.grantSecs", { scope: s }), ts.GRANT_SECS[s]);
    n++;
  }
  const rng = makeRng(6202);
  const timeouts = [undefined, null, 3, "x", {}, { kind: "idle", seconds: 60 }, { kind: "fixed", seconds: 3600 }, { kind: "fixed", seconds: 3601 }, { kind: "idle", seconds: 0 },
    { kind: "idle", seconds: 1.5 }, { kind: "idle", seconds: 2592000 }, { kind: "idle", seconds: 2592001 }, { kind: "x", seconds: 5 }, { kind: "idle", seconds: "60" }, { kind: "idle" }];
  for (const timeout of timeouts) {
    for (const scope of ["once", "hour", "chat"]) {
      const refused = timeout !== undefined && ts.timeoutRefused(timeout, scope);
      const r = await rpc.raw("vc.grantTimeout", { scope, ...(timeout !== undefined ? { timeout } : {}) });
      assert.equal("err" in r, refused, `timeout ${JSON.stringify(timeout)} ${scope}`);
      if (!refused) assert.deepEqual(r.ok, timeout === undefined ? null : { kind: timeout.kind, seconds: timeout.seconds });
      n++;
    }
  }
  const messages = ["no such request", "No such vault request", "no such request_x", "no such thing", "the request is granted", "The request is DENIED already", "the request is expired",
    "the request is withdrawn.", "the request is grantedx", "request is granted", "", "no such  requests", "no such requesté"];
  for (const message of messages) {
    for (const code of ["vault_refused", "vault_no_request", "vault_conflict"]) {
      assert.equal(await rpc.ok("vc.requestGone", { code, message }), ts.requestGone(new CoreError(code, message)), `gone ${code} ${message}`);
      n++;
    }
  }
  const saves = [{ kind: "token" }, { kind: "ssh_key" }, { kind: "ssh_key", public_key: "ssh-ed25519 AAAA" }, { kind: "login" }, { kind: "login", username: "bot" }, { kind: "file" }, { kind: "file", filename: "a.pem" }];
  const typeds = [undefined, {}, { secret: "" }, { secret: "   " }, { secret: " sk-1 " }, { secret: "päss", username: " lin " }, { secret: Buffer.from("hello").toString("base64"), filename: " b.txt " },
    { secret: "@@@" }, { secret: Buffer.from(rng.bytes(70000)).toString("base64") }, { secret: Buffer.from("x").toString("base64"), filename: "../x" }];
  for (const save of saves) {
    for (const typed of typeds) {
      const want = tsTry(() => ts.typedFields(save, typed));
      const tsOut = want.ok instanceof CoreError ? { err: want.ok.code } : "err" in want ? { err: want.err.code } : { ok: want.ok ?? null };
      const r = await rpc.raw("vc.typedFields", { save, ...(typed !== undefined ? { typed } : {}) });
      if ("err" in tsOut) assert.equal(r.err, tsOut.err, `typed ${JSON.stringify(save)} ${JSON.stringify(typed)?.slice(0, 60)}`);
      else assert.deepEqual(r.ok, tsOut.ok, `typed ${JSON.stringify(save)} ${JSON.stringify(typed)?.slice(0, 60)}`);
      n++;
    }
  }
  const base = { id: "v_01", ws: "w1", name: "Team", scope: "workspace", owner: "u-a", memberCount: 2, seq: 3, at: 100 };
  const ds = [base, { ...base, ws: "w2" }, { ...base, scope: "personal" }, { ...base, id: "" }, { ...base, id: "x".repeat(121) }, { ...base, name: "n".repeat(121) }, { ...base, name: 3 },
    { ...base, owner: "" }, { ...base, memberCount: -1 }, { ...base, seq: 1.5 }, { ...base, at: "1" }, { ...base, name: "中".repeat(120) }, null, [], "x"];
  for (const d of ds) {
    assert.equal(await rpc.ok("vc.discoverableOk", { ws: "w1", d }), ts.validDiscoverable("w1", d), `discoverable ${JSON.stringify(d)?.slice(0, 60)}`);
    n++;
  }
  counts.decide = n;
});

test("views/vault.ts and decisions.ts: one approval shared by its owner's chats (mine): a listing given, a request's offer and row, the approval's checks, the card, and a grant signed with it, as the TypeScript core has them", async () => {
  const vaultTs = fs.readFileSync(path.join(repoRoot, "client/core-ts/src/views/vault.ts"), "utf8");
  const take = (start, endMark) => {
    const at = vaultTs.indexOf(start);
    assert.ok(at >= 0, `${start} found`);
    return vaultTs.slice(at, vaultTs.indexOf(endMark, at) + endMark.length);
  };
  // `approve`'s three `mine` checks as they are written there, their conditions run over the same values
  const condOf = (line) => line.slice(line.indexOf("if (") + 4, line.lastIndexOf(") return yield*"));
  const asked = condOf(take("      if (mine && (!mineOffered(", "with a timeout\"));"));
  const own = condOf(take("      if (mine && (v.scope === \"workspace\"", "of the approver's own\"));"));
  // (the third: whether the item's own listing already says `mine`, so it does not need to be shared first)
  const alreadyLine = take("        const already = item.listing?.mine", ";");
  const listed = alreadyLine.slice(alreadyLine.indexOf("= ") + 2, -1);
  const src = [
    "const PLAIN = \"plain\";",
    take("const KINDS =", ";\n"),
    take("const ABOUT_MOST =", ";\n"),
    take("const MODES =", ";\n"),
    take("function listingOf(", "\n}\n"),
    take("function mineOffered(", "\n}\n"),
    `function mineRefused(mine, asked, scope, timeoutValue) { return ${asked}; }`,
    `function mineNotOwn(mine, v, who, r) { return ${own}; }`,
    `function mineListed(item) { return ${listed}; }`,
  ].join("\n");
  class CoreError { constructor(code, message) { this.code = code; this.message = message; } static invalid(m) { return new CoreError("invalid_params", m); } }
  const js = `${module.stripTypeScriptTypes(`type J = any; type Listing = any; type Request = any;\n${src}\n`)}\nreturn { listingOf, mineOffered, mineRefused, mineNotOwn, mineListed };`;
  const ts = new Function("CoreError", "t", "isObject", "arr", "SCOPES", js)(
    CoreError,
    (k, p) => (p ? `${k} ${JSON.stringify(p)}` : k),
    (v) => typeof v === "object" && v !== null && !Array.isArray(v),
    (v) => (Array.isArray(v) ? v : []),
    crypto.SCOPES,
  );
  let n = 0;
  // A listing given: `mine` kept where exactly true, dropped where false, null or absent, refused otherwise.
  const listing = { name: "gh", kind: "token", modes: ["proxy", "x"], hosts: ["api.github.com", 3], env: "GH_TOKEN", lasts: "chat", about: " notes " };
  for (const mine of [undefined, true, false, null, "yes", 1, 0, {}, []]) {
    const given = mine === undefined ? listing : { ...listing, mine };
    const want = tsTry(() => ts.listingOf(given));
    const r = await rpc.raw("vc.listingOf", { listing: given });
    if ("err" in want) assert.equal(r.err, `${want.err.code}: ${want.err.message}`, `listing mine ${JSON.stringify(mine)}`);
    else assert.deepEqual(r.ok, want.ok ?? null, `listing mine ${JSON.stringify(mine)}`);
    n++;
  }
  // A request's offer: the row says it where `mineOffered` does, and the approval's checks refuse as `approve` does.
  const base = { id: "r1", ws: "w1", vault: "v_1", item: "i_1", session: "s", chat: "c", mode: "proxy", reason: "r", hosts: ["a.com"], box: "x", at: 1, status: "pending", mine: true };
  const requests = [base, { ...base, mine: false }, { ...base, mine: "true" }, { ...base, mine: undefined }, { ...base, vault: "plain" }, { ...base, mode: "browse" }, { ...base, mode: "env" },
    { ...base, cross: { workspace: "w2", workspaceName: "Two", vaultName: "T" } }, { ...base, cross: null }, { ...base, browse: {} }, { ...base, save: { kind: "token" } }, { ...base, save: null },
    { ...base, save: false }, { ...base, describe: { name: "n", about: "", was: { name: "o" } } }, { ...base, describe: "" }, { ...base, remove: { name: "n" } }, { ...base, remove: 0 }, { ...base, remove: 1 },
    // (`mineAsk`: the item not shared so yet, offered all the same)
    { ...base, mine: undefined, mineAsk: true }, { ...base, mine: false, mineAsk: true }, { ...base, mine: undefined, mineAsk: "true" }, { ...base, mine: undefined, mineAsk: false },
    { ...base, mine: undefined, mineAsk: true, vault: "plain" }, { ...base, mine: undefined, mineAsk: true, cross: { workspace: "w2", workspaceName: "Two", vaultName: "T" } },
    { ...base, mine: undefined, mineAsk: true, save: { kind: "token" } }, { ...base, mine: undefined, mineAsk: true, mode: "browse" }];
  const vaults = [{ id: "v_1", owner: "u-a" }, { id: "v_1", owner: "u-a", scope: "workspace" }, { id: "v_1", owner: "u-b" }, { id: "v_1" }];
  for (const r of requests) {
    const offered = ts.mineOffered(r);
    assert.equal(await rpc.ok("vc.mineOffered", { r }), offered, `offered ${JSON.stringify(r)}`);
    assert.equal(await rpc.ok("vc.requestRowMine", { r }), offered ? true : null, `row ${JSON.stringify(r)}`);
    for (const scope of ["once", "hour", "chat"]) {
      for (const timeout of [undefined, null, { kind: "idle", seconds: 60 }]) {
        const refused = ts.mineRefused(true, { r }, scope, timeout);
        assert.equal(await rpc.ok("vc.mineApprovable", { r, scope, ...(timeout !== undefined ? { timeout } : {}) }), !refused, `approvable ${scope} ${JSON.stringify(timeout)} ${JSON.stringify(r)}`);
        n++;
      }
    }
    for (const v of vaults) {
      assert.equal(await rpc.ok("vc.mineOwnVault", { v, sub: "u-a", r }), !ts.mineNotOwn(true, v, { sub: "u-a" }, r), `own ${JSON.stringify(v)} ${JSON.stringify(r)}`);
      n++;
    }
    n += 2;
  }
  // The item's own listing, as this device verified it: shared only where it says `mine` exactly true.
  for (const found of [{ id: "i_1" }, { id: "i_1", listing: { name: "gh" } }, { id: "i_1", listing: { name: "gh", mine: true } }, { id: "i_1", listing: { name: "gh", mine: false } },
    { id: "i_1", listing: { name: "gh", mine: "true" } }, { id: "i_1", listing: { name: "gh", mine: 1 } }, { id: "i_1", listing: null }, { id: "i_1", mine: true }]) {
    assert.equal(await rpc.ok("vc.mineListed", { item: found }), ts.mineListed(found), `listed ${JSON.stringify(found)}`);
    n++;
  }
  // The card: `mine` passes on only for a use, as `cardShown`'s `vaultAsk` says it.
  setCurrent("en");
  const { cardShown } = await import("../../../client/core-ts/src/decisions.ts");
  const card = { request: "r1", name: "gh", reason: "deploy", mode: "proxy", hosts: ["api.github.com"], timeout: { kind: "idle", seconds: 600 } };
  const extras = [{}, { mine: true }, { mine: false }, { mine: "yes" }, { mine: true, save: { kind: "token" } }, { mine: true, describe: { name: "n", about: "" } }, { mine: true, remove: {} },
    { mine: true, browse: {} }, { mine: true, cross: { workspace: "w2", workspaceName: "Two", vaultName: "T" } }, { mine: true, save: null }, { mine: true, station: "Box", command: "gh pr" },
    { mineAsk: true }, { mine: false, mineAsk: true }, { mineAsk: "yes" }, { mineAsk: true, save: { kind: "token" } }, { mineAsk: true, cross: { workspace: "w2", workspaceName: "Two", vaultName: "T" } }];
  for (const extra of extras) {
    const vault = { ...card, ...extra };
    const want = cardShown({ type: "options", vault }).vaultAsk ?? null;
    const got = await rpc.ok("vc.vaultAsk", { vault });
    assert.equal(got?.mine ?? null, want?.mine ?? null, `card mine ${JSON.stringify(extra)}`);
    if (extra.save === undefined && extra.describe === undefined && extra.remove === undefined && extra.browse === undefined && extra.cross === undefined) assert.deepEqual(got, want, `card ${JSON.stringify(extra)}`);
    n++;
  }
  // A grant with `mine` inside what is signed: signed by each core, checked by the other, the bytes the same.
  const rng = makeRng(11294);
  for (let i = 0; i < 6; i++) {
    const seed = rng.bytes(32);
    const signer = { id: `ed25519:${toHex(ed25519.getPublicKey(seed))}`, signBytes: (b) => toHex(ed25519.sign(b, seed)) };
    const timeout = { kind: rng.pick(["idle", "fixed"]), seconds: rng.int(1, 2592000) };
    const grant = { v: 1, ws: `w${i}`, request: `r_${i}`, vault: "v_1", item: "i_1", mode: "proxy", hosts: ["api.github.com"], scope: "chat", exp: 1000 + timeout.seconds, timeout, mine: true, secret: "s", at: 1000 };
    const tsSigned = crypto.sign(grant, crypto.TAG.grant, signer);
    const piSigned = await rpc.ok("vc.signRecord", { seedHex: toHex(seed), tag: crypto.TAG.grant, record: grant });
    assert.deepEqual(piSigned, tsSigned, "the same grant signed the same");
    assert.equal(await rpc.ok("vc.signedBytes", { record: tsSigned, tag: crypto.TAG.grant }), toHex(crypto.signedBytes(tsSigned, crypto.TAG.grant)));
    assert.equal(await rpc.ok("vc.signedOk", { record: tsSigned, tag: crypto.TAG.grant }), true, "the TypeScript core's grant checks out here");
    assert.equal(crypto.signedOk(piSigned, crypto.TAG.grant), true, "this core's grant checks out there");
    const { mine: _, ...without } = tsSigned;
    for (const r of [without, { ...tsSigned, mine: false }]) {
      assert.equal(await rpc.ok("vc.signedOk", { record: r, tag: crypto.TAG.grant }), crypto.signedOk(r, crypto.TAG.grant));
      assert.equal(crypto.signedOk(r, crypto.TAG.grant), false, "mine changed, the signature no longer holds");
    }
    n += 6;
  }
  counts.mine = n;
});
