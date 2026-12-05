#!/usr/bin/env node
// What the app carries of still.fail's other sources, held to them (the MoonBit app's scripts/strings and
// scripts/webassets.py, retired with it):
//   - the words: each package's five tables (packages/sfbase and packages/settings, src/00_init_order.pion: `zh`, `en`
//     as maps, `zh_tw_packed`, `ja_packed`, `ko_packed` as one string, `\u{1f}` between a key and its words, `\u{1e}`
//     between entries), each key's words what client/i18n/catalog/<lang> says (a count's: the key's its `other`, the
//     key's `.one` its `one`), the five tables the same keys in the same order. The keys a package says are its
//     tables' own: a word is added by adding its key to the five tables (any words: this writes them), and changed in
//     the catalog alone.
//   - the web's own files a page of the app's carries (packages/sfbase/src/00_init_order.pion, each as `#|` lines):
//     viz_css web/src/viz/viz.css, viz_bridge web/src/viz/bridge.js, viz_components web/src/viz/components.js,
//     page_js pion/app/assets/preview/page.js, viz_icons design/icons/*.svg (each one's inside by its name, as JSON).
//
//   node pion/app/scripts/gen-carried.mjs          writes what differs (a key a catalog has no words for: fails, nothing written)
//   node pion/app/scripts/gen-carried.mjs --check  fails, saying what differs (scripts/check.sh)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// (--root DIR: another checkout's, as its test runs it on a copy)
const rootAt = process.argv.indexOf("--root");
const ROOT = rootAt > 0 ? path.resolve(process.argv[rootAt + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const A = path.join(ROOT, "pion/app");
const check = process.argv.includes("--check");
const LANGS = [
  ["zh", "zh", false],
  ["zh_tw", "zh-TW", true],
  ["en", "en", false],
  ["ja", "ja", true],
  ["ko", "ko", true],
];
const PACKAGES = ["packages/sfbase", "packages/settings"];
const WEB = [
  ["viz_css", "web/src/viz/viz.css"],
  ["viz_bridge", "web/src/viz/bridge.js"],
  ["viz_components", "web/src/viz/components.js"],
  ["page_js", "pion/app/assets/preview/page.js"],
];

const problems = [];
// (what nothing here may write over: a key the tables say that a catalog has no words for, a table not found or not
// the others' keys; it fails either way, nothing written)
const fatal = [];

function catalog(lang) {
  const dir = path.join(ROOT, "client/i18n/catalog", lang);
  const all = new Map();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))) all.set(k, v);
  }
  return all;
}

// the catalog's words for a table's key (a count's other, or its .one), or undefined
function wordsOf(cat, key) {
  const v = cat.get(key);
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof v.other === "string") return v.other;
  if (key.endsWith(".one")) {
    const c = cat.get(key.slice(0, -4));
    if (c && typeof c === "object" && typeof c.one === "string") return c.one;
  }
  return undefined;
}

