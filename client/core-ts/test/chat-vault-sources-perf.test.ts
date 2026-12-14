import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage } from "../src/i18n.ts";
import { work, workSince } from "../src/work.ts";
import { setup, ui, link } from "./views-rig.ts";
import { held } from "./real-size-asked.ts";
import { CHAT, OPENS } from "./real-size.ts";
import type { Topic } from "../src/protocol.ts";

holdLanguage();

const CHAT_TOPIC: Topic = { topic: "chat", station: CHAT.station, thread: CHAT.thread, session: null, compact: true };

test("vault cards batch into one vaultAnswers call per compute and preserve message refs across ticks", async () => {
  let batchCalls = 0;
  let lastBatchLen = 0;
  let answerKind = "approve";
  const ansA = Object.freeze({ answer: "approve", lasts: "chat" });
  const ansB = Object.freeze({ answer: "noKey", lasts: "chat" });
  const t = setup({
    all: true,
    env: () => ({
      vaultAnswers: (_ws, asks) => {
        batchCalls++;
        lastBatchLen = asks.length;
        return asks.map(() => (answerKind === "approve" ? ansA : ansB));
      },
    }),
  });
  try {
    const now = t.host.nowMs();
    t.subscribe(1, { topic: "chat", station: "ws/s0", thread: 1, session: null });
    t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", name: "WS", stations: [{ id: "s0", name: "Alpha", online: true }], members: [] });
    t.set(link("ws/s0"), { state: "online" });
    t.set({ topic: "overview", station: "ws/s0" }, { updates: [], connects: [], profiles: [] });
    const mkSess = (running: boolean, pending = 0) => ({
      key: "k1",
      connect: "ember",
      scope: "thread",
      title: null,
      createdBy: null,
      boundTo: [],
      creator: null,
      participants: [],
      runtime: "claude",
      profile: "p1",
      profilePinned: false,
      model: null,
      effort: null,
      runtimeSessionId: null,
      workspace: "/w",
      running,
      createdAt: 1,
      lastActiveAt: 1,
      archivedAt: null,
      process: running ? "warm" : "cold",
      turns: running ? 1 : 0,
      pending,
      firstText: null,
      lastTurn: null,
    });
    t.set({ topic: "sessions", station: "ws/s0" }, [mkSess(false)]);
    t.set({ topic: "session", station: "ws/s0", key: "k1" }, { session: mkSess(false), turns: [], threads: [], jobs: [] });
    const th = {
      id: 1,
      surface: "ember",
      channel: "EMBER",
      channelName: null,
      threadTs: "1.0",
      title: null,
      createdAt: Math.trunc(now) - 10_000,
      creator: null,
      sessions: [{ thread: 1, session: "k1", connect: "ember", joinedAt: 1 }],
      last: 12,
      lastMessage: { seq: 12, thread: 1, ts: "12.0", authorKind: "agent", author: "k1", authorName: null, text: "Need secret 11", attachments: [], quotes: [], declared: null, createdAt: Math.trunc(now), editedAt: null },
      read: 0,
      unread: 0,
      people: [],
      firstText: null,
    };
    t.set({ topic: "threads", station: "ws/s0" }, [th]);
    t.set({ topic: "chatRows", station: "ws/s0" }, [{ id: "k1", thread: 1, title: "Vault chat", agents: [{ key: "k1" }] }]);
    const entries = Array.from({ length: 12 }, (_, i) => ({
      thread: 1,
      n: i + 1,
      kind: "message",
      ts: `${i + 1}.0`,
      authorKind: "agent",
      author: "k1",
      authorName: null,
      text: `Need secret ${i}`,
      at: now - (12 - i) * 1000,
      card: {
        type: "vault",
        vault: { request: `vr-${i}`, name: `Token ${i}`, reason: "deploy", mode: "proxy", hosts: ["api.github.com"] },
      },
    }));
    t.set({ topic: "thread", station: "ws/s0", thread: 1 }, {
      thread: th,
      entries,
      first: 1,
      last: 12,
    });

    const topic: Topic = { topic: "chat", station: "ws/s0", thread: 1, session: null };
    const u = ui();
    t.router.computed = 0;
    await t.read(u, 1);
    assert.equal(u.value.messages.length, 12);
    assert.ok(t.router.computed >= 1);
    assert.equal(batchCalls, t.router.computed, "12 vault cards must trigger 1 batched vaultAnswers call per compute, not 12");
    assert.equal(lastBatchLen, 12);
    assert.equal(u.value.messages[0].card.vaultAsk.answer, "approve");
    const c1 = (t.views.compute(topic) as { ok: { messages: any[] } }).ok;

    // Streaming session update: recomputes chat, triggers 1 batched call, preserves every unchanged vault message ref.
    batchCalls = 0;
    t.router.computed = 0;
    t.set({ topic: "sessions", station: "ws/s0" }, [mkSess(true, 1)]);
    t.set({ topic: "session", station: "ws/s0", key: "k1" }, {
      session: mkSess(true, 1),
      turns: [],
      threads: [],
      jobs: [],
    });
    await t.read(u, 1);
    assert.ok(t.router.computed >= 1, "session update must recompute chat");
    assert.equal(batchCalls, t.router.computed, "still 1 batched call per compute on streaming tick");
    const c2 = (t.views.compute(topic) as { ok: { messages: any[] } }).ok;
    for (let i = 0; i < 12; i++) {
      assert.strictEqual(c2.messages[i], c1.messages[i], `unchanged vault message[${i}] must preserve whole message reference across compute`);
      assert.strictEqual(c2.messages[i].card, c1.messages[i].card, `unchanged vault card[${i}] must preserve card reference across compute`);
    }

    // Vault invalidation changes answers cleanly and produces new card/message objects.
    answerKind = "noKey";
    t.views.vaultChanged("ws");
    await t.read(u, 1);
    assert.equal(u.value.messages[0].card.vaultAsk.answer, "noKey");
    const c3 = (t.views.compute(topic) as { ok: { messages: any[] } }).ok;
    assert.equal(c3.messages[0].card.vaultAsk.answer, "noKey");
    assert.notStrictEqual(c3.messages[0], c1.messages[0], "invalidated vault message must produce updated message");
    assert.notStrictEqual(c3.messages[0].card, c1.messages[0].card, "invalidated vault card must produce updated card");
  } finally {
    t.store.runner.shutdown();
  }
});

