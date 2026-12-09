// Writes this package's parity_vectors_test.pion from client/core-ts/src/pair.ts on the real @noble/curves it imports
// (client/core-ts's node_modules, after `pnpm install` there):
//   node pion/rules/packages/pair/gen-vectors.ts && pionc fmt pion/rules/packages/pair
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as pair from "../../../../client/core-ts/src/pair.ts";

const core = createRequire(new URL("../../../../client/core-ts/package.json", import.meta.url));
const { expand_message_xmd } = await import(core.resolve("@noble/curves/abstract/hash-to-curve.js"));
const { ristretto255_hasher } = await import(core.resolve("@noble/curves/ed25519.js"));
const { sha512 } = await import(core.resolve("@noble/hashes/sha2.js"));

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const utf8 = (s: string) => new TextEncoder().encode(s);
// deterministic "random" bytes: sha512 chain of a label
function stream(label: string) {
  let ctr = 0;
  return (into: Uint8Array) => {
    let off = 0;
    while (off < into.length) {
      const h = createHash("sha512").update(`${label}/${ctr++}`).digest();
      const n = Math.min(h.length, into.length - off);
      into.set(h.subarray(0, n), off);
      off += n;
    }
  };
}
const fixed = (bytes: Uint8Array[]) => { let i = 0; return (into: Uint8Array) => { into.set(bytes[i++]!); }; };
const pstr = (s: string) => JSON.stringify(s).replace(/\\u([0-9a-f]{4})/g, (_m, h) => "\\u{" + parseInt(h, 16).toString(16) + "}").replace(/\\f/g, "\\u{c}").replace(/\\b/g, "\\u{8}");
const out: string[] = [];
out.push("///| Cross-implementation vectors made by `client/core-ts/src/pair.ts` on `@noble/curves` 2.4.0, written by");
out.push("///| `gen-vectors.ts` beside this file. Each Pion end must give the same session, generator, shares and MACs byte for byte.");
out.push("");
out.push("import \"crypto\"\n");
out.push("fn hx(s : String) -> Bytes {\n  match crypto::hex_to_bytes(s) {\n    Some(b) => b\n    None => panic(\"hx: not hex\")\n  }\n}\n");
out.push("fn hex_of(b : Bytes) -> String {\n  let d = \"0123456789abcdef\"\n  let sb = StringBuilder::new()\n  let mut i = 0\n  while i < b.length() {\n    sb.write_byte(d.code_unit_at(b[i].to_int() >> 4).to_byte())\n    sb.write_byte(d.code_unit_at(b[i].to_int() & 15).to_byte())\n    i = i + 1\n  }\n  sb.to_string()\n}\n");
out.push("fn want_eq(what : String, got : Bytes, want : String) -> Unit {\n  let g = hex_of(got)\n  if g != want {\n    panic(what + \": \" + g + \" != \" + want)\n  }\n}\n");
out.push("fn fixed_random(chunks : Array[String]) -> (Int) -> Bytes {\n  let mut at = 0\n  fn(n : Int) -> Bytes {\n    let b = hx(chunks[at])\n    at = at + 1\n    if b.length() != n {\n      panic(\"fixed_random: asked for another length\")\n    }\n    b\n  }\n}\n");

// expand_message_xmd
const xmd: [string, string, number][] = [["", "QUUX-V01-CS02-with-expander-SHA512-256", 32], ["abc", "QUUX-V01-CS02-with-expander-SHA512-256", 32], ["abcdef0123456789", "stillfail-pair/1", 64], ["a512_" + "a".repeat(512), "QUUX-V01-CS02-with-expander-SHA512-256", 128], ["x", "D".repeat(300), 200]];
out.push("fn xmd(msg : Bytes, dst : Bytes, len : Int) -> Bytes {\n  match crypto::expand_message_xmd_sha512(msg, dst, len) {\n    Ok(b) => b\n    Err(_) => panic(\"xmd refused\")\n  }\n}\n");
out.push("fn h2c(msg : Bytes, dst : Bytes) -> crypto::Ristretto255Point {\n  match crypto::ristretto255_hash_to_group(msg, dst) {\n    Ok(p) => p\n    Err(_) => panic(\"hash_to_group refused\")\n  }\n}\n");
out.push('test "expand_message_xmd_sha512 matches noble" {');
for (const [m, d, n] of xmd) out.push(`  want_eq("xmd", xmd(${pstr(m)}.to_bytes(), ${pstr(d)}.to_bytes(), ${n}), "${hex(expand_message_xmd(utf8(m), utf8(d), n, sha512))}")`);
out.push("}\n");

