// What of a burst of a station's events is told on (station/burst.ts): an event a later one of the same burst makes
// nothing of is not, the latest told in the place of the first; patches of the overview after its last whole one told as
// one, which leaves the overview as each in turn would.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Heard, coalesced } from "../src/station/burst.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const ev = (name: string, data: unknown, id?: string): Heard => (id === undefined ? [name, JSON.stringify(data)] : [name, JSON.stringify(data), id]);
const told = (burst: Heard[]) => coalesced(burst).map((t) => (t === null ? null : [t[0], JSON.parse(t[1])]));

/// An overview after a patch, as data.ts `patchOverview` and sync.ts read one: what it sets, then what it takes away.
function patched(overview: Record<string, unknown>, data: J): Record<string, unknown> {
  const next = { ...overview };
  const set = data !== null && typeof data.set === "object" && !Array.isArray(data.set) && data.set !== null ? data.set : null;
  const del = Array.isArray(data.del) ? data.del.filter((k: unknown) => typeof k === "string") : null;
  if (set) for (const [k, v] of Object.entries(set)) next[k] = v;
  if (del) for (const k of del) delete next[k];
  return next;
}

test("one event, or none of the kinds a later one says, is told as it came", () => {
  assert.deepEqual(told([ev("overview", { a: 1 })]), [["overview", { a: 1 }]]);
  const burst = [ev("letters", { id: 1 }), ev("thread", { id: 2 }), ev("overview-patch", { set: { a: 1 } }), ev("letters", { id: 1 })];
  assert.deepEqual(told(burst), burst.map(([n, d]) => [n, JSON.parse(d)]));
});

test("an overview and its patches before a whole overview: the last whole one, in the place of the first of them", () => {
  const burst = [
    ev("letters", { id: 1 }),
    ev("overview-patch", { set: { a: 1 } }),
    ev("overview", { v: 1 }),
    ev("thread", { id: 2 }),
    ev("overview-patch", { set: { b: 2 } }),
    ev("overview", { v: 2 }),
    ev("overview-patch", { set: { c: 3 } }),
  ];
  assert.deepEqual(told(burst), [
    ["letters", { id: 1 }],
    ["overview", { v: 2 }],
    null,
    ["thread", { id: 2 }],
    null,
    null,
    ["overview-patch", { set: { c: 3 } }],
  ]);
});

test("screens, terminals, move and workload: the latest of each, in the place of the first", () => {
  const burst = [ev("screens", { screens: [1] }), ev("move", { a: 1 }), ev("terminals", { terminals: [] }), ev("screens", { screens: [2] }), ev("move", { a: 2 }), ev("workload", {})];
  assert.deepEqual(told(burst), [["screens", { screens: [2] }], ["move", { a: 2 }], ["terminals", { terminals: [] }], null, null, ["workload", {}]]);
});

test("patches after the last whole overview, as one: what each sets and takes away in turn", () => {
  const burst = [
    ev("overview-patch", { set: { a: 1, b: 1 }, del: ["c"] }),
    ev("letters", { id: 1 }),
    ev("overview-patch", { set: { c: 2 }, del: ["a"] }),
    ev("overview-patch", { set: { a: 3 }, del: ["b"] }),
  ];
  const out = told(burst);
  assert.deepEqual(out.map((t) => t?.[0] ?? null), ["overview-patch", "letters", null, null]);
  assert.deepEqual(out[0]![1], { set: { c: 2, a: 3 }, del: ["b"] });
});

test("a patch that cannot be read: the patches told as they came", () => {
  const burst: Heard[] = [ev("overview-patch", { set: { a: 1 } }), ["overview-patch", "{not json"], ev("overview-patch", { set: { b: 1 } })];
  assert.deepEqual(coalesced(burst), burst.map(([n, d]) => [n, d]));
});

test("the patches told as one leave the overview as each told in turn would, whatever they set and take away", () => {
  // (a fixed sequence of pseudo-random bursts: the same every run)
  let seed = 7;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  const keys = ["a", "b", "c", "d", "profiles"];
  for (let round = 0; round < 500; round++) {
    const overview: Record<string, unknown> = { a: 0, c: 0, profiles: [] };
    const burst: Heard[] = [];
    for (let i = 1 + rand(6); i > 0; i--) {
      const set: Record<string, unknown> = {};
      for (let k = rand(3); k > 0; k--) set[keys[rand(keys.length)]!] = rand(9);
      const del = Array.from({ length: rand(3) }, () => keys[rand(keys.length)]!);
      const data: J = rand(5) === 0 ? { set } : rand(5) === 0 ? { del } : rand(9) === 0 ? { set: 3, del: "x" } : { set, del };
      burst.push(ev("overview-patch", data));
      if (rand(3) === 0) burst.push(ev("letters", { id: i }));
    }
    const each = burst.filter(([n]) => n === "overview-patch").reduce((o, [, d]) => patched(o, JSON.parse(d)), overview);
    const once = coalesced(burst).filter((t): t is [string, string] => t !== null && t[0] === "overview-patch").reduce((o, [, d]) => patched(o, JSON.parse(d)), overview);
    assert.deepEqual(once, each, `round ${round}`);
  }
});

