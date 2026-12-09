// Writes pion/client-core/packages/passwords/src/passwords_parity_data_test.pion: the TypeScript core's answers
// (`client/core-ts/src/passwords/*.ts`, `@noble/*` 2.4.0, `tldts` 7.5.4) to the same inputs, as lines
// `passwords_parity_test.pion` renders the Pion port's answers in and compares. Run after either changes
// (`node pion/client-core/scripts/gen-passwords-parity.mjs`, with `client/core-ts`'s `node_modules`; `--check` says
// whether the data is current).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const check = process.argv.includes("--check");
const src = (f) => path.join(root, "client/core-ts/src/passwords", f);
const bwc = await import(src("bitwarden-crypto.ts"));
const bw = await import(src("bitwarden.ts"));
const pc = await import(src("crypto.ts"));
const sm = await import(src("site-match.ts"));
const totp = await import(src("totp.ts"));
const nm = (p) => path.join(root, "client/core-ts/node_modules", p);
const { Effect } = await import(nm("effect/dist/index.js"));
const { x25519 } = await import(nm("@noble/curves/ed25519.js"));
const { hmac } = await import(nm("@noble/hashes/hmac.js"));
const { sha256 } = await import(nm("@noble/hashes/sha2.js"));

const hex = (b) => Buffer.from(b).toString("hex");
const th = (s) => Buffer.from(s, "utf8").toString("hex");
const seq = (n, mul, add) => Uint8Array.from({ length: n }, (_, i) => (i * mul + add) & 255);
const enc = (s) => new TextEncoder().encode(s);

// ── Pion literals ──
const lit = (s) => {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (c < 32 || c === 127) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
};
const fns = [];
const table = (name, rows) => {
  const body = rows.map((r) => `    (${r.map(lit).join(", ")}),`).join("\n");
  fns.push(`fn ${name}() -> Array[(${rows[0].map(() => "String").join(", ")})] {\n  [\n${body}\n  ]\n}\n`);
};
const errOf = (f) => {
  try {
    return f();
  } catch (e) {
    return `err ${e.code ? `${e.code} ` : ""}${e.message}`;
  }
};

// ── Keys and EncStrings ──
const userKeyRaw = seq(64, 11, 3);
const userKey = bwc.splitSymmetricKey(userKeyRaw);
const itemKeyRaw = seq(64, 5, 77);
const itemKey = bwc.splitSymmetricKey(itemKeyRaw);
let ivN = 0;
const nextIv = () => seq(16, 3, 17 + ivN++);
const es = (text, key = userKey) => bwc.encryptEncString(typeof text === "string" ? enc(text) : text, key, nextIv());

{
  const rows = [];
  const kdfs = [
    ["alice@example.com", "correct horse", { kdf: 0, kdfIterations: 5000 }],
    ["  Bob.Smith@Example.COM \n", "pässwörd 🔑", { kdf: 0, kdfIterations: 6000 }],
    ["carol@example.com", "", { kdf: 0, kdfIterations: 5000 }],
    ["Élodie@Example.com", "pw", { kdf: 0, kdfIterations: 5000 }],
    [" ΣΊΣΥΦΟΣ@ΕΛΛΆΣ.GR ", "pw", { kdf: 0, kdfIterations: 5000 }],
    ["İSTANBUL@Örnek.com.tr", "pw", { kdf: 0, kdfIterations: 5000 }],
    ["dave@example.com", "argon pw", { kdf: 1, kdfIterations: 2, kdfMemory: 16, kdfParallelism: 1 }],
    ["Eve@Example.com", "argon pw 2", { kdf: 1, kdfIterations: 3, kdfMemory: 16, kdfParallelism: 2 }],
    ["x@example.com", "p", { kdf: 0, kdfIterations: 4999 }],
    ["x@example.com", "p", { kdf: 0, kdfIterations: 2000001 }],
    ["x@example.com", "p", { kdf: 1, kdfIterations: 1, kdfMemory: 16, kdfParallelism: 1 }],
    ["x@example.com", "p", { kdf: 1, kdfIterations: 2, kdfMemory: 15, kdfParallelism: 1 }],
    ["x@example.com", "p", { kdf: 1, kdfIterations: 2, kdfMemory: 1025, kdfParallelism: 1 }],
    ["x@example.com", "p", { kdf: 1, kdfIterations: 2, kdfMemory: 16, kdfParallelism: 17 }],
    ["x@example.com", "p", { kdf: 1, kdfIterations: 65, kdfMemory: 16, kdfParallelism: 1 }],
  ];
  for (const [email, pw, c] of kdfs) {
    const kdf = c.kdf === 0 ? `0:${c.kdfIterations}` : `1:${c.kdfIterations}:${c.kdfMemory}:${c.kdfParallelism}`;
    const out = errOf(() => {
      const mk = bwc.deriveMasterKey(pw, email, c);
      const st = bwc.stretchMasterKey(mk);
      return `${hex(mk)} ${bwc.deriveMasterPasswordHash(mk, pw)} ${hex(st.encKey)} ${hex(st.macKey)}`;
    });
    rows.push([email, pw, kdf, out]);
  }
  table("pp_master_keys", rows);
}

