import assert from "node:assert/strict";
import { test } from "node:test";
import { outflowUsage } from "./reference/outflow.ts";
import { makeStore } from "./reference/store.ts";
import { usage } from "./reference/usage.ts";
import { Store } from "../src/store/store.ts";

for (const count of [4, 40]) test(`a usage export keeps its rows without reading ${count} chat details`, () => {
  const store = Store.open(":memory:");
  try {
    store.insertSession({ key: "a", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/a",
      token: "a", createdAt: 1, lastActiveAt: 1, createdBy: "ann@x", ws: null });
    const calls: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const thread = store.openThreadOf("ember", "CHAT", `100.${i}`, `Chat ${i}`, "ann@x", "a");
      store.joinThread(thread.id, "a", "ember");
      calls.push([{ id: `call${i}`, at: 86_400_001, model: "claude-opus-5-5", subagent: false, fast: false,
        input: 100, cacheRead: 40, cacheWrite: 10, cacheWriteLong: 0, output: 5, calls: 1, context: null, window: null },
      { turn: null, person: "ann@x", thread: thread.id, profile: "cc" }]);
    }
    store.recordUsage("/a.jsonl", { session: "a", offset: count, model: null }, "claude", calls as never);
    const reader = makeStore(store.db, ".");
    const db = reader.db;
    let lookups = 0;
    const traced = new Proxy(db, { get(target, property) {
      if (property === "prepare") return (sql: string) => {
        if (sql === "SELECT * FROM threads WHERE id = ?") lookups++;
        return target.prepare(sql);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    Object.defineProperty(reader, "db", { value: traced, configurable: true });
    const exported = outflowUsage(reader, "en", 86_400_000, 2 * 86_400_000, 0);
    assert.equal(lookups, 0, "the export does not read chat details it will discard");
    const page = usage(reader, "en", 86_400_000n, 2n * 86_400_000n, 0n, false);
    assert.equal(lookups, count, "the usage page still reads its chat details");
    assert.equal(Object.keys(page.threads).length, count);
    assert.deepEqual(exported.rows, page.rows.map((r: any) => ({
      day: r.day, thread: r.thread, session: r.session, person: r.person, account: r.profile, runtime: r.runtime, model: r.model,
      fast: false, calls: r.calls, input: r.input, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, output: r.output, cost: r.cost,
    })));
    assert.ok(exported.rows.every((row: any) => row.cost > 0));
    assert.deepEqual(exported.people, { "ann@x": { name: null, email: "ann@x", via: "cloud" } });
    assert.equal(exported.since, page.since ?? null);
    assert.equal(page.owners, undefined, "no automated rows means owners is omitted");
  } finally { store.close(); }
});

test("usage emits session owners for automated rows with thread fallback and adds them to people", () => {
  const store = Store.open(":memory:");
  try {
    store.insertSession({ key: "live", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/live",
      token: "live", createdAt: 1, lastActiveAt: 1, createdBy: "alice@x", ws: null });
    store.insertSession({ key: "fallback", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/fallback",
      token: "fallback", createdAt: 1, lastActiveAt: 1, createdBy: null, ws: null });
    store.insertSession({ key: "gone", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/gone",
      token: "gone", createdAt: 1, lastActiveAt: 1, createdBy: "carol@x", ws: null });
    const tLive = store.openThreadOf("ember", "CHAT", "100.1", "Live auto", "alice@x", "live");
    store.joinThread(tLive.id, "live", "ember");
    const tFallback = store.openThreadOf("ember", "CHAT", "100.2", "Fallback auto", "bob@x", "fallback");
    store.joinThread(tFallback.id, "fallback", "ember");
    const tGone = store.openThreadOf("ember", "CHAT", "100.3", "Gone auto", "carol@x", "gone");
    store.joinThread(tGone.id, "gone", "ember");
    store.recordUsage("/live.jsonl", { session: "live", offset: 1, model: null }, "claude", [[
      { id: "c1", at: 86_400_001, model: "claude-opus-5-5", subagent: false, fast: false,
        input: 100, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, calls: 1, context: null, window: null },
      { turn: null, person: "system:auto", thread: tLive.id, profile: "cc" },
    ]] as never);
    store.recordUsage("/fallback.jsonl", { session: "fallback", offset: 1, model: null }, "claude", [[
      { id: "c2", at: 86_400_002, model: "claude-opus-5-5", subagent: false, fast: false,
        input: 100, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, calls: 1, context: null, window: null },
      { turn: null, person: "system:auto", thread: tFallback.id, profile: "cc" },
    ]] as never);
    store.recordUsage("/gone.jsonl", { session: "gone", offset: 1, model: null }, "claude", [[
      { id: "c3", at: 86_400_003, model: "claude-opus-5-5", subagent: false, fast: false,
        input: 100, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, calls: 1, context: null, window: null },
      { turn: null, person: "system:auto", thread: tGone.id, profile: "cc" },
    ]] as never);
    store.deleteSession("gone");
    const reader = makeStore(store.db, ".");
    const page = usage(reader, "en", 86_400_000n, 2n * 86_400_000n, 0n, false);
    assert.deepEqual(page.owners, { fallback: "bob@x", live: "alice@x" });
    assert.ok("alice@x" in (page.people as Record<string, unknown>), "live owner resolved into people");
    assert.ok("bob@x" in (page.people as Record<string, unknown>), "thread fallback owner resolved into people");
    assert.ok(!("carol@x" in (page.people as Record<string, unknown>)), "deleted sole-session chat has no owner");
  } finally { store.close(); }
});

test("usage resolves automated session owners through home/joined threads, opened_chats ancestors, entries, turns, and prior usage history", () => {
  const store = Store.open(":memory:");
  try {
    const rec = (session: string, id: string, at: number, person: string, thread: number | null) => {
      store.recordUsage(`/${session}-${id}.jsonl`, { session, offset: 1, model: null }, "claude", [[
        { id, at, model: "claude-opus-5-5", subagent: false, fast: false,
          input: 100, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, calls: 1, context: null, window: null },
        { turn: null, person, thread, profile: "cc" },
      ]] as never);
    };

    // 1. Deleted session that had earlier human usage outside the requested window -> resolved from usage_15m history.
    store.insertSession({ key: "gone-used", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/gu",
      token: "gu", createdAt: 1, lastActiveAt: 1, createdBy: "dave@x", ws: null });
    const tGoneUsed = store.openThreadOf("ember", "CHAT", "200.1", "Gone used", "dave@x", "gone-used");
    store.joinThread(tGoneUsed.id, "gone-used", "ember");
    rec("gone-used", "gu1", 10_000, "dave@x", tGoneUsed.id);
    rec("gone-used", "gu2", 86_400_001, "system:auto", tGoneUsed.id);
    store.deleteSession("gone-used");

    // 2. Child sub-chat with null created_by opened by a local parent session -> resolved via opened_chats ancestor chain.
    store.insertSession({ key: "parent", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/p",
      token: "p", createdAt: 1, lastActiveAt: 1, createdBy: "erin@x", ws: null });
    store.insertSession({ key: "child", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/c",
      token: "c", createdAt: 2, lastActiveAt: 2, createdBy: null, ws: null });
    store.db.prepare(
      "INSERT INTO opened_chats (child_station, child, parent_station, parent, key, title, link, state, created_at) VALUES ('', 'child', '', 'parent', 'k1', 'Child', NULL, NULL, 2)",
    ).run();
    rec("child", "ch1", 86_400_002, "system:auto", null);

    // 3. Automated row with thread = null while home thread has created_by -> resolved via threads.home.
    store.insertSession({ key: "home-null-th", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/h",
      token: "h", createdAt: 1, lastActiveAt: 1, createdBy: null, ws: null });
    const tHome = store.openThreadOf("ember", "CHAT", "200.3", "Home thread", "frank@x", "home-null-th");
    store.joinThread(tHome.id, "home-null-th", "ember");
    rec("home-null-th", "hn1", 86_400_003, "system:auto", null);

    // 4. Legacy session/thread with null created_by -> resolved from earliest human turn in turns.
    store.insertSession({ key: "turn-only", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/to",
      token: "to", createdAt: 1, lastActiveAt: 1, createdBy: null, ws: null });
    store.db.prepare(
      "INSERT INTO turns (id, session_key, kind, started_at, person) VALUES ('t1', 'turn-only', 'message', 100, 'grace@x'), ('t2', 'turn-only', 'message', 200, 'late@x')",
    ).run();
    rec("turn-only", "to1", 86_400_004, "system:auto", null);

    // 5. Legacy thread with null created_by and no turns -> resolved from earliest human entry in entries.
    store.insertSession({ key: "entry-only", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/eo",
      token: "eo", createdAt: 1, lastActiveAt: 1, createdBy: null, ws: null });
    const tEntry = store.openThreadOf("ember", "CHAT", "200.5", "Entry chat", null, "entry-only");
    store.joinThread(tEntry.id, "entry-only", "ember");
    store.db.prepare(
      "INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (?, 1, 'message', 'person', 'heidi@x', 'hi', 100)",
    ).run(tEntry.id);
    rec("entry-only", "eo1", 86_400_005, "system:auto", tEntry.id);

    // 6. Managed channel: session must never be given an owner even if it has created_by.
    store.insertSession({ key: "channel:cmft:t-1", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/m",
      token: "m", createdAt: 1, lastActiveAt: 1, createdBy: "ivan@x", ws: null });
    rec("channel:cmft:t-1", "m1", 86_400_006, "system:auto", null);

    // 7. Platform thread with bare entries.author and null created_by must never leak a bare platform ID as owner,
    //    and a bystander's turn in the same shared thread must not be billed for an unowned cron session.
    store.insertSession({ key: "slack-cron", connect: "slack:T1", runtime: "claude", profile: "cc", workspace: "/w/sc",
      token: "sc", createdAt: 1, lastActiveAt: 1, createdBy: null, ws: null });
    store.insertSession({ key: "slack-peer", connect: "slack:T1", runtime: "claude", profile: "cc", workspace: "/w/sp",
      token: "sp", createdAt: 1, lastActiveAt: 1, createdBy: "slack:T1:U02BOB", ws: null });
    const tSlack = store.openThread("slack:T1", "C1", "300.1", "Slack shared", null);
    store.joinThread(tSlack.id, "slack-cron", "slack:T1");
    store.joinThread(tSlack.id, "slack-peer", "slack:T1");
    store.db.prepare(
      "INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (?, 1, 'message', 'person', 'U01ALICE', 'hello', 100)",
    ).run(tSlack.id);
    rec("slack-peer", "sp1", 86_400_007, "slack:T1:U02BOB", tSlack.id);
    rec("slack-cron", "sc1", 86_400_008, "system:auto", tSlack.id);

    // 8. Cyclic opened_chats graph terminates cleanly without an owner.
    store.insertSession({ key: "cyc-a", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/ca",
      token: "ca", createdAt: 1, lastActiveAt: 1, createdBy: null, ws: null });
    store.insertSession({ key: "cyc-b", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w/cb",
      token: "cb", createdAt: 1, lastActiveAt: 1, createdBy: null, ws: null });
    store.db.prepare(
      "INSERT INTO opened_chats (child_station, child, parent_station, parent, key, title, link, state, created_at) VALUES ('', 'cyc-a', '', 'cyc-b', 'ka', NULL, NULL, NULL, 1), ('', 'cyc-b', '', 'cyc-a', 'kb', NULL, NULL, NULL, 1)",
    ).run();
    rec("cyc-a", "ca1", 86_400_009, "system:auto", null);

    const reader = makeStore(store.db, ".");
    const page = usage(reader, "en", 86_400_000n, 2n * 86_400_000n, 0n, false);
    assert.deepEqual(page.owners, {
      child: "erin@x",
      "entry-only": "heidi@x",
      "gone-used": "dave@x",
      "home-null-th": "frank@x",
      "turn-only": "grace@x",
    });
    for (const who of ["dave@x", "erin@x", "frank@x", "grace@x", "heidi@x"]) {
      assert.ok(who in (page.people as Record<string, unknown>), `${who} added to people`);
    }
    assert.ok(!("ivan@x" in (page.people as Record<string, unknown>)), "managed session excluded from owners");
    assert.ok(!("U01ALICE" in (page.people as Record<string, unknown>)), "bare platform entry author never leaked into people");
  } finally { store.close(); }
});
