// Newcomers of safe mode waiting to be let in (src/views/lock-newcomers.ts): who counts as one, what an owner's or
// admin's device lists of the cloud's asks, and what goes to the cloud.
import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";
import { askManagers, askText, askedDone, letIn, newcomerOf, readRequests, requestedHere, waitingPeople } from "../src/views/lock-newcomers.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

/// An inner with a cloud that answers `requests` and notes what it was sent.
function inner(requests: unknown[], posted: unknown = { notified: 1 }) {
  const sent: [string, string, string, unknown][] = [];
  const forks: Effect.Effect<unknown, unknown>[] = [];
  // (whose the workspace is here: the account asked as last, unless a test says another)
  const owner = { now: null as string | null, last: null as string | null };
  const it = {
    workspaces: { owner: () => owner.now ?? owner.last },
    provider: { request: (sub: string, method: string, path: string, body: unknown) => {
      sent.push([sub, method, path, body]);
      owner.last = sub;
      if (method === "POST" && posted instanceof Error) return Effect.fail(posted);
      return Effect.succeed(method === "GET" ? { requests } : method === "POST" ? posted : {});
    } },
    runner: { fork: (e: Effect.Effect<unknown, unknown>) => forks.push(e) },
    host: { appKeys: true },
    data: { get: () => ({ device: { name: "Lin's Mac" } }) },
  } as never;
  const run = () => { for (const e of forks.splice(0)) Effect.runSync(e as Effect.Effect<unknown>); };
  return { it, sent, run, owner };
}

test("a newcomer is one the lock names no app device of; a web page of theirs does not let them in", () => {
  assert.equal(newcomerOf([{ sub: "u1", kind: "app" }], "u2"), true);
  assert.equal(newcomerOf([{ sub: "u2", kind: "web" }], "u2"), true);
  assert.equal(newcomerOf([{ sub: "u2", kind: "app" }], "u2"), false);
  assert.equal(newcomerOf([], null), false);
});

test("an owner's or admin's device lists the newcomers the cloud says wait, the latest of each, never one already let in", () => {
  // (as the cloud lists them, oldest first: Bob asked from a laptop, then from his Mac, within one second)
  const { it, run } = inner([
    { base: B, sub: "bob", email: "bob@example.com", kind: "web", label: "", code: "Y", created_at: 3 },
    { base: A, sub: "bob", email: "bob@example.com", kind: "app", label: "Bob's Mac", code: "X", created_at: 3 },
    { base: C, sub: "cat", email: "cat@example.com", kind: "app", label: "", code: "Z", created_at: 1 },
    { base: "d".repeat(64), sub: "gone", email: "gone@example.com", kind: "app", label: "", code: "W", created_at: 1 },
  ]);
  let told = 0;
  Effect.runSync(readRequests(it, "ws", "alice", () => told++));
  run();
  assert.equal(told, 1);
  assert.equal(requestedHere(it, "ws", A), true);
  const people = new Map([["bob", { sub: "bob", email: "bob@example.com", name: "Bob" }], ["cat", { sub: "cat", email: "cat@example.com", name: "" }]]);
  const code = (b: string) => `code-${b.slice(0, 2)}`;
  // (cat already has an app device in the lock: let in; "gone" is no member any more)
  const rows = waitingPeople(it, "ws", true, [{ id: "x", sub: "cat", kind: "app" }], people, code);
  assert.deepEqual(rows, [{ base: A, sub: "bob", nameText: "Bob", email: "bob@example.com", metaText: "Bob's Mac · 设备码 code-aa" }]);
  assert.deepEqual(waitingPeople(it, "ws", false, [], people, code), [], "a member sees none");
  // (one of Bob's devices let in by this one: off the list here and at the cloud)
  letIn(it, "ws", "alice", A);
  assert.equal(requestedHere(it, "ws", A), false);
});

