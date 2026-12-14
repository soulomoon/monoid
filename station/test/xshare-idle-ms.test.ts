// Configurable cross-workspace share duration (`idleMs`): validation, permanent (`0`), custom finite durations,
// index mapping (`NO_EXPIRY_USED` / `effectiveShareUsed`), `usedChatShare`, `lapseChatShares`, `xshare.add`, and
// `lapsedMessage`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installChatShareIndex, chatShareIndexStep, liveChatShareRows, dueChatShareRows, lapsedChatShareWorkspaces } from "./reference/backfill/chat-share-index.ts";
import { Store } from "../src/store/store.ts";
import { LAPSED, NO_EXPIRY_USED, XSHARE_IDLE_MS, XSHARE_IDLE_MIN_MS, XSHARE_IDLE_MAX_MS, lapsedMessage, parseXshareIdleMs } from "../src/store/rows.ts";
import { ChatShares } from "../src/xshare/index.ts";
import { testClock } from "./hub-fakes.ts";

function finish(db: Store["db"]): void {
  while (!chatShareIndexStep(db, 64).done) {}
}

test("parseXshareIdleMs validates default, 0 (permanent), finite bounds, and rejects invalid inputs", () => {
  assert.equal(parseXshareIdleMs(undefined), XSHARE_IDLE_MS);
  assert.equal(parseXshareIdleMs(null), XSHARE_IDLE_MS);
  assert.equal(parseXshareIdleMs(0), 0);
  assert.equal(parseXshareIdleMs(XSHARE_IDLE_MIN_MS), XSHARE_IDLE_MIN_MS);
  assert.equal(parseXshareIdleMs(XSHARE_IDLE_MAX_MS), XSHARE_IDLE_MAX_MS);
  assert.equal(parseXshareIdleMs(3_600_000), 3_600_000);
  for (const bad of [-1, -60_000, 1, 59_999, XSHARE_IDLE_MAX_MS + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "60000", true, {}]) {
    assert.throws(() => parseXshareIdleMs(bad), /idleMs/);
  }
});

test("lapsedMessage preserves exact 6h LAPSED wording and formats custom durations with lapsed keyword", () => {
  assert.equal(lapsedMessage(XSHARE_IDLE_MS), LAPSED);
  const oneHour = lapsedMessage(3_600_000);
  assert.match(oneHour, /lapsed, unused for 1 hour:/);
  const twoDays = lapsedMessage(2 * 86_400_000);
  assert.match(twoDays, /lapsed, unused for 2 days:/);
  const fiveMin = lapsedMessage(5 * 60_000);
  assert.match(fiveMin, /lapsed, unused for 5 minutes:/);
});