// hash_to_curve
out.push('test "ristretto255_hash_to_group matches noble ristretto255_hasher" {');
for (const [m, d] of [["", "stillfail-pair/1"], ["abc", "QUUX-V01-CS02-with-ristretto255_XMD:SHA-512_R255MAP_RO_"], ["中文 emoji 🙂", "stillfail-pair/1"]] as const)
  out.push(`  want_eq("h2c", h2c(${pstr(m)}.to_bytes(), ${pstr(d)}.to_bytes()).encode(), "${hex(ristretto255_hasher.hashToCurve(utf8(m), { DST: d }).toBytes())}")`);
out.push("}\n");

// sessions
const sessions: [string, string, string[]][] = [
  ["a1b2", "c3d4", ["ws-b", "ws-a"]],
  ["", "", []],
  ["新设备", "受信任", ["工作区", "Zeta", "alpha", "😀x", "\uff21"]],
  ["n", "t", ["only"]],
];
out.push('test "pair_session matches pair.ts" {');
for (const [a, b, w] of sessions) out.push(`  want_eq("session", pair_session(${pstr(a)}, ${pstr(b)}, [${w.map(pstr).join(", ")}]), "${hex(pair.pairSession(a, b, w))}")`);
out.push("}\n");

// pair_code / typed_code
const codeIn = [[0, 0, 0, 0], [0xff, 0xf0, 0, 0], [0xff, 0xff, 0xff, 0xff], [0x12, 0x34, 0x56, 0x78], [0xff, 0xf1, 0x6f, 0x80], [0xff, 0xf1, 0x6f, 0x7f]].map((x) => new Uint8Array(x));
out.push('test "pair_code matches pair.ts, drawing again past the last whole million" {');
for (let i = 0; i < codeIn.length; i++) {
  const seq = codeIn.slice(i).concat([new Uint8Array([1, 2, 3, 4])]);
  const c = pair.pairCode(fixed(seq));
  out.push(`  if pair_code(fixed_random([${seq.map((s) => '"' + hex(s) + '"').join(", ")}])) != "${c}" { panic("pair_code ${i}") }`);
}
out.push("}\n");
const typed = ["123456", " 123-456 ", "12 34 56", "１２３４５６", "123\u2013456", "123\u2014456", "\u3000123456\u00a0", "12345", "1234567", "12345a", "", "１２３ ４５６", "123\u2212456", "123\ufeff456", "123\u2028456", "\t1\n2\r3\v4\f5 6", "۱۲۳۴۵۶", "123_456"];
out.push('test "typed_code matches pair.ts" {');
for (const t of typed) {
  const r = pair.typedCode(t);
  out.push(`  match typed_code(${pstr(t).replace(/\\u([0-9a-f]{4})/g, "\\u{$1}")}) {`);
  out.push(r === null ? `    Some(c) => panic("typed ${JSON.stringify(t).replace(/["\\]/g, "")}: " + c)\n    None => ()` : `    Some(c) => if c != "${r}" { panic("typed: " + c) }\n    None => panic("typed none: ${r}")`);
  out.push("  }");
}
out.push("}\n");

