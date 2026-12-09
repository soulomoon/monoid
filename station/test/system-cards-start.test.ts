// The start's pass over the waiting system cards never keeps the parts' deadlines, nor the station, from starting: a
// `holds` or a read that throws is said in the log and the parts' `onStart` run all the same (system-cards.ts `start`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { SystemCards } from "../src/sessions/system-cards.ts";
import { Store, newMessage } from "../src/store/store.ts";

test("a start whose pass over the cards fails still starts each part's deadlines, and the station", () => {
  const store = Store.open(":memory:");
  try {
    const thread = store.openThread("ember", "CHAT", "t", null, null).id;
    store.insertMessage({ ...newMessage(thread, "1", "agent", "a", "ok?"), card: { type: "options", options: [{ label: "y" }], vault: { request: "r1" } } } as ReturnType<typeof newMessage>);
    const cards = new SystemCards(store, () => {});
    const started: string[] = [];
    cards.holds("vault", () => { throw new Error("holds broke"); });
    cards.onStart(() => started.push("vault"));
    // (the store's read itself failing)
    const read = store.waitingSystemCards.bind(store);
    store.waitingSystemCards = () => { throw new Error("read broke"); };
    assert.doesNotThrow(() => cards.start());
    assert.deepEqual(started, ["vault"], "its deadlines started");
    assert.equal(cards.started, true);
    assert.equal(cards.quiet, false);
    store.waitingSystemCards = read;
    cards.onStart(() => started.push("later"));
    assert.deepEqual(started, ["vault", "later"], "one said after the start runs at once");
  } finally { store.close(); }
});
