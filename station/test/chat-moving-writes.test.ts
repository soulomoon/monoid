// Device writes on the station a chat is leaving, before the destination shows it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { given, message, settle } from "./hub-fakes.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { newMessage } from "../src/store/store.ts";
import { TURN_WAIT_MS } from "../src/replica/handover.ts";
import { say, addToThread } from "../src/sessions/lifecycle.ts";
import { WS, A, B, type Station, world, endTurn, stillfailChat, homeThread, entries } from "./move-world.ts";

const viewer = { sub: "p", email: "p@x", name: "P", role: "member", workspace: WS, device: "d" };
const messages = (thread: number) => `/threads/${thread}/messages`;
const moving = { error: "This chat is moving to another station. Try again when the move is complete.", errorCode: { key: "station.refused.chat.moving" } };

test("a chat preparing to move takes no new device messages through either writer but keeps receipts and takes a retry if it stays", async () => {
  const w = world();
  const a = w.get(A);
  const { key, thread } = await stillfailChat(a);
  const other = await stillfailChat(a);
  const send = (id: number, once: string) =>
    a.admin.handle({ method: "POST", path: messages(id), query: [], headers: { "idempotency-key": once }, body: Buffer.from(JSON.stringify({ text: once })), viewer, lang: "en" });
  const first = await send(thread, "kept");
  assert.equal(first.status, 200);
  const go = Promise.withResolvers<void>();
  const refusal = a.moves.refusalCode.bind(a.moves);
  a.moves.refusalCode = async (...args) => { await go.promise; return refusal(...args); };
  const turn = a.moves.scheduler.move(WS, B, { module: "chats", item: key });
  try {
    assert.equal(a.rig.hub.chatHeld(key), null);
    assert.equal(String((await send(thread, "kept")).body), String(first.body));
    assert.equal((await send(other.thread, "other")).status, 200);
    const claim = await a.admin.claimSay(viewer, messages(thread), null, "en");
    if ("ts" in claim) claim.settle(null);
    const post = await send(thread, "retry");
    assert.deepEqual([post.status, "refused" in claim ? claim.refused.status : "accepted"], [409, 409]);
    assert.deepEqual(JSON.parse(String(post.body)), moving);
    assert.ok("refused" in claim);
    assert.deepEqual(JSON.parse(String(claim.refused.body)), moving);
  } finally {
    w.get(B).on = false;
    go.resolve();
    await assert.rejects(turn, /not open on station|还没开放/);
  }
  assert.equal((await send(thread, "retry")).status, 200);
});

/// Pause neither the scheduler nor its clock. Tell the test when the first copy has finished and a write is outstanding.
async function draining(a: Station, key: string, sessions = [key]) {
  const at = Promise.withResolvers<void>();
  const writes = a.rig.store.chatWrites;
  const drained = writes.drained.bind(writes);
  writes.drained = (keys) => {
    const wait = drained(keys);
    if (wait) at.resolve();
    return wait;
  };
  const turn = a.moves.scheduler.move(WS, B, { module: "chats", item: key });
  await Promise.race([at.promise, turn.then((out) => assert.fail(JSON.stringify(out)))]);
  writes.drained = drained;
  assert.deepEqual(a.moves.movingChats(WS), [{ sessions, to: B, toName: "B", held: false, stage: "begin" }]);
  assert.equal(a.rig.hub.chatHeld(key), null);
  return { turn };
}