// a Pion string literal's body (from just after its opening quote): [text, index after its closing quote]
function unquote(s, i) {
  let out = "";
  for (;;) {
    const c = s[i];
    if (c === undefined) throw new Error("a string literal not closed");
    if (c === '"') return [out, i + 1];
    if (c !== "\\") {
      const cp = s.codePointAt(i);
      out += String.fromCodePoint(cp);
      i += cp > 0xffff ? 2 : 1;
      continue;
    }
    const e = s[i + 1];
    if (e === "u" && s[i + 2] === "{") {
      const end = s.indexOf("}", i);
      out += String.fromCodePoint(parseInt(s.slice(i + 3, end), 16));
      i = end + 1;
    } else {
      out += { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"' }[e] ?? (() => { throw new Error(`escape \\${e}`); })();
      i += 2;
    }
  }
}

const body = (s) => s.replace(/[\\"\n\t\r]/g, (c) => ({ "\\": "\\\\", '"': '\\"', "\n": "\\n", "\t": "\\t", "\r": "\\r" })[c]);

// a table's line: [prefix, entries [[key, words]], packed]
function readTable(line, ident, packed) {
  if (packed) {
    const pre = `let ${ident}_packed : String = "`;
    const [text] = unquote(line, pre.length);
    return text === "" ? [] : text.split("\u{1e}").map((e) => e.split("\u{1f}"));
  }
  const pre = `let ${ident} : mbt_compat::OrderedMap[String, String] = mbt_compat::ordered_map_from_array([`;
  const entries = [];
  let i = pre.length;
  while (line[i] === "(") {
    const [k, a] = unquote(line, i + 2);
    const [v, b] = unquote(line, a + 3);
    entries.push([k, v]);
    i = b + 1;
    if (line.slice(i, i + 2) === ", ") i += 2;
  }
  return entries;
}

function writeTable(ident, packed, entries) {
  if (packed) return `let ${ident}_packed : String = "${entries.map(([k, v]) => body(k) + "\\u{1f}" + body(v)).join("\\u{1e}")}"`;
  return `let ${ident} : mbt_compat::OrderedMap[String, String] = mbt_compat::ordered_map_from_array([${entries
    .map(([k, v]) => `("${body(k)}", "${body(v)}")`)
    .join(", ")}])`;
}

const cats = new Map(LANGS.map(([, dir]) => [dir, catalog(dir)]));
const files = new Map();
const lines = (rel) => {
  if (!files.has(rel)) files.set(rel, fs.readFileSync(path.join(A, rel), "utf8").split("\n"));
  return files.get(rel);
};

for (const pkg of PACKAGES) {
  const rel = `${pkg}/src/00_init_order.pion`;
  const ls = lines(rel);
  let keys = null;
  for (const [ident, dir, packed] of LANGS) {
    const head = packed ? `let ${ident}_packed : String = "` : `let ${ident} : mbt_compat::OrderedMap[String, String] = `;
    const at = ls.findIndex((l) => l.startsWith(head));
    if (at < 0) { fatal.push(`${rel}: no ${ident} table`); continue; }
    const have = readTable(ls[at], ident, packed);
    // (the five the same keys: a count's .one only where its language has one)
    const base = have.map(([k]) => k).filter((k) => !(k.endsWith(".one") && have.some(([b]) => b === k.slice(0, -4))));
    if (keys === null) keys = base;
    else if (base.join("\n") !== keys.join("\n")) fatal.push(`${rel}: ${ident}'s keys are not zh's (the five tables say the same keys, in one order)`);
    const cat = cats.get(dir);
    const want = [];
    for (const k of base) {
      const w = wordsOf(cat, k);
      if (w === undefined) { fatal.push(`client/i18n/catalog/${dir} has no words for ${k} (${rel}): put them in the catalog, or take the key out of the five tables`); continue; }
      want.push([k, w]);
      const c = cat.get(k);
      if (c && typeof c === "object" && typeof c.one === "string") want.push([k + ".one", c.one]);
    }
    const line = writeTable(ident, packed, want);
    if (line !== ls[at]) {
      const old = new Map(have);
      const differ = want.filter(([k, v]) => old.get(k) !== v).map(([k]) => k).slice(0, 5);
      problems.push(`${rel}: ${ident} is not what client/i18n/catalog/${dir} says${differ.length ? ` (${differ.join(", ")}…)` : ""}`);
      ls[at] = line;
    }
  }
}

{
  const rel = "packages/sfbase/src/00_init_order.pion";
  const ls = lines(rel);
  const block = (name, text) => {
    const at = ls.indexOf(`pub let ${name} : String =`);
    if (at < 0) { fatal.push(`${rel}: no ${name}`); return; }
    let end = at + 1;
    while (end < ls.length && ls[end].startsWith("#|")) end++;
    const want = text.split("\n").map((l) => "#|" + l);
    if (ls.slice(at + 1, end).join("\n") !== want.join("\n")) {
      problems.push(`${rel}: ${name} is not what its file says`);
      ls.splice(at + 1, end - at - 1, ...want);
    }
  };
  for (const [name, src] of WEB) block(name, fs.readFileSync(path.join(ROOT, src), "utf8").replace(/\n$/, ""));
  const icons = {};
  const folder = path.join(ROOT, "design/icons");
  for (const f of fs.readdirSync(folder).filter((n) => n.endsWith(".svg")).sort()) {
    const m = /<svg[^>]*>([\s\S]*)<\/svg>/.exec(fs.readFileSync(path.join(folder, f), "utf8"));
    icons[f.slice(0, -4)] = (m ? m[1] : "").replace(/\s+/g, " ").trim();
  }
  // (as Python's json.dumps(ensure_ascii=False, separators=(",", ":")): no `<` for a <script> element)
  block("viz_icons", JSON.stringify(icons).replace(/</g, "\\u003c"));
}

if (fatal.length) {
  for (const p of fatal) console.error(`gen-carried: ${p}`);
  console.error("gen-carried: nothing written");
  process.exit(1);
}
if (problems.length) {
  for (const p of problems) console.error(`gen-carried: ${p}`);
  if (check) {
    console.error("gen-carried: change the catalog or the web's file, then node pion/app/scripts/gen-carried.mjs");
    process.exit(1);
  }
  for (const [rel, ls] of files) fs.writeFileSync(path.join(A, rel), ls.join("\n"));
  console.log("gen-carried: written");
} else console.log("gen-carried: current");
