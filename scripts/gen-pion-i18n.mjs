#!/usr/bin/env node
// Generates the Pion catalogs from `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/*.json` and `client/i18n/brand.ts`:
//
// - `--station`: `pion/station-main/packages/station_ops/src/i18n_catalog.pion`, every key of `station.json` and `station.refused.json`.
// - `--client-core`: `pion/client-core/packages/i18n/src/catalog_gen.pion`, only the keys the client core's Pion
//   sources name as string literals, spread over files (`catalog_gen.pion`, `catalog_gen_2.pion`, …) by ranges of
//   keys parted at fixed keys (`CLIENT_CORE_SPLITS`), the first file's `catalog_entries` sending a key past a split
//   straight to the file holding it: a key's file never depends on the other keys, so two changes that add different keys touch different lines and merge into what this
//   writes, and no file outgrows check-structure.mjs's limit (it fails a file past `CLIENT_CORE_MAX_LINES` lines),
//   and every `station.json` and `station.refused.json` key with the words `client/i18n/notice-codes.json` gives a notice's pill: a station's
//   notice code may be of any of them, nested in another too (`client/i18n/notice-code.ts`). What that table says of
//   each key is `station_codes_gen.pion` beside the catalog (`notice_code_class`). Every key a `tr(lang, "<key>", …)` / `tr_branded(lang, "<key>", …)` call names
//   must be in the catalog, and a key built by concatenation in such a call is refused: name each key whole (a table
//   or a `match`), so scanning the sources finds every key said. A key whose words name still.fail (or `stillfail`)
//   in any language is refused in a production plain `tr` call: it is said with `tr_branded`. `parity_cli` (the
//   parity harness) names no keys.
//
// Neither flag: both. `--check`: exit 1 when a target is missing or differs from what would be generated.

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
const FIELDS = { zh: "zh", "zh-TW": "zh_tw", en: "en", ja: "ja", ko: "ko" };

export const STATION_OUT = "pion/station-main/packages/station_ops/src/i18n_catalog.pion";
export const CLIENT_CORE_OUT = "pion/client-core/packages/i18n/src/catalog_gen.pion";
export const CLIENT_CORE_PACKAGES = "pion/client-core/packages";
/// Where the client core's catalog files part: file `n` (from 1) holds the keys from `CLIENT_CORE_SPLITS[n - 2]` up to,
/// not with, `CLIENT_CORE_SPLITS[n - 1]` (in JavaScript's order of strings). A key's file depends on the key alone, and
/// each file keeps its keys in order, near the keys they share words with. The splits are strictly increasing, and a
/// file that would be longer than `CLIENT_CORE_MAX_LINES` lines fails: add a split inside its keys.
export const CLIENT_CORE_SPLITS = ["core-misc.lock.pairDenied", "core-views.software.not_installed", "station.move.why.unanswered"];
/// The most lines one client-core catalog file has, as `pion/client-core/scripts/check-structure.mjs` counts them
/// (its `MAX_LINES`, the limit of every production source).
export const CLIENT_CORE_MAX_LINES = 1500;
const lineCount = (text) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));
/// Which of the client core's catalog files holds `key` (from 1), by `splits`.
export function clientCoreFileOf(key, splits = CLIENT_CORE_SPLITS) {
  let n = 1;
  for (const s of splits) if (key >= s) n++;
  return n;
}
/// The client core's catalog files: `catalog_gen.pion`, then `catalog_gen_<n>.pion` from 2.
export const isClientCoreCatalog = (name) => /^catalog_gen(_[0-9]+)?\.pion$/.test(name);
/// What a client does of a station notice of each key (`notice_code_class`), beside the catalog's files.
export const CLIENT_CORE_STATION_CODES_OUT = "pion/client-core/packages/i18n/src/station_codes_gen.pion";
const NOTICE_CODES = "client/i18n/notice-codes.json";
export const clientCorePartOut = (n) => (n === 1 ? CLIENT_CORE_OUT : CLIENT_CORE_OUT.replace(/\.pion$/, `_${n}.pion`));
const CATALOG_DIR = "client/i18n/catalog";
const BRAND = "client/i18n/brand.ts";
/// The catalog parts a station says its words from.
const STATION_PARTS = new Set(["station", "station.refused"]);

