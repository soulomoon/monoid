import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage } from "../src/i18n.ts";
import { agentRates, RATE_ROWS } from "../src/views/agent-rates.ts";
import { apply, subscribe, v } from "./helpers.ts";
import { base, started } from "./station-fixture.ts";

holdLanguage();

const source = (address: string, online: boolean, supported: boolean, items: unknown[]) => ({
  address, name: address, value: { online, supported, items },
  named: (key: string) => ({ title: key, model: "model", chat: key }),
});

test("the total covers every connected supported station and every active session", () => {
  const live = Array.from({ length: RATE_ROWS + 3 }, (_, i) => ({ key: `a${i}`, rate: i + 1 }));
  const view = agentRates([
    source("one", true, true, live),
    source("two", true, true, [{ key: "b", rate: 9 }, { key: "stopped", rate: 0 }]),
    source("offline", false, true, [{ key: "stale", rate: 1000 }]),
    source("old", true, false, [{ key: "old", rate: 1000 }]),
  ]);
  assert.equal(view.total, "≈ 285 token/s");
  assert.equal(view.totalRate, 285);
  assert.equal(view.activeCount, RATE_ROWS + 4);
  assert.equal(view.rows.length, RATE_ROWS);
  assert.equal(view.rows[0]?.title, "a0");
  assert.equal(view.more, "另有 4 个会话计入合计");
  assert.equal(view.notes.length, 2);
});

test("an unsupported or disconnected fleet does not present stale data as zero", () => {
  const stale = source("one", false, true, [{ key: "a", rate: 12 }]);
  const old = source("two", true, false, [{ key: "b", rate: 12 }]);
  assert.equal(agentRates([stale, old]).total, "—");
  assert.equal(agentRates([stale, old]).totalRate, undefined);
  const connected = source("three", true, true, []);
  assert.equal(agentRates([stale, old, connected]).total, "≈ 0 token/s");
  assert.equal(agentRates([stale, old, connected]).totalRate, 0);
  assert.deepEqual(agentRates([stale, old]).rows, []);
});

test("invalid speeds are ignored and rows go by title, whatever their speed", () => {
  const view = agentRates([
    source("b", true, true, [{ key: "z", rate: 1 }, { key: "bad", rate: NaN }, { key: "negative", rate: -1 }]),
    source("a", true, true, [{ key: "y", rate: 1 }, { key: "x", rate: 1 }, { key: "infinite", rate: Infinity }]),
  ]);
  assert.equal(view.total, "≈ 3 token/s");
  assert.equal(view.totalRate, 3);
  assert.deepEqual(view.rows.map((row) => row.title), ["x", "y", "z"]);
});

test("rows keep their places as speeds change, one title by station and session", () => {
  const named = (key: string) => ({ title: key.startsWith("same") ? "同名" : key, model: null, chat: key });
  const at = (rates: number[]) => agentRates([
    { address: "b", name: "b", value: { online: true, supported: true, items: [{ key: "same", rate: rates[0] }, { key: "部署", rate: rates[1] }] }, named },
    { address: "a", name: "a", value: { online: true, supported: true, items: [{ key: "same", rate: rates[2] }, { key: "Alpha", rate: rates[3] }] }, named },
  ]).rows.map((row) => row.key);
  const first = at([1, 50, 9, 3]);
  assert.deepEqual(first, ["a\nAlpha", "a\nsame", "b\nsame", "b\n部署"]);
  assert.deepEqual(at([90, 2, 1, 40]), first);
});

test("more than 64 active sessions do not thrash the rate name cache across rate updates", async () => {
  const { host, core, push } = await started(base(), 0, undefined, (s) => { s.gate.rates = true; });
  const totalSessions = 80;
  const chats = Array.from({ length: totalSessions }, (_, i) => ({
    id: `c-${i}`,
    thread: i + 1,
    session: `k-${i}`,
    title: `会话 ${String(i).padStart(3, "0")}`,
    agents: [{ key: `k-${i}`, process: "running" }],
    lastActiveAt: i + 1,
  }));
  core.inner.data.setChatsAt("ws/st", chats, chats.map(() => 0));

  let lookups = 0;
  const origChatNamed = core.inner.data.chatNamedOfAgent.bind(core.inner.data);
  core.inner.data.chatNamedOfAgent = (station: string, key: string) => {
    lookups += 1;
    return origChatNamed(station, key);
  };

  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "agentRates", scope: "ws" });
  await host.time.pass(100);
  apply(host, values);

  for (let i = 0; i < totalSessions; i += 1) {
    push("live", { key: `k-${i}`, type: "rate", tokensPerSecond: i + 1 });
  }
  await host.time.pass(100);
  apply(host, values);
  assert.equal(v(values, 1).activeCount, totalSessions);
  assert.equal(v(values, 1).rows.length, RATE_ROWS);
  assert.equal(v(values, 1).rows[0]?.title, "会话 000");

  lookups = 0;
  push("live", { key: "k-0", type: "rate", tokensPerSecond: 999 });
  await host.time.pass(100);
  apply(host, values);
  assert.equal(lookups, 0);
  assert.equal(v(values, 1).activeCount, totalSessions);
  assert.equal(v(values, 1).rows[0]?.title, "会话 000");
  core.close();
});
