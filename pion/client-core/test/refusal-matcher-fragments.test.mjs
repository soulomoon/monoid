// The words of every `station.refused.*` key, in every language, against the English fragments the cores' text
// matchers look for in a station's refusal (`client/core-ts/src/views/vault.ts` `requestGone`, `memberNotInLock`,
// `rootMissingRefusal`, `views/xshare.ts` `otherShared`; `cc_vault_*.pion`, `cc_xshare.pion`). The Pion core says a code
// by its words and compares the words, so words that held such a fragment would be taken by the wrong matcher. Read from
// the catalog both cores are made of and from the Pion catalog generated from it.
//
//   node --test pion/client-core/test/refusal-matcher-fragments.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const ROOT = new URL("../../../", import.meta.url);
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
/// Matchers that look anywhere in the words, and those that look at their start (`^no such .*request`, `^the request is (granted|denied|expired|withdrawn)`).
const ANYWHERE = ["is not in the lock", "not an app device in the lock", "signed by one of its owner's devices in the lock", "another chat of this agent"];
const AT_START = [/^no such .*request\b/i, /^the request is (?:granted|denied|expired|withdrawn)\b/i];

const hits = (text) => [...ANYWHERE.filter((f) => text.includes(f)), ...AT_START.filter((r) => r.test(text)).map(String)];

test("no language's station.refused.* words hold a fragment an English text matcher looks for", () => {
  let seen = 0;
  for (const lang of LANGS) {
    const catalog = JSON.parse(fs.readFileSync(new URL(`client/i18n/catalog/${lang}/station.refused.json`, ROOT), "utf8"));
    for (const [key, text] of Object.entries(catalog)) {
      seen++;
      assert.deepEqual(hits(text), [], `${lang} ${key}: ${text}`);
    }
  }
  assert.ok(seen > 400, "the catalogs were read");
});

test("the Pion catalog generated from it holds none either", () => {
  let seen = 0;
  const dir = new URL("pion/client-core/packages/i18n/src/", ROOT);
  for (const file of fs.readdirSync(dir).filter((f) => /^catalog_gen(_[0-9]+)?\.pion$/.test(f))) {
    const src = fs.readFileSync(new URL(file, dir), "utf8");
    for (const line of src.split("\n")) {
      if (!line.includes('"station.refused.')) continue;
      seen++;
      for (const m of line.matchAll(/CatalogEntry::Plain\("((?:[^"\\]|\\.)*)"\)/g)) assert.deepEqual(hits(JSON.parse(`"${m[1]}"`)), [], line.slice(0, 120));
    }
  }
  assert.ok(seen >= 81, "the generated catalog was read");
});
