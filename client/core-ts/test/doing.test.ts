import assert from "node:assert/strict";
import { test } from "node:test";
import { Doing } from "../src/doing.ts";
import { t } from "../src/i18n.ts";
import { observe } from "../src/reactive.ts";

test("doing invalidates once per operation, including repeated and missing ids", () => {
  const tracker = new Doing();
  const seen: unknown[] = [];
  const stop = observe(() => { seen.push(tracker.value(() => false)); }, (job) => job());
  const id = tracker.start("job.stop", { id: "j", secret: "hidden", forceRemoveToken: "hidden" }, 2.9);
  tracker.fail(-1, "missing");
  tracker.end(0);
  tracker.fail(id, "first");
  tracker.fail(id, "again");
  tracker.end(id);
  tracker.end(id);
  stop();
  tracker.fail(id, "gone");
  const row = { call: "job.stop", params: { id: "j" }, since: 2, stage: "running" };
  const empty = { doing: [] };
  const running = { doing: [row] };
  assert.deepEqual(seen, [
    empty, running, running, running,
    { doing: [{ ...row, stage: "failed", error: "first" }] },
    { doing: [{ ...row, stage: "failed", error: "again" }] },
    empty, empty,
  ]);
});

test("doing rechecks the original entries in order even when a callback ends and starts calls", () => {
  const tracker = new Doing();
  const a = tracker.start("a", {}, 4);
  const b = tracker.start("b", {}, 3);
  const c = tracker.start("c", {}, 2);
  let checks = 0;
  const first = tracker.value(() => {
    if (++checks === 1) {
      tracker.end(b);
      tracker.end(a);
      tracker.fail(c, "late");
      tracker.start("d", {}, 1);
      return true;
    }
    return false;
  });
  assert.equal(checks, 2);
  const failed = { call: "c", params: {}, since: 2, stage: "failed", error: "late" };
  assert.deepEqual(first, { doing: [
    { call: "a", params: {}, since: 4, stage: "rechecking", note: t("core-misc.doing.rechecking") },
    { call: "b", params: {}, since: 3, stage: "running" },
    failed,
  ] });
  assert.deepEqual(tracker.value(() => false), { doing: [failed, { call: "d", params: {}, since: 1, stage: "running" }] });
});

test("doing keeps start order over sparse completions and reuse after empty", () => {
  const tracker = new Doing();
  const first = tracker.start("first", null, 5);
  for (let i = 0; i < 5000; i++) tracker.end(tracker.start("short", null, i));
  const last = tracker.start("last", null, 0);
  assert.deepEqual(tracker.value(() => false), { doing: [
    { call: "first", params: {}, since: 5, stage: "running" },
    { call: "last", params: {}, since: 0, stage: "running" },
  ] });
  tracker.end(last);
  tracker.end(first);
  assert.deepEqual(tracker.value(() => false), { doing: [] });
  assert.equal(tracker.start("again", {}, 0), last + 1);
});