test("decided vaultAsk (including browse) and locally decided vaultOutcome skip vaultAnswers", async () => {
  let batchCalls = 0;
  let lastRequests: string[] = [];
  const t = setup({
    all: true,
    env: () => ({
      vaultAnswers: (_ws, asks) => {
        batchCalls++;
        lastRequests = asks.map((a) => a.request);
        return asks.map(() => ({ answer: "approve", lasts: "chat" }));
      },
    }),
  });
  try {
    const now = t.host.nowMs();
    t.subscribe(1, { topic: "chat", station: "ws/s0", thread: 1, session: null });
    t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", name: "WS", stations: [{ id: "s0", name: "Alpha", online: true }], members: [] });
    t.set(link("ws/s0"), { state: "online" });
    t.set({ topic: "overview", station: "ws/s0" }, { updates: [], connects: [], profiles: [] });
    const mkSess = () => ({
      key: "k1",
      connect: "ember",
      scope: "thread",
      title: null,
      createdBy: null,
      boundTo: [],
      creator: null,
      participants: [],
      runtime: "claude",
      profile: "p1",
      profilePinned: false,
      model: null,
      effort: null,
      runtimeSessionId: null,
      workspace: "/w",
      running: false,
      createdAt: 1,
      lastActiveAt: 1,
      archivedAt: null,
      process: "cold",
      turns: 0,
      pending: 0,
      firstText: null,
      lastTurn: null,
    });
    t.set({ topic: "sessions", station: "ws/s0" }, [mkSess()]);
    t.set({ topic: "session", station: "ws/s0", key: "k1" }, { session: mkSess(), turns: [], threads: [], jobs: [] });
    const th = {
      id: 1,
      surface: "ember",
      channel: "EMBER",
      channelName: null,
      threadTs: "1.0",
      title: null,
      createdAt: Math.trunc(now) - 10_000,
      creator: null,
      sessions: [{ thread: 1, session: "k1", connect: "ember", joinedAt: 1 }],
      last: 3,
      lastMessage: { seq: 3, thread: 1, ts: "3.0", authorKind: "agent", author: "k1", authorName: null, text: "Vault cards", attachments: [], quotes: [], declared: null, createdAt: Math.trunc(now), editedAt: null },
      read: 0,
      unread: 0,
      people: [],
      firstText: null,
    };
    t.set({ topic: "threads", station: "ws/s0" }, [th]);
    t.set({ topic: "chatRows", station: "ws/s0" }, [{ id: "k1", thread: 1, title: "Decided vault chat", agents: [{ key: "k1" }] }]);

    // 1. Server-decided browse + use cards (outcome.status="granted") and locally decided vaultOutcome -> 0 vaultAnswers calls.
    t.views.local.vaultDecided("vr-local", { status: "granted", scope: "once" });
    const entries = [
      {
        thread: 1, n: 1, kind: "message", ts: "1.0", authorKind: "agent", author: "k1", authorName: null, text: "Browse", at: now - 3000,
        card: { type: "vault", vault: { request: "vr-decided-browse", name: "Browse", reason: "browse", mode: "proxy", browse: {}, outcome: { status: "granted" } } },
      },
      {
        thread: 1, n: 2, kind: "message", ts: "2.0", authorKind: "agent", author: "k1", authorName: null, text: "Use", at: now - 2000,
        card: { type: "vault", vault: { request: "vr-decided-use", name: "GH", reason: "use", mode: "proxy", hosts: ["api.github.com"], outcome: { status: "granted", scope: "once" } } },
      },
      {
        thread: 1, n: 3, kind: "message", ts: "3.0", authorKind: "agent", author: "k1", authorName: null, text: "Local", at: now - 1000,
        card: { type: "vault", vault: { request: "vr-local", name: "GH", reason: "use", mode: "proxy", hosts: ["api.github.com"] } },
      },
    ];
    t.set({ topic: "thread", station: "ws/s0", thread: 1 }, { thread: th, entries, first: 1, last: 3 });

    const u = ui();
    await t.read(u, 1);
    assert.equal(u.value.messages.length, 3);
    assert.equal(batchCalls, 0, "decided and locally-decided vault cards must not call vaultAnswers");
    assert.equal(u.value.messages[0].card.vaultAsk.status, "granted");
    assert.equal(u.value.messages[1].card.vaultAsk.status, "granted");
    assert.equal(u.value.messages[2].card.vaultAsk.status, "granted");
    assert.equal(u.value.messages[2].card.vaultAsk.scope, "once");

    // 2. Adding one genuinely pending card calls vaultAnswers for that pending card alone (not decided/local ones).
    const entriesWithPending = [
      ...entries,
      {
        thread: 1, n: 4, kind: "message", ts: "4.0", authorKind: "agent", author: "k1", authorName: null, text: "Pending", at: now,
        card: { type: "vault", vault: { request: "vr-pending", name: "NPM", reason: "publish", mode: "proxy", hosts: ["registry.npmjs.org"] } },
      },
    ];
    t.set({ topic: "thread", station: "ws/s0", thread: 1 }, { thread: { ...th, last: 4 }, entries: entriesWithPending, first: 1, last: 4 });
    await t.read(u, 1);
    assert.equal(u.value.messages.length, 4);
    assert.ok(batchCalls >= 1, "pending card must trigger vaultAnswers");
    assert.deepEqual(lastRequests, ["vr-pending"], "vaultAnswers batch must contain only the pending request");
    assert.equal(u.value.messages[3].card.vaultAsk.answer, "approve");

    // 3a. Hot-switching rendered vr-pending to locally decided refreshes status/scope with 0 vaultAnswers on this and subsequent ticks.
    batchCalls = 0;
    lastRequests = [];
    t.views.local.vaultDecided("vr-pending", { status: "granted", scope: "once" });
    await t.read(u, 1);
    assert.equal(u.value.messages[3].card.vaultAsk.status, "granted");
    assert.equal(u.value.messages[3].card.vaultAsk.scope, "once");
    assert.equal(batchCalls, 0, "hot-switching vr-pending to local decided must not call vaultAnswers");
    const runningSess = { ...mkSess(), running: true, process: "warm", turns: 1, pending: 1 };
    t.set({ topic: "sessions", station: "ws/s0" }, [runningSess]);
    t.set({ topic: "session", station: "ws/s0", key: "k1" }, { session: runningSess, turns: [], threads: [], jobs: [] });
    await t.read(u, 1);
    assert.equal(batchCalls, 0, "subsequent streaming tick with no pending cards must keep 0 vaultAnswers calls");

    // 3b. Evicting vr-pending past the 64-entry #vaultDecided cap notifies subscribers, recomputes, and restores vaultAnswers.
    for (let i = 0; i < 65; i++) {
      t.views.local.vaultDecided(`vr-fill-${i}`, { status: "granted", scope: "once" });
    }
    await t.read(u, 1);
    assert.ok(batchCalls >= 1, "evicting vr-pending from #vaultDecided must invalidate chat and call vaultAnswers");
    assert.ok(lastRequests.includes("vr-pending"), "evicted vr-pending must be re-answered via vaultAnswers");
    assert.equal(u.value.messages[3].card.vaultAsk.status, undefined);
    assert.equal(u.value.messages[3].card.vaultAsk.answer, "approve");
  } finally {
    t.store.runner.shutdown();
  }
});

