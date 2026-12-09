// chat_post refuses a login card for a login this station does not run (unknown, or ended): it would wait for ever, its
// chat's dot with it (hub.logins `live`, logins/card-sync.ts). One under way, or one of another station, is posted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { newSession, say } from "../src/sessions/lifecycle.ts";
import { Rig, settle } from "./hub-fakes.ts";

test("a login card is posted only for a login under way here, or one of another station", async () => {
  const r = new Rig();
  try {
    const running = new Set(["run1"]);
    r.hub.logins = { page: () => null, answer: () => {}, live: (id, station) => station !== null || running.has(id) };
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "ada@x.com" });
    say(r.hub, thread.id, "ada@x.com", "log in please");
    await settle();
    const to = `CHAT/${thread.threadTs}`;
    assert.match(await r.refused(key, "chat_post", { to, text: "Log in here", card: { type: "login", login: "gone1" }, kind: "need_human", need: "log in" }),
      /login gone1 is not under way on this station/);
    await r.call(key, "chat_post", { to, text: "Log in here", card: { type: "login", login: "run1" }, kind: "need_human", need: "log in" });
    await r.call(key, "chat_post", { to, text: "Log in there", card: { type: "login", login: "far1", station: "b".repeat(64) } });
    assert.deepEqual(r.said(thread.id).slice(-2).map((m) => (r.store.cardAt(thread.id, m.ts!) as { login: string }).login), ["run1", "far1"]);
  } finally { await r.close(); }
});