// full exchanges
type Case = { name: string; codeNew: string; codeTrusted: string; sess: [string, string, string[]]; rn: string; rt: string; forceWide?: Uint8Array[] };
const cases: Case[] = [
  { name: "ascii", codeNew: "123456", codeTrusted: "123456", sess: sessions[0]!, rn: "n1", rt: "t1" },
  { name: "empty session", codeNew: "000000", codeTrusted: "000000", sess: sessions[1]!, rn: "n2", rt: "t2" },
  { name: "utf-8", codeNew: "987654", codeTrusted: "987654", sess: sessions[2]!, rn: "n3", rt: "t3" },
  { name: "wrong code", codeNew: "111111", codeTrusted: "111112", sess: sessions[3]!, rn: "n4", rt: "t4" },
  { name: "wide all ff", codeNew: "424242", codeTrusted: "424242", sess: sessions[0]!, rn: "n5", rt: "t5",
    forceWide: [new Uint8Array(64).fill(0xff), new Uint8Array(64).fill(0x7f)] },
  { name: "zero then l (redrawn)", codeNew: "135790", codeTrusted: "135790", sess: sessions[3]!, rn: "n6", rt: "t6",
    forceWide: [new Uint8Array(64), (() => { const b = new Uint8Array(64); b.set(Buffer.from("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010", "hex")); return b; })(), (() => { const b = new Uint8Array(64); b[0] = 1; return b; })(), new Uint8Array(64).fill(3)] },
];
for (const c of cases) {
  const session = pair.pairSession(...c.sess);
  const wides: Uint8Array[] = [];
  const rec = (src: (b: Uint8Array) => void) => (b: Uint8Array) => { src(b); wides.push(b.slice()); };
  let srcN: (b: Uint8Array) => void, srcT: (b: Uint8Array) => void;
  if (c.forceWide) {
    // new end draws from forceWide until a non-zero secret; trusted end from the rest
    const all = c.forceWide.slice();
    srcN = (b) => b.set(all.shift()!);
    srcT = (b) => b.set(all.shift()!);
  } else { srcN = stream(c.rn); srcT = stream(c.rt); }
  const wn: Uint8Array[] = [], wt: Uint8Array[] = [];
  const pn = pair.pakeStart(c.codeNew, session, (b) => { srcN(b); wn.push(b.slice()); });
  const pt = pair.pakeStart(c.codeTrusted, session, (b) => { srcT(b); wt.push(b.slice()); });
  const kn = pair.pakeKeys(pn, pt.share, "new");
  const kt = pair.pakeKeys(pt, pn.share, "trusted");
  const match = !!kn && !!kt && pair.sameMac(kn.mine, kt.theirs) && pair.sameMac(kt.mine, kn.theirs);
  out.push(`test "exchange: ${c.name}" {`);
  out.push(`  let session = pair_session(${pstr(c.sess[0])}, ${pstr(c.sess[1])}, [${c.sess[2].map(pstr).join(", ")}])`);
  out.push(`  want_eq("generator", pake_generator(${pstr(c.codeNew)}, session).encode(), "${hex(pn.generator.toBytes())}")`);
  out.push(`  let pn = pake_start(${pstr(c.codeNew)}, session, fixed_random([${wn.map((w) => '"' + hex(w) + '"').join(", ")}]))`);
  out.push(`  let pt = pake_start(${pstr(c.codeTrusted)}, session, fixed_random([${wt.map((w) => '"' + hex(w) + '"').join(", ")}]))`);
  out.push(`  want_eq("share new", pn.share(), "${hex(pn.share)}")`);
  out.push(`  want_eq("share trusted", pt.share(), "${hex(pt.share)}")`);
  out.push(`  let kn = match pake_keys(pn, pt.share(), New) {\n    Some(k) => k\n    None => panic("new end refused")\n  }`);
  out.push(`  let kt = match pake_keys(pt, pn.share(), Trusted) {\n    Some(k) => k\n    None => panic("trusted end refused")\n  }`);
  out.push(`  want_eq("new mine", kn.mine, "${hex(kn!.mine)}")`);
  out.push(`  want_eq("new theirs", kn.theirs, "${hex(kn!.theirs)}")`);
  out.push(`  want_eq("trusted mine", kt.mine, "${hex(kt!.mine)}")`);
  out.push(`  want_eq("trusted theirs", kt.theirs, "${hex(kt!.theirs)}")`);
  out.push(`  if same_mac(kn.mine, kt.theirs) != ${match} || same_mac(kt.mine, kn.theirs) != ${match} { panic("macs agree: want ${match}") }`);
  out.push("}\n");
}

// refused shares (pakeKeys → null)
{
  const session = pair.pairSession("a", "b", []);
  const p = pair.pakeStart("123456", session, stream("bad"));
  const wides: Uint8Array[] = []; const p2 = pair.pakeStart("123456", session, (b) => { stream("bad")(b); wides.push(b.slice()); });
  const bad = ["0000000000000000000000000000000000000000000000000000000000000000", // identity
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "0100000000000000000000000000000000000000000000000000000000000000",
    "26948d35ca62e643e26a83177332e6b6afeb9d08e4268b650f1f5bbd8d81d371", "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "e2f2ae0a6abc4e71a884a961c500515f58e30b6aa582dd8db6a65945e08d2d", "e2f2ae0a6abc4e71a884a961c500515f58e30b6aa582dd8db6a65945e08d2d7600", ""];
  out.push('test "refused shares: identity, not points, wrong lengths (pair.ts says null)" {');
  out.push(`  let p = pake_start("123456", pair_session("a", "b", []), fixed_random(["${hex(wides[0]!)}"]))`);
  out.push(`  want_eq("share", p.share(), "${hex(p.share)}")`);
  for (const b of bad) {
    const r = pair.pakeKeys(p2, Buffer.from(b, "hex"), "new");
    if (r !== null) throw new Error("expected null " + b);
    out.push(`  match pake_keys(p, hx("${b}"), New) {\n    Some(_) => panic("took ${b}")\n    None => ()\n  }`);
  }
  out.push("}\n");
}
writeFileSync(fileURLToPath(new URL("parity_vectors_test.pion", import.meta.url)), out.join("\n") + "\n");
