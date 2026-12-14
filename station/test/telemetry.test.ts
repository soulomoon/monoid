import assert from "node:assert/strict";
import { test } from "node:test";
import { scrubMessage, scrubPaths } from "../src/ops/telemetry.ts";

const HOME = "/Users/alice";

test("paths under home directories lose the home; quoted text in messages is cut", () => {
  assert.equal(scrubPaths("at /Users/alice/ember/src/hub.ts:12:3", HOME), "at ~/ember/src/hub.ts:12:3");
  assert.equal(scrubPaths("ENOENT: open '/home/bob/.ember/x.json'", HOME), "ENOENT: open '~/.ember/x.json'");
  assert.equal(scrubPaths("file:///Users/carol/a.ts", HOME), "file://~/a.ts");
  assert.equal(scrubMessage(`Unexpected token 'h', "hello there" is not valid JSON`, HOME), `Unexpected token '…', "…" is not valid JSON`);
  assert.equal(scrubMessage("没有找到「周报草稿」", HOME), "没有找到「…」");
  assert.equal(scrubMessage("session task failed", HOME), "session task failed");
});

test("Windows' home directories lose the home too, as written, as a URL and as JSON escapes them", () => {
  const home = "C:\\Users\\pengx";
  assert.equal(scrubPaths("at C:\\Users\\pengx\\still\\hub.ts:12:3", home), "at ~\\still\\hub.ts:12:3");
  assert.equal(scrubPaths("ENOENT: open 'C:\\Users\\bob\\.ember\\x.json'", home), "ENOENT: open '~\\.ember\\x.json'");
  assert.equal(scrubPaths("file:///C:/Users/carol/a.ts", home), "file:///~/a.ts");
  assert.equal(scrubPaths('{"path":"D:\\\\Users\\\\dan\\\\x"}', home), '{"path":"~\\\\x"}');
});
