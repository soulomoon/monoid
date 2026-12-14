// One UI (one app, one link) with many windows: each window's `client.focus` its own, none taking another's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Attend } from "../src/attend.ts";
import { parseAttend, type FocusCall } from "../src/attend-parse.ts";
import { FakeHost } from "../src/testing.ts";
import { run } from "./run.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const focus = (v: J): FocusCall => (parseAttend("client.focus", v) as { focus: FocusCall }).focus;
const chat = (thread: number, read: number, upTo: number): J => ({
  thread: { id: thread, read },
  more: false,
  messages: Array.from({ length: upTo }, (_, i) => ({ seq: i + 1, createdAt: 0, mine: false })),
});
const X = { station: "ws1/st", thread: 7, end: true };
const Y = { station: "ws2/st", thread: 9, end: true };
const notice = (id: string, station: string, thread: number) => ({ id, station, session: `k${thread}`, thread, kind: "message" });
const sorted = (s: Set<string> | null) => (s === null ? null : [...s].sort());

test("client.focus reads window and closed, a UI of one window saying neither", () => {
  const old = focus({ visible: true, chat: X });
  assert.equal(old.window, 0);
  assert.equal(old.closed, false);
  const w = focus({ window: 3, closed: true });
  assert.equal(w.window, 3);
  assert.equal(w.closed, true);
  assert.equal(focus({ window: null }).window, 0);
  assert.throws(() => focus({ window: -1 }));
  assert.throws(() => focus({ window: "1" }));
  assert.throws(() => focus({ closed: "yes" }));
});

test("a UI saying no window is one window, as before", async () => {
  const attend = await run(Attend.load(new FakeHost()));
  attend.focus(1, focus({ visible: true, focused: true, chat: X, workspace: "ws1" }));
  attend.focus(1, focus({ chat: Y }));
  // (the same window: its chat moved, not a second one beside it; the chat it shows now is ws2's, looked at too)
  assert.deepEqual(sorted(attend.currentWorkspaces()), ["ws1", "ws2"]);
  assert.deepEqual([...attend.focusedStations()], ["ws2/st"]);
  assert.deepEqual(attend.chat("ws1/st", null, chat(7, 0, 3)).due, []);
  assert.deepEqual(attend.chat("ws2/st", null, chat(9, 0, 2)).due, [{ read: { thread: 9, seq: 2 } }]);
});

test("a chat of another workspace shown keeps that workspace in view beside the one the window says", async () => {
  const attend = await run(Attend.load(new FakeHost()));
  // (a chat opened from a link or a search of every workspace: the window still says the workspace it was on)
  attend.focus(1, focus({ visible: true, focused: true, chat: Y, workspace: "ws1" }));
  assert.deepEqual(sorted(attend.currentWorkspaces()), ["ws1", "ws2"]);
  assert.equal(attend.titled("ws2", "t", () => "Two"), "t");
  attend.focus(1, focus({ left: Y }));
  assert.deepEqual(sorted(attend.currentWorkspaces()), ["ws1"]);
  attend.focus(1, focus({ chat: Y }));
  attend.focus(1, focus({ visible: false }));
  // (none in view: every window's, its chat's too)
  assert.deepEqual(sorted(attend.currentWorkspaces()), ["ws1", "ws2"]);
});

test("two windows of one UI each keep their chat, workspace, reads and quiet notices", async () => {
  const attend = await run(Attend.load(new FakeHost()));
  attend.focus(1, focus({ window: 0, visible: true, focused: true, chat: X, workspace: "ws1" }));
  attend.focus(1, focus({ window: 1, visible: true, focused: true, chat: Y, workspace: "ws2" }));
  assert.deepEqual(sorted(attend.currentWorkspaces()), ["ws1", "ws2"]);
  assert.deepEqual([...attend.focusedStations()].sort(), ["ws1/st", "ws2/st"]);
  assert.deepEqual(attend.chat("ws1/st", null, chat(7, 0, 3)).due, [{ read: { thread: 7, seq: 3 } }]);
  assert.deepEqual(attend.chat("ws2/st", null, chat(9, 0, 4)).due, [{ read: { thread: 9, seq: 4 } }]);
  // (a message of either chat, each shown in front in its own window: neither is noticed)
  assert.ok(!attend.noticed([notice("a", "ws1/st", 7), notice("b", "ws2/st", 9)], true));
  // (titles of both workspaces in view take no workspace's name first)
  assert.equal(attend.titled("ws1", "t", () => "One"), "t");
  assert.equal(attend.titled("ws2", "t", () => "Two"), "t");
  assert.notEqual(attend.titled("ws3", "t", () => "Three"), "t");
});

