// The pages' delta applier (web/src/core/delta.ts) takes the TS core's keyed ops (client/core-ts/src/collections.ts):
// what it makes is the core's value, and the rows that did not change are the same objects.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDelta, type DeltaOp } from "../../../web/src/core/delta.ts";
import { diffKeyed, specOf } from "../src/collections.ts";

const row = (station: string, id: string, title = id) => ({ station, id, title, unread: false });

test("keyed ops from the core apply and keep unchanged rows", () => {
  let seed = 11;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const spec = specOf({ topic: "chats", scope: "ws" });
  for (let round = 0; round < 200; round++) {
    const day = (daysAgo: number, n: number) => ({ daysAgo, label: `d${daysAgo}`, items: Array.from({ length: n }, (_, i) => row(`ws/${rand(3)}`, `t${daysAgo}-${i}`)) });
    const old = { loading: false, days: [day(0, rand(8)), day(1, rand(8)), day(3, rand(8))] };
    const next = structuredClone(old);
    for (const d of next.days) {
      d.items = d.items.filter(() => rand(5) > 0).map((r) => (rand(4) === 0 ? { ...r, unread: true } : r));
      if (rand(2) === 0 && d.items.length > 1) d.items.unshift(d.items.splice(rand(d.items.length), 1)[0]!);
      if (rand(3) === 0) d.items.splice(rand(d.items.length + 1), 0, row("ws/9", `n${round}`));
    }
    if (rand(4) === 0) next.days.splice(1, 1);
    const ops = diffKeyed(old, next, spec) as DeltaOp[];
    const applied = applyDelta(old, ops) as typeof old;
    assert.deepEqual(applied, next);
    // A row whose key and value are as before is the very object it was.
    const before = new Map(old.days.flatMap((d) => d.items.map((r) => [`${d.daysAgo}/${r.station}/${r.id}`, r] as const)));
    for (const d of applied.days) {
      for (const r of d.items) {
        const was = before.get(`${d.daysAgo}/${r.station}/${r.id}`);
        if (was && JSON.stringify(was) === JSON.stringify(r)) assert.equal(r, was);
      }
    }
  }
});

/** Each op applied alone, one after another: what a run of them applied at once must make. */
const oneByOne = (value: unknown, ops: DeltaOp[]) => ops.reduce((v, op) => applyDelta(v, [op]), value);

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
};

test("a run of 5,000 keyed patches on one list reads each row's key a bounded number of times", () => {
  const n = 5000;
  let reads = 0;
  const items = Array.from({ length: n }, (_, i) => {
    const item = { title: `t${i}` } as { id: string; title: string };
    Object.defineProperty(item, "id", { enumerable: true, get: () => (reads++, `r${i}`) });
    return item;
  });
  const value = { page: { items } };
  const ops: DeltaOp[] = Array.from({ length: n }, (_, j) => {
    const i = (j * 7919) % n;
    return { path: ["page", "items"], key: ["id"], patch: `r${i}`, ops: [{ path: ["title"], set: `u${i}` }] };
  });
  const applied = applyDelta(value, ops) as typeof value;
  // One walk to index the keys (keyOf reads a field twice), and one read as each patched row is copied.
  assert.ok(reads <= 4 * n, `read keys ${reads} times`);
  assert.equal(applied.page.items.length, n);
  for (let i = 0; i < n; i++) assert.deepEqual({ ...applied.page.items[i]! }, { title: `u${i}`, id: `r${i}` });
  assert.equal(value.page.items, items);
  assert.equal(items[0]!.title, "t0");
});