{
  // A user key protected under a master key, and an item key under the user key.
  const mk = bwc.deriveMasterKey("correct horse", "alice@example.com", { kdf: 0, kdfIterations: 5000 });
  const protectedKey = bwc.encryptEncString(userKeyRaw, bwc.stretchMasterKey(mk), nextIv());
  const rows = [[hex(mk), protectedKey, errOf(() => hex(bwc.joinSymmetricKey(bwc.decryptUserKey(protectedKey, mk))))]];
  const wrongMk = seq(32, 1, 9);
  rows.push([hex(wrongMk), protectedKey, errOf(() => hex(bwc.joinSymmetricKey(bwc.decryptUserKey(protectedKey, wrongMk))))]);
  const short = es(seq(32, 1, 1), bwc.stretchMasterKey(mk));
  rows.push([hex(mk), short, errOf(() => hex(bwc.joinSymmetricKey(bwc.decryptUserKey(short, mk))))]);
  table("pp_user_keys", rows);
}

{
  // EncStrings: what decrypts, and every way one is refused.
  const rows = [];
  const add = (s, key = userKey) => rows.push([s, hex(bwc.joinSymmetricKey(key)), errOf(() => `ok ${th(bwc.decryptEncString(s, key))}`)]);
  const good = es("hello world");
  for (const t of ["", "a", "exactly16bytes!!", "Ünïcødé ✓ 🔐", "x".repeat(100), "﻿bom first", "\u0000nul"]) add(es(t));
  for (const bytes of [[0xff, 0xfe], [0xc3], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xf0, 0x9f, 0x92], [0xc0, 0xaf], [0xf4, 0x90, 0x80, 0x80], [0x80, 0x41], [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf], [0xe0, 0x80, 0x80], [0xe0, 0x9f, 0xbf, 0x41], [0xf0, 0x80, 0x80, 0x80], [0xed, 0x9f, 0xbf]]) {
    add(es(Uint8Array.from(bytes)));
  }
  add(good, itemKey);
  const [, rest] = [good.slice(0, 2), good.slice(2)];
  const [iv, ct, mac] = rest.split("|");
  const flip = (b64, at) => {
    const b = Buffer.from(b64, "base64");
    b[at] ^= 1;
    return b.toString("base64");
  };
  for (const s of [
    `2.${flip(iv, 0)}|${ct}|${mac}`,
    `2.${iv}|${flip(ct, 0)}|${mac}`,
    `2.${iv}|${flip(ct, 15)}|${mac}`,
    `2.${iv}|${ct}|${flip(mac, 31)}`,
    `2.${iv}|${ct}`,
    `2.${iv}|${ct}|${mac}|`,
    `2.${iv}|${ct}|${mac.slice(0, -1)}`,
    `2.${iv}|${ct}|${mac.replace(/=$/, "")}`,
    `2.${iv}||${mac}`,
    `2.${iv.slice(4)}|${ct}|${mac}`,
    `2.${iv} |${ct}|${mac}`,
    `2.${iv}|${ct}|${mac.slice(0, -2)}A=`,
    `0.${iv}|${ct}|${mac}`,
    `.${iv}|${ct}|${mac}`,
    `${iv}|${ct}|${mac}`,
    "2.",
    "",
    "2.AAAAAAAAAAAAAAAAAAAAAA==|AAAAAAAAAAAAAAAAAAAAAA==|" + "A".repeat(43) + "=",
    `2.${iv}|${Buffer.from(seq(17, 1, 0)).toString("base64")}|${mac}`,
    `2.${iv}|${ct}|${Buffer.from(Buffer.from(mac, "base64").subarray(0, 31)).toString("base64")}`,
    `2.${iv}|${ct}|${mac.slice(0, -2)}${mac[mac.length - 2] === "B" ? "C" : "B"}=`,
    `2.${iv.slice(0, -3)}B==|${ct}|${mac}`,
  ]) {
    add(s);
  }
  // A MAC that holds over a ciphertext whose padding is wrong: refused after the MAC, never decrypted to text.
  {
    const ivb = nextIv();
    const ctb = seq(32, 9, 4);
    const macIn = new Uint8Array(48);
    macIn.set(ivb, 0);
    macIn.set(ctb, 16);
    const m = hmac(sha256, userKey.macKey, macIn);
    const s = `2.${Buffer.from(ivb).toString("base64")}|${Buffer.from(ctb).toString("base64")}|${Buffer.from(m).toString("base64")}`;
    rows.push([s, hex(userKeyRaw), errOf(() => `ok ${th(bwc.decryptEncString(s, userKey))}`).startsWith("err") ? "err padding" : "unexpected"]);
  }
  table("pp_enc_strings", rows);
}

{
  const rows = [];
  for (const [pin, salt] of [["1234", seq(16, 7, 1)], ["", seq(16, 1, 0)], ["päss", seq(8, 3, 3)]]) {
    const iv = nextIv();
    const wrapped = bwc.wrapUserKeyWithPin(userKey, pin, salt, iv);
    rows.push([pin, hex(salt), hex(iv), wrapped, errOf(() => hex(bwc.joinSymmetricKey(bwc.unwrapUserKeyWithPin(wrapped, `${pin}0`, salt))))]);
  }
  table("pp_pins", rows);
}

