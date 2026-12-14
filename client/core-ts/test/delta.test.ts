// The Rust core's delta.rs tests, ported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, diff, jsonLength, largerThan } from "../src/delta.ts";
import { toJson, utf8 } from "../src/util.ts";
import { Rng } from "./sim-iroh.ts";
import { seeds } from "./sim-seeds.ts";

function roundTrip(old: unknown, next: unknown) {
  const ops = diff(old, next);
  const patched = apply(structuredClone(old), ops);
  assert.deepEqual(patched, next, `ops ${JSON.stringify(ops)}`);
  return ops;
}

test("equal_values_need_no_ops", () => {
  assert.deepEqual(roundTrip({ a: [1, { b: null }] }, { a: [1, { b: null }] }), []);
});

test("a_grown_array_is_one_append", () => {
  const ops = roundTrip({ detail: { timeline: [1, 2], usage: { n: 1 } } }, { detail: { timeline: [1, 2, 3, 4], usage: { n: 1 } } });
  assert.deepEqual(ops, [{ path: ["detail", "timeline"], append: [3, 4] }]);
});

test("an_edited_item_is_one_set", () => {
  const ops = roundTrip({ items: [{ text: "a" }, { text: "b" }] }, { items: [{ text: "a" }, { text: "bc" }] });
  assert.deepEqual(ops, [{ path: ["items", 1, "text"], set: "bc" }]);
});

test("keys_are_added_and_removed", () => {
  const ops = roundTrip({ state: "offline", message: "断了" }, { state: "online", since: 5 });
  assert.equal(ops.length, 3);
  for (const op of [{ path: ["state"], set: "online" }, { path: ["since"], set: 5 }, { path: ["message"], remove: true }]) {
    assert.ok(ops.some((o) => JSON.stringify(o) === JSON.stringify(op)), JSON.stringify(ops));
  }
});

test("anything_else_is_set_whole", () => {
  assert.deepEqual(roundTrip({ a: [1, 2, 3] }, { a: [1, 2] }), [{ path: ["a"], set: [1, 2] }]);
  assert.deepEqual(roundTrip({ a: [1, 2] }, { a: [0, 1, 2] }), [{ path: ["a"], set: [0, 1, 2] }]);
  roundTrip({ a: { b: 1 } }, { a: [1] });
  assert.deepEqual(roundTrip([1], "x"), [{ path: [], set: "x" }]);
});

// A streamed reply's blocks: the last one took its last words and a block came after it. That block and the new one
// go, not every block again; where more than its last item changed, or the ops weigh as much as the array, it goes whole.
test("a_grown_array_whose_last_item_changed_patches_it_and_appends", () => {
  const words = (i: number) => `words of block ${i} `.repeat(8);
  const block = (i: number, text = words(i)) => ["p", [[i * 100, i * 100 + 90]], { text }];
  const old = { md: [block(0), block(1), block(2), block(3, "half")] };
  const next = { md: [block(0), block(1), block(2), block(3), block(4, "new")] };
  assert.deepEqual(roundTrip(old, next), [
    { path: ["md", 3, 2, "text"], set: words(3) },
    { path: ["md"], append: [block(4, "new")] },
  ]);
  // changed in more places than its end: whole, its items diffed no further
  const two = { md: [block(0), block(1, "edited"), block(2), block(3), block(4, "new")] };
  assert.deepEqual(roundTrip(old, two), [{ path: ["md"], set: two.md }]);
  // nested: a list's last item growing as an item comes after it, inside the last block
  const list = (items: string[]) => ["list", items.map((t) => ["li", [t.repeat(30)]])];
  const nested = roundTrip({ md: [block(0), list(["a", "e", "f", "b"])] }, { md: [block(0), list(["a", "e", "f", "bc", "d"])] });
  assert.deepEqual(nested, [
    { path: ["md", 1, 1, 3, 1, 0], set: "bc".repeat(30) },
    { path: ["md", 1, 1], append: [["li", ["d".repeat(30)]]] },
  ]);
});

test("a_grown_array_goes_whole_where_nothing_it_had_is_the_same_or_its_ops_weigh_more", () => {
  assert.deepEqual(roundTrip({ a: [1, 2] }, { a: [3, 4, 5] }), [{ path: ["a"], set: [3, 4, 5] }]);
  // its one item changed: nothing it had is the same
  assert.deepEqual(roundTrip({ a: [{ t: "x".repeat(50) }] }, { a: [{ t: "y".repeat(50) }, 1] }), [{ path: ["a"], set: [{ t: "y".repeat(50) }, 1] }]);
  // one short item of two changed: its op and the append are longer than the array
  assert.deepEqual(roundTrip({ a: [1, 2] }, { a: [1, 3, 4] }), [{ path: ["a"], set: [1, 3, 4] }]);
  // an empty array grown is an append, as before
  assert.deepEqual(roundTrip({ a: [] }, { a: [1] }), [{ path: ["a"], append: [1] }]);
});

