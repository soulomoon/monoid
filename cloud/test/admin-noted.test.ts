// Who opened the console, as the API Worker's isolate notes it (src/admin-noted.ts): its operator noted once
// for every call at once and once in OPERATOR_NOTE_MS, one that failed noted again by the next.
import assert from "node:assert/strict";
import test from "node:test";
import { noteOperatorOnce, OPERATOR_NOTE_MS, resetNotedForTests } from "../src/admin-noted";

test("an operator is noted once for calls at once, again once a note failed, and again past OPERATOR_NOTE_MS", async () => {
  let now = 1_900_000_000_000;
  const clock = () => now;
  try {
    resetNotedForTests();
    let notes = 0;
    let fail = false;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const note = async () => {
      notes++;
      await held;
      if (fail) throw new Error("lost");
    };
    // Cold: ten calls at once, one note, all answered by it.
    const all = Promise.all(Array.from({ length: 10 }, () => noteOperatorOnce("op", "Op@X.io", note, clock)));
    release();
    await all;
    assert.equal(notes, 1);
    // Held: none (the same email in another case is the same operator).
    await noteOperatorOnce("op", "op@x.io", note, clock);
    assert.equal(notes, 1);
    // A note that fails is kept by nobody: the next call notes again.
    now += OPERATOR_NOTE_MS;
    fail = true;
    await assert.rejects(() => Promise.all([noteOperatorOnce("op", "op@x.io", note, clock), noteOperatorOnce("op", "op@x.io", note, clock)]));
    assert.equal(notes, 2);
    fail = false;
    await noteOperatorOnce("op", "op@x.io", note, clock);
    assert.equal(notes, 3);
    await noteOperatorOnce("op", "op@x.io", note, clock);
    now += OPERATOR_NOTE_MS - 1;
    await noteOperatorOnce("op", "op@x.io", note, clock);
    assert.equal(notes, 3);
    now += 1;
    await noteOperatorOnce("op", "op@x.io", note, clock);
    assert.equal(notes, 4);
  } finally {
    resetNotedForTests();
  }
});