// ── Addresses ──
{
  const rows = [];
  for (const raw of [
    "", "   ", "https://vault.bitwarden.com", "https://VAULT.bitwarden.com/", "https://bitwarden.com", "http://bitwarden.com",
    "https://vault.bitwarden.eu///", "https://bitwarden.eu", "https://bw.example.com/", "HTTPS://BW.Example.com:8443/base/path//",
    "http://localhost:8080", "http://LOCALHOST", "http://127.0.0.1:4000/x/", "http://127.0.0.2", "http://example.com",
    "ftp://example.com", "bw.example.com", "https://", "https:///path", "https://h?x=1", "https://h#frag", "https://h/p?q",
    " https://h.example/ ", "https://user@h.example", "https://h.example/a b", "https://bücher.de", "https://localhost.evil.com",
    "http://localhost.evil.com", "http://127.0.0.1.evil.com", "https://h//", "https://h/./x",
    "http://localhost@evil.example", "http://localhost:80@evil.example", "http://127.0.0.1@evil.example", "http://user:pw@localhost",
    "http://localhost:8080/bw", "http://[::1]:8080", "http://[::1]", "http://[::1]x", "http://localhost:", "http://localhost:123456",
    "http://localhost:80a", "http://localhost12", "http://127.0.0.123", "http://127.0.0.1:",
    "http://localhost:000080/vault", "http://localhost:0", "http://localhost:65535", "http://localhost:65536", "http://localhost:99999",
    "http://[::1]:0000000000065535", "http://127.0.0.1:00000000000065536", "https://localhost@evil.example", "http://LOCALHOST:8080/", "https://BÜCHER.de/BW",
  ]) {
    rows.push([raw, errOf(() => {
      const u = bw.normalizeBitwardenUrls(raw);
      return `ok ${u.base}|${u.identity}|${u.api}`;
    })]);
  }
  table("pp_urls", rows);
}

// ── The wire ──
const runWith = (eff) =>
  Effect.runSync(Effect.match(eff, { onFailure: (e) => ({ err: `err ${e.code} ${e.message}` }), onSuccess: (v) => ({ ok: v }) }));
const fakeHost = (status, body, seen) => ({
  fetch: (req) => {
    seen.push(req);
    return Effect.succeed({ status, body: typeof body === "string" ? enc(body) : body, headers: [] });
  },
});
const reqText = (r) =>
  `${r.method} ${r.url}\n${r.headers.map(([k, v]) => `${k}=${v}`).join("\n")}\n${r.body ? Buffer.from(r.body).toString("utf8") : "-"}`;
const kdfText = (k) => (k === undefined ? "-" : k.kdf === 0 ? `0:${k.kdfIterations}` : `1:${k.kdfIterations}:${k.kdfMemory}:${k.kdfParallelism}`);
const outcomeText = (o) =>
  o.kind === "ok"
    ? `signed ${o.accessToken}|${o.refreshToken ?? "-"}|${String(o.expiresIn)}|${o.protectedKey ?? "-"}|${kdfText(o.kdf)}`
    : o.kind === "twoFactor"
      ? `2fa ${o.providers.join(",")}|${o.message}`
      : `newdev ${o.message}`;
const urls = bw.normalizeBitwardenUrls("https://bw.example.com/sub");

