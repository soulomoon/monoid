import assert from "node:assert/strict";
import { test } from "node:test";
import { FocusWindowMux } from "../web/src/core/pion-focus-mux.ts";

function focusWindow(msg: Record<string, unknown>): unknown {
  return (msg.params as Record<string, unknown> | undefined)?.window;
}

test("FocusWindowMux isolates window IDs across tabs and closes them on disconnect", () => {
  const mux = new FocusWindowMux();

  // Tab 1 and Tab 2 both omit `window` (default local window 0); they must get disjoint core window IDs >= 1.
  const t1Visible = mux.rewrite(1, { id: 1, call: "client.focus", params: { visible: true, focused: true } });
  const t2Visible = mux.rewrite(2, { id: 1, call: "client.focus", params: { visible: true, focused: true } });
  assert.equal(focusWindow(t1Visible), 1);
  assert.equal(focusWindow(t2Visible), 2);

  // Subsequent updates from Tab 2 (going hidden/blurred) keep Tab 2's own core window ID, never clobbering Tab 1.
  const t2Hidden = mux.rewrite(2, { id: 2, call: "client.focus", params: { visible: false, focused: false } });
  assert.equal(focusWindow(t2Hidden), 2);

  // Explicit numeric local window IDs are also namespaced per tab.
  const t1Win5 = mux.rewrite(1, { id: 3, call: "client.focus", params: { window: 5, visible: true } });
  const t2Win5 = mux.rewrite(2, { id: 3, call: "client.focus", params: { window: 5, visible: false } });
  const w1 = focusWindow(t1Win5) as number;
  const w2 = focusWindow(t2Win5) as number;
  assert.notEqual(w1, w2);
  assert.notEqual(w1, 1);

  // Explicit `closed: true` releases only that tab's mapped window.
  const t2Close0 = mux.rewrite(2, { id: 4, call: "client.focus", params: { closed: true } });
  assert.equal(focusWindow(t2Close0), 2);
  // Closing an unmapped window allocates a fresh unused ID and never collides with another tab's window.
  const t2CloseGhost = mux.rewrite(2, { id: 5, call: "client.focus", params: { window: 99, closed: true } });
  assert.ok((focusWindow(t2CloseGhost) as number) > 4);

  // Disconnecting Tab 1 returns all of Tab 1's active core windows to close, leaving Tab 2 untouched.
  assert.deepEqual(mux.release(1).sort((a, b) => a - b), [1, w1].sort((a, b) => a - b));
  assert.deepEqual(mux.release(1), []);
  assert.deepEqual(mux.release(2), [w2]);
});

test("FocusWindowMux ignores non-focus calls and leaves invalid window parameters untouched", () => {
  const mux = new FocusWindowMux();
  const other = { id: 1, call: "chat.send", params: { text: "hi" } };
  assert.strictEqual(mux.rewrite(1, other), other);

  const invalid = { id: 2, call: "client.focus", params: { window: "bad", visible: true } };
  assert.strictEqual(mux.rewrite(1, invalid), invalid);
});