// A streamed reply's text grows at its end: what is new goes, not the whole text again, where the old text was at least
// 32 bytes as JSON (counted the same in the Pion core, whose lengths are UTF-8 bytes); a short one is set as before.
test("a_long_string_grown_at_its_end_is_an_append_of_its_end", () => {
  const appends = (old: string, more: string) => assert.deepEqual(roundTrip({ t: old }, { t: old + more }), [{ path: ["t"], append: more }]);
  const sets = (old: string, next: string) => assert.deepEqual(roundTrip({ t: old }, { t: next }), [{ path: ["t"], set: next }]);
  appends("A streamed reply says more. ".repeat(700), "And a few more words.");
  appends("中文".repeat(20), "再多一些😀");
  sets("a", "ab");
  sets("hello", "hello world");
  sets("x".repeat(29), "x".repeat(29) + "yyyy");
  appends("x".repeat(30), "yyyy");
  // the bound is bytes as JSON in UTF-8, whatever the letters
  sets("中".repeat(9), "中".repeat(10));
  appends("中".repeat(10), "文");
  sets("😀".repeat(7), "😀".repeat(7) + "!");
  appends("😀".repeat(7) + "ab", "!");
  appends("😀".repeat(8), "!");
  appends('line one\nline two\nline "3"', "!");
  sets('line one\nline two\nline "33', 'line one\nline two\nline "33!');
  appends("\u0001".repeat(5), "x");
  sets("\u0001".repeat(4), "\u0001".repeat(4) + "x");
  // changed anywhere but its end, or shorter: whole
  const text = "Words of a reply. ".repeat(10);
  sets(text, "w" + text.slice(1) + "more");
  sets(text, text.slice(0, -1));
  assert.deepEqual(roundTrip({ t: text }, { t: text }), []);
  // a surrogate pair cut where the old string ends (the Pion core holds U+FFFD for that half): whole
  const cut = "x".repeat(40) + "😀".slice(0, 1);
  sets(cut, cut + "😀".slice(1) + "y");
  appends(cut, "y");
});

test("a_string_append_applies_to_a_string_alone_and_an_array_append_to_an_array_alone", () => {
  const v = () => ({ s: "abc", a: [1] });
  assert.deepEqual(apply(v(), [{ path: ["s"], append: [1] }, { path: ["a"], append: "x" }]), v());
  assert.deepEqual(apply(v(), [{ path: ["s"], append: "def" }, { path: ["a"], append: [2] }]), { s: "abcdef", a: [1, 2] });
  // a missing field is made null (as before) and nothing appended to it
  assert.deepEqual(apply(v(), [{ path: ["m"], append: "x" }]), { ...v(), m: null });
  assert.equal(apply("hi", [{ path: [], append: "!" }]), "hi!");
});

test("ops_parse_back", () => {
  const ops = diff({ a: [1], b: { c: 1 }, d: 0 }, { a: [1, 2], b: { c: 2 } });
  assert.deepEqual(JSON.parse(JSON.stringify(ops)), ops);
});

test("knows_when_ops_outgrow_the_value", () => {
  const small = { state: "online" };
  assert.ok(largerThan(diff({ state: "offline" }, small), small));
  const long = { timeline: Array.from({ length: 100 }, (_, i) => `message ${i}`) };
  const longer = { timeline: [...long.timeline, "one more"] };
  assert.ok(!largerThan(diff(long, longer), longer));
});

// largerThan counts the value instead of writing it out: the count is the written bytes, whatever the value holds.
test("a_value_is_counted_as_its_json_bytes", () => {
  const pieces = ["", "a", "\"", "\\", "\n", "\u0001", "中文", "😀", "\ud800", "x\udc00y", "é", "\u2028"];
  for (const seed of seeds()) {
    const rng = new Rng(seed);
    const text = () => Array.from({ length: rng.int(0, 4) }, () => pieces[rng.int(0, pieces.length - 1)]).join("");
    const value = (depth: number): unknown => {
      const k = rng.int(0, depth > 3 ? 5 : 8);
      if (k === 0) return null;
      if (k === 1) return rng.next() < 0.5;
      if (k === 2) return [0, -1, 1.5, 1e21, 2 ** 53, -0.25, Number.NaN][rng.int(0, 6)];
      if (k === 3 || k === 4) return text();
      if (k === 5) return undefined;
      if (k === 6) return Array.from({ length: rng.int(0, 4) }, () => value(depth + 1));
      return Object.fromEntries(Array.from({ length: rng.int(0, 4) }, () => [text(), value(depth + 1)]));
    };
    for (let i = 0; i < 400; i++) {
      const v = value(0);
      if (v === undefined) continue;
      const bytes = utf8(toJson(v)).length;
      const said = `seed ${seed} (SIM_SEED=${seed}), value ${i}: ${JSON.stringify(v)}`;
      assert.equal(jsonLength(v), bytes, said);
      const limit = rng.int(0, bytes + 2);
      assert.equal(jsonLength(v, limit) <= limit, bytes <= limit, `${said}, limit ${limit}`);
    }
  }
});