const tokenBodies = [
  [200, '{"access_token":"at1","refresh_token":"rt1","expires_in":7200,"Key":"2.k","Kdf":0,"KdfIterations":600000}'],
  [200, '{"access_token":"at2","expires_in":3599.5,"kdf":1,"kdfIterations":3,"kdfMemory":64,"kdfParallelism":4}'],
  [200, '{"access_token":"at3","refresh_token":"","Key":"","kdf":1,"kdfIterations":3}'],
  [200, '{"access_token":"at4","kdf":1,"kdfIterations":3,"KdfMemory":2048}'],
  [200, '{"access_token":"at5","kdf":"0","Kdf":0,"kdfIterations":5000.0}'],
  [200, '{"access_token":"at6","Kdf":0,"KdfIterations":5000.5}'],
  [200, '{"access_token":"","error":"invalid_grant"}'],
  [400, '{"TwoFactorProviders":[0,1,"7",null,true,1.5],"TwoFactorProviders2":{"0":null}}'],
  [400, '{"TwoFactorProviders2":{"b":1,"10":{},"2":null,"a":0,"1":1}}'],
  [400, '{"error_description":"New Device Verification required","error":"device_error"}'],
  [400, '{"ErrorModel":{"Message":"Username or password is incorrect. Try again."},"error_description":"invalid_username_or_password"}'],
  [400, '{"error":"Invalid credentials"}'],
  [400, '{"ErrorModel":{"Message":""},"error_description":""}'],
  [400, "not json"],
  [500, ""],
  [404, '{"access_token":"x"}'],
  [200, "[1,2]"],
  [200, '{"access_token":"dup","access_token":"second"}'],
];
{
  const rows = [];
  for (const [status, body] of tokenBodies) {
    const seen = [];
    const r = runWith(bw.loginPassword(fakeHost(status, body, seen), urls, { email: " Alice@Example.com ", masterPasswordHash: "h+/=", deviceId: "dev-1", deviceName: "My Mac" }));
    rows.push([String(status), body, r.ok ? outcomeText(r.ok) : r.err]);
  }
  table("pp_token_answers", rows);
}
{
  const rows = [];
  const cases = [
    { email: " Alice@Example.com ", masterPasswordHash: "h+/=", deviceId: "dev 1", deviceName: "Mac ü" },
    { email: "a@b.c", masterPasswordHash: "h", deviceId: "d", deviceName: "n", twoFactorToken: " 123456 ", twoFactorProvider: "1" },
    { email: "a@b.c", masterPasswordHash: "h", deviceId: "d", deviceName: "n", twoFactorToken: " 123456 " },
    { email: "a@b.c", masterPasswordHash: "h", deviceId: "d", deviceName: "n", twoFactorToken: "", newDeviceOtp: " 987 " },
  ];
  for (const c of cases) {
    const seen = [];
    runWith(bw.loginPassword(fakeHost(200, "{}", seen), urls, c));
    rows.push([c.email, c.masterPasswordHash, c.deviceId, c.deviceName, c.twoFactorProvider ?? "", c.twoFactorToken ?? "", c.newDeviceOtp ?? "", reqText(seen[0])]);
  }
  table("pp_login_requests", rows);
  const rows2 = [];
  {
    const seen = [];
    runWith(bw.loginApiKey(fakeHost(200, "{}", seen), urls, { clientId: " user.abc ", clientSecret: " s3cr3t&= ", deviceId: "d", deviceName: "n" }));
    rows2.push(["api", reqText(seen[0])]);
  }
  {
    const seen = [];
    runWith(bw.refreshAccessToken(fakeHost(200, "{}", seen), urls, "rt/+="));
    rows2.push(["refresh", reqText(seen[0])]);
  }
  {
    const seen = [];
    runWith(bw.prelogin(fakeHost(200, "{}", seen), urls, ' "Q"@Example.COM '));
    rows2.push(["prelogin", reqText(seen[0])]);
  }
  {
    const seen = [];
    runWith(bw.syncVault(fakeHost(200, "{}", seen), urls, "tok", userKey));
    rows2.push(["sync", reqText(seen[0])]);
  }
  table("pp_other_requests", rows2);
}
{
  const rows = [];
  for (const [status, body] of [
    [200, '{"kdf":0,"kdfIterations":600000}'], [200, '{"Kdf":1,"KdfIterations":3,"KdfMemory":64,"KdfParallelism":4}'],
    [200, '{"kdf":1,"kdfIterations":3}'], [200, '{"kdf":2,"kdfIterations":3}'], [200, '{"kdf":0,"kdfIterations":100}'],
    [200, "[]"], [200, "nope"], [404, "{}"], [500, '{"kdf":0,"kdfIterations":600000}'], [299, '{"kdf":0,"kdfIterations":5000}'],
    [200, '{"kdf":1,"kdfIterations":64,"kdfMemory":1024,"kdfParallelism":16}'], [200, '{"kdf":1,"kdfIterations":3,"kdfMemory":16.5}'],
  ]) {
    const r = runWith(bw.prelogin(fakeHost(status, body, []), urls, "a@b.c"));
    rows.push([String(status), body, r.ok ? `ok ${kdfText(r.ok)}` : r.err]);
  }
  table("pp_prelogin_answers", rows);
}
{
  const rows = [];
  for (const [status, body] of [
    [200, '{"access_token":"a","refresh_token":"r","expires_in":60}'], [200, '{"access_token":"","refresh_token":""}'],
    [200, '{"refresh_token":"r"}'], [401, '{"access_token":"a"}'], [404, ""], [503, ""], [200, "x"], [204, '{"access_token":"a"}'], [500, ""], [499, ""],
  ]) {
    const r = runWith(bw.refreshAccessToken(fakeHost(status, body, []), urls, "rt"));
    rows.push([String(status), body, r.ok ? `ok ${r.ok.accessToken}|${r.ok.refreshToken ?? "-"}|${String(r.ok.expiresIn)}` : r.err]);
  }
  table("pp_refresh_answers", rows);
}

// ── A vault synced ──
const itemText = (it) =>
  [it.id, th(it.name), it.cipherType, it.kind, it.folderId ?? "-", it.username === undefined ? "-" : th(it.username),
    it.password === undefined ? "-" : th(it.password), it.totp === undefined ? "-" : th(it.totp), it.uris.map(th).join(";"),
    (it.uriRules ?? []).map((r) => `${th(r.uri)}~${r.match === null ? "-" : r.match}`).join(";"),
    it.sshPrivateKey === undefined ? "-" : th(it.sshPrivateKey), it.sshPublicKey === undefined ? "-" : th(it.sshPublicKey)].join("|");
