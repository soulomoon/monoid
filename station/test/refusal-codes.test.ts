// The refusal codes' own rules (not a route's): the catalog file of the keys a refusal is said with, what an answer
// builder does with a code, and the two catch-alls (`thrownAnswer`, `thrownRefusal`), which pass on a code an error
// carries and make none (a person-caused refusal never gets a "update the app" hint from a generic one).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Refused, error, genericRefusal, refusedAnswer, thrownAnswer, thrownRefusal } from "../src/api/request.ts";
import { Said } from "../src/ops/i18n.ts";
import { CodedRefusal, code, errorCodeOf, genericCode, validCode } from "../src/ops/notice-code.ts";
import { INVALID_CODES } from "../../client/core-ts/test/refusal-fixtures.ts";

const CATALOG = new URL("../../client/i18n/catalog/", import.meta.url);
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
/// A key's words: one text, or a count's (`{"one", "other"}`: station/src/ops/i18n.ts chooses by `n`).
type Refusal = string | Record<string, string>;
const refusedOf = (lang: string) => JSON.parse(readFileSync(new URL(`${lang}/station.refused.json`, CATALOG), "utf8")) as Record<string, Refusal>;
/// CLDR's count categories a count's words may name; `other` is always there.
const COUNTS = new Set(["zero", "one", "two", "few", "many", "other"]);
const REFUSED = Object.keys(refusedOf("en")).sort();
const said = (a: { status: number; body: unknown }) => [a.status, JSON.parse(String(a.body))] as const;

test("T1: station.refused.json has the same keys, and the same {names}, in all five languages", () => {
  assert.ok(REFUSED.length > 0);
  const namesIn = (s: string) => [...new Set([...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!))].sort().join(",");
  // (a count's words: every form a non-empty text, of CLDR's categories with `other` among them, all of one {names})
  const names = (v: Refusal, at: string) => {
    if (typeof v === "string") return namesIn(v);
    assert.ok(v !== null && typeof v === "object" && !Array.isArray(v), `${at}: a text or a count's words`);
    assert.ok(typeof v.other === "string", `${at}: other`);
    const each = Object.entries(v).map(([form, text]) => {
      assert.ok(COUNTS.has(form), `${at}: ${form} is no count category`);
      assert.ok(typeof text === "string" && text.length > 0, `${at} ${form}: words`);
      return namesIn(text);
    });
    // (`one` may say its count as a word rather than {n}: every other form names what `other` names)
    for (const [form, text] of Object.entries(v)) if (form !== "one") assert.equal(namesIn(text), namesIn(v.other!), `${at} ${form}`);
    return [...new Set(each.join(",").split(",").filter(Boolean))].sort().join(",");
  };
  for (const lang of LANGS) {
    const catalog = refusedOf(lang);
    assert.deepEqual(Object.keys(catalog).sort(), REFUSED, lang);
    for (const key of REFUSED) assert.equal(names(catalog[key]!, `${lang} ${key}`), names(refusedOf("en")[key]!, `en ${key}`), `${lang} ${key}`);
  }
});

/// The production files of `dir` with `ext`, each with its text (no tests, no generated catalogs, no vendored code).
function sources(dir: URL, ext: RegExp): [string, string][] {
  const out: [string, string][] = [];
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !ext.test(e.name) || /(^|[._-])test\./.test(e.name) || /_test\.pion$/.test(e.name)) continue;
    if (e.name === "i18n_catalog.pion" || /^catalog_gen.*\.pion$/.test(e.name) || /_codec_gen\.pion$/.test(e.name)) continue;
    const path = join(e.parentPath, e.name);
    // (station-host keeps test programs and scripts beside its packages that are no production source)
    if (path.includes("node_modules") || path.includes("/_build/") || /\/(tests|integration|scripts)\//.test(path)) continue;
    out.push([path, readFileSync(path, "utf8")]);
  }
  return out;
}

