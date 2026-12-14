// Per-person inbox triage state (api/routes/inbox-state.ts): LWW merge, GC, 400/413/403, isolation, and inboxState events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/store.ts";
import { routes } from "../src/api/routes/inbox-state.ts";
import { INBOX_STATE_BODY_MOST, INBOX_STATE_ENTRIES_MOST, emptyInboxState, inboxStateOf, mergeInboxState } from "../../shared/inbox-state.ts";

const ME = { workspace: "w1", sub: "u1", email: "lin@example.com", role: "member", name: "Lin", home: true, device: "d1" };
const OTHER = { ...ME, sub: "u2", email: "kai@example.com", name: "Kai" };
const NO_SUB = { ...ME, sub: "" };

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "inbox-state-"));
  const s = Store.open(join(dir, "stillfail.db"));
  return { s, done: () => { s.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("inbox-state: pure LWW merge, expired snooze GC, and 256-entry cap", () => {
  const a = inboxStateOf({
    v: 1,
    dismissed: { "fail:st/1@100": { at: 100 }, "trouble:st@50": { at: 50 } },
    snoozed: { "chat:st/1": { until: 5000, at: 100, wakeSeq: 3 }, "chat:st/old": { until: 1000, at: 80 } },
  });
  const b = inboxStateOf({
    v: 1,
    dismissed: { "fail:st/1@100": { at: 200, deleted: true }, "trouble:st@50": { at: 40, deleted: true } },
    snoozed: { "chat:st/1": { until: 9000, at: 200, wakeSeq: 4 } },
  });
  const merged = mergeInboxState(a, b, 2000);
  assert.deepEqual(merged.dismissed["fail:st/1@100"], { at: 200, deleted: true });
  assert.deepEqual(merged.dismissed["trouble:st@50"], { at: 50 });
  assert.deepEqual(merged.snoozed["chat:st/1"], { until: 9000, at: 200, wakeSeq: 4 });
  assert.equal(merged.snoozed["chat:st/old"], undefined, "expired snooze GC'd");

  // Cap at 256 entries, evicting tombstones first then oldest active entries.
  const big = emptyInboxState();
  for (let i = 0; i < 200; i++) big.dismissed[`d:${i}`] = { at: 1000 + i };
  for (let i = 0; i < 100; i++) big.dismissed[`t:${i}`] = { at: 500 + i, deleted: true };
  const trimmed = mergeInboxState(big, emptyInboxState(), 2000);
  assert.equal(Object.keys(trimmed.dismissed).length + Object.keys(trimmed.snoozed).length, INBOX_STATE_ENTRIES_MOST);
  assert.equal(trimmed.dismissed["d:0"]?.at, 1000, "active entries preserved while tombstones evicted");
  assert.equal(trimmed.dismissed["t:0"], undefined, "oldest tombstone evicted");
});

test("inbox-state route: GET/PUT LWW, 403/400/413, member isolation, and inboxState event", async () => {
  const { s, done } = makeStore();
  try {
    const told: Array<[string, string]> = [];
    let now = 1000;
    const at = routes({ kept: s, told: (ws, sub) => told.push([ws, sub]), now: () => now });
    const ask = async (method: "GET" | "PUT", who: typeof ME, raw?: string | object) => {
      const body = raw === undefined ? Buffer.alloc(0) : Buffer.from(typeof raw === "string" ? raw : JSON.stringify(raw));
      const a = await at.find((x) => x.method === method)!.handle({ method, path: "/inbox-state", query: [], headers: {}, body, viewer: who } as never, [] as never);
      return { status: a.status, body: JSON.parse(a.body.toString("utf8")) };
    };

    assert.equal((await ask("GET", NO_SUB)).status, 403);
    assert.equal((await ask("PUT", NO_SUB, { state: emptyInboxState() })).status, 403);
    assert.deepEqual(await ask("GET", ME), { status: 200, body: { state: null } });

    // 400 invalid JSON / invalid shape, 413 oversized
    assert.equal((await ask("PUT", ME, "{")).status, 400);
    assert.equal((await ask("PUT", ME, { state: { v: 2, dismissed: {}, snoozed: {} } })).status, 400);
    assert.equal((await ask("PUT", ME, "x".repeat(INBOX_STATE_BODY_MOST + 1))).status, 413);

    // PUT merges and notifies once; identical PUT does not re-notify
    const p1 = await ask("PUT", ME, {
      state: { v: 1, dismissed: { "connect:st/1@a": { at: 100 } }, snoozed: { "chat:st/1": { until: 5000, at: 100 } } },
    });
    assert.equal(p1.status, 200);
    assert.deepEqual(told, [["w1", "u1"]]);

    const p1Again = await ask("PUT", ME, {
      state: { v: 1, dismissed: { "connect:st/1@a": { at: 100 } }, snoozed: { "chat:st/1": { until: 5000, at: 100 } } },
    });
    assert.equal(p1Again.status, 200);
    assert.equal(told.length, 1, "no duplicate event when unchanged");

    // Member isolation
    assert.deepEqual(await ask("GET", OTHER), { status: 200, body: { state: null } });

    // LWW merge from second device
    const p2 = await ask("PUT", ME, {
      state: { v: 1, dismissed: { "connect:st/1@a": { at: 200, deleted: true } }, snoozed: {} },
    });
    assert.equal(p2.status, 200);
    assert.deepEqual(p2.body.state.dismissed["connect:st/1@a"], { at: 200, deleted: true });
    assert.deepEqual(p2.body.state.snoozed["chat:st/1"], { until: 5000, at: 100 });
    assert.equal(told.length, 2);
  } finally {
    done();
  }
});
