#!/usr/bin/env node
// What the app carries of still.fail's other sources, held to them (the MoonBit app's scripts/strings and
// scripts/webassets.py, retired with it):
//   - the words: each package's five tables (packages/sfbase and packages/settings, src/00_init_order.pion), one
//     string each beside the keys they share (`words_keys`, in their UTF-8 bytes' order: a key is found by halving
//     them): `zh_packed`, `en_packed`, `zh_tw_packed`, `ja_packed`, `ko_packed` say each key's words in its order, and a
//     count's of one after `\u{1f}` where its language has one (each key written once for all five, unpacked only as
//     its language is first said: sfbase's and settings' `lazy_words_table`). Each of the six is written one entry a
//     line, each ended by `\u{1e}` and joined by `+`, closed by a line `""` (pionc folds them into one string), so two
//     changes that add different keys touch different lines and merge as they are. Each key's words are what
//     client/i18n/catalog/<lang> says (a count's: its `other`, then its `one`). A word is added by adding its key's line
//     to `words_keys` (this writes its words in the five), and changed in the catalog alone. A key of the catalog that
//     the app's or pion/ui's sources name as a string and the tables it is looked up in lack fails it (the app would
//     show the key itself): `sf::t` looks in both packages' tables, what settings' own `tr`, `fill`, `fill_named`,
//     `said`, `said_in`, `localized` and `localized_in` are given in settings' alone (a key they get by a name is held
//     to both). A key put together as it runs is not seen here.
//   - the web's own files a page of the app's carries (packages/sfbase/src/00_init_order.pion, each as `#|` lines):
//     viz_css web/src/viz/viz.css, viz_bridge web/src/viz/bridge.js, viz_components web/src/viz/components.js,
//     page_js pion/app/assets/preview/page.js, viz_icons design/icons/*.svg (each one's inside by its name, as JSON).
//   - the iOS share extension's words (ios/share/<its language>.lproj/Share.strings, ios/ios_share.m): the catalog's
//     `android-misc.shareIn.ext*`, each by what follows `ext`'s start (`extTaken`), in each of its five languages.
//
//   node pion/app/scripts/gen-carried.mjs          writes what differs (a key a catalog or the tables lack: fails, nothing written)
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
  ["zh", "zh"],
  ["zh_tw", "zh-TW"],
  ["en", "en"],
  ["ja", "ja"],
  ["ko", "ko"],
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