test("chat.sources memoizes #linkedStations across streaming ticks and caches listedThread + rowsRev SQL", async () => {
  const { t, base } = await held(false);
  try {
    const u = ui();
    t.subscribe(1, CHAT_TOPIC);
    await t.read(u, 1);
    assert.equal(u.value.messages.length, OPENS);

    // Measure warm streaming ticks on session updates (entries unchanged).
    const db = t.data.of(CHAT.station)!;
    const origAll = db.sql.all.bind(db.sql);
    let listedThreadSql = 0;
    let rowsRevSql = 0;
    db.sql.all = ((sql: string, params?: any) => {
      if (sql.includes("FROM thread WHERE station = ? AND id = ? AND listed = 1")) listedThreadSql++;
      if (sql.includes("SELECT rev FROM list WHERE station = ? AND list = 'chats'")) rowsRevSql++;
      return origAll(sql, params);
    }) as typeof db.sql.all;

    try {
      const before = { ...work };
      t.router.computed = 0;
      for (let tick = 0; tick < 5; tick++) {
        const key = CHAT.keys[0]!;
        const status = tick % 2 === 0 ? "running" : "idle";
        t.set(
          { topic: "session", station: CHAT.station, key },
          { session: { key, runtime: "claude", status }, turns: [{ id: `t-${tick}`, status, startedAt: base + tick * 1000, text: `Tick ${tick}` }], threads: [], jobs: [] },
        );
        await t.read(u, 1);
      }
      assert.ok(t.router.computed >= 5, `expected >=5 real chat recomputes, got ${t.router.computed}`);
      const delta = workSince(before);
      assert.equal(delta.linkScans, 0, "warm streaming ticks with unchanged entries must perform 0 #linkedStations scans");
      assert.equal(listedThreadSql, 0, "listedThread must hit AccountDb cache (0 SQLite reads on warm ticks)");
      assert.equal(rowsRevSql, 0, "rowsRev must hit AccountDb cache (0 SQLite reads on warm ticks)");

      // Invalidation check: unlisting thread clears listedThread cache; bumping list rev clears rowsRev cache.
      const revBefore = db.rowsRev(CHAT.station);
      assert.ok(db.listedThread(CHAT.station, CHAT.thread) !== undefined, "thread initially listed");
      db.setThreads(CHAT.station, [], base + 1000);
      assert.equal(db.listedThread(CHAT.station, CHAT.thread), undefined, "unlisting via setThreads must invalidate listedThread cache");
      assert.equal(rowsRevSql, 0);
      db.setChats(CHAT.station, false, [], base + 2000);
      assert.ok(db.rowsRev(CHAT.station) > revBefore, "setChats must invalidate rowsRev cache");
      assert.equal(rowsRevSql, 1, "exactly 1 SQLite read after rowsRev invalidation");
    } finally {
      db.sql.all = origAll;
    }
  } finally {
    t.store.runner.shutdown();
  }
});
