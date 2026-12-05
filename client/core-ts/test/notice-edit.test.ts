// The code of a station's notice through its edits (src/entries.ts `mergeNow`): one rule, the vectors in
// client/i18n/notice-edit-vectors.json, which the Pion core's chat view (`notice_vectors_test.pion`) is tested by too.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { merge } from "../src/entries.ts";
import { noticeShown, validCode } from "../src/notice-code.ts";

type Vector = {
  name: string;
  original: { text: string; noticeCode?: unknown };
  edits: { text?: string | null; noticeCode?: unknown }[];
  expected: { text: string; noticeCode: unknown };
};
const { vectors }: { vectors: Vector[] } = JSON.parse(readFileSync(new URL("../../i18n/notice-edit-vectors.json", import.meta.url), "utf8"));

test("the_code_of_a_notice_follows_its_edits_as_the_shared_vectors_say", () => {
  assert.ok(vectors.length >= 11);
  for (const v of vectors) {
    const first = { n: 1, kind: "message", thread: 7, authorKind: "ember", author: "station", ...v.original };
    const edits = v.edits.map((e, i) => ({ n: i + 2, kind: "edit", target: 1, ...e }));
    const [message] = merge([first, ...edits]);
    assert.equal(message!.text, v.expected.text, v.name);
    assert.deepEqual(message!.noticeCode ?? null, v.expected.noticeCode, v.name);
    // (a code carried that is not valid is not said: its text is)
    if (v.expected.noticeCode !== null && !validCode(v.expected.noticeCode)) assert.equal(noticeShown(v.expected.text, message!.noticeCode, false).words, v.expected.text, v.name);
  }
});