export function pionStr(s) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return out + '"';
}

export function parseBrand(src) {
  const sf =
    /export\s+const\s+STILLFAIL\s*:\s*Product\s*=\s*\{\s*name:\s*"([^"]+)",\s*test:\s*"([^"]+)",\s*id:\s*"([^"]+)",\s*reverse:\s*"([^"]+)"\s*\}/.exec(
      src,
    );
  if (!sf) throw new Error(`gen-pion-i18n: no STILLFAIL in ${BRAND}`);
  const block = /export\s+const\s+PRODUCTS[^=]*=\s*\[([\s\S]*?)\];/.exec(src);
  if (!block) throw new Error(`gen-pion-i18n: no PRODUCTS in ${BRAND}`);
  const products = [];
  const expected = [...block[1].matchAll(/\bzones\s*:/g)].length;
  const entryRe =
    /\{\s*zones:\s*\[([^\]]*)\],\s*product:\s*\{\s*name:\s*"([^"]+)",\s*test:\s*"([^"]+)",\s*id:\s*"([^"]+)",\s*reverse:\s*"([^"]+)"\s*\}\s*\}/g;
  for (const m of block[1].matchAll(entryRe)) {
    products.push({
      zones: [...m[1].matchAll(/"([^"]+)"/g)].map((z) => z[1]),
      product: { name: m[2], test: m[3], id: m[4], reverse: m[5] },
    });
  }
  if (products.length !== expected) {
    throw new Error(`gen-pion-i18n: ${BRAND} PRODUCTS holds ${expected} products, ${products.length} read; keep each { zones: [...], product: { name, test, id, reverse } }`);
  }
  return { stillfail: { name: sf[1], test: sf[2], id: sf[3], reverse: sf[4] }, products };
}

const varsOf = (v) => {
  const text = typeof v === "string" ? v : [v.one ?? "", v.other ?? ""].join(" ");
  return [...new Set([...text.matchAll(/\{([A-Za-z0-9_]*)\}/g)].map((m) => m[1]))].sort().join(",");
};

