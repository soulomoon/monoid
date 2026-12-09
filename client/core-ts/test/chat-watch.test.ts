// `chatWatch { station, session }` stays live while no page is in view (`visible: false`) so Android's background
// live notification receives status, live agent activity, privacy/mute redaction, archive removal, and sign-out
// updates immediately while normal UI topics (`chatRow`, `prefs`) remain withheld until the app returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError } from "../src/error.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { base, started } from "./station-fixture.ts";

const S = "ws/st";

test("chatWatch emits live updates while app is hidden, redacts fail-closed, and stops on archive or sign-out", async () => {
  const answers = base();
  const baseRow = (answers["GET /chats?shared=1"] as Record<string, unknown>[])[0];
  const s = await started(answers);
  const ui = s.core.connect();
  try {
    // Enable notifications preview explicitly and open both chatRow (withheld in bg) and chatWatch (unseen: true).
    call(s.core, ui, 1, "notify.set", { preview: true });
    subscribe(s.core, ui, 2, { topic: "chatRow", station: S, session: "k1" });
    subscribe(s.core, ui, 3, { topic: "chatWatch", station: S, session: "k1" });
    call(s.core, ui, 4, "client.focus", { visible: true, focused: true });
    await s.host.time.pass(500, 10);

    const values = new Map();
    apply(s.host, values);
    const initial = v(values, 3);
    assert.equal(initial.authorized, true);
    assert.equal(initial.exists, true);
    assert.equal(initial.preview, true);
    assert.equal(initial.title, "部署");

    // Background the app: store.inView(false) withholds chatRow, while chatWatch continues emitting.
    call(s.core, ui, 5, "client.focus", { visible: false, focused: false });
    await s.host.time.pass(200, 10);
    apply(s.host, values);
    const countFor = (id: number) => s.host.emitted.filter(([, m]) => (m as { id?: number }).id === id).length;

    // 1. Agent starts working in background -> chatWatch updates immediately, chatRow stays withheld.
    const rowRunning = {
      ...baseRow,
      agents: [{ ...(baseRow.agents as Record<string, unknown>[])[0], process: "running" }],
    };
    s.push("chat-shared", rowRunning);
    await s.host.time.pass(300, 10);
    assert.equal(countFor(2), 0, "chatRow must remain withheld while app is hidden");
    assert.ok(countFor(3) > 0, "chatWatch must emit while app is hidden");
    apply(s.host, values);
    assert.equal(v(values, 3).state, "run");

    // 2. Live transcript tool-call event arrives over the real station SSE stream while hidden -> proves
    //    chatWatch's watch of `live` passes `#transcriptSpared` and carries `live.activity.now.text` in background.
    s.push("live", {
      key: "k1",
      type: "timeline",
      start: 0,
      entries: [{ kind: "tool_call", callId: "call-1", tool: "Bash", text: JSON.stringify({ command: "pnpm test" }) }],
    });
    await s.host.time.pass(200, 10);
    apply(s.host, values);
    assert.ok(String(v(values, 3).activity).includes("pnpm test"), `expected station SSE live activity, got ${JSON.stringify(v(values, 3).activity)}`);

    // 3. Turn off notification preview while hidden -> chatWatch immediately redacts title/activity/lastText.
    call(s.core, ui, 6, "notify.set", { preview: false });
    await s.host.time.pass(200, 10);
    apply(s.host, values);
    assert.equal(v(values, 3).preview, false);
    assert.equal(v(values, 3).title, "");
    assert.equal(v(values, 3).activity, "");
    assert.equal(v(values, 3).lastText, "");

    // 4. Re-enable preview, then mute this workspace -> redacted again.
    call(s.core, ui, 7, "notify.set", { preview: true, workspaces: { ws: false } });
    await s.host.time.pass(200, 10);
    apply(s.host, values);
    assert.equal(v(values, 3).preview, false);
    assert.equal(v(values, 3).title, "");

    // 5. Chat archived / removed from station list while hidden -> chatWatch emits exists: false.
    s.push("chat-shared-removed", { id: "k1" });
    await s.host.time.pass(300, 10);
    apply(s.host, values);
    assert.equal(v(values, 3).authorized, true);
    assert.equal(v(values, 3).exists, false);

    // 6. Account signs out while hidden -> chatWatch emits authorized: false.
    s.core.inner.store.set({ topic: "accounts" }, { ok: [] });
    await s.host.time.pass(200, 10);
    apply(s.host, values);
    assert.equal(v(values, 3).authorized, false);
  } finally {
    s.core.close();
  }
});

test("chatWatch waits instead of revoking during multi-account deferred cold start and transient workspace errors", async () => {
  const answers = base();
  const s = await started(answers);
  const ui = s.core.connect();
  try {
    // Two accounts signed in: primary account loaded with `ws`, secondary account still deferred (`loaded: false`, `workspaces: []`).
    s.core.inner.store.set(
      { topic: "workspaces" },
      {
        ok: [
          { account: "a1", loaded: true, workspaces: [{ id: "ws", name: "Primary" }] },
          { account: "a2", loaded: false, workspaces: [] },
        ],
      },
    );
    // Watch a chat belonging to the deferred secondary account's workspace (`ws2`): workspace topic is still unresolved.
    subscribe(s.core, ui, 10, { topic: "chatWatch", station: "ws2/st2", session: "k2" });
    await s.host.time.pass(200, 10);
    const values = new Map();
    apply(s.host, values);
    assert.equal(values.has(10), false, "must wait while secondary account workspace is still deferred");

    // Transient 500 workspace error must also wait instead of wiping persisted watch.
    s.core.inner.store.set(
      { topic: "workspace", workspace: "ws2" },
      { err: new CoreError("http_500", "temporary error", 500) },
    );
    await s.host.time.pass(200, 10);
    apply(s.host, values);
    assert.equal(values.has(10), false, "transient 5xx workspace error must not emit authorized:false");

    // Explicit 404 not_found (after all accounts answered and none owns ws2) revokes cleanly.
    s.core.inner.store.set(
      { topic: "workspace", workspace: "ws2" },
      { err: new CoreError("not_found", "no access", 404) },
    );
    await s.host.time.pass(200, 10);
    apply(s.host, values);
    assert.equal(v(values, 10).authorized, false, "explicit 404 access revocation must emit authorized:false");
  } finally {
    s.core.close();
  }
});