for (const [what, said] of [
  ["left", { left: Y }],
  ["chat: null", { chat: null }],
  ["visible: false", { visible: false, focused: false }],
  ["closed", { closed: true }],
] as [string, J][]) {
  test(`window 1 saying ${what} leaves window 0 as it was`, async () => {
    const attend = await run(Attend.load(new FakeHost()));
    attend.focus(1, focus({ window: 0, visible: true, focused: true, chat: X, workspace: "ws1" }));
    attend.focus(1, focus({ window: 1, visible: true, focused: true, chat: Y, workspace: "ws2" }));
    attend.chat("ws1/st", null, chat(7, 0, 3));
    attend.chat("ws2/st", null, chat(9, 0, 3));
    attend.focus(1, focus({ window: 1, ...said }));
    // window 0: its chat still read as more comes, its workspace in view, its chat's notices quiet
    assert.deepEqual(attend.chat("ws1/st", null, chat(7, 3, 5)).due, [{ read: { thread: 7, seq: 5 } }]);
    assert.ok(attend.currentWorkspaces()!.has("ws1"));
    assert.ok(attend.focusedStations().has("ws1/st"));
    assert.ok(!attend.noticed([notice("x", "ws1/st", 7)], true));
    assert.ok(attend.seen());
    // window 1: its chat no longer read, its notices shown
    assert.deepEqual(attend.chat("ws2/st", null, chat(9, 3, 6)).due, []);
    assert.ok(attend.noticed([notice("y", "ws2/st", 9)], true));
    if (what !== "left" && what !== "chat: null") assert.ok(!attend.currentWorkspaces()!.has("ws2"));
  });
}

test("a closed window's own slot alone goes; with every window closed none is in view", async () => {
  const attend = await run(Attend.load(new FakeHost()));
  attend.focus(1, focus({ window: 0, visible: true, focused: true, chat: X, workspace: "ws1" }));
  attend.focus(1, focus({ window: 1, visible: true, focused: true, chat: Y, workspace: "ws2" }));
  attend.focus(2, focus({ window: 1, visible: false, chat: Y }));
  attend.chat("ws2/st", null, chat(9, 0, 3));
  // (a window never said closed: nothing moves)
  attend.focus(1, focus({ window: 5, closed: true }));
  assert.deepEqual(sorted(attend.currentWorkspaces()), ["ws1", "ws2"]);
  attend.focus(1, focus({ window: 1, closed: true }));
  // (client 2's window 1 still shows Y, out of view: its visit stays)
  assert.equal(attend.visits.size, 1);
  attend.focus(1, focus({ window: 0, closed: true }));
  assert.ok(!attend.seen());
  attend.focus(2, focus({ window: 1, closed: true }));
  assert.ok(!attend.seen());
  assert.ok(attend.shown(), "no UI says where it is: taken as looking, as before any said");
  assert.equal(attend.visits.size, 0);
  assert.equal(attend.currentWorkspaces(), null);
});

test("a UI gone takes every window of its own and none of another's", async () => {
  const attend = await run(Attend.load(new FakeHost()));
  attend.focus(1, focus({ window: 0, visible: true, focused: true, chat: X, workspace: "ws1" }));
  attend.focus(1, focus({ window: 1, visible: true, focused: true, chat: Y, workspace: "ws2" }));
  attend.focus(2, focus({ window: 0, visible: true, workspace: "ws3" }));
  attend.chat("ws1/st", null, chat(7, 0, 1));
  attend.chat("ws2/st", null, chat(9, 0, 1));
  assert.equal(attend.visits.size, 2);
  attend.gone(1);
  assert.equal(attend.visits.size, 0);
  assert.deepEqual([...attend.focusedStations()], []);
  assert.deepEqual(sorted(attend.currentWorkspaces()), ["ws3"]);
  attend.gone(2);
  assert.ok(!attend.seen());
  assert.equal(attend.currentWorkspaces(), null);
});
