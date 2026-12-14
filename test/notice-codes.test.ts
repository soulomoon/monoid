// How a client shows a station's coded notice (client/i18n/notice-codes.json, keyed by the notice's station key; the
// code itself: client/i18n/notice-code.ts): each key a station key every language says with the same `{names}`, each
// pill's words a client key every language says, with no `{name}` its notice does not give, and nothing else in it.
//   external: true, or the rule over its nested `why` that says so (the client core's, by name)
//   profileAction: what the notice's profile page is opened for (`auth`: sign in again; `refused`: set a proxy)
//   software: the runtime it updates or repairs; pill / short: its words on the pill (core-views.notice.*);
//   mark: what comes before its words (a relay's ↗)
// A key it does not name is said as it is (a failure one reportable).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
const I18N = new URL("../client/i18n/", import.meta.url);
type Words = Record<string, string | Record<string, string>>;
const part = (lang: string, file: string): Words => JSON.parse(readFileSync(new URL(`catalog/${lang}/${file}`, I18N), "utf8"));
const TABLE: Record<string, Record<string, unknown>> = JSON.parse(readFileSync(new URL("notice-codes.json", I18N), "utf8"));

const KEY = /^station\.[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/;
const RULES = new Set(["startReason", "compactReason", "codexUpdateReason"]);
const MEMBERS = new Set(["external", "profileAction", "software", "pill", "short", "mark", "openedChat"]);

/// The `{names}` a value takes, each once, sorted; undefined when it is not there.
function names(value: Words[string] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const texts = typeof value === "string" ? [value] : Object.values(value);
  return [...new Set(texts.flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!)))].sort();
}

/// Where `key` of `file` is not said in every language with en's `{names}`; en's names.
function sameEverywhere(file: string, key: string, wrong: string[]): string[] {
  const en = names(part("en", file)[key]);
  if (en === undefined) {
    wrong.push(`${key}: not in en/${file}`);
    return [];
  }
  for (const lang of LANGS) {
    const here = names(part(lang, file)[key]);
    if (here === undefined) wrong.push(`${key}: not in ${lang}/${file}`);
    else if (here.join() !== en.join()) wrong.push(`${key} (${lang}): {${here}} vs en {${en}}`);
  }
  return en;
}

test("every key of the table is a station key every language says alike", () => {
  const wrong: string[] = [];
  for (const key of Object.keys(TABLE)) {
    if (!KEY.test(key)) wrong.push(`${key}: not a station key`);
    sameEverywhere("station.json", key, wrong);
  }
  assert.deepEqual(wrong, []);
  assert.ok(Object.keys(TABLE).length >= 60, String(Object.keys(TABLE).length));
});

test("what the table says of a key is only what a client knows", () => {
  const wrong: string[] = [];
  for (const [key, entry] of Object.entries(TABLE)) {
    for (const m of Object.keys(entry)) if (!MEMBERS.has(m)) wrong.push(`${key}: ${m}?`);
    const { external, profileAction, software, pill, short, mark, openedChat } = entry;
    if (openedChat !== undefined && openedChat !== true) wrong.push(`${key}: openedChat ${JSON.stringify(openedChat)}`);
    if (external !== undefined && external !== true && !(typeof external === "string" && RULES.has(external))) wrong.push(`${key}: external ${JSON.stringify(external)}`);
    if (profileAction !== undefined && profileAction !== "auth" && profileAction !== "refused") wrong.push(`${key}: profileAction ${JSON.stringify(profileAction)}`);
    if (profileAction !== undefined && external !== true) wrong.push(`${key}: a profile's failure is not still.fail's`);
    if (software !== undefined) {
      const s = software as Record<string, unknown>;
      if (s.runtime !== "codex" || typeof s.preferRepair !== "boolean" || Object.keys(s).length !== 2) wrong.push(`${key}: software ${JSON.stringify(software)}`);
    }
    if (mark !== undefined && mark !== "↗ ") wrong.push(`${key}: mark ${JSON.stringify(mark)}`);
    if (short !== undefined && pill === undefined) wrong.push(`${key}: short without pill`);
    const given = names(part("en", "station.json")[key]) ?? [];
    for (const words of [pill, short]) {
      if (words === undefined) continue;
      if (typeof words !== "string" || !words.startsWith("core-views.notice.")) {
        wrong.push(`${key}: pill ${JSON.stringify(words)}`);
        continue;
      }
      for (const n of sameEverywhere("core-views.json", words, wrong)) if (!given.includes(n)) wrong.push(`${key}: ${words} takes {${n}}, which the notice does not give`);
    }
  }
  assert.deepEqual(wrong, []);
});