/// Every part of the catalog, each language's: the same files, the same keys (each under its part's name), the same
/// `{names}`, and no key in two parts.
export function loadCatalog(root = ROOT) {
  const dir = (lang) => join(root, CATALOG_DIR, lang);
  const parts = readdirSync(dir("zh")).filter((f) => f.endsWith(".json")).sort();
  for (const lang of LANGS) {
    const theirs = readdirSync(dir(lang)).filter((f) => f.endsWith(".json")).sort();
    if (theirs.join() !== parts.join()) {
      throw new Error(`gen-pion-i18n: ${CATALOG_DIR}/${lang} holds [${theirs}], zh holds [${parts}]`);
    }
  }
  const merged = Object.fromEntries(LANGS.map((l) => [l, {}]));
  const partOf = {};
  for (const file of parts) {
    const part = file.slice(0, -".json".length);
    const dicts = Object.fromEntries(LANGS.map((l) => [l, JSON.parse(readFileSync(join(dir(l), file), "utf8"))]));
    const keys = Object.keys(dicts.zh);
    for (const lang of LANGS) {
      const theirs = Object.keys(dicts[lang]);
      const missing = keys.filter((k) => !Object.hasOwn(dicts[lang], k));
      const extra = theirs.filter((k) => !Object.hasOwn(dicts.zh, k));
      if (missing.length || extra.length) {
        throw new Error(
          `gen-pion-i18n: ${CATALOG_DIR}/${lang}/${file} differs from zh (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
        );
      }
    }
    for (const key of keys) {
      if (!key.startsWith(part + ".")) throw new Error(`gen-pion-i18n: ${CATALOG_DIR}/zh/${file}: key ${key} is not under ${part}.`);
      if (Object.hasOwn(partOf, key)) throw new Error(`gen-pion-i18n: key ${key} is in both ${partOf[key]}.json and ${file}`);
      partOf[key] = part;
      for (const lang of LANGS) {
        const v = dicts[lang][key];
        if (typeof v !== "string" && !(v && typeof v === "object" && typeof v.other === "string")) {
          throw new Error(`gen-pion-i18n: ${CATALOG_DIR}/${lang}/${file}: ${key} is neither words nor {one, other}`);
        }
        if (varsOf(v) !== varsOf(dicts.zh[key])) {
          throw new Error(`gen-pion-i18n: ${CATALOG_DIR}/${lang}/${file}: ${key} fills {${varsOf(v)}}, zh fills {${varsOf(dicts.zh[key])}}`);
        }
        merged[lang][key] = v;
      }
    }
  }
  return { parts: parts.map((f) => f.slice(0, -".json".length)), merged, partOf };
}

/// Pion source as tokens: string literals (`"…"` and `#|` lines) with their values, identifiers, and single
/// punctuation characters, each with its line; comments (`//`, `///`: Pion has no block comments) and char literals
/// (`'"'`) dropped.
export function tokenize(src, file = "<src>") {
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
    } else if (c === "#" && src[i + 1] === "|") {
      let end = src.indexOf("\n", i);
      if (end < 0) end = n;
      tokens.push({ kind: "str", value: src.slice(i + 2, end), line });
      i = end;
    } else if (c === '"') {
      const start = line;
      let value = "";
      i++;
      for (;;) {
        if (i >= n || src[i] === "\n") throw new Error(`${file}:${start}: unterminated string`);
        const d = src[i];
        if (d === '"') {
          i++;
          break;
        }
        if (d !== "\\") {
          value += d;
          i++;
          continue;
        }
        const e = src[i + 1];
        if (e === "{") throw new Error(`${file}:${line}: string interpolation is not scanned; build the words with tr()`);
        // \u{…}, \uXXXX, \xXX and \oOOO each in full, or the string is refused rather than read as other words.
        const esc = /^(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|o([0-7]{3}))/.exec(src.slice(i + 1, i + 11));
        if (esc) {
          const [whole, braced, u4, x2, o3] = esc;
          const code = braced !== undefined ? parseInt(braced, 16) : u4 !== undefined ? parseInt(u4, 16) : x2 !== undefined ? parseInt(x2, 16) : parseInt(o3, 8);
          if (code > 0x10ffff) throw new Error(`${file}:${line}: escape \\${whole} is past U+10FFFF`);
          value += String.fromCodePoint(code);
          i += 1 + whole.length;
        } else if (e === "u" || e === "x" || e === "o") {
          throw new Error(`${file}:${line}: malformed \\${e} escape in a string`);
        } else {
          value += { n: "\n", t: "\t", r: "\r", b: "\b", 0: "\0" }[e] ?? e;
          i += 2;
        }
      }
      tokens.push({ kind: "str", value, line: start });
    } else if (c === "'") {
      const m = /^'(?:\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|o[0-7]{3}|.)|[^\\'\n])'/u.exec(src.slice(i, i + 16));
      if (m) i += m[0].length;
      else {
        tokens.push({ kind: "punct", value: c, line });
        i++;
      }
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      tokens.push({ kind: "ident", value: src.slice(i, j), line });
      i = j;
    } else if (/\s/.test(c)) {
      i++;
    } else {
      tokens.push({ kind: "punct", value: c, line });
      i++;
    }
  }
  return tokens;
}

const TR_CALLS = new Set(["tr", "tr_branded"]);
const OPEN = new Set(["(", "[", "{"]);
const CLOSE = new Set([")", "]", "}"]);

/// The keys a source says: `literals` (every string literal under a catalog part's name), and `calls` (each
/// `tr`/`tr_branded` call's key, `{ key, line, fn }`, `key` null when it is not a literal).
export function scanSource(src, file, parts) {
  const tokens = tokenize(src, file);
  const prefixes = parts.map((p) => p + ".");
  const literals = [];
  for (const t of tokens) {
    if (t.kind === "str" && prefixes.some((p) => t.value.startsWith(p))) literals.push({ key: t.value, line: t.line });
  }
  const calls = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "ident" || !TR_CALLS.has(t.value) || tokens[i + 1]?.value !== "(") continue;
    const prev = tokens[i - 1];
    if (prev && (prev.value === "fn" || prev.value === ".")) continue;
    if (prev?.value === ":" && tokens[i - 2]?.value === ":" && tokens[i - 3]?.value !== "i18n") continue;
    // The second argument at depth 1.
    let depth = 0;
    let arg = 0;
    const second = [];
    for (let j = i + 1; j < tokens.length; j++) {
      const u = tokens[j];
      if (OPEN.has(u.value) && u.kind === "punct") {
        depth++;
        if (depth === 1) continue;
      } else if (CLOSE.has(u.value) && u.kind === "punct") {
        depth--;
        if (depth === 0) break;
      } else if (depth === 1 && u.kind === "punct" && u.value === ",") {
        arg++;
        if (arg > 1) break;
        continue;
      }
      if (arg === 1) second.push(u);
    }
    const strs = second.filter((u) => u.kind === "str");
    if (strs.length === 0) calls.push({ key: null, line: t.line, fn: t.value });
    else if (second.length === 1) calls.push({ key: strs[0].value, line: strs[0].line, fn: t.value });
    else throw new Error(`${file}:${t.line}: ${t.value}() builds its key; name each key whole (a table or a match)`);
  }
  return { literals, calls };
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/// The client core's Pion sources: production files name the keys generated; tests may only say keys they name. The
/// parity harness (`parity_cli`, driven by `pion/client-core/test/parity-*.test.mjs`) ships in no app, so it names none.
export function clientCoreSources(root = ROOT) {
  const base = join(root, CLIENT_CORE_PACKAGES);
  // (none of what this writes is read back as a source: a key it named would keep itself in the catalog one run more)
  const made = (p) => isClientCoreCatalog(basename(p)) || relative(root, p).split(/[\\/]/).join("/") === CLIENT_CORE_STATION_CODES_OUT;
  return walk(base)
    .filter((p) => p.endsWith(".pion") && relative(base, p).split(/[\\/]/).includes("src") && !made(p))
    .filter((p) => !relative(base, p).split(/[\\/]/).includes("parity_cli"))
    .map((p) => ({ path: relative(root, p), src: readFileSync(p, "utf8"), test: p.endsWith("_test.pion") }));
}

