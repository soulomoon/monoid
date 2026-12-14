// What a chat cut off by a restart was doing (store.ts `CUT_OFF_LAST`, host_sessions `cut_off_kept.pion` the same text):
// its own agent's last words by the time it was cut off, never another agent's of a chat they share.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SCHEMA } from "../src/store/schema.ts";
import { CUT_OFF_LAST } from "../src/store/store.ts";

test("a chat several agents share says the cut-off one's own last words, by the time it was cut off", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const put = db.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (7, ?, 'message', ?, ?, ?, ?)");
  put.run(1, "agent", "s-a", "a first", 1);
  put.run(2, "person", "p", "hi", 2);
  put.run(3, "agent", "s-a", "  running the\ntests  ", 3);
  put.run(4, "agent", "s-b", "another agent in the chat", 4);
  put.run(5, "agent", "s-a", "said after it was cut off", 9);
  const last = (key: string, at: number) => (db.prepare(CUT_OFF_LAST).get(7, key, at) as { text: string } | undefined)?.text;
  assert.equal(last("s-a", 5), "running the tests");
  assert.equal(last("s-b", 5), "another agent in the chat");
  assert.equal(last("s-c", 5), undefined);
});