test("chat_share_targets index handles permanent (idleMs=0) and custom finite idleMs identically to full scan", async () => {
  const time = testClock();
  const store = Store.open(":memory:", null, time.clock);
  const db = store.db;
  try {
    const t0 = store.now();
    // Permanent share (idleMs = 0): never lapses, next expiry = null
    store.setChatShare("s-perm", [{ workspace: "w-perm", name: "Perm" }], true, "a@example.com", 1, 0);
    // Short 10-minute share
    store.setChatShare("s-short", [{ workspace: "w-short", name: "Short" }], false, "a@example.com", 2, 600_000);
    // Long 24-hour share
    store.setChatShare("s-long", [{ workspace: "w-long", name: "Long" }], false, "a@example.com", 3, 86_400_000);

    installChatShareIndex(db);
    finish(db);

    // Check indexed effective_used values
    const targetRows = (db.prepare("SELECT session, used FROM chat_share_targets ORDER BY session").all() as { session: string; used: number }[])
      .map((r) => ({ session: r.session, used: r.used }));
    assert.deepEqual(targetRows, [
      { session: "s-long", used: t0 + 86_400_000 - XSHARE_IDLE_MS },
      { session: "s-perm", used: NO_EXPIRY_USED },
      { session: "s-short", used: t0 + 600_000 - XSHARE_IDLE_MS },
    ]);

    // At t0: all 3 live; next expiry is t0 + 600_000
    assert.equal(liveChatShareRows(db, t0)?.length, 3);
    assert.equal(dueChatShareRows(db, t0 - 1, t0)?.next, t0 + 600_000);
    assert.equal(store.lapseChatShares(t0 - 1), t0 + 600_000);

    // Advance 2 minutes: usedChatShare on permanent share should NOT write DB; on short share should extend by 10m
    await time.adjust(120_000);
    const beforePerm = (db.prepare("SELECT shared FROM chat_shares WHERE session = 's-perm'").get() as { shared: string }).shared;
    store.usedChatShare("s-perm", ["w-perm"]);
    const afterPerm = (db.prepare("SELECT shared FROM chat_shares WHERE session = 's-perm'").get() as { shared: string }).shared;
    assert.equal(afterPerm, beforePerm);

    store.usedChatShare("s-short", ["w-short"]);
    finish(db);
    // Now s-short expires at t0 + 120_000 + 600_000 = t0 + 720_000 (preserving idleMs = 600_000)
    assert.equal(store.chatShare("s-short")?.to[0]?.idleMs, 600_000);
    assert.equal(store.lapseChatShares(t0), t0 + 720_000);

    // Advance past s-short expiry (total +800_000ms)
    await time.adjust(680_000);
    const now1 = store.now();
    assert.equal(store.chatShare("s-short"), null);
    assert.equal(store.chatShareLapsedIdleMs("s-short", ["w-short"]), 600_000);
    assert.equal(store.chatShare("s-long")?.to.length, 1);
    assert.equal(store.chatShare("s-perm")?.to.length, 1);
    assert.deepEqual([...(lapsedChatShareWorkspaces(db, ["w-short", "w-long", "w-perm"], now1) ?? [])], ["w-short"]);
    assert.equal(store.lapseChatShares(t0 + 120_000), t0 + 86_400_000);

    // Advance 400 days: s-long lapses, s-perm is STILL live, next expiry is null
    await time.adjust(400 * 86_400_000);
    const now2 = store.now();
    assert.equal(store.chatShare("s-long"), null);
    assert.equal(store.chatShare("s-perm")?.to[0]?.idleMs, 0);
    assert.equal(store.chatShareLapsed("s-perm", ["w-perm"]), false);
    assert.deepEqual([...(lapsedChatShareWorkspaces(db, ["w-short", "w-long", "w-perm"], now2) ?? [])].sort(), ["w-long", "w-short"]);
    assert.equal(dueChatShareRows(db, now1, now2)?.next, null);
    assert.equal(store.lapseChatShares(now1), null);
  } finally {
    store.close();
  }
});

test("ChatShares.share returns idleMs and ChatShares.add preserves existing share idleMs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-xshare-idle-"));
  const time = testClock();
  const store = Store.open(join(dir, "stillfail.db"), null, time.clock);
  try {
    const t0 = store.now();
    store.insertSession({ key: "c-1", connect: "chat", runtime: "claude", profile: "cc", workspace: "/tmp", token: "t", createdAt: t0, lastActiveAt: t0 });
    const th = store.openThreadOf("ember", "CHAT", "1.1", null, "a@example.com", "c-1");
    const xs = new ChatShares({
      data: dir,
      store,
      cloud: { home: () => "W1", state: { station: "st1" }, membership: () => ({ workspace_name: "One", peers: [] }), peersCurrent: true } as any,
      ask: async () => ({ ok: true }),
      link: (c) => `https://app.still.fail/o/W1/st1/${c}`,
      title: (c) => c,
      touches: () => [],
      inbox: async () => ({ ok: true }),
      clock: time.clock,
    });
    const shown1 = await xs.share("c-1", [{ workspace: "W2", name: "Two", stations: [{ id: "st2", name: "st2" }] }], true, "a@example.com", th.id, 0);
    assert.equal(shown1?.idleMs, 0);
    // add another workspace: must preserve idleMs = 0
    const shown2 = await xs.add("c-1", { workspace: "W3", name: "Three", stations: [{ id: "st3", name: "st3" }] }, "a@example.com", th.id);
    assert.equal(shown2?.idleMs, 0);
    assert.deepEqual(shown2?.to.map((w) => w.workspace), ["W2", "W3"]);
    await xs.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