const itemKeyEnc = bwc.encryptEncString(itemKeyRaw, userKey, nextIv());
const ciphers = [
  { id: "i1", type: 1, name: es("GitHub"), folderId: "f1", login: { username: es("alice"), password: es("pw1"), totp: es("JBSWY3DPEHPK3PXP"), uris: [{ uri: es("https://github.com/login"), match: null }, { uri: es("https://gist.github.com"), match: 1 }, { uri: "", match: 0 }, { uri: es(""), match: 0 }, null, { uri: es("api.github.com"), match: 7 }] } },
  { id: "i2", type: 1, name: es("API token"), login: { password: es("tok-123"), uris: [{ uri: es("https://api.example.com"), match: 3 }] } },
  { id: "i3", type: 1, name: es("Org item"), organizationId: "org1", login: { password: es("x") } },
  { id: "i4", type: 1, name: es("Deleted"), deletedDate: "2026-01-01", login: { password: es("x") } },
  { id: "i5", type: 1, name: es("No password"), login: { username: es("u") } },
  { id: "i6", type: 1, name: es("Item keyed", itemKey), key: itemKeyEnc, login: { username: es("ik", itemKey), password: es("ikpw", itemKey), uris: [{ uri: es("https://ik.example.com", itemKey), match: 0 }] } },
  { id: "i7", type: 1, name: es("Bad item key"), key: es(seq(32, 1, 1)), login: { password: es("x") } },
  { id: "i8", type: 1, name: "2.garbage|x|y", login: { password: es("x") } },
  { id: "i9", type: 5, name: es("Deploy key"), folderId: "f2", sshKey: { privateKey: es("-----BEGIN OPENSSH PRIVATE KEY-----"), publicKey: es("ssh-ed25519 AAAA") } },
  { id: "i10", type: 5, name: es("SSH no private"), sshKey: { publicKey: es("ssh-ed25519 BBBB") } },
  { id: "", type: 1, name: es("No id"), login: { password: es("x") } },
  { id: "i11", type: 2, name: es("Secure note") },
  { id: "i12", type: 1, name: es("Login no object"), login: "nope" },
  { id: "i13", type: 1, name: es("Corrupt password"), login: { password: es("x").replace(/.$/, "A") } },
  { id: "i14", type: 1, name: es("Org empty"), organizationId: "", deletedDate: null, folderId: "", login: { username: es(""), password: es("p14") } },
  { id: "i15", type: 1.0, name: es("Gitlab"), login: { password: es("p15"), uris: [{ uri: es("gitlab.com:8443"), match: 0 }] } },
  { id: "i16", type: 1, name: es("github enterprise"), login: { password: es("p16"), uris: [{ uri: es("https://code.github.com"), match: 0 }] } },
  { id: 17, type: 1, name: es("Numeric id"), login: { password: es("x") } },
  { id: "i18", type: 1, name: es("Org zero"), organizationId: 0, login: { password: es("x") } },
  { id: "i19", type: 1, name: es("github.com"), login: { password: es("p19") } },
  { id: "i20", type: 1, name: es("Ünïcode Bank ΣΟΦΟΣ"), folderId: "f6", login: { username: es("ü"), password: es("p20") } },
  { id: "i21", type: 1, name: es("İzmir"), folderId: "f6", login: { password: es("p21") } },
  "not an object",
];
const folders = [
  { id: "f1", name: es("Work") }, { id: "f2", name: es(" work ") }, { id: "f3", name: es("Personal") }, { id: "", name: es("NoId") },
  { id: "f4", name: es("") }, { id: "f5", name: "2.bad|bad|bad" }, { id: "f6", name: es(" ÉQUIPE Ω ") }, 7,
];
const policies = [
  { type: 16, enabled: false, data: { uriMatchDetection: 3 } },
  { type: 16, enabled: true, data: { uriMatchDetection: 9 } },
  { type: 15, enabled: true, data: { uriMatchDetection: 2 } },
  { type: 16, enabled: true, data: { uriMatchDetection: 1 } },
];
const syncBodies = [
  [200, JSON.stringify({ profile: { key: "2.pk", email: "alice@example.com" }, ciphers, folders, policies })],
  [200, JSON.stringify({ ciphers: "x", folders: null, policies: {} })],
  [200, JSON.stringify({ profile: [], ciphers: [], policies: [{ type: 16, enabled: true, data: { uriMatchDetection: 0 } }] })],
  [401, "{}"], [404, "{}"], [500, "{}"], [200, "nope"],
];
let synced;
{
  const rows = [];
  for (const [status, body] of syncBodies) {
    const r = runWith(bw.syncVault(fakeHost(status, body, []), urls, "tok", userKey));
    if (r.ok && !synced) synced = r.ok;
    rows.push([String(status), body, r.ok
      ? `ok ${r.ok.protectedKey}|${r.ok.email}|${r.ok.policyDefaultMatch ?? "-"}\n${r.ok.folders.map((f) => `${f.id}=${th(f.name)}`).join(",")}\n${r.ok.items.map(itemText).join("\n")}`
      : r.err]);
  }
  table("pp_sync_answers", rows);
}
{
  const rows = [];
  for (const q of [
    { name: "github" }, { name: " GitHub " }, { uri: "https://github.com/x" }, { uri: "github.com" }, { uri: "http://GIST.github.com:443/a?b#c" },
    { name: "git", uri: "github.com" }, { name: "token", kind: "token" }, { name: "a", kind: "login" }, { name: "key", kind: "ssh_key" },
    { name: "" }, {}, { uri: "" }, { uri: "example.com" }, { uri: "api.example.com" }, { uri: "ik.example.com", kind: "login" },
    { name: "i", kind: "token" }, { uri: "gitlab.com" }, { name: "deploy", kind: "token" }, { name: "github.com", uri: "github.com" }, { name: "ÜNÏCODE" }, { name: "σοφος" }, { name: "i̇zmir" }, { name: "İZMIR" },
  ]) {
    rows.push([q.name ?? "\u0001", q.uri ?? "\u0001", q.kind ?? "", bw.matchBitwardenItems(synced.items, q).map((i) => i.id).join(",")]);
  }
  table("pp_matches", rows);
  const rows2 = [];
  for (const f of [undefined, "", "  ", "work", " WORK ", "Personal", "nope", "équipe ω", "ÉQUIPE Ω"]) {
    rows2.push([f ?? "\u0001", bw.filterItemsByFolder(synced.items, synced.folders, f).map((i) => i.id).join(",")]);
  }
  table("pp_folders", rows2);
}