const body = (s) =>
  s.replace(/[\\"\n\t\r\u{1e}\u{1f}]/gu, (c) => ({ "\\": "\\\\", '"': '\\"', "\n": "\\n", "\t": "\\t", "\r": "\\r", "\u{1e}": "\\u{1e}", "\u{1f}": "\\u{1f}" })[c]);

// A table (`let <ident> : String =`, then each entry's line `"<entry>\u{1e}" +`, then a line `""`): `at` its
// declaration's line (-1: none), `end` its `""` line (-1: none after it but entry lines), `entries` each line's entry,
// undefined where a line between is not one entry so (`bad`: the first such line).
const ENTRY_END = '\\u{1e}" +';
const tableAt = (ls, ident) => {
  const at = ls.indexOf(`let ${ident} : String =`);
  if (at < 0) return { at, end: -1 };
  let end = at + 1;
  while (end < ls.length && ls[end] !== '""' && ls[end].startsWith('"')) end++;
  if (ls[end] !== '""') return { at, end: -1 };
  const entries = [];
  for (let i = at + 1; i < end; i++) {
    const l = ls[i];
    let entry;
    if (l.endsWith(ENTRY_END)) {
      try {
        const [text, after] = unquote(l, 1);
        if (after === l.length - 2 && text.endsWith("\u{1e}") && !text.slice(0, -1).includes("\u{1e}")) entry = text.slice(0, -1);
      } catch {}
    }
    if (entry === undefined) return { at, end, bad: i };
    entries.push(entry);
  }
  return { at, end, entries };
};
// whether the declaration ending at `at` goes on past its line: the next line that is not blank or a comment starts no
// declaration of its own (Pion reads a `+ "…"` there as more of the string)
const DECL = /^(let |pub |fn |struct |enum |type |impl |trait |import |const |#)/;
const continues = (ls, at) => {
  let i = at + 1;
  while (i < ls.length && (ls[i].trim() === "" || ls[i].trimStart().startsWith("//"))) i++;
  return i < ls.length && !DECL.test(ls[i]);
};
const writeTable = (ident, entries) => [`let ${ident} : String =`, ...entries.map((e) => `"${body(e)}\\u{1e}" +`), '""'];
const byBytes = (a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

const cats = new Map(LANGS.map(([, dir]) => [dir, catalog(dir)]));
// the catalog's parts (its files' names): a string under one (`<part>.` then more) that no catalog has words for is a key
// the app would show as it is, the words never written. Not the station's (`station.*`: the calls the core takes are
// named so too, and the app says none of its words), nor a count's of one (`<key>.one`, its key's).
const parts = fs.readdirSync(path.join(ROOT, "client/i18n/catalog/zh")).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -".json".length))
  .filter((part) => part !== "station" && !part.startsWith("station."));
const underPart = (k) => !k.endsWith(".") && parts.some((part) => k.startsWith(part + ".") && k.length > part.length + 1)
  && !(k.endsWith(".one") && LANGS.some(([, dir]) => cats.get(dir).has(k.slice(0, -".one".length))));
const files = new Map();
const lines = (rel) => {
  if (!files.has(rel)) files.set(rel, fs.readFileSync(path.join(A, rel), "utf8").split("\n"));
  return files.get(rel);
};

// (each package's keys, once its words_keys is read: none of the sources' checked while one is not)
const tableKeys = new Map();
for (const pkg of PACKAGES) {
  const rel = `${pkg}/src/00_init_order.pion`;
  const ls = lines(rel);
  const shape = (ident) => `${ident} is not one entry a line (\`"<entry>\\u{1e}" +\`) closed by a line \`""\``;
  const kt = tableAt(ls, "words_keys");
  if (kt.at < 0) { fatal.push(`${rel}: no words_keys (a line \`let words_keys : String =\`)`); continue; }
  if (kt.entries === undefined) { fatal.push(`${rel}:${(kt.bad ?? kt.at) + 1}: ${shape("words_keys")}`); continue; }
  if (continues(ls, kt.end)) { fatal.push(`${rel}: words_keys continues on the next line`); continue; }
  let keys = kt.entries;
  const seen = new Set();
  for (const k of keys) {
    if (k === "" || /[\u{1e}\u{1f}]/u.test(k) || seen.has(k)) fatal.push(`${rel}: words_keys says ${JSON.stringify(k)} (each key once, not empty)`);
    seen.add(k);
  }
  // (in their UTF-8 bytes' order: lazy_words_table finds a key by halving, never by a table it builds)
  const ordered = [...keys].sort(byBytes);
  if (ordered.some((k, i) => k !== keys[i])) {
    problems.push(`${rel}: words_keys is not in its keys' byte order`);
    ls.splice(kt.at, kt.end + 1 - kt.at, ...writeTable("words_keys", ordered));
    keys = ordered;
  }
  tableKeys.set(pkg, seen);
  for (const [ident, dir] of LANGS) {
    const t = tableAt(ls, `${ident}_packed`);
    if (t.at < 0 || t.end < 0) { fatal.push(`${rel}: no ${ident}_packed (a line \`let ${ident}_packed : String =\`, closed by a line \`""\`)`); continue; }
    if (continues(ls, t.end)) { fatal.push(`${rel}: ${ident}_packed continues on the next line`); continue; }
    const cat = cats.get(dir);
    const want = [];
    for (const k of keys) {
      const w = wordsOf(cat, k);
      if (w === undefined) { fatal.push(`client/i18n/catalog/${dir} has no words for ${k} (${rel}): put them in the catalog, or take the key out of words_keys`); continue; }
      const c = cat.get(k);
      const one = c && typeof c === "object" && typeof c.one === "string" ? c.one : undefined;
      if (/[\u{1e}\u{1f}]/u.test(w + (one ?? ""))) { fatal.push(`client/i18n/catalog/${dir}: ${k}'s words hold U+001E or U+001F`); continue; }
      want.push(one === undefined ? w : w + "\u{1f}" + one);
    }
    const table = writeTable(`${ident}_packed`, want);
    if (table.join("\n") !== ls.slice(t.at, t.end + 1).join("\n")) {
      const old = t.entries ?? [];
      const differ = keys.filter((_, i) => old[i] !== want[i]).slice(0, 5);
      problems.push(`${rel}: ${ident}_packed is not what client/i18n/catalog/${dir} says${differ.length ? ` (${differ.join(", ")}…)` : ""}`);
      ls.splice(t.at, t.end + 1 - t.at, ...table);
    }
  }
}

// what settings looks its own words up by (settings/src/strings.pion): its table alone, never sfbase's
const OWN = new Set(["tr", "fill", "fill_named", "said", "said_in", "localized", "localized_in"]);

// A Pion source's strings that could be a key, each [text, line, the innermost call it is in an argument of that looks
// words up, or ""]: `"…"` (in another's `\{…}` too) and a `#|` line alone; nothing in a comment.
function strings(src) {
  const out = [];
  // (the open brackets: a call's name for its `(`, `\{` where a string's expression ends at its `}`)
  const open = [];
  const called = () => open.findLast((o) => o === "sf::t" || o === "sf::t_around" || OWN.has(o)) ?? "";
  // (the line `i` is on, counted on from the last one asked: strings are said in order, so each \n is passed once)
  let lineN = 1;
  let lineK = src.indexOf("\n");
  let lineFrom = 0;
  const lineAt = (i) => {
    if (i < lineFrom) [lineN, lineK] = [1, src.indexOf("\n")];
    for (; lineK >= 0 && lineK < i; lineK = src.indexOf("\n", lineK + 1)) lineN++;
    lineFrom = i;
    return lineN;
  };
  const say = (text, i) => { if (/^[\w.-]+$/.test(text)) out.push([text, lineAt(i), called()]); };
  let i = 0;
  // (from inside a string at `i`, begun there or gone on after an expression in it; `from` -1 in the second)
  const string = (from) => {
    for (; i < src.length; i++) {
      if (src[i] === "\\") {
        if (src[i + 1] === "{") { open.push("\\{"); i += 2; return; }
        i++;
      } else if (src[i] === '"') {
        if (from >= 0) say(src.slice(from, i), from);
        i++;
        return;
      } else if (src[i] === "\n") return;
    }
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") i = (src.indexOf("\n", i) + 1 || src.length + 1) - 1;
    else if (c === "#" && src[i + 1] === "|") {
      const from = i;
      const ls = [];
      // (a line is what is up to its \n, whatever else ends one for a pattern, and each taken is gone past)
      do {
        const nl = src.indexOf("\n", i);
        const line = src.slice(i, nl < 0 ? src.length : nl);
        if (!line.trimStart().startsWith("#|")) break;
        ls.push(line.slice(line.indexOf("#|") + 2).replace(/\r$/, ""));
        i = nl < 0 ? src.length : nl + 1;
      } while (i < src.length);
      if (ls.length === 1) say(ls[0], from);
    } else if (c === "'") {
      const m = /^'(\\u\{[0-9a-fA-F]+\}|\\.|[^\\'\n]{1,2})'/.exec(src.slice(i, i + 14));
      i += m ? m[0].length : 1;
    } else if (c === '"') string(++i);
    else {
      if (c === "(") open.push(/[\w:]*$/.exec(src.slice(Math.max(0, i - 60), i))[0]);
      else if (c === "[" || c === "{") open.push(c);
      else if (c === ")" || c === "]" || c === "}") {
        if (open.pop() === "\\{") { i++; string(-1); continue; }
      }
      i++;
    }
  }
  return out;
}