test("stopping or timing out while waiting for the reader leaves the chat here, wakes external input and lets the reader finish", async () => {
  for (const stop of [true, false]) {
    const w = world();
    const a = w.get(A);
    const { key, thread } = await stillfailChat(a);
    const claim = await a.admin.claimSay(viewer, messages(thread), null, "en");
    assert.ok("ts" in claim);
    const { turn } = await draining(a, key);
    say(a.rig.hub, thread, "p@x", "outside");
    await a.rig.quiet();
    assert.equal(a.rig.hub.busy(key), false);
    assert.ok(a.rig.store.hasPending(key));
    if (stop) assert.equal(a.moves.scheduler.stopTurn("o@x"), true);
    else await w.t.adjust(TURN_WAIT_MS);
    const out = await turn;
    assert.notEqual(out.failed, null);
    if (!stop) assert.ok(out.failed?.error.includes(tr(stationLang(), "station.move.why.failedHere")), out.failed?.error);
    await w.quiet();
    assert.equal(a.rig.store.handedTo(key), null);
    assert.equal(a.rig.hub.chatHeld(key), null);
    assert.ok(a.rig.hub.busy(key));
    assert.ok(a.rig.store.chatWrites.drained([key]));
    say(a.rig.hub, thread, "p@x", "accepted earlier");
    claim.settle({ status: 200, headers: {}, body: Buffer.from("{}") });
    assert.equal(a.rig.store.chatWrites.drained([key]), null);
    assert.equal(entries(a, thread).filter((s) => s === "person:accepted earlier").length, 1);
  }
});

test("a write and both agents in one conversation share the same wait after the first copy", async () => {
  const w = world();
  const a = w.get(A);
  const { hub, store } = a.rig;
  const first = message({ text: "<@UBOT> one" });
  for (const id of ["cl", "gpt"]) await a.connects.receive(id, { type: "message", message: first });
  await a.rig.quiet();
  const [cl, gpt] = ["cl", "gpt"].map((id) => sessionKey(id, first.channel, first.threadTs));
  assert.deepEqual(a.moves.handover.together(cl), [cl, gpt]);
  assert.ok(hub.busy(cl) && hub.busy(gpt));
  const written = store.chatWrites.writing([cl]);
  const waiting = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  const ended = hub.turnEnded.bind(hub);
  const detached = Promise.withResolvers<void>();
  let n = 0;
  hub.turnEnded = (...args) => {
    waiting[n++].resolve(args[0]);
    const done = ended(...args);
    return args[0] === gpt ? done.finally(detached.resolve) : done;
  };
  const { turn: moving } = await draining(a, cl, [cl, gpt]);
  const start = a.fibers.now();
  await w.t.adjust(TURN_WAIT_MS / 3);
  written();
  assert.equal(await given(waiting[0].promise, "first agent"), cl);
  await w.t.adjust(TURN_WAIT_MS / 3);
  await endTurn(a, cl);
  assert.equal(await given(waiting[1].promise, "second agent"), gpt);
  await w.t.adjust(TURN_WAIT_MS / 3 - 1);
  assert.equal(a.moves.movingChats(WS)[0]?.stage, "turn");
  await w.t.adjust(1);
  await given(detached.promise, "the wait for the second agent exceeded the shared deadline");
  const out = await moving;
  const chat = store.getSession(gpt)?.title ?? gpt;
  assert.ok(out.failed?.error.includes(tr(stationLang(), "station.move.why.turnLate", { chat, minutes: TURN_WAIT_MS / 60_000 })), out.failed?.error);
  assert.equal(a.fibers.now(), start + TURN_WAIT_MS);
  assert.ok(hub.busy(gpt));
  for (const key of [cl, gpt]) {
    assert.equal(hub.chatHeld(key), null);
    assert.equal(store.handedTo(key), null);
    assert.equal(store.chatWrites.moving(key), false);
  }
});

test("the reader settles its key before hand-over; a waiter takes that receipt or checks the move again if the reader exited", async () => {
  const w = world();
  const a = w.get(A);
  const { key, thread } = await stillfailChat(a);
  const send = (k: string) => a.admin.claimSay(viewer, messages(thread), k, "en");
  const first = await send("once");
  const lost = await send("lost");
  assert.ok("ts" in first && "ts" in lost);
  const again = send("once");
  const retry = send("lost");
  const { turn } = await draining(a, key);
  lost.settle(null);
  const failed = await retry;
  assert.ok("refused" in failed);
  assert.deepEqual(JSON.parse(String(failed.refused.body)), moving);
  say(a.rig.hub, thread, "p@x", "once");
  const receipt = { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ ok: true, ts: first.ts })) };
  first.settle(receipt);
  assert.deepEqual(await again, { kept: receipt });
  assert.equal((await turn).failed, null);
  await w.quiet();
  const b = w.get(B);
  const there = homeThread(b, key);
  assert.equal(entries(b, there).filter((s) => s === "person:once").length, 1);
  const kept = await b.admin.claimSay(viewer, messages(there), "once", "en");
  assert.ok("kept" in kept);
  assert.equal(String(kept.kept.body), String(receipt.body));
  const fresh = await b.admin.claimSay(viewer, messages(there), "lost", "en");
  assert.ok("ts" in fresh);
  fresh.settle(null);
});