// ── Grants ──
{
  const rows = [];
  const box = (seed) => `x25519:${hex(x25519.getPublicKey(seed))}`;
  for (const [toSeed, plain, ws, req, ephSeed, upper] of [
    [seq(32, 3, 1), '{"kind":"token","name":"gh","provider":"bitwarden","fields":{"value":"s3cr3t"}}', "ws1", "req-1", seq(32, 5, 2), false],
    [seq(32, 7, 9), "", "wé", "r", seq(32, 1, 200), true],
  ]) {
    const to = upper ? box(toSeed).replace(/[a-f]/g, (c) => c.toUpperCase()) : box(toSeed);
    const sealed = pc.sealPasswordSecret(to, enc(plain), pc.passwordGrantContext(ws, req), ephSeed);
    rows.push([hex(toSeed), to, plain, ws, req, hex(ephSeed), sealed]);
  }
  table("pp_seals", rows);
  const rows2 = [];
  for (const to of ["x25519:" + "00".repeat(32), "x25519:" + "0".repeat(63), "x25519:zz" + "00".repeat(31), "ed25519:" + "00".repeat(32), "x25519:" + "00".repeat(31), "x25519:01" + "00".repeat(31)]) {
    rows2.push([to, errOf(() => `ok ${pc.sealPasswordSecret(to, enc("p"), "ctx", seq(32, 1, 1))}`)]);
  }
  table("pp_seal_refusals", rows2);
  // A secret made, written as JSON, sealed and opened: what the station takes is what was made.
  const secrets = [];
  for (const [kind, name, provider, fields] of [
    ["login", "GitHub \"main\" ✓", "bitwarden", [["username", "alice"], ["password", "p\\w\n\u0001\u2028end"]]],
    ["token", "api-key", "typed", [["value", "tok/+=🔑"]]],
    ["token", "", "typed", [["value", "a name is wanted"]]],
    ["ssh_key", "deploy", "1password", [["private_key", "-----BEGIN-----\r\nabc\u007f"]]],
  ]) {
    const secret = { kind, name, provider, fields: Object.fromEntries(fields) };
    const text = JSON.stringify(secret);
    const toSeed = seq(32, 13, 5);
    const sealed = pc.sealPasswordSecret(`x25519:${hex(x25519.getPublicKey(toSeed))}`, enc(text), pc.passwordGrantContext("ws9", name), seq(32, 17, 3));
    secrets.push([kind, name, provider, fields.map(([k, v]) => `${k}=${v}`).join("\u0000"), text, hex(toSeed), sealed]);
  }
  table("pp_secrets", secrets);
  const rows3 = [];
  const grant = { v: 1, ws: "ws1", request: "req-1", provider: "bitwarden", matchedName: "GitHub ✓", mode: "env", hosts: ["api.github.com", "*.github.com"], scope: "once", exp: 1767225900, secret: "AAAA", at: 1767225600 };
  rows3.push(["grant", hex(pc.signedPasswordBytes(grant, pc.PASSWORD_TAG.grant))]);
  rows3.push(["deny", hex(pc.signedPasswordBytes({ v: 1, ws: "ws1", request: "req-1", at: 1767225600 }, pc.PASSWORD_TAG.deny))]);
  rows3.push(["deny-reason", hex(pc.signedPasswordBytes({ v: 1, ws: "ws1", request: "req-1", reason: "nope", at: 1767225600 }, pc.PASSWORD_TAG.deny))]);
  rows3.push(["grant-with-sig", hex(pc.signedPasswordBytes({ ...grant, sig: { key: "k", alg: "Ed25519", sig: "00" } }, pc.PASSWORD_TAG.grant))]);
  rows3.push(["context", th(pc.passwordGrantContext("ws1", "req-1"))]);
  table("pp_signed", rows3);
}