if (tableKeys.size === PACKAGES.length) {
  const named = new Set();
  const [sfbase, settings] = PACKAGES.map((pkg) => tableKeys.get(pkg));
  for (const packages of ["pion/app/packages", "pion/ui/packages"]) {
    for (const pkg of fs.readdirSync(path.join(ROOT, packages)).sort()) {
      const src = `${packages}/${pkg}/src`;
      if (!fs.existsSync(path.join(ROOT, src))) continue;
      for (const f of fs.readdirSync(path.join(ROOT, src)).filter((n) => n.endsWith(".pion") && !n.endsWith("_test.pion")).sort()) {
        for (const [k, line, call] of strings(fs.readFileSync(path.join(ROOT, src, f), "utf8"))) {
          if (!LANGS.some(([, dir]) => cats.get(dir).has(k))) {
            if (underPart(k) && !named.has(`missing ${k}`)) {
              named.add(`missing ${k}`);
              fatal.push(`${src}/${f}:${line} says ${k}, which client/i18n/catalog has no words for: put them in its five languages, or say a key it has`);
            }
            continue;
          }
          const own = src === "pion/app/packages/settings/src" && OWN.has(call);
          if (settings.has(k) || (!own && sfbase.has(k))) continue;
          const table = `packages/${own ? "settings" : "sfbase"}/src/00_init_order.pion`;
          if (named.has(`${table} ${k}`)) continue;
          named.add(`${table} ${k}`);
          fatal.push(`${src}/${f}:${line} says ${k}, which ${own ? "settings' words_keys lacks" : "no words_keys has"}: add it to ${table}'s`);
        }
      }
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

// the share extension's words (ios/ios_share.m reads its Share.strings in the person's language)
{
  const LPROJ = { zh: "zh-Hans", "zh-TW": "zh-Hant", en: "en", ja: "ja", ko: "ko" };
  const PREFIX = "android-misc.shareIn.";
  const quoted = (t) => `"${t.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
  for (const [, dir] of LANGS) {
    const cat = cats.get(dir);
    const keys = [...cat.keys()].filter((k) => k.startsWith(PREFIX + "ext")).sort(byBytes);
    if (keys.length === 0) { fatal.push(`client/i18n/catalog/${dir} has no ${PREFIX}ext* words for the share extension`); continue; }
    const want = ["/* Written by pion/app/scripts/gen-carried.mjs from client/i18n/catalog: change the catalog, never this. */"];
    for (const k of keys) {
      const w = wordsOf(cat, k);
      if (w === undefined) { fatal.push(`client/i18n/catalog/${dir}: ${k} is not words`); continue; }
      want.push(`${quoted(k.slice(PREFIX.length))} = ${quoted(w)};`);
    }
    want.push("");
    const rel = `ios/share/${LPROJ[dir]}.lproj/Share.strings`;
    const at = path.join(A, rel);
    const now = fs.existsSync(at) ? fs.readFileSync(at, "utf8") : undefined;
    if (now !== want.join("\n")) {
      problems.push(`${rel} is not what client/i18n/catalog/${dir} says`);
      files.set(rel, want);
    }
  }
}

if (fatal.length) {
  for (const p of fatal) console.error(`gen-carried: ${p}`);
  console.error("gen-carried: nothing written");
  process.exitCode = 1;
} else if (problems.length) {
  for (const p of problems) console.error(`gen-carried: ${p}`);
  if (check) {
    console.error("gen-carried: change the catalog or the web's file, then node pion/app/scripts/gen-carried.mjs");
    process.exitCode = 1;
  } else {
    for (const [rel, ls] of files) {
      fs.mkdirSync(path.dirname(path.join(A, rel)), { recursive: true });
      fs.writeFileSync(path.join(A, rel), ls.join("\n"));
    }
    console.log("gen-carried: written");
  }
} else console.log("gen-carried: current");
