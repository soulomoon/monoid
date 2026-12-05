// session_usage: what an agent can read of its own session's spending, in all and by whom each turn worked for, as
// list-price estimates; never another session's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionKey } from "../src/sessions/hub.ts";
import { USAGE_ESTIMATE } from "../src/tools/chat.ts";
import { Rig, say, settle } from "./hub-fakes.ts";

test("session_usage says this session's usage in all and by person, with its estimate's caveat, and only this session's", async () => {
  const r = new Rig({ link: true });
  try {
    const a = say("<@UBOT> ship it", { user: "U1" });
    await r.accept(a);
    await settle();
    const key = sessionKey("cl", "C1", a.threadTs);
    const b = say("<@UBOT> another chat", { user: "U3" });
    await r.accept(b);
    await settle();
    const other = sessionKey("cl", "C1", b.threadTs);
    let n = 0;
    const call = (session: string, person: string, input: number, model = "claude-opus-5-5") => {
      n++;
      r.store.recordUsage(`/t-${session}.jsonl`, { session, offset: n, model: null }, "claude", [[
        { id: `c${n}`, at: r.store.now(), model, subagent: false, fast: false, input, cacheRead: 10, cacheWrite: 0, cacheWriteLong: 0, output: 5, calls: 1, context: null, window: null },
        { turn: null, person, thread: null, profile: "cc" },
      ]] as never);
    };
    call(key, "slack:cl:U1", 100);
    call(key, "slack:cl:U2", 300);
    call(key, "slack:cl:U2", 50, "unpriced-model");
    call(other, "slack:cl:U3", 9_999);
    const said = JSON.parse(await r.call(key, "session_usage", {}));
    assert.equal(said.session, key);
    assert.equal(said.note, USAGE_ESTIMATE);
    assert.equal(said.total.modelCalls, 3);
    assert.equal(said.total.inputTokens, 100 + 300 + 50 + 3 * 10);
    assert.equal(said.total.unpricedCalls, 1);
    assert.ok(said.total.cost > 0);
    const by = new Map(said.byPerson.map((p: any) => [p.person, p]));
    assert.deepEqual([...by.keys()].sort(), ["slack:cl:U1", "slack:cl:U2"], "another session's people are not this one's");
    assert.equal((by.get("slack:cl:U2") as any).modelCalls, 2);
    assert.equal((by.get("slack:cl:U2") as any).unpricedCalls, 1);
    assert.equal((by.get("slack:cl:U1") as any).inputTokens, 110);
    // The parts add up to the whole.
    const sum = (f: string) => said.byPerson.reduce((s: number, p: any) => s + p[f], 0);
    assert.equal(sum("modelCalls"), said.total.modelCalls);
    assert.equal(sum("inputTokens"), said.total.inputTokens);
    assert.ok(Math.abs(sum("cost") - said.total.cost) < 1e-9);
  } finally {
    await r.close();
  }
});