// ── Sites ──
{
  const rows = [];
  for (const uri of [
    "https://github.com/login", "HTTP://GitHub.COM:80/x", "github.com", "github.com:443", "github.com:8443/a", "[::1]:8080",
    "https://[::1]/", "ftp://github.com", "mailto:a@b.c", "javascript:alert(1)", "androidapp://com.x", "https://bücher.de/",
    "https://xn--bcher-kva.de", "https://user:pw@site.example.com:8443/", "https://site.example.com.", "https://site..example.com",
    "https://-bad.example.com", "https://a_b.example.com", "https://1.2.3.4/", "https://01.2.3.4/", "https://1.2.3.256/",
    "https://0x7f.1/", "https://example.123/", "https://EXAMPLE.com%2e", "https://exa%6dple.com/", "  https://x.y.z  ", "",
    "localhost:3000", "http://localhost", "https://" + "a".repeat(64) + ".com", "https://" + "a.".repeat(130) + "com",
    "x:1", "x:", "a/b:1", "[v]:1", "[]:1", "https://a.b.c\\d", "HTTPS://Example.COM?q#f", "//example.com", "example.com/path:80",
  ]) {
    rows.push([uri, sm.hostOf(uri) ?? "\u0001"]);
  }
  table("pp_hosts", rows);
  const rows2 = [];
  for (const s of [
    "https://github.com", "https://GitHub.com", "https://github.com/", "https://github.com:443", "https://github.com:8443",
    "http://localhost:3000", "http://127.0.0.1", "http://example.com", "https://1.2.3.4", "https://[::1]", "https://a\\b",
    "https://github.com:0", "https://github.com:65536", "https://github.com:080", "https://xn--bcher-kva.de", "https://bücher.de",
    "ftp://github.com", "https://user@github.com", "https://github.com.", "http://localhost:80", "https://example.123",
    "https://example.12a", "https://123", "https://1.2.3", "https://a-.com", "https://-a.com", "https://a--b.com",
  ]) {
    const o = sm.parseCanonicalOrigin(s);
    rows2.push([s, o ? `${o.scheme}|${o.hostname}|${o.port}|${o.hostPort}|${o.origin}` : "\u0001"]);
  }
  table("pp_origins", rows2);
  const rows3 = [];
  const pairs = [
    ["https://github.com/login", 0, "https://github.com"], ["https://github.com/login", 0, "https://gist.github.com"],
    ["https://github.com/login", 1, "https://gist.github.com"], ["https://github.com", 1, "https://github.com"],
    ["https://github.com:8443", 1, "https://github.com:8443"], ["https://github.com:443", 1, "https://github.com"],
    ["github.com:443", 1, "https://github.com"], ["github.com", 1, "https://github.com"], ["https://alice.github.io", 0, "https://bob.github.io"],
    ["https://alice.github.io", 0, "https://alice.github.io"], ["https://google.com", 0, "https://script.google.com"],
    ["https://script.google.com", 0, "https://google.com"], ["https://accounts.google.com", 0, "https://mail.google.com"],
    ["https://a.co.uk", 0, "https://b.co.uk"], ["https://x.a.co.uk", 0, "https://y.a.co.uk"], ["https://1.2.3.4", 0, "https://1.2.3.4"],
    ["https://1.2.3.4", 0, "https://1.2.3.5"], ["http://localhost:3000", 0, "http://localhost:4000"],
    ["https://foo.unknowntld", 0, "https://bar.foo.unknowntld"], ["https://compute.amazonaws.com", 0, "https://x.compute.amazonaws.com"],
    ["https://www.ck", 0, "https://a.www.ck"], ["https://bücher.de", 0, "https://xn--bcher-kva.de"], ["https://github.com", 0, "http://github.com"],
    ["https://github.com", 0, "not a site"], ["mailto:x", 0, "https://github.com"],
  ];
  for (const [uri, m, site] of pairs) rows3.push([uri, String(m), site, String(sm.ruleMayFill({ uri, match: m }, site))]);
  table("pp_fills", rows3);
  const rows4 = [];
  const ruleSets = [
    [[{ uri: "https://github.com", match: 2 }, { uri: " https://github.com/x ", match: null }], 0],
    [[{ uri: "https://github.com", match: 4 }, { uri: "https://other.com", match: 1 }, { uri: "  ", match: 0 }], 0],
    [[{ uri: "https://gist.github.com", match: null }], 1], [[{ uri: "https://gist.github.com", match: null }], 0],
    [[{ uri: "https://gist.github.com", match: null }], 5], [[{ uri: "https://github.com", match: 5 }, { uri: "github.com", match: 1 }], 0],
    [[], 0],
  ];
  for (const [rules, fb] of ruleSets) {
    const r = sm.matchSiteUri("https://github.com", rules, fb);
    rows4.push([rules.map((x) => `${x.uri}~${x.match === null ? "-" : x.match}`).join("\n"), String(fb), r ? `${r.uri}|${r.match}` : "\u0001"]);
  }
  table("pp_site_rules", rows4);
}

