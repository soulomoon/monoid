import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { runnerId } from "../src/agents/process.ts";
import type { Snapshot } from "../src/sessions/actor.ts";
import { GO_ON_AFTER_SWITCH } from "../src/agents/instructions.ts";
import { type Handover, handoverFile } from "../src/sessions/hub.ts";
import { configure, newSession, say as sayIn } from "../src/sessions/lifecycle.ts";
import { FakeDriver, Rig, settle } from "./hub-fakes.ts";

test("Pion -> Node handover: stopRequested=true with exited Codex runner finishes stopped and never auto-resumes", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "stop-dead-codex", null, null).id;
  const key = "chat:codex-stop-dead";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-stop-dead",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.joinThread(thread, key, "chat");
  const turnId = "t-codex-stop-dead";
  rig.store.startTurnFor(turnId, key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.setRunning(key, true);

  // Codex driver with no live runner: adopt() throws "no runner".
  const codex = new FakeDriver("codex");
  let openCalls = 0;
  const origOpen = codex.open.bind(codex);
  codex.open = async (opts, events) => {
    openCalls++;
    return origOpen(opts, events);
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    handedOver: () => true,
  });

  const handed: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: null,
        turn: {
          id: turnId,
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(handed, new Set());
  next.recover();
  await settle();

  const turns = rig.store.listTurns(key);
  assert.equal(turns.length, 1, `expected only the original turn, got ${JSON.stringify(turns)}`);
  assert.equal(turns[0]!.summary.outcome, "aborted");
  assert.equal(turns[0]!.summary.detail, "other: stopped");
  assert.notEqual(turns[0]!.summary.endedAt, null);
  assert.equal(turns.some((t) => t.summary.kind === "resume"), false, "no resume turn spawned");
  assert.equal(rig.store.getSession(key)!.running, false, "session marked not running");
  assert.equal(openCalls, 0, "driver.open must not be called for a stopped turn");

  const notices = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  const stoppedNotices = notices.filter((e) => e.notice.includes('"station.notice.stopped"'));
  assert.equal(stoppedNotices.length, 1, `expected 1 station.notice.stopped, got ${JSON.stringify(notices)}`);

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: valid handover.json with shared Codex host lets switched session A restart via recover() on new model while B adopts old host", async () => {
  const rig = new Rig();
  const threadA = rig.store.openThread("chat", "CHAT", "codex-a", null, null).id;
  const threadB = rig.store.openThread("chat", "CHAT", "codex-b", null, null).id;
  const keyA = "chat:codex-a";
  const keyB = "chat:codex-b";

  rig.store.insertSession({
    key: keyA,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-new",
    workspace: rig.dir,
    token: "tok-a",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.joinThread(threadA, keyA, "chat");
  rig.store.startTurnFor("t-codex-a", keyA, "message", { profile: "cx", person: "u@example.com", thread: threadA });
  rig.store.setRunning(keyA, true);

  rig.store.insertSession({
    key: keyB,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-old",
    workspace: rig.dir,
    token: "tok-b",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.joinThread(threadB, keyB, "chat");
  const turnBId = "t-codex-b";
  rig.store.startTurnFor(turnBId, keyB, "message", { profile: "cx", person: "u@example.com", thread: threadB });
  rig.store.setRunning(keyB, true);

  // Valid handover.json includes B on the shared Codex host, and excludes A (mid-switch).
  const handed: Handover = {
    sessions: [
      {
        key: keyB,
        runtime: "codex",
        agent: null,
        turn: {
          id: turnBId,
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: false,
        idleMs: 0,
      },
    ],
  };
  const hFile = handoverFile(rig.dir);
  mkdirSync(dirname(hFile), { recursive: true });
  writeFileSync(hFile, JSON.stringify(handed));

  const codex = new FakeDriver("codex");
  codex.left = { id: "cx-shared-live", busy: true };
  const adoptedKeys: string[] = [];
  const opened: Array<{ key: string; model: string | null; sess: Awaited<ReturnType<FakeDriver["open"]>> }> = [];
  const origAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    adoptedKeys.push(opts.key);
    return origAdopt(opts, snap, events);
  };
  const origOpen = codex.open.bind(codex);
  codex.open = async (opts, events) => {
    const sess = await origOpen(opts, events);
    opened.push({ key: opts.key, model: opts.model ?? null, sess });
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    runners: [runnerId("codex", "cx")],
    handedOver: () => true,
  });

  await next.takeUp();
  next.recover();
  await settle();

  assert.deepEqual(adoptedKeys, [keyB], "only B adopts the shared Codex host; switched session A is not adopted");
  const openedA = opened.filter((o) => o.key === keyA);
  const openedB = opened.filter((o) => o.key === keyB);
  assert.equal(openedA.length, 1, `switched session A restarts once via recover(), got ${JSON.stringify(opened)}`);
  assert.equal(openedA[0]!.model, "gpt-new", "switched session A restarts on its new model");
  assert.equal(openedB.length, 0, "B keeps running on the adopted host without a second open");

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: switched Codex session A with pending notices is not adopted on old runner and delivers notices in its single new-model recover() turn", async () => {
  const rig = new Rig();
  const threadA = rig.store.openThread("chat", "CHAT", "codex-a-notice", null, null).id;
  const threadB = rig.store.openThread("chat", "CHAT", "codex-b-notice", null, null).id;
  const keyA = "chat:codex-a-notice";
  const keyB = "chat:codex-b-notice";

  rig.store.insertSession({
    key: keyA,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-new",
    workspace: rig.dir,
    token: "tok-a-n",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.joinThread(threadA, keyA, "chat");
  rig.store.startTurnFor("t-codex-a-n", keyA, "message", { profile: "cx", person: "u@example.com", thread: threadA });
  rig.store.setRunning(keyA, true);

  rig.store.insertSession({
    key: keyB,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-old",
    workspace: rig.dir,
    token: "tok-b-n",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.joinThread(threadB, keyB, "chat");
  const turnBId = "t-codex-b-n";
  rig.store.startTurnFor(turnBId, keyB, "message", { profile: "cx", person: "u@example.com", thread: threadB });
  rig.store.setRunning(keyB, true);

  // Handover includes A with { agent: null, turn: null, notices: [...] } (switched mid-turn with a pending notice)
  // alongside B continuing on the shared Codex host.
  const handed: Handover = {
    sessions: [
      {
        key: keyA,
        runtime: "codex",
        agent: null,
        turn: null,
        workingFor: [],
        notices: ["pending-notice-for-a"],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: false,
        idleMs: 0,
      },
      {
        key: keyB,
        runtime: "codex",
        agent: null,
        turn: {
          id: turnBId,
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: false,
        idleMs: 0,
      },
    ],
  };
  const hFile = handoverFile(rig.dir);
  mkdirSync(dirname(hFile), { recursive: true });
  writeFileSync(hFile, JSON.stringify(handed));

  const codex = new FakeDriver("codex");
  codex.left = { id: "cx-shared-live", busy: true };
  const adoptedKeys: string[] = [];
  const opened: Array<{ key: string; model: string | null; sess: Awaited<ReturnType<FakeDriver["open"]>> }> = [];
  const origAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    adoptedKeys.push(opts.key);
    return origAdopt(opts, snap, events);
  };
  const origOpen = codex.open.bind(codex);
  codex.open = async (opts, events) => {
    const sess = await origOpen(opts, events);
    opened.push({ key: opts.key, model: opts.model ?? null, sess });
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    runners: [runnerId("codex", "cx")],
    handedOver: () => true,
  });

  await next.takeUp();
  next.recover();
  await settle();

  assert.deepEqual(adoptedKeys, [keyB], "driver.adopt only takes B, never switched session A with turn:null");
  const openedA = opened.filter((o) => o.key === keyA);
  const openedB = opened.filter((o) => o.key === keyB);
  assert.equal(openedA.length, 1, `A opens on new model exactly once, got ${JSON.stringify(opened)}`);
  assert.equal(openedA[0]!.model, "gpt-new", "A opens on its new model");
  assert.equal(openedB.length, 0, "B stays on adopted host");
  // Once the recovered turn completes, the preserved pending notice is delivered on the same new-model session without a second open.
  openedA[0]!.sess.complete();
  await settle();
  assert.equal(opened.filter((o) => o.key === keyA).length, 1, "delivering preserved notice does not trigger a second open");
  assert.ok(
    openedA[0]!.sess.prompts.some((p) => p.includes("pending-notice-for-a")) ||
      openedA[0]!.sess.steers.some((s) => s.includes("pending-notice-for-a")),
    `pending-notice-for-a must be delivered on A's new-model session, got prompts=${JSON.stringify(openedA[0]!.sess.prompts)} steers=${JSON.stringify(openedA[0]!.sess.steers)}`,
  );

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: replaying stale stopRequested snapshot for ended T1 preserves newer open T2 and its recover() eligibility", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "stale-stop-t1", null, null).id;
  const key = "chat:stale-stop-t1";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-stale",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.joinThread(thread, key, "chat");
  // T1 already ended stopped with its notice already posted; T2 is a newer open turn.
  rig.store.startTurnFor("t-1", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.endTurn("t-1", "aborted", "other: stopped", null, null);
  rig.store.db
    .prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at,notice) VALUES(?,1,'notice','1.0','station','station','Stopped.',1,?)")
    .run(thread, JSON.stringify({ code: "station.notice.stopped", args: {} }));
  rig.store.startTurnFor("t-2", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.setRunning(key, true);

  const codex = new FakeDriver("codex");
  let openCalls = 0;
  const origOpen = codex.open.bind(codex);
  codex.open = async (opts, events) => {
    openCalls++;
    return origOpen(opts, events);
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    handedOver: () => true,
  });

  const staleHanded: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: null,
        turn: {
          id: "t-1",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(staleHanded, new Set());

  // Before recover(): T2 must remain open, session still running, and zero new station.notice.stopped entries.
  const t2Before = rig.store.listTurns(key).find((t) => t.id === "t-2");
  assert.ok(t2Before, "T2 exists");
  assert.equal(t2Before.summary.endedAt, null, "T2 stays open after stale T1 stopRequested replay");
  assert.equal(rig.store.getSession(key)!.running, true, "session stays running=true for T2");
  const noticesBefore = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  assert.equal(
    noticesBefore.filter((e) => e.notice.includes('"station.notice.stopped"')).length,
    1,
    `expected only the original 1 station.notice.stopped, got ${JSON.stringify(noticesBefore)}`,
  );

  // Now recover() must resume T2 cleanly.
  next.recover();
  await settle();
  assert.equal(openCalls, 1, "T2 recovered and opened once");
  const noticesAfter = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  assert.equal(
    noticesAfter.filter((e) => e.notice.includes('"station.notice.stopped"')).length,
    1,
    "still 0 new station.notice.stopped after recover()",
  );

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: replaying stale T1 stopRequested snapshot with a live runner on T2 adopts T2 cleanly via snapshotless path without leaking T1 fields", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "stale-live-t2", null, null).id;
  const key = "chat:stale-live-t2";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-stale-live",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.setRuntimeSessionId(key, "thread-new-t2");
  rig.store.joinThread(thread, key, "chat");
  // T1 already ended stopped; T2 is the newer open turn currently running on the live runner.
  rig.store.startTurnFor("t-1", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.endTurn("t-1", "aborted", "other: stopped", null, null);
  rig.store.db
    .prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at,notice) VALUES(?,1,'notice','1.0','station','station','Stopped.',1,?)")
    .run(thread, JSON.stringify({ code: "station.notice.stopped", args: {} }));
  rig.store.startTurnFor("t-2", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.db.prepare("UPDATE turns SET declared = 'all_done' WHERE id = 't-2'").run();
  rig.store.setRunning(key, true);

  const codex = new FakeDriver("codex");
  codex.left = { id: "thread-new-t2", busy: true };
  const adoptedSessions: Array<Awaited<ReturnType<FakeDriver["adopt"]>>> = [];
  let adoptedDriverSnap: unknown = "unset";
  let adoptedResume: string | undefined;
  const origAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    adoptedDriverSnap = snap;
    adoptedResume = opts.resume;
    const sess = await origAdopt(opts, snap, events);
    adoptedSessions.push(sess);
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    handedOver: () => true,
  });

  const actorAdoptedSnaps: Snapshot[] = [];
  const hubAny = next as unknown as {
    actor: (row: unknown) => { adopt: (snap: Snapshot, agent: unknown, ranOn: string) => Promise<void> };
  };
  const origGetActor = hubAny.actor.bind(next);
  hubAny.actor = (row) => {
    const a = origGetActor(row);
    const origA = a.adopt.bind(a);
    a.adopt = (snap, agent, ranOn) => {
      actorAdoptedSnaps.push(snap);
      return origA(snap, agent, ranOn);
    };
    return a;
  };

  const staleHanded: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: {
          host: { runner: "codex-cx" },
          threadId: "thread-old-t1",
          turnId: "runtime-turn-old-t1",
          busy: true,
        },
        turn: {
          id: "t-1",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        turnText: "T1-original-input",
        turnHadOutput: false,
        workingFor: [],
        notices: ["keep-session-notice"],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(staleHanded, new Set());
  await settle();

  assert.equal(adoptedSessions.length, 1, "live runner adopted");
  const adoptedSess = adoptedSessions[0]!;
  assert.equal(adoptedDriverSnap, null, "stale T1 driver snapshot dropped (handed === null)");
  assert.equal(adoptedResume, "thread-new-t2", "Codex driver adopts via DB resume thread-new-t2, never thread-old-t1");
  assert.equal(actorAdoptedSnaps.length, 1, "actor.adopt called once");
  const cleanSnap = actorAdoptedSnaps[0]!;
  assert.equal(cleanSnap.turn?.id, "t-2", "actor adopts DB open turn T2");
  assert.equal(cleanSnap.stopRequested, false, "actor stopRequested cleared");
  assert.equal(cleanSnap.turnText, undefined, "stale T1 turnText dropped");
  assert.equal(cleanSnap.turnHadOutput, undefined, "stale T1 turnHadOutput dropped");
  assert.deepEqual(cleanSnap.notices, ["keep-session-notice"], "session-level notices preserved");
  assert.equal(adoptedSess.aborts, 0, "live T2 runner must NOT be aborted by stale T1 stopRequested");
  const noticesBefore = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  assert.equal(
    noticesBefore.filter((e) => e.notice.includes('"station.notice.stopped"')).length,
    1,
    "0 new station.notice.stopped on stale T1 replay",
  );

  // Now the live runner finishes T2 naturally.
  adoptedSess.complete();
  await settle();

  const turns = rig.store.listTurns(key);
  const t1 = turns.find((t) => t.id === "t-1");
  const t2 = turns.find((t) => t.id === "t-2");
  assert.ok(t1 && t2, `expected both T1 and T2, got ${JSON.stringify(turns)}`);
  assert.equal(t1.summary.outcome, "aborted", "T1 remains aborted");
  assert.equal(t1.summary.detail, "other: stopped", "T1 detail untouched");
  assert.equal(t2.summary.outcome, "completed", "T2 completes cleanly via adopted live runner");
  assert.notEqual(t2.summary.endedAt, null, "T2 endedAt recorded");
  assert.equal(
    adoptedSess.prompts.some((p) => p.includes("T1-original-input")),
    false,
    "stale T1 turnText must never be sent to the live runner",
  );
  const noticesAfter = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  assert.equal(
    noticesAfter.filter((e) => e.notice.includes('"station.notice.stopped"')).length,
    1,
    "still 0 new station.notice.stopped after T2 completes",
  );

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: replaying stale Codex T1 snapshot after switching session to Claude T2 adopts live Claude runner using DB runtime", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "stale-codex-to-claude", null, null).id;
  const key = "chat:stale-codex-to-claude";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "claude",
    profile: "cc",
    model: "claude-sonnet-4",
    workspace: rig.dir,
    token: "tok-c2c",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.joinThread(thread, key, "chat");
  rig.store.startTurnFor("t-1", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.endTurn("t-1", "aborted", "other: stopped", null, null);
  rig.store.db
    .prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at,notice) VALUES(?,1,'notice','1.0','station','station','Stopped.',1,?)")
    .run(thread, JSON.stringify({ code: "station.notice.stopped", args: {} }));
  rig.store.startTurnFor("t-2", key, "message", { profile: "cc", person: "u@example.com", thread });
  rig.store.db.prepare("UPDATE turns SET declared = 'all_done' WHERE id = 't-2'").run();
  rig.store.setRunning(key, true);

  const claude = new FakeDriver("claude");
  claude.left = { id: "cc-live-t2", busy: true };
  const claudeAdopted: Array<{ sess: Awaited<ReturnType<FakeDriver["adopt"]>>; snap: unknown }> = [];
  const origClaudeAdopt = claude.adopt.bind(claude);
  claude.adopt = async (opts, snap, events) => {
    const sess = await origClaudeAdopt(opts, snap, events);
    claudeAdopted.push({ sess, snap });
    return sess;
  };

  const codex = new FakeDriver("codex");
  let codexAdoptCalls = 0;
  const origCodexAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    codexAdoptCalls++;
    return origCodexAdopt(opts, snap, events);
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [claude, codex],
    internal: true,
    handedOver: () => true,
  });

  const actorAdoptedSnaps: Snapshot[] = [];
  const hubAny = next as unknown as {
    actor: (row: unknown) => { adopt: (snap: Snapshot, agent: unknown, ranOn: string) => Promise<void> };
  };
  const origGetActor = hubAny.actor.bind(next);
  hubAny.actor = (row) => {
    const a = origGetActor(row);
    const origA = a.adopt.bind(a);
    a.adopt = (snap, agent, ranOn) => {
      actorAdoptedSnaps.push(snap);
      return origA(snap, agent, ranOn);
    };
    return a;
  };

  const staleHanded: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: { threadId: "thread-old-t1", turnId: "rt-old", busy: true },
        turn: {
          id: "t-1",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        turnText: "T1-old",
        workingFor: [],
        notices: ["n-codex-to-claude"],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(staleHanded, new Set([runnerId("claude", key)]));
  await settle();

  assert.equal(claudeAdopted.length, 1, "Claude driver adopt called once");
  assert.equal(claudeAdopted[0]!.snap, null, "Claude driver adopt receives snap === null");
  assert.equal(codexAdoptCalls, 0, "Codex driver adopt never called for session now on Claude");
  assert.equal(actorAdoptedSnaps.length, 1, "actor.adopt called once");
  const snap = actorAdoptedSnaps[0]!;
  assert.equal(snap.runtime, "claude");
  assert.equal(snap.turn?.id, "t-2");
  assert.equal(snap.stopRequested, false);
  assert.equal(snap.turnText, undefined);
  assert.deepEqual(snap.notices, ["n-codex-to-claude"]);
  assert.equal(claudeAdopted[0]!.sess.aborts, 0, "0 aborts on live Claude T2");

  const noticesBefore = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  assert.equal(noticesBefore.filter((e) => e.notice.includes('"station.notice.stopped"')).length, 1, "0 new station.notice.stopped");

  claudeAdopted[0]!.sess.complete();
  await settle();

  const turns = rig.store.listTurns(key);
  const t1 = turns.find((t) => t.id === "t-1");
  const t2 = turns.find((t) => t.id === "t-2");
  assert.ok(t1 && t2);
  assert.equal(t1.summary.outcome, "aborted");
  assert.equal(t2.summary.outcome, "completed");
  assert.notEqual(t2.summary.endedAt, null);

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: replaying stale Claude T1 snapshot after switching session to Codex T2 adopts live Codex runner via DB runtimeSessionId", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "stale-claude-to-codex", null, null).id;
  const key = "chat:stale-claude-to-codex";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-c2x",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.setRuntimeSessionId(key, "thread-t2");
  rig.store.joinThread(thread, key, "chat");
  rig.store.startTurnFor("t-1", key, "message", { profile: "cc", person: "u@example.com", thread });
  rig.store.endTurn("t-1", "aborted", "other: stopped", null, null);
  rig.store.db
    .prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at,notice) VALUES(?,1,'notice','1.0','station','station','Stopped.',1,?)")
    .run(thread, JSON.stringify({ code: "station.notice.stopped", args: {} }));
  rig.store.startTurnFor("t-2", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.db.prepare("UPDATE turns SET declared = 'all_done' WHERE id = 't-2'").run();
  rig.store.setRunning(key, true);

  const claude = new FakeDriver("claude");
  let claudeAdoptCalls = 0;
  const origClaudeAdopt = claude.adopt.bind(claude);
  claude.adopt = async (opts, snap, events) => {
    claudeAdoptCalls++;
    return origClaudeAdopt(opts, snap, events);
  };

  const codex = new FakeDriver("codex");
  codex.left = { id: "thread-t2", busy: true };
  const codexAdopted: Array<{ sess: Awaited<ReturnType<FakeDriver["adopt"]>>; snap: unknown; resume: string | undefined }> = [];
  const origCodexAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    const sess = await origCodexAdopt(opts, snap, events);
    codexAdopted.push({ sess, snap, resume: opts.resume });
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [claude, codex],
    internal: true,
    handedOver: () => true,
  });

  const actorAdoptedSnaps: Snapshot[] = [];
  const hubAny = next as unknown as {
    actor: (row: unknown) => { adopt: (snap: Snapshot, agent: unknown, ranOn: string) => Promise<void> };
  };
  const origGetActor = hubAny.actor.bind(next);
  hubAny.actor = (row) => {
    const a = origGetActor(row);
    const origA = a.adopt.bind(a);
    a.adopt = (snap, agent, ranOn) => {
      actorAdoptedSnaps.push(snap);
      return origA(snap, agent, ranOn);
    };
    return a;
  };

  const staleHanded: Handover = {
    sessions: [
      {
        key,
        runtime: "claude",
        agent: { id: "cc-old-t1", busy: true },
        turn: {
          id: "t-1",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        turnText: "T1-old",
        workingFor: [],
        notices: ["n-claude-to-codex"],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(staleHanded, new Set());
  await settle();

  assert.equal(codexAdopted.length, 1, "Codex driver adopt called once");
  assert.equal(codexAdopted[0]!.snap, null, "Codex driver adopt receives snap === null");
  assert.equal(codexAdopted[0]!.resume, "thread-t2", "Codex driver adopt receives DB resume thread-t2");
  assert.equal(claudeAdoptCalls, 0, "Claude driver adopt never called for session now on Codex");
  assert.equal(actorAdoptedSnaps.length, 1, "actor.adopt called once");
  const snap = actorAdoptedSnaps[0]!;
  assert.equal(snap.runtime, "codex");
  assert.equal(snap.turn?.id, "t-2");
  assert.equal(snap.stopRequested, false);
  assert.equal(snap.turnText, undefined);
  assert.deepEqual(snap.notices, ["n-claude-to-codex"]);
  assert.equal(codexAdopted[0]!.sess.aborts, 0, "0 aborts on live Codex T2");

  const noticesBefore = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  assert.equal(noticesBefore.filter((e) => e.notice.includes('"station.notice.stopped"')).length, 1, "0 new station.notice.stopped");

  codexAdopted[0]!.sess.complete();
  await settle();

  const turns = rig.store.listTurns(key);
  const t1 = turns.find((t) => t.id === "t-1");
  const t2 = turns.find((t) => t.id === "t-2");
  assert.ok(t1 && t2);
  assert.equal(t1.summary.outcome, "aborted");
  assert.equal(t2.summary.outcome, "completed");
  assert.notEqual(t2.summary.endedAt, null);

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: failed runner adoption during stale T1 replay still preserves session notices and delivers them once after recover()", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "stale-dead-notice", null, null).id;
  const key = "chat:stale-dead-notice";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-sdn",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.setRuntimeSessionId(key, "thread-t2");
  rig.store.joinThread(thread, key, "chat");
  rig.store.startTurnFor("t-1", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.endTurn("t-1", "aborted", "other: stopped", null, null);
  rig.store.startTurnFor("t-2", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.setRunning(key, true);

  // Codex driver has no live runner (codex.left = null -> adopt() throws "no runner"),
  // while open() succeeds when recover() restarts T2.
  const codex = new FakeDriver("codex");
  const opened: Array<{ key: string; sess: Awaited<ReturnType<FakeDriver["open"]>> }> = [];
  const origOpen = codex.open.bind(codex);
  codex.open = async (opts, events) => {
    const sess = await origOpen(opts, events);
    opened.push({ key: opts.key, sess });
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    handedOver: () => true,
  });

  const actorAdoptedSnaps: Array<{ snap: Snapshot; agent: unknown }> = [];
  const hubAny = next as unknown as {
    actor: (row: unknown) => { adopt: (snap: Snapshot, agent: unknown, ranOn: string) => Promise<void> };
  };
  const origGetActor = hubAny.actor.bind(next);
  hubAny.actor = (row) => {
    const a = origGetActor(row);
    const origA = a.adopt.bind(a);
    a.adopt = (snap, agent, ranOn) => {
      actorAdoptedSnaps.push({ snap, agent });
      return origA(snap, agent, ranOn);
    };
    return a;
  };

  const staleHanded: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: { threadId: "thread-t1", turnId: "rt-t1", busy: true },
        turn: {
          id: "t-1",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        workingFor: [],
        notices: ["pending-N"],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(staleHanded, new Set());
  await settle();

  // Failed runner adoption must still preserve notices via actor.adopt({ turn: null, agent: null, notices: ["pending-N"] })
  // without marking the session adopted (so recover() still runs).
  assert.equal(actorAdoptedSnaps.length, 1, "actor.adopt called once to preserve pending notices");
  assert.equal(actorAdoptedSnaps[0]!.agent, null);
  assert.equal(actorAdoptedSnaps[0]!.snap.turn, null);
  assert.deepEqual(actorAdoptedSnaps[0]!.snap.notices, ["pending-N"]);
  assert.equal(opened.length, 0, "notice preservation must not prematurely open a runner while row.running is true");

  // recover() opens Codex once for T2; completing T2 delivers pending-N exactly once on the same session.
  next.recover();
  await settle();
  assert.equal(opened.length, 1, "recover() opens Codex once for T2");

  opened[0]!.sess.complete();
  await settle();
  assert.equal(opened.length, 1, "delivering pending-N does not trigger a second open");
  const deliveredCount = [...opened[0]!.sess.prompts, ...opened[0]!.sess.steers].filter((p) => p.includes("pending-N")).length;
  assert.equal(
    deliveredCount,
    1,
    `pending-N must be delivered exactly once after recover() T2 completes, got prompts=${JSON.stringify(opened[0]!.sess.prompts)} steers=${JSON.stringify(opened[0]!.sess.steers)}`,
  );

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: replaying stale idle warm snapshot (agent != null, turn == null) with DB open T2 adopts T2 via snapshotless resume without idleNow", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "stale-idle-warm-t2", null, null).id;
  const key = "chat:stale-idle-warm-t2";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-siw",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.setRuntimeSessionId(key, "thread-t2");
  rig.store.joinThread(thread, key, "chat");
  rig.store.startTurnFor("t-2", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.db.prepare("UPDATE turns SET declared = 'all_done' WHERE id = 't-2'").run();
  rig.store.setRunning(key, true);

  const codex = new FakeDriver("codex");
  codex.left = { id: "thread-t2", busy: true };
  const codexAdopted: Array<{ sess: Awaited<ReturnType<FakeDriver["adopt"]>>; snap: unknown; resume: string | undefined }> = [];
  const origCodexAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    const sess = await origCodexAdopt(opts, snap, events);
    codexAdopted.push({ sess, snap, resume: opts.resume });
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    handedOver: () => true,
  });

  const actorAdoptedSnaps: Snapshot[] = [];
  const hubAny = next as unknown as {
    actor: (row: unknown) => { adopt: (snap: Snapshot, agent: unknown, ranOn: string) => Promise<void> };
  };
  const origGetActor = hubAny.actor.bind(next);
  hubAny.actor = (row) => {
    const a = origGetActor(row);
    const origA = a.adopt.bind(a);
    a.adopt = (snap, agent, ranOn) => {
      actorAdoptedSnaps.push(snap);
      return origA(snap, agent, ranOn);
    };
    return a;
  };

  const staleIdleHanded: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: { host: { runner: "codex-old" }, threadId: "thread-old", busy: false },
        turn: null,
        workingFor: [],
        notices: ["n-idle-warm"],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: false,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(staleIdleHanded, new Set());
  await settle();

  assert.equal(codexAdopted.length, 1, "Codex driver adopt called once");
  assert.equal(codexAdopted[0]!.snap, null, "stale idle warm agent snapshot dropped (snap === null)");
  assert.equal(codexAdopted[0]!.resume, "thread-t2", "Codex driver adopts via DB resume thread-t2, never thread-old");
  assert.equal(actorAdoptedSnaps.length, 1, "actor.adopt called once");
  assert.equal(actorAdoptedSnaps[0]!.turn?.id, "t-2", "actor adopts open T2 (so idleNow is NOT called)");
  assert.deepEqual(actorAdoptedSnaps[0]!.notices, ["n-idle-warm"], "session notices preserved");

  codexAdopted[0]!.sess.complete();
  await settle();

  const turns = rig.store.listTurns(key);
  assert.equal(turns.length, 1, `expected only T2, got ${JSON.stringify(turns)}`);
  assert.equal(turns[0]!.id, "t-2");
  assert.equal(turns[0]!.summary.outcome, "completed");
  assert.notEqual(turns[0]!.summary.endedAt, null);

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: shared Codex host alive for B while A's stopRequested turn adopts idle (busy=false, 0 queued events) finalizes A stopped without hanging", async () => {
  const rig = new Rig();
  const threadA = rig.store.openThread("chat", "CHAT", "codex-idle-stop-a", null, null).id;
  const threadB = rig.store.openThread("chat", "CHAT", "codex-idle-stop-b", null, null).id;
  const keyA = "chat:codex-idle-stop-a";
  const keyB = "chat:codex-idle-stop-b";

  rig.store.insertSession({
    key: keyA,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-isa",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.setRuntimeSessionId(keyA, "thread-a");
  rig.store.joinThread(threadA, keyA, "chat");
  rig.store.startTurnFor("t-stop-a", keyA, "message", { profile: "cx", person: "u@example.com", thread: threadA });
  rig.store.setRunning(keyA, true);

  rig.store.insertSession({
    key: keyB,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-isb",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.setRuntimeSessionId(keyB, "thread-b");
  rig.store.joinThread(threadB, keyB, "chat");
  rig.store.startTurnFor("t-run-b", keyB, "message", { profile: "cx", person: "u@example.com", thread: threadB });
  rig.store.db.prepare("UPDATE turns SET declared = 'all_done' WHERE id = 't-run-b'").run();
  rig.store.setRunning(keyB, true);

  // Shared Codex app-server is alive: A adopts idle (busy=false, 0 queued events), B adopts busy (busy=true).
  const codex = new FakeDriver("codex");
  let openCalls = 0;
  const origOpen = codex.open.bind(codex);
  codex.open = async (opts, events) => {
    openCalls++;
    return origOpen(opts, events);
  };
  const adoptedByKey = new Map<string, Awaited<ReturnType<FakeDriver["adopt"]>>>();
  const origAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    codex.left = opts.key === keyA ? { id: "thread-a", busy: false } : { id: "thread-b", busy: true };
    const sess = await origAdopt(opts, snap, events);
    adoptedByKey.set(opts.key, sess);
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    handedOver: () => true,
  });

  const handed: Handover = {
    sessions: [
      {
        key: keyA,
        runtime: "codex",
        agent: null,
        turn: {
          id: "t-stop-a",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
      {
        key: keyB,
        runtime: "codex",
        agent: null,
        turn: {
          id: "t-run-b",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: "all_done",
          wait: null,
        },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: false,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(handed, new Set());
  next.recover();
  await settle();

  const turnsA = rig.store.listTurns(keyA);
  assert.equal(turnsA.length, 1, `A must have only its original stopped turn, got ${JSON.stringify(turnsA)}`);
  assert.equal(turnsA[0]!.summary.outcome, "aborted");
  assert.equal(turnsA[0]!.summary.detail, "other: stopped");
  assert.notEqual(turnsA[0]!.summary.endedAt, null);
  assert.equal(rig.store.getSession(keyA)!.running, false, "A marked not running");
  assert.equal(adoptedByKey.get(keyA)!.aborts, 0, "0 aborts on idle A session");
  assert.equal(openCalls, 0, "0 resume opens");
  const noticesA = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(threadA) as Array<{ notice: string }>;
  assert.equal(noticesA.filter((e) => e.notice.includes('"station.notice.stopped"')).length, 1, "exactly 1 station.notice.stopped for A");

  // B's turn continues on the shared Codex host and completes cleanly.
  adoptedByKey.get(keyB)!.complete();
  await settle();
  const turnsB = rig.store.listTurns(keyB);
  assert.equal(turnsB.length, 1);
  assert.equal(turnsB[0]!.summary.outcome, "completed");
  assert.equal(rig.store.getSession(keyB)!.running, false);

  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: stopRequested session that already queued turnEnded before returning busy=false replays via actor without double-ending or duplicate notice", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "codex-queued-end", null, null).id;
  const key = "chat:codex-queued-end";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-qe",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.setRuntimeSessionId(key, "thread-qe");
  rig.store.joinThread(thread, key, "chat");
  rig.store.startTurnFor("t-qe", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.setRunning(key, true);

  const codex = new FakeDriver("codex");
  codex.left = { id: "thread-qe", busy: false };
  const adoptedSessions: Array<Awaited<ReturnType<FakeDriver["adopt"]>>> = [];
  const origAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    const sess = await origAdopt(opts, snap, events);
    // Simulate driver queuing turnEnded before returning the now-idle session.
    events({ type: "turnEnded", outcome: { kind: "aborted" } });
    adoptedSessions.push(sess);
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    handedOver: () => true,
  });

  const handed: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: null,
        turn: {
          id: "t-qe",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(handed, new Set());
  next.recover();
  await settle();

  const turns = rig.store.listTurns(key);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.summary.outcome, "aborted");
  assert.notEqual(turns[0]!.summary.endedAt, null);
  assert.equal(rig.store.getSession(key)!.running, false);
  assert.equal(adoptedSessions[0]!.aborts, 0, "no redundant abort on non-busy session with queued turnEnded");
  const notices = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  assert.equal(
    notices.filter((e) => e.notice.includes('"station.notice.stopped"')).length,
    1,
    `must post exactly 1 station.notice.stopped without duplicate, got ${JSON.stringify(notices)}`,
  );

  await next.shutdown();
  await rig.close();
});

for (const [scenario, actual, expected] of [
  ["after a queued end and a new turn", null, 0],
  ["with a different runtime turn id", "next", 0],
  ["with the same runtime turn id", "original", 1],
] as const) test(`Codex handover: stopRequested ${scenario}`, async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "codex-own-next", null, null).id;
  const key = "chat:codex-own-next";
  rig.store.insertSession({ key, connect: "chat", runtime: "codex", profile: "cx", model: "gpt-5", workspace: rig.dir, token: "tok-on", createdAt: 1, lastActiveAt: 1 });
  rig.store.setRuntimeSessionId(key, "thread-on");
  rig.store.joinThread(thread, key, "chat");
  rig.store.startTurnFor("t-on", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.setRunning(key, true);

  const codex = new FakeDriver("codex");
  codex.left = { id: "thread-on", busy: true };
  const adoptedSessions: Array<Awaited<ReturnType<FakeDriver["adopt"]>>> = [];
  const origAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    const sess = await origAdopt(opts, snap, events);
    if (actual === null) {
      events({ type: "turnEnded", outcome: { kind: "aborted" } });
      sess.busyNow = true;
      events({ type: "turnStarted" });
    } else {
      Object.assign(sess, { runningTurnId: () => actual });
    }
    adoptedSessions.push(sess);
    return sess;
  };
  const next = rig.newHub({ chats: (id) => (id === "cl" ? rig.chat : undefined), drivers: [new FakeDriver("claude"), codex], internal: true, handedOver: () => true });
  const handed: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: actual === null ? null : { id: "thread-on", busy: true, turnId: "original" },
        turn: { id: "t-on", authRetried: false, codexRetried: false, by: { profile: null, person: null, thread: null }, declared: null, wait: null },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };
  await next.adopt(handed, new Set());
  next.recover();
  await settle();
  assert.equal(adoptedSessions[0]!.aborts, expected);
  await next.shutdown();
  await rig.close();
});

test("Pion -> Node handover: stopRequested session that only queued closed (no turnEnded) before returning busy=false finalizes stopped and drops closed agent", async () => {
  const rig = new Rig();
  const thread = rig.store.openThread("chat", "CHAT", "codex-queued-closed", null, null).id;
  const key = "chat:codex-queued-closed";
  rig.store.insertSession({
    key,
    connect: "chat",
    runtime: "codex",
    profile: "cx",
    model: "gpt-5",
    workspace: rig.dir,
    token: "tok-qc",
    createdAt: 1,
    lastActiveAt: 1,
  });
  rig.store.setRuntimeSessionId(key, "thread-qc");
  rig.store.joinThread(thread, key, "chat");
  rig.store.startTurnFor("t-qc", key, "message", { profile: "cx", person: "u@example.com", thread });
  rig.store.setRunning(key, true);

  const codex = new FakeDriver("codex");
  codex.left = { id: "thread-qc", busy: false };
  let openCalls = 0;
  const origOpen = codex.open.bind(codex);
  codex.open = async (opts, events) => {
    openCalls++;
    return origOpen(opts, events);
  };
  const adoptedSessions: Array<Awaited<ReturnType<FakeDriver["adopt"]>>> = [];
  const origAdopt = codex.adopt.bind(codex);
  codex.adopt = async (opts, snap, events) => {
    const sess = await origAdopt(opts, snap, events);
    // Simulate hostExited emitting only `closed` (no `turnEnded`) before returning the idle session.
    events({ type: "closed", why: "host exited" });
    adoptedSessions.push(sess);
    return sess;
  };

  const next = rig.newHub({
    chats: (id) => (id === "cl" ? rig.chat : undefined),
    drivers: [new FakeDriver("claude"), codex],
    internal: true,
    handedOver: () => true,
  });

  const actorAdoptedAgents: unknown[] = [];
  const hubAny = next as unknown as {
    actor: (row: unknown) => { adopt: (snap: Snapshot, agent: unknown, ranOn: string) => Promise<void> };
  };
  const origGetActor = hubAny.actor.bind(next);
  hubAny.actor = (row) => {
    const a = origGetActor(row);
    const origA = a.adopt.bind(a);
    a.adopt = (snap, agent, ranOn) => {
      actorAdoptedAgents.push(agent);
      return origA(snap, agent, ranOn);
    };
    return a;
  };

  const handed: Handover = {
    sessions: [
      {
        key,
        runtime: "codex",
        agent: null,
        turn: {
          id: "t-qc",
          authRetried: false,
          codexRetried: false,
          by: { profile: null, person: null, thread: null },
          declared: null,
          wait: null,
        },
        workingFor: [],
        notices: [],
        waitingMs: null,
        waitingSeconds: 0,
        nudges: 0,
        stopRequested: true,
        idleMs: 0,
      },
    ],
  };

  await next.adopt(handed, new Set());
  next.recover();
  await settle();

  const turns = rig.store.listTurns(key);
  assert.equal(turns.length, 1, `expected only t-qc, got ${JSON.stringify(turns)}`);
  assert.equal(turns[0]!.summary.outcome, "aborted");
  assert.equal(turns[0]!.summary.detail, "other: stopped");
  assert.notEqual(turns[0]!.summary.endedAt, null);
  assert.equal(rig.store.getSession(key)!.running, false);
  assert.equal(adoptedSessions[0]!.aborts, 0, "0 aborts on closed session");
  assert.equal(openCalls, 0, "0 resume opens");
  assert.deepEqual(actorAdoptedAgents, [null], "actor.adopt receives agent === null so closed session is not kept warm");
  const notices = rig.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>;
  assert.equal(
    notices.filter((e) => e.notice.includes('"station.notice.stopped"')).length,
    1,
    `must post exactly 1 station.notice.stopped, got ${JSON.stringify(notices)}`,
  );

  await next.shutdown();
  await rig.close();
});

/// Two Codex sessions of one profile (one app-server: Codex runs one per profile), each with a turn running.
async function twoCodexTurns(r: Rig) {
  r.edit((raw) => raw.profiles.filter((p: { id: string }) => p.id === "cx").forEach((p: { models?: string[] }) => (p.models = ["gpt-old", "gpt-new"])));
  const [a, threadA] = await newSession(r.hub, { runtime: "codex", model: "gpt-old", createdBy: "ada@example.com" });
  const [b, threadB] = await newSession(r.hub, { runtime: "codex", model: "gpt-old", createdBy: "ada@example.com" });
  sayIn(r.hub, threadA.id, "ada@example.com", "fix the build");
  await settle();
  const sessionA = r.codex.last();
  sayIn(r.hub, threadB.id, "ada@example.com", "write the tests");
  await settle();
  const sessionB = r.codex.last();
  assert.ok(sessionA.busyNow && sessionB.busyNow && sessionA !== sessionB, "both turns run");
  return { a, b, threadA: threadA.id, sessionA, sessionB };
}

/// Its jobs stopped by the station (hub `stopJobs`), recorded.
function jobsStopped(r: Rig, hub = r.hub) {
  const stopped: string[] = [];
  hub.setJobs({
    stop: async (id) => {
      stopped.push(id);
      r.store.jobEnded(id, "stopped", null);
      return r.store.getJob(id)!;
    },
  });
  return stopped;
}

/// A watch the session started that runs past its turns.
function watching(r: Rig, key: string) {
  r.store.insertJob({ id: `watch-${key}`, sessionKey: key, name: "盯 CI", command: "sleep 600", cwd: "/", port: null, token: `tw-${key}`, state: "running", pgid: null, exitCode: null, startedAt: Date.now(), endedAt: null, restarts: 0, log: "/dev/null", watch: true });
  return `watch-${key}`;
}

/// How many times its chat was told its turn stopped.
const stoppedSaid = (r: Rig, thread: number) =>
  (r.store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND notice IS NOT NULL").all(thread) as Array<{ notice: string }>).filter((e) => e.notice.includes('"station.notice.stopped"')).length;

/// The station after a handover, on fresh drivers over the same store: its jobs' stops recorded.
async function nextStation(r: Rig) {
  const codex = new FakeDriver("codex");
  const hub = r.newHub({ chats: () => undefined, drivers: [new FakeDriver("claude"), codex] });
  const stopped = jobsStopped(r, hub);
  await hub.takeUp();
  hub.recover();
  await settle();
  return { hub, codex, stopped };
}

/// What the handover file says, changed by `edit` before the next station reads it.
function editHanded(r: Rig, edit: (handed: Handover) => void) {
  const file = handoverFile(r.dir);
  const handed = JSON.parse(readFileSync(file, "utf8")) as Handover;
  edit(handed);
  writeFileSync(file, JSON.stringify(handed));
}

test("Node -> Node handover: a pending switch resumes once after the interrupted turn ends", async () => {
  const r = new Rig();
  const { a, b, threadA, sessionA, sessionB } = await twoCodexTurns(r);
  const stoppedHere = jobsStopped(r);
  const job = watching(r, a);
  await configure(r.hub, a, { model: "gpt-new", effort: "low" }, undefined, true);
  await settle();
  assert.equal(sessionA.aborts, 1, "its turn asked to stop for the switch");
  const turnA = r.store.latestTurn(a)!.id;

  const handed = await r.hub.handOver();
  const snapA = handed.sessions.find((s) => s.key === a)!;
  const snapB = handed.sessions.find((s) => s.key === b)!;
  assert.ok(snapA.agent !== null, "its thread handed on");
  assert.equal(snapA.turn?.id, turnA, "with the turn it stops");
  assert.equal(snapA.switchAfter, turnA, "as the one the switch waits on");
  assert.equal(snapA.stopRequested, false, "never a person's stop, a station from before reading it too");
  assert.ok(!("switching" in snapA), "the program's mark is not in the file");
  assert.ok(snapB.agent !== null && snapB.turn !== null && !snapB.stopRequested && snapB.switchAfter === undefined, "the other handed as ever");

  const { hub: next, codex, stopped: stoppedThere } = await nextStation(r);
  const takenA = codex.sessions.find((s) => s.sessionId === sessionA.sessionId)!;
  const takenB = codex.sessions.find((s) => s.sessionId === sessionB.sessionId)!;
  assert.ok(takenA.busyNow && takenA.aborts === 0, "its turn taken up as it stops, its stop not asked again");
  assert.ok(takenB.busyNow && takenB.aborts === 0, "the other's turn runs on");
  assert.equal(codex.sessions.filter((s) => s.options.key === a).length, 1, "nothing opened before its turn ends");
  takenA.end({ kind: "aborted" });
  await settle();
  const runs = codex.sessions.filter((s) => s.options.key === a);
  const prompts = runs.flatMap((s) => s.prompts);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.endsWith(GO_ON_AFTER_SWITCH), prompts[0]);
  const resumed = runs.find((s) => s.prompts.length)!;
  assert.ok(resumed.busyNow);
  assert.deepEqual(resumed.retuned.at(-1) ?? [resumed.options.model, resumed.options.effort], ["gpt-new", "low"]);
  assert.equal(stoppedSaid(r, threadA), 0, "never said stopped");
  assert.deepEqual([...stoppedHere, ...stoppedThere], [], "its watch goes on");
  assert.equal(r.store.getJob(job)!.state, "running");
  await next.shutdown();
  await r.close();
});

test("Node -> Node handover: an idle thread with no queued end resumes on the new settings", async () => {
  const r = new Rig();
  const { a, threadA } = await twoCodexTurns(r);
  await configure(r.hub, a, { model: "gpt-new", effort: "low" }, undefined, true);
  await settle();
  await r.hub.handOver();
  // (its runtime ended the turn after the snapshot: taken up idle, its end said to nobody)
  editHanded(r, (h) => {
    const snap = h.sessions.find((s) => s.key === a)!;
    snap.agent = { ...(snap.agent as object), busy: false };
  });
  const { hub: next, codex } = await nextStation(r);
  const opened = codex.sessions.filter((s) => s.options.key === a && s.busyNow);
  assert.equal(opened.length, 1, `the new run opened once: ${codex.sessions.filter((s) => s.options.key === a).length}`);
  assert.equal(opened[0]!.options.model, "gpt-new");
  assert.equal(stoppedSaid(r, threadA), 0, "never said stopped");
  await next.shutdown();
  await r.close();
});

test("Node -> Node handover: a stop after a switch stops the watch and leaves the other session running", async () => {
  const r = new Rig();
  const { a, threadA, sessionA, sessionB } = await twoCodexTurns(r);
  const stoppedHere = jobsStopped(r);
  const job = watching(r, a);
  await configure(r.hub, a, { model: "gpt-new", effort: "low" }, undefined, true);
  await settle();
  await r.hub.stop(a);
  await settle();
  const turnA = r.store.latestTurn(a)!.id;

  const handed = await r.hub.handOver();
  const snapA = handed.sessions.find((s) => s.key === a)!;
  assert.equal(snapA.stopRequested, true, "a stop of a person's");
  assert.equal(snapA.turn?.id, turnA);
  assert.equal(snapA.switchAfter, undefined);

  const { hub: next, codex, stopped: stoppedThere } = await nextStation(r);
  const takenA = codex.sessions.find((s) => s.sessionId === sessionA.sessionId)!;
  const takenB = codex.sessions.find((s) => s.sessionId === sessionB.sessionId)!;
  assert.equal(takenA.aborts, 1);
  takenA.end({ kind: "aborted" });
  await settle();
  assert.equal(r.store.lastTurn(a)!.outcome, "aborted");
  assert.equal(r.store.getSession(a)!.running, false);
  assert.equal(stoppedSaid(r, threadA), 1, "said stopped, once");
  assert.deepEqual([...stoppedHere, ...stoppedThere], [job], "its watch stopped with it, once");
  assert.equal(codex.sessions.filter((s) => s.options.key === a && s !== takenA).length, 0, "nothing taken up again after it");
  assert.ok(takenB.busyNow && takenB.aborts === 0, "the other's turn runs on");
  await next.shutdown();
  await r.close();
});

test("Node -> Node handover: a switch with a closed thread resumes on the new settings", async () => {
  const r = new Rig();
  const { a, threadA, sessionA, sessionB } = await twoCodexTurns(r);
  await configure(r.hub, a, { model: "gpt-new", effort: "low" }, undefined, true);
  await settle();
  // Its app-server let go of its thread under the stop (its end never told here).
  sessionA.events({ type: "closed", why: "its app-server is being replaced" });
  await settle();

  const handed = await r.hub.handOver();
  const snapA = handed.sessions.find((s) => s.key === a);
  assert.ok(snapA, "handed with what it was yet to be told");
  assert.equal(snapA!.agent, null);
  assert.equal(snapA!.turn, null, "no turn of the old run handed");
  assert.equal(snapA!.stopRequested, false, "no stop of a person's");
  assert.ok(!("switching" in snapA!) && snapA!.switchAfter === undefined);

  const { hub: next, codex } = await nextStation(r);
  const openedA = codex.sessions.filter((s) => s.options.key === a);
  assert.equal(openedA.length, 1, "opened again once");
  assert.equal(openedA[0]!.options.model, "gpt-new");
  assert.ok(openedA[0]!.busyNow && openedA[0]!.aborts === 0, "its work goes on");
  assert.equal(stoppedSaid(r, threadA), 0, "never said stopped");
  const takenB = codex.sessions.find((s) => s.sessionId === sessionB.sessionId)!;
  assert.ok(takenB.busyNow && takenB.aborts === 0, "the other's turn runs on");
  await next.shutdown();
  await r.close();
});

test("Node -> Node handover: a job starts a new turn without inheriting a switch or stopping its watch", async () => {
  const r = new Rig();
  const { a, threadA, sessionA } = await twoCodexTurns(r);
  const stoppedHere = jobsStopped(r);
  const job = watching(r, a);
  await configure(r.hub, a, { model: "gpt-new", effort: "low" }, undefined, true);
  await settle();
  const turn1 = r.store.latestTurn(a)!.id;
  // Its end lost (the program dropped it as its thread was let go of): its thread closed here, then its job's notice
  // starts the next turn, as on the station (2026-12-11).
  sessionA.events({ type: "closed", why: "its app-server is being replaced" });
  await settle();
  r.hub.notify(a, "Job watch ended");
  await settle();
  const turn2 = r.store.latestTurn(a)!;
  const runningA = r.codex.sessions.filter((s) => s.options.key === a && s !== sessionA && s.busyNow);
  assert.notEqual(turn2.id, turn1, "the job's notice began a turn of its own");
  assert.equal(runningA.length, 1, "on a process of its own");

  const handed = await r.hub.handOver();
  const snapA = handed.sessions.find((s) => s.key === a)!;
  assert.equal(snapA.turn?.id, turn2.id, "its own turn handed on");
  assert.equal(snapA.stopRequested, false, "with no stop of the turn before");
  assert.equal(snapA.switchAfter, undefined, "nor its switch");
  const { hub: next, codex, stopped: stoppedThere } = await nextStation(r);
  const takenA = codex.sessions.find((s) => s.options.key === a)!;
  assert.ok(takenA.busyNow && takenA.aborts === 0, "its turn runs on there, never stopped");
  assert.equal(r.store.latestTurn(a)!.summary.endedAt, null);
  assert.equal(stoppedSaid(r, threadA), 0, "never said stopped");
  assert.deepEqual([...stoppedHere, ...stoppedThere], [], "its watch goes on");
  assert.equal(r.store.getJob(job)!.state, "running");
  await next.shutdown();
  await r.close();
});