/// A generic key is the answer of a status, so it is "used" only when a production generic call has a status that
/// maps to it: `genericError(413, …)` / `genericRefusal(…)` in Node, `generic(…)`, `generic_json(…)`, `json_generic(…)`,
/// `refused_generic(…)`, `generic(…)`, `generic_body(…)` and `Route::Refuse(…)` in Pion.
const GENERIC_CALL = /\b(?:genericError|genericRefusal|genericCode|generic_json|json_generic|refused_generic|generic_refusal_code|generic_body|generic|Refuse)\(\s*(\d{3})\b/g;
const GENERIC_KEYS = new Set(["badRequest", "notFound", "conflict", "tooLarge", "busy", "failed"].map((n) => `station.refused.${n}`));

test("T1: every station.refused key a production source names is in the catalog, and every key in the catalog is used", () => {
  const production = [
    ...sources(new URL("../src/", import.meta.url), /\.ts$/),
    ...sources(new URL("../../pion/station-main/packages/", import.meta.url), /\.pion$/),
    ...sources(new URL("../../pion/station/packages/", import.meta.url), /\.pion$/),
    ...sources(new URL("../../pion/station-host/", import.meta.url), /\.pion$/),
  ];
  assert.ok(production.length > 100);
  const named = new Set<string>();
  for (const [path, text] of production) {
    for (const m of text.matchAll(/"(station\.refused\.[A-Za-z0-9_.]+)"/g)) {
      if (!REFUSED.includes(m[1]!)) assert.fail(`${path} names ${m[1]}, which station.refused.json does not have`);
      named.add(m[1]!);
    }
    for (const m of text.matchAll(GENERIC_CALL)) { const g = genericCode(Number(m[1])); if (g !== undefined) named.add(g.key); }
  }
  // (a generic key is used by a generic call's status alone: a literal naming it, as `notice-code.ts` does, is not a use)
  const used = (k: string) => (GENERIC_KEYS.has(k) ? genericKeysCalled(production).has(k) : named.has(k));
  const unused = REFUSED.filter((k) => !used(k));
  assert.deepEqual(unused, [], `station.refused keys no production source uses (drop them from the five station.refused.json, or use them): ${unused.join(", ")}`);
});

function genericKeysCalled(production: [string, string][]): Set<string> {
  const keys = new Set<string>();
  for (const [, text] of production) for (const m of text.matchAll(GENERIC_CALL)) { const g = genericCode(Number(m[1])); if (g !== undefined) keys.add(g.key); }
  return keys;
}

test("T4: a code a client would not take is a thrown bug under STILLFAIL_STRICT_CODES, and dropped without it", () => {
  const was = process.env.STILLFAIL_STRICT_CODES;
  try {
    process.env.STILLFAIL_STRICT_CODES = "1";
    assert.throws(() => error(400, "x", { key: "station.refused.nope" }), /a client would not take/);
    // (a key whose words name `status`, given none)
    assert.throws(() => error(400, "x", { key: "station.refused.badRequest" }), /a client would not take/);
    delete process.env.STILLFAIL_STRICT_CODES;
    assert.deepEqual(said(error(400, "x", { key: "station.refused.nope" })), [400, { error: "x" }]);
    assert.deepEqual(said(error(400, "x", { key: "station.refused.badRequest" })), [400, { error: "x" }]);
  } finally {
    if (was === undefined) delete process.env.STILLFAIL_STRICT_CODES;
    else process.env.STILLFAIL_STRICT_CODES = was;
  }
  assert.deepEqual(said(error(400, "x", code("station.refused.badRequest", { status: 400 }))), [400, { error: "x", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
});

test("T5 (R2): thrownAnswer and thrownRefusal pass on the code an error carries and make none", () => {
  // no code: text alone, the status given
  assert.equal(String(thrownAnswer(new Error("x"), 500).body), '{"error":"x"}');
  assert.deepEqual(said(thrownAnswer(new Error("x"), 409)), [409, { error: "x" }]);
  // (a thrown non-Error has no message: `{}` as before codes, never `String(e)`)
  assert.equal(String(thrownAnswer("plain").body), "{}");
  assert.equal(String(thrownAnswer({}, 400).body), "{}");
  // a Said: its words, its code
  const runtime = new Said(code("station.runtime.disabled", { runtime: "Claude Code" }), "ja");
  assert.deepEqual(said(thrownAnswer(runtime, 400)), [400, { error: runtime.message, errorCode: { key: "station.runtime.disabled", args: { runtime: "Claude Code" } } }]);
  // a Said made of no code (a program from before codes): text alone
  assert.deepEqual(said(thrownAnswer(new Said(null, "en", "words"), 400)), [400, { error: "words" }]);
  // a CodedRefusal: its text, its code; one whose code a client would not take: text alone
  assert.deepEqual(said(thrownAnswer(new CodedRefusal("gone", { errorCode: code("station.refused.chat.gone") }), 400)), [400, { error: "gone", errorCode: { key: "station.refused.chat.gone" } }]);
  assert.equal(errorCodeOf(new CodedRefusal("gone", { errorCode: { key: "station.refused.nope" } })), undefined);
  assert.deepEqual(said(thrownAnswer(new CodedRefusal("gone", { errorCode: { key: "station.refused.nope" } }), 400)), [400, { error: "gone" }]);
  // a Refused keeps its own status and code, whatever status is asked
  const refused = genericRefusal(413, "request too large");
  assert.deepEqual(said(thrownAnswer(refused, 500)), [413, { error: "request too large", errorCode: { key: "station.refused.tooLarge" } }]);
  assert.deepEqual(said(refusedAnswer(new Refused(404, "no"))), [404, { error: "no" }]);

  // thrownRefusal: a Refused as it is; any other under the status given, its code kept
  assert.equal(thrownRefusal(refused, 400), refused);
  const plain = thrownRefusal(new Error("boom"), 400);
  assert.deepEqual([plain.status, plain.message, plain.errorCode], [400, "boom", undefined]);
  const coded = thrownRefusal(runtime, 400);
  assert.deepEqual([coded.status, coded.message, coded.errorCode], [400, runtime.message, { key: "station.runtime.disabled", args: { runtime: "Claude Code" } }]);
  assert.deepEqual(said(refusedAnswer(coded)), [400, { error: runtime.message, errorCode: { key: "station.runtime.disabled", args: { runtime: "Claude Code" } } }]);
});

test("a generic 401, 403, 501 or status under 400 has no code (no site makes one), and the other statuses keep theirs", () => {
  assert.equal(genericCode(401), undefined);
  assert.equal(genericCode(403), undefined);
  assert.equal(genericCode(501), undefined);
  assert.equal(genericCode(200), undefined);
  assert.equal(genericCode(500)?.key, "station.refused.failed");
});

test("T5: Node's validCode refuses every code of the cores' INVALID_CODES table, and takes a valid one", () => {
  assert.ok(INVALID_CODES.length >= 14);
  for (const c of INVALID_CODES) assert.equal(validCode((JSON.parse(c.body) as { errorCode?: unknown }).errorCode), false, c.name);
  assert.equal(validCode({ key: "station.refused.badRequest", args: { status: 400 } }), true);
  assert.equal(validCode({ key: "station.refused.readOnly" }), true);
});
