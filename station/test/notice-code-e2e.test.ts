// A station notice's code end to end: a turn that fails in the `--sessions` actor program (stillfail-pion), its
// notice worded with Node's coded words and posted with `node.notice`, kept in `entries.notice` beside its text, and
// read back by the reader as `noticeCode` (ops/notice-code.ts, readops_views `notice_code_of`). The page the reader
// answers is `fixtures/notice-reader-page.json` byte for byte (its times aside), which both client cores take as a
// reader's page (client/core-ts/test/views.test.ts, Pion views `notice_vectors_test.pion`).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { setStationLang, stationLang } from "../src/ops/i18n.ts";
import { Rig, message, settle } from "./hub-fakes.ts";
import { readersOf } from "./reference.ts";
import { codeProblems } from "./notice-code-check.ts";

const binary = pionBinary();
const PAGE = new URL("./fixtures/notice-reader-page.json", import.meta.url);

/// A page as the fixture keeps it: the entries' wall times, which no test clock holds, at 0.
const steady = (page: { entries: { at?: unknown }[] }) => ({ ...page, entries: page.entries.map((e) => ("at" in e ? { ...e, at: 0 } : e)) });

test("a failed turn's notice goes from the program to entries.notice and comes back from the reader as noticeCode", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const was = stationLang();
  // (an English station, so a reader in another language reads it in its own from the code)
  setStationLang("en");
  const r = new Rig();
  try {
    const m = message();
    await r.accept(m);
    await settle();
    const why = "API Error: Connection dropped (ECONNRESET)";
    r.claude.last().end({ kind: "failed", reason: "model", message: why });
    await settle();
    const thread = r.thread("C1", m.threadTs);
    const notice = r.store.entriesBefore(thread.id, null, 1).at(-1)!;
    const want = { key: "station.notice.modelWhy", args: { why }, failed: true };
    assert.equal(notice.text, r.chat.lastText(), "the text as it was posted");
    assert.ok(notice.text!.startsWith("⚠️ The model failed: API Error"), notice.text!);
    assert.deepEqual(notice.noticeCode, want, "kept beside its text");
    assert.deepEqual(codeProblems(notice.noticeCode, notice.text!), []);
    const readers = readersOf(r.dir, binary);
    try {
      const raw = await readers.read("entries", { thread: thread.id, params: [] }, "en");
      const read = JSON.parse(raw);
      const entry = read.entries.find((e: { n: number }) => e.n === notice.n);
      assert.deepEqual(entry.noticeCode, want, "the reader gives it back as noticeCode");
      const keys = Object.keys(entry);
      assert.equal(keys[keys.indexOf("noticeCode") - 1], "at", "after at, as no run change is said");
      // (the page the cores' tests take is this one: STILLFAIL_WRITE_FIXTURES=1 writes it again)
      const got = `${JSON.stringify(steady(read), null, 2)}\n`;
      if (process.env.STILLFAIL_WRITE_FIXTURES === "1") writeFileSync(PAGE, got);
      assert.equal(got, readFileSync(PAGE, "utf8"), "the reader's page is fixtures/notice-reader-page.json");
    } finally {
      readers.close();
    }
  } finally {
    await r.close();
    setStationLang(was);
  }
});