test("an attachment in preparation and the keyed answer to its POST both reach the other station", async () => {
  const w = world();
  const a = w.get(A);
  const { key, thread } = await stillfailChat(a);
  const upload = await a.admin.handle({ method: "POST", path: "/uploads", query: [["name", "note.txt"]], headers: {}, body: Buffer.from("notes"), viewer, lang: "en" });
  assert.equal(upload.status, 200, String(upload.body));
  const { path } = JSON.parse(String(upload.body));
  const at = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  let ready = false;
  a.rig.store.pendingCardHeaderIfReady = () => ready ? null : undefined;
  a.rig.hub.prepareCardPosts = async () => { at.resolve(); await go.promise; ready = true; };
  // The copy starts only after the move is already waiting for this POST. It finishes after the answer.
  const copied = a.rig.store.openThread("slack:T1", "C1", "1700.000100", null, "p@x");
  a.rig.store.joinThread(copied.id, key, "cl");
  const copying = Promise.withResolvers<void>();
  const posted = Promise.withResolvers<void>();
  a.rig.chat.whilePosting = async () => { copying.resolve(); await posted.promise; };
  const body = Buffer.from(JSON.stringify({ text: "see file", cc: [copied.id], attachments: [{ path, name: "note.txt", size: 5 }], quotes: [{ ts: "1.0" }] }));
  const write = a.admin.handle({ method: "POST", path: messages(thread), query: [], headers: { "idempotency-key": "file" }, body, viewer, lang: "en" });
  await Promise.race([at.promise, write.then((r) => assert.fail(String(r.body)))]);
  const { turn } = await draining(a, key);
  go.resolve();
  const answer = await write;
  assert.equal(answer.status, 200, String(answer.body));
  await given(copying.promise, "copy started");
  await settle();
  assert.deepEqual(a.moves.movingChats(WS), [{ sessions: [key], to: B, toName: "B", held: false, stage: "begin" }]);
  assert.equal(a.rig.hub.chatHeld(key), null);
  posted.resolve();
  assert.equal((await turn).failed, null);
  await w.quiet();
  const b = w.get(B);
  const there = homeThread(b, key);
  assert.equal(entries(b, there).filter((s) => s === "person:see file").length, 1);
  const copyThere = b.rig.store.threadAt("slack:T1", "C1", "1700.000100");
  assert.ok(copyThere);
  assert.equal(entries(b, copyThere.id).filter((s) => s.includes("see file")).length, 1);
  assert.equal(await readFile(join(b.rig.session(key).workspace, "uploads", basename(path)), "utf8"), "notes");
  const kept = await b.admin.claimSay(viewer, messages(there), "file", "en");
  assert.ok("kept" in kept);
  assert.equal(String(kept.kept.body), String(answer.body));
});

