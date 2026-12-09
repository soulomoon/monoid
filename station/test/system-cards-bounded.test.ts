// The system cards waiting are read by pending_system_cards' key, a page at a time (store `waitingSystemCards`): of all
// chats from a place on, and of one chat alone by its own range, never the table's tail.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Store, WAITING_SYSTEM_CARDS, newMessage } from "../src/store/store.ts";

test("waiting system cards are read by their key, of one chat by its range alone, a page at a time", () => {
  const store = Store.open(":memory:");
  try {
    const threads = [1, 2, 3].map((i) => store.openThread("ember", "CHAT", `t${i}`, null, null).id);
    let ts = 0;
    for (const t of threads) for (let i = 0; i < 70; i++) {
      store.insertMessage({ ...newMessage(t, String(++ts), "agent", "a", "ok?"), card: { type: "options", options: [{ label: "y" }], vault: { request: `r${ts}` } } } as ReturnType<typeof newMessage>);
    }
    const plan = (sql: string, ...args: unknown[]) => (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as { detail: string }[]).map((r) => r.detail).join("\n");
    const all = plan(`${WAITING_SYSTEM_CARDS} WHERE s.thread > ?1 OR (s.thread = ?1 AND s.n > ?2) ORDER BY s.thread, s.n LIMIT ?3`, -1, -1, 64);
    const one = plan(`${WAITING_SYSTEM_CARDS} WHERE s.thread = ?1 AND s.n > ?2 ORDER BY s.n LIMIT ?3`, threads[1], -1, 64);
    assert.match(one, /SEARCH s USING PRIMARY KEY \(thread=\? AND n>\?\)/, one);
    assert.doesNotMatch(`${all}\n${one}`, /USE TEMP B-TREE/);
    // A page at a time, of one chat alone.
    const first = store.waitingSystemCards([threads[1]!, -1], 64, threads[1]!);
    assert.equal(first.length, 64);
    assert.ok(first.every((c) => c.thread === threads[1]));
    const rest = store.waitingSystemCards([threads[1]!, first.at(-1)!.n], 64, threads[1]!);
    assert.equal(rest.length, 6);
    assert.equal(store.waitingSystemCards([-1, -1], 500).length, 210);
  } finally { store.close(); }
});