/// Whether a key's words name still.fail or its command in any language: such words are said through `tr_branded`, so
/// another product's cloud shows its own name (`client/i18n/brand.ts` `branded`).
const BRAND_WORDS = /still\.fail|stillfail/i;
const namesBrand = (catalog, key) =>
  LANGS.some((l) => {
    const v = catalog.merged[l][key];
    return typeof v === "string" ? BRAND_WORDS.test(v) : BRAND_WORDS.test(v.one ?? "") || BRAND_WORDS.test(v.other);
  });

/// The keys the client core says, checked: every literal `tr` key in the catalog, every key whose words name still.fail
/// said through `tr_branded` in production (a test may compare against the unbranded words), and every key a test says
/// one a production file says.
export function clientCoreKeys(catalog, sources) {
  const has = (k) => Object.hasOwn(catalog.merged.zh, k);
  const keys = new Set();
  const problems = [];
  const testCalls = [];
  for (const { path, src, test } of sources) {
    const { literals, calls } = scanSource(src, path, catalog.parts);
    for (const c of calls) {
      if (c.key !== null && !has(c.key)) problems.push(`${path}:${c.line}: key ${c.key} is not in ${CATALOG_DIR}`);
      else if (!test && c.key !== null && c.fn === "tr" && namesBrand(catalog, c.key)) {
        problems.push(`${path}:${c.line}: key ${c.key} names still.fail; say it with tr_branded(lang, key, cloud_origin)`);
      }
    }
    if (test) {
      for (const c of calls) if (c.key !== null && has(c.key)) testCalls.push({ path, ...c });
    } else {
      for (const l of literals) if (has(l.key)) keys.add(l.key);
    }
  }
  for (const c of testCalls) {
    if (!keys.has(c.key)) problems.push(`${c.path}:${c.line}: key ${c.key} is said by no production file, so it is not generated`);
  }
  if (problems.length) throw new Error(`gen-pion-i18n:\n  ${problems.join("\n  ")}`);
  return [...keys].sort();
}

function formatEntry(v) {
  if (typeof v === "string") return `CatalogEntry::Plain(${pionStr(v)})`;
  const one = typeof v.one === "string" ? `Some(${pionStr(v.one)})` : "None";
  return `CatalogEntry::Plural(${one}, ${pionStr(v.other)})`;
}