// ── One-time codes ──
{
  const rows = [];
  const fields = [
    "JBSWY3DPEHPK3PXP", "jbsw y3dp-ehpk 3pxp", "JBSWY3DPEHPK3PXP====", "JBSWY3DPEHPK3PX", "JBSWY3DPEHPK3PX1", "JB=SWY3DPEHPK3PXP", "", "  ",
    "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "MZXW6===", "MZXW6YQ=", "MZXW6YTB", "MZXW6YTBOI======", "MZXW6YTBOI=====", "MZXW6YTBOJ======",
    "otpauth://totp/Example:alice@google.com?secret=JBSWY3DPEHPK3PXP&issuer=Example",
    "OTPAUTH://TOTP/x?SECRET=JBSWY3DPEHPK3PXP&ALGORITHM=sha256&DIGITS=8&PERIOD=60",
    "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm=SHA512&digits=8",
    "otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=9",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=5", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=0",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=3601", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=7.0",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=0x1e", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=%207%20",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=MD5",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&secret=MZXW6YTB", "otpauth://totp/x?secret=JBSW%59%33DPEHPK3PXP",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&x=%E0%A4%A", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&x=%ED%A0%80",
    "otpauth://totp/x?secret=JBSWY3DP+EHPK3PXP", "otpauth://totp?secret=JBSWY3DPEHPK3PXP", "otpauth:///x?secret=JBSWY3DPEHPK3PXP",
    "otpauth:totp/x?secret=JBSWY3DPEHPK3PXP", "otpauth://totp/x#?secret=JBSWY3DPEHPK3PXP", "otpauth://totp/a/b/c?secret=JBSWY3DPEHPK3PXP",
    "steam://ABCDEFGH", "otpauth://totp/x?period=30&digits=6", "otpauth://totp/x?secret=jbswy3dpehpk3pxp&period=1e1",
    "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=+6", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=6.5",
    "otpauth://totp/x?&&secret=JBSWY3DPEHPK3PXP&&", "otpauth://totp/x?secret", "MZXW6YTBOI ", "ſ", "ﬀ",
    "MZXW6YTB\u{1DF95}", "MZXW6Y\u{1DF95}", "MZXW6YSS", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=\u017fha256", "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=s\u0131a1",
  ];
  for (const f of fields) {
    for (const now of [0, 59, 1111111109, 1234567890, 2000000000, 20000000000, -1, -31, -30]) {
      rows.push([f, String(now), totp.totpCode(f, now) ?? "\u0001"]);
    }
  }
  table("pp_totp", rows);
  const rows2 = [];
  for (const t of ["", "A", "AA", "AAA", "AAAA", "AAAAA", "AAAAAAA", "AAAAAAAA", "MY======", "MZ======", "MZXQ====", "MZXQ===", "mzxq", "ß", "ﬁ", "-", "a-b"]) {
    const b = totp.base32Bytes(t);
    rows2.push([t, b ? hex(b) : "\u0001"]);
  }
  table("pp_base32", rows2);
}

// ── Bitwarden write primitives (SSH key fingerprints + create-cipher bodies) ──
{
  const fps = [];
  for (const pk of [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@host",
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
    "not-a-key",
    "ssh-ed25519 !!!invalid!!!",
    "",
  ]) {
    fps.push([pk, bw.sshKeyFingerprint(pk) ?? "\u0001"]);
  }
  table("pp_ssh_fp", fps);

  const uk = { encKey: seq(32, 11, 5), macKey: seq(32, 23, 7) };
  const detRand = () => {
    let n = 1;
    return (buf) => {
      buf.set(seq(buf.length, (n++) * 17, 3));
    };
  };
  const createCases = [
    ["login", {
      name: "GitHub",
      kind: "login",
      folderId: "f-1",
      username: "alice",
      password: "s3cr3t",
      totp: "JBSWY3DPEHPK3PXP",
      uri: "https://github.com/login",
      uris: ["https://github.com/login", "https://api.github.com"],
      notes: "OAuth",
      customFields: [{ name: "Env", value: "prod", hidden: false }, { name: "Secret", value: "tok", hidden: true }],
    }],
    ["login_dedupe_trim", {
      name: "GitHub Staging",
      kind: "login",
      username: "bob",
      password: "pw",
      totp: "  JBSWY3DPEHPK3PXP  ",
      uri: " https://primary.example.com ",
      uris: ["https://secondary.example.com", "https://primary.example.com", "  "],
    }],
    ["token", { name: "CF Token", kind: "token", password: "cf-tok", uri: "https://api.cloudflare.com" }],
    ["note", { name: "Recovery Note", kind: "note", notes: "line1\nline2" }],
    ["ssh_key", {
      name: "Prod Key",
      kind: "ssh_key",
      sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
      sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl deploy",
      notes: "server",
    }],
  ];
  const creates = [];
  for (const [label, input] of createCases) {
    const body = bw.buildCreateCipherBody(input, uk, detRand());
    creates.push([label, JSON.stringify(body)]);
  }
  table("pp_create_cipher", creates);
}

const out = `// Generated by \`node pion/client-core/scripts/gen-passwords-parity.mjs\` from \`client/core-ts/src/passwords\`; never edit.

${fns.join("\n")}`;
const file = path.join(root, "pion/client-core/packages/passwords/src/passwords_parity_data_test.pion");
if (check) {
  const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (now !== out) {
    console.error(`${path.relative(root, file)} is stale: run node pion/client-core/scripts/gen-passwords-parity.mjs`);
    process.exit(1);
  }
} else {
  fs.writeFileSync(file, out);
}