test("a newcomer's ask goes to the cloud once, and is taken off as the device is let in", () => {
  const { it, sent, run } = inner([]);
  let told = 0;
  askManagers(it, "ws", "bob", A, () => told++);
  assert.match(askText(it, "ws", null, 0), /正在通知管理员/, "being said: never \"notified\" before it is");
  run();
  assert.equal(told, 2);
  assert.equal(askText(it, "ws", null, 0), "", "told: nothing more to say");
  assert.deepEqual(sent[0], ["bob", "POST", "/v1/workspaces/ws/lock/requests", { base: A, kind: "app", label: "Lin's Mac" }]);
  askedDone(it, "ws", "bob");
  askedDone(it, "ws", "bob");
  run();
  assert.deepEqual(sent.slice(1), [["bob", "DELETE", `/v1/workspaces/ws/lock/requests/${A}`, null]]);
});

test("a newcomer's page says when nobody was told, and when an owner or admin is there now", () => {
  const failed = inner([], new Error("offline"));
  askManagers(failed.it, "ws", "bob", A, () => {});
  failed.run();
  assert.match(askText(failed.it, "ws", null, 0), /暂时没能通知到管理员/);
  const none = inner([{ base: A, sub: "bob", created_at: 1, ready_at: 100, ready_by: "Alex" }], { notified: 0 });
  askManagers(none.it, "ws", "bob", A, () => {});
  none.run();
  assert.match(askText(none.it, "ws", null, 0), /暂时没能通知到管理员/, "nobody to push to");
  Effect.runSync(readRequests(none.it, "ws", "bob", () => {}));
  assert.match(askText(none.it, "ws", null, 200), /管理员 Alex 现在在线/);
  assert.match(askText(none.it, "ws", null, 100 + 10 * 60), /暂时没能通知到管理员/, "an old word of theirs stands no more");
  const cooled = inner([], { notified: 0, cooled: true });
  askManagers(cooled.it, "ws", "bob", A, () => {});
  cooled.run();
  assert.match(askText(cooled.it, "ws", null, 0), /申请已记录/, "told a moment ago, said so, never \"notified\" again");
});

test("a newcomer's device started again reads an owner's word of its own device, asked this run or not", () => {
  const { it } = inner([{ base: A, sub: "bob", created_at: 1, ready_at: 100, ready_by: "Alex" }]);
  Effect.runSync(readRequests(it, "ws", "bob", () => {}));
  assert.match(askText(it, "ws", A, 200), /管理员 Alex 现在在线/);
  assert.equal(askText(it, "ws", B, 200), "", "another device's word is not this one's");
});

test("the asks are read one at a time a workspace: asked again meanwhile, read once more after", () => {
  const { it, sent } = inner([]);
  const first = readRequests(it, "ws", "alice", () => {});
  for (let i = 0; i < 3; i++) Effect.runSync(readRequests(it, "ws", "alice", () => {}));
  assert.equal(sent.length, 0, "none beside the one under way");
  Effect.runSync(first);
  assert.equal(sent.filter(([, m]) => m === "GET").length, 2, "that one, then once more");
  Effect.runSync(readRequests(it, "ws", "alice", () => {}));
  assert.equal(sent.length, 3, "a read after them goes as asked");
});

test("an answer to the account the workspace was of before is dropped: never put over the one it is of now", () => {
  const { it, owner } = inner([{ base: A, sub: "old", created_at: 1, ready_at: 100, ready_by: "Alex" }]);
  owner.now = "new";
  // (read as `old`, landing after the workspace became `new`'s here: dropped)
  Effect.runSync(readRequests(it, "ws", "old", () => {}));
  assert.equal(requestedHere(it, "ws", A), false);
  // (and a row of another account is never this one's own, though the device is the same)
  const shared = inner([{ base: A, sub: "old", created_at: 1, ready_at: 100, ready_by: "Alex" }]);
  Effect.runSync(readRequests(shared.it, "ws", "old", () => {}));
  shared.owner.now = "new";
  assert.equal(askText(shared.it, "ws", A, 200), "", "another account's ask is not this one's");
});