// One match arm per key carrying all five languages: a key costs one line however many languages exist. `ranges` (the
// first file's alone: `[split, fn]`, last split first) sends a key at or past a split straight to the file holding it,
// so a key of the last file never walks the arms of the files before it.
function lookupFn(keys, merged, name = "catalog_entries", ranges = []) {
  const lines = [`pub fn ${name}(key : String) -> Option[LangEntries] {`];
  for (const [split, fn] of ranges) lines.push(`  if key >= ${pionStr(split)} {`, `    return ${fn}(key)`, "  }");
  lines.push("  match key {");
  for (const k of keys) {
    const fields = LANGS.map((l) => `${FIELDS[l]}: ${formatEntry(merged[l][k])}`).join(", ");
    lines.push(`    ${pionStr(k)} => Some(LangEntries::{ ${fields} })`);
  }
  lines.push("    _ => None", "  }", "}");
  return lines;
}

function brandFns(brand, typeNames) {
  const { product, zoned, testField } = typeNames;
  const productLit = (p, indent) => [
    `${indent}name: ${pionStr(p.name)},`,
    `${indent}${testField}: ${pionStr(p.test)},`,
    `${indent}id: ${pionStr(p.id)},`,
    `${indent}reverse: ${pionStr(p.reverse)},`,
  ];
  const lines = [`pub fn stillfail_product() -> ${product} {`, `  ${product}::{`, ...productLit(brand.stillfail, "    "), "  }", "}", ""];
  lines.push(`pub fn branded_products() -> Array[${zoned}] {`, "  [");
  for (const p of brand.products) {
    lines.push(`    ${zoned}::{`, `      zones: [${p.zones.map(pionStr).join(", ")}],`, `      product: ${product}::{`);
    lines.push(...productLit(p.product, "        "), "      },", "    },");
  }
  lines.push("  ]", "}");
  return lines;
}

export function generateStation(root = ROOT) {
  const { merged, partOf } = loadCatalog(root);
  const keys = Object.keys(partOf).filter((k) => STATION_PARTS.has(partOf[k])).sort();
  const brand = parseBrand(readFileSync(join(root, BRAND), "utf8"));
  const lines = [
    "// Code generated by `node scripts/gen-pion-i18n.mjs --station`. DO NOT EDIT.",
    "// Sources: `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/station.json`, `station.refused.json` and `client/i18n/brand.ts`.",
    "",
    "pub enum CatalogEntry {",
    "  Plain(String)",
    "  Plural(Option[String], String)",
    "}",
    "",
    "/// A key's words in every language (the five station.json and station.refused.json files hold the same keys).",
    "pub struct LangEntries {",
    "  pub zh : CatalogEntry",
    "  pub zh_tw : CatalogEntry",
    "  pub en : CatalogEntry",
    "  pub ja : CatalogEntry",
    "  pub ko : CatalogEntry",
    "}",
    "",
    "pub struct Product {",
    "  pub name : String",
    "  pub test_domain : String",
    "  pub id : String",
    "  pub reverse : String",
    "}",
    "",
    "pub struct ProductZones {",
    "  pub zones : Array[String]",
    "  pub product : Product",
    "}",
    "",
    ...brandFns(brand, { product: "Product", zoned: "ProductZones", testField: "test_domain" }),
    "",
    ...lookupFn(keys, merged),
    "",
  ];
  return lines.join("\n");
}

/// `client/i18n/notice-codes.json`, checked: each key a `station.json` key, each pill's and short words' key in the
/// catalog, each member one a client reads.
export function noticeCodes(catalog, root = ROOT) {
  const path = join(root, NOTICE_CODES);
  const table = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const has = (k) => Object.hasOwn(catalog.merged.zh, k);
  const problems = [];
  for (const [key, e] of Object.entries(table)) {
    if (catalog.partOf[key] !== "station") problems.push(`${key} is not a key of station.json`);
    for (const m of Object.keys(e)) if (!["external", "profileAction", "software", "pill", "short", "mark", "openedChat"].includes(m)) problems.push(`${key}: ${m} is read by no client`);
    for (const m of ["pill", "short"]) if (e[m] !== undefined && !has(e[m])) problems.push(`${key}: its ${m} ${e[m]} is not in ${CATALOG_DIR}`);
  }
  if (problems.length) throw new Error(`gen-pion-i18n: ${NOTICE_CODES}:\n  ${problems.join("\n  ")}`);
  return table;
}