test("admission follows all agents in the chat, after visibility and permission, with batch rejection before any change", async () => {
  const w = world();
  const a = w.get(A);
  const { key, thread } = await stillfailChat(a);
  const agent = await stillfailChat(a);
  const other = await stillfailChat(a);
  addToThread(a.rig.hub, thread, agent.key);
  a.rig.store.insertJob({ id: "job", sessionKey: agent.key, name: "work", command: "true", cwd: "/", port: null, token: "job",
    state: "running", pgid: null, exitCode: null, startedAt: 1, endedAt: null, restarts: 0, log: "/dev/null", watch: false });
  const ask = (method: "POST" | "PUT", path: string, body: object = {}, who = viewer) =>
    a.admin.handle({ method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: who, lang: "en" });
  const go = Promise.withResolvers<void>();
  const refusal = a.moves.refusalCode.bind(a.moves);
  a.moves.refusalCode = async (...args) => { await go.promise; return refusal(...args); };
  const turn = a.moves.scheduler.move(WS, B, { module: "chats", item: key });
  try {
    const path = `/threads/${thread}`;
    assert.equal((await ask("PUT", path + "/read", { n: 1 })).status, 200);
    assert.equal((await ask("PUT", path + "/title", {}, { ...viewer, role: "viewer" })).status, 403);
    const foreign = { ...viewer, workspace: "other", home: false };
    const hidden = await ask("PUT", path + "/title", {}, foreign);
    assert.equal(hidden.status, 404);
    assert.doesNotMatch(String(hidden.body), /moving|moved/);
    const claim = await a.admin.claimSay(foreign, messages(thread), null, "en");
    assert.ok("refused" in claim && claim.refused.status === 404);
    const interrupted = a.rig.hub["interruptedByRestart"];
    interrupted.add(other.key);
    interrupted.add(agent.key);
    const actions: ["POST" | "PUT", string, object?][] = [
      ["PUT", path + "/closed-card", { n: 1, option: "close" }], ["POST", path + "/proposals/1/resolve", { action: "dismiss" }],
      ["PUT", path + "/title", { title: "new" }], ["POST", path + "/archive"], ["POST", "/jobs/job/stop"],
      ["POST", `/sessions/${agent.key}/stop`], ["POST", `/sessions/${key}/settings`],
      ["POST", "/sessions/resume-interrupted"], ["POST", "/sessions/dismiss-interrupted", { keys: [other.key, agent.key] }],
    ];
    for (const [method, url, input] of actions) {
      const answer = await ask(method, url, input);
      assert.equal(answer.status, 409, url + " " + String(answer.body));
      assert.deepEqual(JSON.parse(String(answer.body)), moving, url);
    }
    assert.deepEqual([...interrupted], [other.key, agent.key]);
    assert.equal((await ask("POST", "/sessions/dismiss-interrupted", { keys: [other.key] })).status, 200);
    assert.deepEqual([...interrupted], [agent.key]);
    assert.equal((await ask("PUT", `/threads/${other.thread}/title`, { title: "here" })).status, 200);
  } finally {
    w.get(B).on = false;
    go.resolve();
    await assert.rejects(turn, /not open on station|还没开放/);
  }
});

test("all nine direct marks stay with Admin: refused during a move and written under the same keys if it fails", async () => {
  const w = world();
  const a = w.get(A);
  const { key, thread } = await stillfailChat(a);
  const [n] = a.rig.store.insertMessage(newMessage(thread, a.rig.hub.nextTs(), "agent", key, "which one?"));
  const t = `/threads/${thread}`;
  const s = `/sessions/${key}`;
  const marks: [string, string, object?][] = [
    ["PUT", t + "/hidden", { hidden: true }], ["PUT", t + "/muted", { muted: true }],
    ["PUT", t + "/keep"], ["DELETE", t + "/keep"], ["PUT", s + "/pin"], ["DELETE", s + "/pin"],
    ["POST", s + "/title", { title: "session" }], ["PUT", t + "/title", { title: "chat" }], ["PUT", t + "/dismissed", { n }],
  ];
  const mark = ([method, path, input = {}]: typeof marks[number]) =>
    a.admin.handle({ method, path, query: [], headers: { "idempotency-key": "mark" }, body: Buffer.from(JSON.stringify(input)), viewer, lang: "en" });
  const claim = await a.admin.claimSay(viewer, messages(thread), null, "en");
  assert.ok("ts" in claim);
  const { turn } = await draining(a, key);
  for (const action of marks) {
    const r = await mark(action);
    assert.equal(r.status, 409, action[1]);
    assert.deepEqual(JSON.parse(String(r.body)), moving);
  }
  assert.equal(a.moves.scheduler.stopTurn("o@x"), true);
  assert.notEqual((await turn).failed, null);
  claim.settle(null);
  for (const action of marks) {
    const r = await mark(action);
    assert.equal(r.status, 200, action[1] + " " + String(r.body));
  }
  assert.equal(a.rig.store.getThread(thread)?.title, "chat");
});