test("a run of keyed puts, drops, moves and patches (one changing its key) makes what applying them one by one does", () => {
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 300; round++) {
    const ids = Array.from({ length: 2 + rand(30) }, (_, i) => `k${i}`);
    // Now and then a duplicate key: the first one holding it is the one found, as a walk finds it.
    if (rand(5) === 0) ids.push(ids[rand(ids.length)]!);
    const value = deepFreeze({ meta: { n: 1 }, rows: ids.map((id, i) => ({ id, v: i })), other: [{ id: "x" }] });
    const pick = () => (rand(6) === 0 ? `k${100 + rand(5)}` : ids[rand(ids.length)]!);
    const ops: DeltaOp[] = [];
    for (let j = 0, m = 1 + rand(40); j < m; j++) {
      const path = rand(12) === 0 ? ["other"] : ["rows"];
      switch (rand(6)) {
        case 0: ops.push({ path, key: ["id"], put: { id: pick(), v: -j } }); break;
        case 1: ops.push({ path, key: ["id"], put: { id: rand(2) ? `n${j}` : pick(), v: -j }, before: rand(3) ? pick() : null }); break;
        case 2: ops.push({ path, key: ["id"], drop: pick() }); break;
        case 3: ops.push({ path, key: ["id"], move: pick(), before: rand(3) ? pick() : null }); break;
        case 4: ops.push({ path, key: ["id"], patch: pick(), ops: [{ path: ["v"], set: 1000 + j }] }); break;
        default: ops.push({ path, key: ["id"], patch: pick(), ops: [{ path: ["id"], set: rand(2) ? `c${j}` : pick() }] });
      }
    }
    deepFreeze(ops);
    const before = JSON.stringify(value);
    const opsBefore = JSON.stringify(ops);
    const applied = applyDelta(value, ops) as typeof value;
    const expected = oneByOne(value, ops) as typeof value;
    assert.deepEqual(applied, expected, `round ${round}`);
    assert.equal(JSON.stringify(value), before);
    assert.equal(JSON.stringify(ops), opsBefore);
    // What no op reached is the very object it was, row by row as one by one keeps them.
    assert.equal(applied.meta, value.meta);
    const kept = new Set<unknown>(value.rows);
    applied.rows.forEach((r, i) => assert.equal(kept.has(r), kept.has(expected.rows[i]), `round ${round} row ${i}`));
  }
});

test("a run whose moves all miss leaves the list itself, and one at a path that is not a list changes nothing", () => {
  const value = deepFreeze({ rows: [{ id: "a" }, { id: "b" }], text: "x" });
  const misses: DeltaOp[] = [
    { path: ["rows"], key: ["id"], move: "z", before: null },
    { path: ["rows"], key: ["id"], move: "y", before: "a" },
  ];
  assert.equal((applyDelta(value, misses) as typeof value).rows, value.rows);
  const notList: DeltaOp[] = [
    { path: ["text"], key: ["id"], drop: "a" },
    { path: ["text"], key: ["id"], put: { id: "c" } },
  ];
  assert.deepEqual(applyDelta(value, notList), value);
  assert.deepEqual(applyDelta(value, [{ path: ["gone"], key: ["id"], drop: "a" }, { path: ["gone"], key: ["id"], drop: "b" }]), value);
});

test("a streamed message's text append and block patch from the core apply, its other messages the same objects", () => {
  const spec = specOf({ topic: "chat" });
  const text = "A paragraph of the reply. ".repeat(40);
  const blocks = Array.from({ length: 11 }, (_, i) => ["p", [[i * 100, i * 100 + 98]]]);
  const first = { seq: 1, outgoing: true, text: "a question", md: [["p", [[0, 10]]]] };
  const chat = (t: string, md: unknown[]) => ({ messages: [first, { seq: 2, outgoing: false, text: t, md }], outbox: [], opened: [] });
  const old = chat(text, [...blocks, ["p", [[1100, 1150]]]]);
  const next = chat(text + "More of it.\n\nNext.", [...blocks, ["p", [[1100, 1161]]], ["p", [[1163, 1168]]]]);
  const ops = diffKeyed(old, next, spec) as DeltaOp[];
  assert.ok(JSON.stringify(ops).includes('"append":"More of it.\\n\\nNext."'), JSON.stringify(ops));
  const applied = applyDelta(old, ops) as typeof old;
  assert.deepEqual(applied, next);
  assert.equal(applied.messages[0], old.messages[0]);
  // a string's append onto what is not a string changes nothing
  assert.deepEqual(applyDelta({ a: [1] }, [{ path: ["a"], append: "x" }]), { a: [1] });
});