/// The keys the client core says a station's code with: every `station.json` and `station.refused.json` key (a code may be any of them, nested
/// in another too) and the pills' words of `notice-codes.json`.
export function stationCodeKeys(catalog, table) {
  const station = Object.keys(catalog.partOf).filter((k) => STATION_PARTS.has(catalog.partOf[k]));
  const pills = Object.values(table).flatMap((e) => [e.pill, e.short].filter((k) => k !== undefined));
  return [...new Set([...station, ...pills])];
}

function noticeClassFn(table) {
  const lines = [
    "/// What a client does of a station notice of `key` beside saying it (`client/i18n/notice-codes.json`): none for a key",
    "/// the table does not name.",
    "pub fn notice_code_class(key : String) -> Option[NoticeCodeClass] {",
    "  match key {",
  ];
  for (const k of Object.keys(table).sort()) {
    const e = table[k];
    const external = e.external === true ? "true" : typeof e.external === "string" ? e.external : "";
    const fields = [
      `external: ${pionStr(external)}`,
      `profile_action: ${pionStr(e.profileAction ?? "")}`,
      `software: ${pionStr(e.software?.runtime ?? "")}`,
      `prefer_repair: ${e.software?.preferRepair === true}`,
      `pill: ${pionStr(e.pill ?? "")}`,
      `short: ${pionStr(e.short ?? "")}`,
      `mark: ${pionStr(e.mark ?? "")}`,
      `opened_chat: ${e.openedChat === true}`,
    ];
    lines.push(`    ${pionStr(k)} => Some(NoticeCodeClass::{ ${fields.join(", ")} })`);
  }
  lines.push("    _ => None", "  }", "}");
  return lines;
}

/// The client core's catalog files, in order (`{out, text}`): the first with the brand, each holding the keys
/// `clientCoreFileOf` puts in it by `splits` (each at most `CLIENT_CORE_MAX_LINES` lines), then `station_codes_gen.pion`
/// (`notice_code_class`).
export function generateClientCoreFiles(root = ROOT, sources = clientCoreSources(root), splits = CLIENT_CORE_SPLITS) {
  const catalog = loadCatalog(root);
  const table = noticeCodes(catalog, root);
  const keys = [...new Set([...clientCoreKeys(catalog, sources), ...stationCodeKeys(catalog, table)])].sort();
  const brand = parseBrand(readFileSync(join(root, BRAND), "utf8"));
  const unordered = splits.findIndex((s, i) => i > 0 && !(splits[i - 1] < s));
  if (unordered > 0) {
    throw new Error(`gen-pion-i18n: CLIENT_CORE_SPLITS is not strictly increasing (${JSON.stringify(splits[unordered - 1])} then ${JSON.stringify(splits[unordered])}): put them in order, each once`);
  }
  // (Pion compares strings by their UTF-8 bytes, JavaScript by UTF-16 units: the two orders agree on a key against a
  // split of ASCII alone, whatever the key)
  const wide = splits.find((s) => !/^[\x20-\x7e]+$/.test(s));
  if (wide !== undefined) throw new Error(`gen-pion-i18n: CLIENT_CORE_SPLITS ${JSON.stringify(wide)} is not printable ASCII: choose a split of ASCII alone`);
  const chunks = Array.from({ length: splits.length + 1 }, () => []);
  for (const k of keys) chunks[clientCoreFileOf(k, splits) - 1].push(k);
  const fnOf = (n) => (n === 1 ? "catalog_entries" : `catalog_entries_${n}`);
  const parts = chunks.map((chunk, i) => {
    const n = i + 1;
    const ranges = n === 1 ? splits.map((s, j) => [s, fnOf(j + 2)]).reverse() : [];
    const head = n === 1
      ? [
          "// Code generated by `node scripts/gen-pion-i18n.mjs --client-core`. DO NOT EDIT.",
          "// Sources: `client/i18n/catalog/{zh,zh-TW,en,ja,ko}/*.json` (only the keys `pion/client-core/packages/*/src`",
          "// names, every `station.json` and `station.refused.json` key and the pills' words of `client/i18n/notice-codes.json`) and",
          "// `client/i18n/brand.ts`.",
          "",
          ...brandFns(brand, { product: "Product", zoned: "BrandedProduct", testField: "test" }),
          "",
        ]
      : [
          "// Code generated by `node scripts/gen-pion-i18n.mjs --client-core`. DO NOT EDIT.",
          `// The client core's catalog from \`${splits[n - 2]}\`${n <= splits.length ? ` up to \`${splits[n - 1]}\`` : ""}, asked by \`catalog_entries\` (\`catalog_gen.pion\`) for its keys.`,
          "",
        ];
    return { out: clientCorePartOut(n), text: [...head, ...lookupFn(chunk, catalog.merged, fnOf(n), ranges), ""].join("\n") };
  });
  const over = parts.map((p) => [p.out, lineCount(p.text)]).filter(([, n]) => n > CLIENT_CORE_MAX_LINES);
  if (over.length) {
    throw new Error(`gen-pion-i18n: ${over.map(([out, n]) => `${out} would have ${n} lines`).join(", ")}, more than ${CLIENT_CORE_MAX_LINES}: add a split inside its keys to CLIENT_CORE_SPLITS in scripts/gen-pion-i18n.mjs`);
  }
  const codes = {
    out: CLIENT_CORE_STATION_CODES_OUT,
    text: ["// Code generated by `node scripts/gen-pion-i18n.mjs --client-core`. DO NOT EDIT.", `// Source: \`${NOTICE_CODES}\`.`, "", ...noticeClassFn(table), ""].join("\n"),
  };
  return [...parts, codes];
}