test("nothing is made one across a missed: what comes after it stays after it, each side made one alone", () => {
  const burst = [
    ev("overview", { v: 1 }),
    ev("screens", { screens: [1] }),
    ev("overview-patch", { set: { a: 1 } }),
    ev("overview-patch", { set: { b: 1 } }),
    ev("missed", {}),
    ev("overview-patch", { set: { c: 1 } }),
    ev("screens", { screens: [2] }),
    ev("overview", { v: 2 }),
    ev("move", { a: 1 }),
    ev("missed", {}),
    ev("move", { a: 2 }),
  ];
  assert.deepEqual(told(burst), [
    ["overview", { v: 1 }],
    ["screens", { screens: [1] }],
    ["overview-patch", { set: { a: 1, b: 1 }, del: [] }],
    null,
    ["missed", {}],
    ["overview", { v: 2 }],
    ["screens", { screens: [2] }],
    null,
    ["move", { a: 1 }],
    ["missed", {}],
    ["move", { a: 2 }],
  ]);
  assert.deepEqual(told([ev("missed", {}), ev("missed", {})]), [["missed", {}], ["missed", {}]]);
});

test("overview profile edits use the first row of each new base and fall back at the first invalid frame", () => {
  const whole = (profiles: unknown[]) => ev("overview-patch", { set: { profiles } });
  const patch = (...set: unknown[]) => ev("overview-patch", { profilesPatch: { set } });
  const drop = ev("overview-patch", { del: ["profiles", "other"] });
  const first = whole([{ id: "a" }, { id: "b" }]);
  const next = whole([null, { id: "b" }, { id: "a" }, { id: "a", v: 7 }]);
  const edits = Array.from({ length: 40 }, (_, v) => patch({ id: "a", v }));
  const frames = [first, ...edits, drop, next, ...edits];
  assert.deepEqual(told(frames), [
    ["overview-patch", { set: { profiles: [null, { id: "b" }, { id: "a", v: 39 }, { id: "a", v: 7 }] }, del: ["other"] }],
    ...frames.slice(1).map(() => null),
  ]);
  for (const bad of [patch({ id: "b" }, { id: "missing" }), patch({ id: "" }), patch(null), drop]) {
    const original = [first, ...edits, bad, patch({ id: "a" }), next];
    assert.deepEqual(coalesced(original), original.map(([name, data]) => [name, data]));
  }
});

test("burst coalescing merges consecutive profilesPatch by id, folds into set.profiles, and clears on set/del profiles", () => {
  // 1. Consecutive profilesPatch merge by id (later wins).
  const merged = told([
    ev("overview-patch", { profilesPatch: { set: [{ id: "p1", v: 1 }] } }),
    ev("overview-patch", { set: { counts: { running: 2 } }, profilesPatch: { set: [{ id: "p2", v: 2 }, { id: "p1", v: 3 }] } }),
  ]);
  assert.deepEqual(merged, [
    ["overview-patch", { set: { counts: { running: 2 } }, del: [], profilesPatch: { set: [{ id: "p1", v: 3 }, { id: "p2", v: 2 }] } }],
    null,
  ]);

  // 2. set.profiles followed by profilesPatch folds into set.profiles.
  const folded = told([
    ev("overview-patch", { set: { profiles: [{ id: "p1", v: 1 }, { id: "p2", v: 2 }] } }),
    ev("overview-patch", { profilesPatch: { set: [{ id: "p2", v: 20 }] } }),
  ]);
  assert.deepEqual(folded, [
    ["overview-patch", { set: { profiles: [{ id: "p1", v: 1 }, { id: "p2", v: 20 }] }, del: [] }],
    null,
  ]);

  // 3. profilesPatch followed by set.profiles or del.profiles clears profilesPatch.
  const clearedSet = told([
    ev("overview-patch", { profilesPatch: { set: [{ id: "p1", v: 1 }] } }),
    ev("overview-patch", { set: { profiles: [{ id: "p1", v: 9 }] } }),
  ]);
  assert.deepEqual(clearedSet, [
    ["overview-patch", { set: { profiles: [{ id: "p1", v: 9 }] }, del: [] }],
    null,
  ]);

  const clearedDel = told([
    ev("overview-patch", { profilesPatch: { set: [{ id: "p1", v: 1 }] } }),
    ev("overview-patch", { del: ["profiles"] }),
  ]);
  assert.deepEqual(clearedDel, [
    ["overview-patch", { set: {}, del: ["profiles"] }],
    null,
  ]);

  // 4. Unfoldable unknown id after set.profiles falls back to emitting patches unmerged.
  const fallbackBurst = [
    ev("overview-patch", { set: { profiles: [{ id: "p1", v: 1 }] } }),
    ev("overview-patch", { profilesPatch: { set: [{ id: "p-missing", v: 2 }] } }),
  ];
  assert.deepEqual(coalesced(fallbackBurst), fallbackBurst.map(([n, d]) => [n, d]));
});
