// Whom a chat an agent opens (chat_create) goes to: the person its turn works for, so a chat opened in a chat of
// several people is the asker's; a turn going on with the one before (resumed, nudged) is that one's, an automated one
// (a job ending, a watch: `system:auto`) is passed over, and an agent whose turns never worked for anyone opens it for
// its chat's starter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionKey } from "../src/sessions/hub.ts";
import { AUTOMATED_PERSON } from "../src/store/rows.ts";
import { Rig, reply, say, settle } from "./hub-fakes.ts";

test("a chat opened in a chat of several people goes to the one whose message the turn answers, not the chat's starter", async () => {
  const r = new Rig({ link: true });
  try {
    // U1 starts the thread; U2 then asks the agent there.
    const a = say("<@UBOT> ship it", { user: "U1" });
    await r.accept(a);
    await settle();
    const key = sessionKey("cl", "C1", a.threadTs);
    const starter = r.thread("C1", a.threadTs).createdBy;
    // U1's turn ends; U2's message starts the next one (one said during a turn goes into it, still U1's).
    await r.call(key, "chat_post", { to: `C1/${a.threadTs}`, text: "shipped", kind: "all_done", done: "shipped" });
    r.claude.sessions.filter((s) => s.options.key === key).at(-1)!.complete();
    await settle();
    await r.accept(reply(a, `${Number(a.threadTs) + 1}.000100`, "<@UBOT> and build android", { user: "U2", addressed: true }));
    await settle();
    const asker = r.store.latestTurnPerson(key);
    assert.ok(asker !== null && asker !== starter && asker.endsWith("U2"), `the turn works for U2: ${asker} (starter ${starter})`);
    // (a runtime named: the asker never ran one here for the station to take theirs)
    await r.call(key, "chat_create", { for: "me", key: "android", text: "build the android app", runtime: "claude" });
    const child = r.store.openedBy(key)[0]!.child;
    assert.equal(r.store.homeChat(child)!.createdBy, asker, "the asker's chat, not the starter's");
    assert.equal(r.session(child).createdBy, asker);
    // A turn no one's message started (a background one) goes on with the one before's: still the asker's.
    r.store.startTurn("background-1", key, "background");
    await r.call(key, "chat_create", { for: "me", key: "ios", text: "build the ios app", runtime: "claude" });
    const ios = r.store.openedBy(key).find((o) => o.child !== child)!.child;
    assert.equal(r.store.homeChat(ios)!.createdBy, asker);
    // An automated one (a job ending) is no one's: passed over, still the asker's, never `system:auto`'s.
    r.store.startTurnFor("job-1", key, "job", { profile: null, person: null, thread: null });
    assert.equal(r.store.db.prepare("SELECT person FROM turns WHERE id = 'job-1'").get()!.person, AUTOMATED_PERSON);
    assert.equal(r.store.latestTurnPerson(key), asker);
    // (nor a turn from before turns said whom they were for, after the asker's: passed over too)
    r.store.startTurnFor("old-1", key, "input", { profile: null, person: "x", thread: null });
    r.store.db.prepare("UPDATE turns SET person = NULL WHERE id = 'old-1'").run();
    assert.equal(r.store.latestTurnPerson(key), asker);
    await r.call(key, "chat_create", { for: "me", key: "web", text: "build the web app", runtime: "claude" });
    const web = r.store.openedBy(key).find((o) => o.child !== child && o.child !== ios)!.child;
    assert.equal(r.store.homeChat(web)!.createdBy, asker);
  } finally {
    await r.close();
  }
});

test("an agent whose turns never worked for anyone opens a chat for its chat's starter", async () => {
  const r = new Rig({ link: true });
  try {
    const a = say("<@UBOT> ship it", { user: "U1" });
    await r.accept(a);
    await settle();
    const key = sessionKey("cl", "C1", a.threadTs);
    const starter = r.thread("C1", a.threadTs).createdBy;
    // As a session from before turns said whom they worked for.
    r.store.db.prepare("UPDATE turns SET person = NULL WHERE session_key = ?").run(key);
    assert.equal(r.store.latestTurnPerson(key), null);
    await r.call(key, "chat_create", { for: "me", key: "android", text: "build the android app" });
    const child = r.store.openedBy(key)[0]!.child;
    assert.equal(r.store.homeChat(child)!.createdBy, starter);
  } finally {
    await r.close();
  }
});

test("opening a new platform thread via slack_api records the session's human starter, never the session key", async () => {
  const r = new Rig({ link: true });
  try {
    const a = say("<@UBOT> announce release", { user: "U1" });
    await r.accept(a);
    await settle();
    const key = sessionKey("cl", "C1", a.threadTs);
    const starter = r.session(key).createdBy;
    assert.equal(starter, "slack:cl:U1");
    // The agent starts a new Slack thread in another channel via slack_api.
    r.chat.answers.set("chat.postMessage", { ok: true, channel: "C2", ts: "2000.000100" });
    await r.call(key, "slack_api", { method: "chat.postMessage", params: { channel: "C2", text: "release notes" } });
    const opened = r.thread("C2", "2000.000100");
    assert.equal(opened.createdBy, starter, "new outbound platform thread must keep the human starter, not the session key");
    // Even if turns have no person (legacy / pre-attribution turns), chat_create and chat_list(me) stay on starter.
    r.store.db.prepare("UPDATE turns SET person = NULL WHERE session_key = ?").run(key);
    await r.call(key, "chat_create", { for: "me", key: "followup", text: "check rollout" });
    const child = r.store.openedBy(key)[0]!.child;
    assert.equal(r.session(child).createdBy, starter);
    assert.equal(r.store.homeChat(child)!.createdBy, starter);
  } finally {
    await r.close();
  }
});

test("legacy thread whose created_by was written as the session key is skipped by chat_create and chat_list(me)", async () => {
  const r = new Rig({ link: true });
  try {
    const a = say("<@UBOT> track rollout", { user: "U1" });
    await r.accept(a);
    await settle();
    const key = sessionKey("cl", "C1", a.threadTs);
    const starter = r.session(key).createdBy;
    assert.equal(starter, "slack:cl:U1");
    // Simulate a legacy outbound thread opened before this fix whose created_by was the parent session key.
    const polluted = r.store.openThread(r.hub.surface("cl"), "C_POLLUTED", "3000.000100", null, key);
    r.store.joinThread(polluted.id, key, "cl");
    r.store.db.prepare("UPDATE turns SET person = NULL WHERE session_key = ?").run(key);
    await r.call(key, "chat_create", { for: "me", key: "sub", text: "verify metrics" });
    const child = r.store.openedBy(key)[0]!.child;
    assert.equal(r.session(child).createdBy, starter, "starterOf must skip polluted thread.created_by === session key");
    assert.equal(r.store.homeChat(child)!.createdBy, starter);
    const listed = await r.call(key, "chat_list", { created_by: "me" });
    assert.ok(listed.includes(child), `chat_list(created_by="me") must resolve to ${starter}, got: ${listed}`);
  } finally {
    await r.close();
  }
});