/// The client core's catalog, its files one after another.
export function generateClientCore(root = ROOT, sources = clientCoreSources(root)) {
  return generateClientCoreFiles(root, sources)
    .map((f) => f.text)
    .join("\n");
}

export const TARGETS = {
  station: { out: STATION_OUT, generate: generateStation },
  "client-core": { out: CLIENT_CORE_OUT, generate: generateClientCore, files: generateClientCoreFiles },
};

/// Writes (or with `check`, compares) the targets; returns the problems found (none: all written or up to date).
export function run({ targets, check, root = ROOT }) {
  const problems = [];
  for (const name of targets) {
    const { out, generate, files } = TARGETS[name];
    const made = files !== undefined ? files(root) : [{ out, text: generate(root) }];
    for (const f of made) {
      const path = join(root, f.out);
      if (!check) {
        writeFileSync(path, f.text, "utf8");
      } else if (!existsSync(path)) {
        problems.push(`${f.out} is missing; run \`node scripts/gen-pion-i18n.mjs --${name}\``);
      } else if (readFileSync(path, "utf8") !== f.text) {
        problems.push(`${f.out} is out of date; run \`node scripts/gen-pion-i18n.mjs --${name}\``);
      }
    }
    // (a file of the catalog no longer made: taken away, or said)
    if (files !== undefined) {
      const dir = dirname(join(root, out));
      const kept = new Set(made.map((f) => basename(f.out)));
      for (const n of existsSync(dir) ? readdirSync(dir) : []) {
        if (!isClientCoreCatalog(n) || kept.has(n)) continue;
        const stale = relative(root, join(dir, n));
        if (!check) unlinkSync(join(dir, n));
        else problems.push(`${stale} is made no more; run \`node scripts/gen-pion-i18n.mjs --${name}\``);
      }
    }
  }
  return problems;
}

export function main(argv) {
  const known = new Set(["--station", "--client-core", "--check"]);
  const unknown = argv.filter((a) => !known.has(a));
  if (unknown.length) {
    console.error(`gen-pion-i18n: unknown argument ${unknown.join(" ")} (use --station, --client-core, --check)`);
    return 2;
  }
  const chosen = Object.keys(TARGETS).filter((t) => argv.includes(`--${t}`));
  try {
    const problems = run({ targets: chosen.length ? chosen : Object.keys(TARGETS), check: argv.includes("--check") });
    for (const p of problems) console.error(`gen-pion-i18n --check: ${p}`);
    return problems.length ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
