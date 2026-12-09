// Whether a code a station wrote is one a client takes (client/i18n/notice-code.ts): its key a `station.` key of the
// station catalog, its args exactly that key's en placeholders, each a string of at most 4,000 UTF-16 units, a finite
// number, a list of at most 100 strings or a code (at most 4 deep, by the same rules). For the Node and reader tests.
import { readFileSync } from "node:fs";
import { validCode } from "../src/ops/notice-code.ts";

const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
type Words = Record<string, string | Record<string, string>>;
/// station.json and station.refused.json: a code's key is a key of either.
const catalog = (lang: string): Words => ({
  ...JSON.parse(readFileSync(new URL(`../../client/i18n/catalog/${lang}/station.json`, import.meta.url), "utf8")),
  ...JSON.parse(readFileSync(new URL(`../../client/i18n/catalog/${lang}/station.refused.json`, import.meta.url), "utf8")),
});
const CATALOGS = Object.fromEntries(LANGS.map((l) => [l, catalog(l)])) as Record<(typeof LANGS)[number], Words>;
const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const MEMBERS = new Set(["key", "args", "failed", "restAt"]);

const names = (value: Words[string]): string[] => {
  const texts = typeof value === "string" ? [value] : Object.values(value);
  return [...new Set(texts.flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!)))].sort();
};

/// What is wrong with `code` (none: a client takes it); `text`: the entry's, for `restAt`.
export function codeProblems(code: unknown, text?: string, depth = 1, at = "code"): string[] {
  if (depth > 4) return [`${at}: deeper than 4`];
  if (code === null || typeof code !== "object" || Array.isArray(code)) return [`${at}: not an object`];
  const c = code as Record<string, unknown>;
  const wrong: string[] = [];
  for (const m of Object.keys(c)) if (!MEMBERS.has(m)) wrong.push(`${at}: ${m}?`);
  if (typeof c.key !== "string" || !KEY.test(c.key)) return [...wrong, `${at}: key ${JSON.stringify(c.key)}`];
  const en = CATALOGS.en[c.key];
  if (en === undefined || LANGS.some((l) => CATALOGS[l][c.key as string] === undefined)) return [...wrong, `${at}: ${c.key} not in every catalog`];
  const want = names(en);
  const args = c.args === undefined ? {} : c.args;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return [...wrong, `${at}: args not an object`];
  if (c.args !== undefined && Object.keys(args).length === 0) wrong.push(`${at}: empty args (left out instead)`);
  const given = Object.keys(args).sort();
  if (given.join() !== want.join()) wrong.push(`${at}: ${c.key} takes {${want}}, given {${given}}`);
  for (const [name, v] of Object.entries(args as Record<string, unknown>)) {
    const here = `${at}.${name}`;
    if (typeof v === "string") {
      if (v.length > 4000) wrong.push(`${here}: longer than 4000`);
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) wrong.push(`${here}: not finite`);
    } else if (v !== null && typeof v === "object" && "list" in v) {
      const list = (v as { list: unknown }).list;
      if (!Array.isArray(list) || list.length > 100 || list.some((x) => typeof x !== "string") || Object.keys(v).length !== 1) wrong.push(`${here}: bad list`);
    } else wrong.push(...codeProblems(v, undefined, depth + 1, here));
  }
  if (depth > 1 && (c.failed !== undefined || c.restAt !== undefined)) wrong.push(`${at}: a nested code is no notice`);
  if (c.failed !== undefined && c.failed !== true) wrong.push(`${at}: failed ${JSON.stringify(c.failed)}`);
  if (c.failed === true && text !== undefined && !text.startsWith("⚠️ ")) wrong.push(`${at}: failed, its text not "⚠️ "`);
  if (depth === 1 && c.failed !== true && text !== undefined && text.startsWith("⚠️ ")) wrong.push(`${at}: its text "⚠️ ", not failed`);
  if (depth > 1 && Object.keys(c).some((m) => m !== "key" && m !== "args")) wrong.push(`${at}: a nested code has only key and args`);
  // (the station's own rule, the one it takes codes from elsewhere by, agrees: ops/notice-code.ts `validCode`)
  if (depth === 1 && wrong.length === 0 && !validCode(code)) wrong.push(`${at}: not validCode`);
  if (c.restAt !== undefined && (!Number.isInteger(c.restAt) || (c.restAt as number) <= 0 || (text !== undefined && (c.restAt as number) > text.length))) wrong.push(`${at}: restAt ${c.restAt}`);
  return wrong;
}
