// The station's own words reach the platform thread a session is in (host_sessions station_says.pion, as
// sessions/actor.ts `postNotice` posts them), marked as the station's (U+2063, sessions/chat.ts `markNotice`) and kept
// unmarked. A chat a Slack user began is theirs by the email Slack says of them (host_sessions starter_email.pion, as
// sessions/hub.ts `#askStarterEmail`): a vault card asked in it says its words and where to answer them in the thread,
// its card in the session's still.fail chat (vault_cards.pion, secrets.ts `#postCard`); a Slack slow to say holds its
// first turn a while, never for good.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FakeSlack, bot } from "../../../../station/test/slack-fake.ts";
import { FakeFeishu } from "../../../../station/test/feishu-fake.ts";
import { binOf, cloudJson, given, launch, plane, rows, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Json = any;
const MARK = "⁣";
// The fake agent's failure, whole: a random station id in a session link may hold "502" too.
const FAILED = "502 upstream gateway refused";

/// A PATH whose `claude` fails each turn as a gateway refusing it (`fail`), or asks to keep a secret typed in
/// (`save`: secret_save through the station's tools, for whoever started the chat) and ends its turn.
function agentPath(mode: "fail" | "save" = "fail"): string {
  const dir = binOf("nt");
  const turn = mode === "fail"
    ? `say '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"API Error: 502 upstream gateway refused"}'`
    : `/usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"secret_save","arguments":{"name":"Deploy token","kind":"token","reason":"deploy the site","about":"the token the deploy job reads","typed":true}}}' > "$FAKE_OUT/save.json"
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"asked"}'`;
  writeFileSync(join(dir, "claude"), `#!/bin/sh
sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  ${turn}
done
`, { mode: 0o755 });
  return dir;
}

async function station(connects: Json[], env: Record<string, string>, mode: "fail" | "save" = "fail") {
  const st = stationDir({
    language: "en",
    profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", env: { ANTHROPIC_API_KEY: "sk-test-value" } }],
    connects,
  });
  const peers = [{ id: st.id, name: "a" }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Home", name: "a", peers }));
  cloudJson(st.data, { origin: p.origin, id: st.id, name: "a", peers });
  const s = await launch(st.data, st.app, { PATH: agentPath(mode), FAKE_OUT: st.data, ...env });
  return { st, s };
}

test("a failed turn's notice is said in its Slack thread, marked as the station's, and kept unmarked", { skip, timeout: 85_000 }, async () => {
  const fake = await FakeSlack.start();
  bot(fake, { teamId: "T1" });
  const push = fake.sockets.push.bind(fake.sockets);
  fake.sockets.push = (...ws) => { for (const w of ws) w.send(JSON.stringify({ type: "hello", num_connections: 1 })); return push(...ws); };
  const { st, s } = await station(
    [{ id: "ds", kind: "slack", mode: "multi-session", bind: { runtime: "claude", profile: "cc" }, slack: { appToken: "xapp-1-aaaaaaaaaaaa", botToken: "xoxb-bbbbbbbbbbbb", appId: "A0DS", team: { id: "T1", name: "Acme" }, botName: "ember" } }],
    { STILLFAIL_SLACK_API: fake.base },
  );
  try {
    await given("the Slack socket", () => fake.sockets.some((w) => w.readyState === w.OPEN) || null, s.err);
    fake.event("ev1", { type: "app_mention", channel: "C1", user: "U42", ts: "11.000001", thread_ts: "11.000001", text: "<@UBOT> deploy it" });
    const notice = await given("the failure said in the thread", () => fake.calls("chat.postMessage").find((c) => (c.params.text ?? "").endsWith(MARK) && (c.params.text ?? "").includes(FAILED)) ?? null, s.err);
    assert.equal(notice.params.channel, "C1");
    assert.equal(notice.params.thread_ts, "11.000001");
    const kept = rows<Json>(st.data, "SELECT e.text, e.notice FROM entries e JOIN threads t ON t.id = e.thread WHERE t.surface = 'slack:T1' AND e.author_kind = 'station' AND e.text LIKE '%502 upstream gateway refused%'");
    assert.equal(kept.length, 1, JSON.stringify(kept));
    assert.equal(kept[0].text + MARK, notice.params.text, "kept as said, unmarked");
    assert.match(kept[0].notice, /"station\.notice\.modelWhy"/);
    // A Slack thread is no session's own chat (hub.ts `openSlackThread`, store.ts `openThread`): no home, no title.
    assert.deepEqual(rows<Json>(st.data, "SELECT home, title FROM threads WHERE surface = 'slack:T1'").map((r) => [r.home, r.title]), [[null, null]]);
  } finally {
    await s.stop();
    await fake.close();
  }
});

test("a failed turn's notice is said in its Feishu thread, marked as the station's", { skip, timeout: 85_000 }, async () => {
  const feishu = await FakeFeishu.start();
  const { st, s } = await station(
    [{ id: "f1", kind: "feishu", enabled: true, mode: "multi-session", bind: { runtime: "claude", profile: "cc" }, feishu: { appId: "cli_test", appSecret: "sec-1", domain: "feishu" } }],
    { STILLFAIL_FEISHU_API: feishu.base },
  );
  try {
    await given("the Feishu socket", () => feishu.sockets.length > 0 || null, s.err);
    feishu.message({ id: "om_1", text: "deploy it", at: true });
    const said = () => feishu.seen.filter((x) => x.method === "POST" && /\/open-apis\/im\/v1\/messages/.test(x.path)).map((x) => JSON.stringify(x.body));
    const notice = await given("the failure said in the thread", () => said().find((b) => b.includes(FAILED) && b.includes("\\u2063")) ?? said().find((b) => b.includes(FAILED) && b.includes(MARK)) ?? null, () => `${JSON.stringify(said())} ${s.err()}`);
    assert.ok(notice.length > 0);
    const kept = rows<Json>(st.data, "SELECT e.text FROM entries e JOIN threads t ON t.id = e.thread WHERE t.surface LIKE 'feishu:%' AND e.author_kind = 'station' AND e.text LIKE '%502 upstream gateway refused%'");
    assert.equal(kept.length, 1, JSON.stringify(kept));
    assert.ok(!kept[0].text.endsWith(MARK), "kept unmarked");
    // A Feishu thread is no session's own chat (conversations.ts `openThread`): no home, no title.
    assert.deepEqual(rows<Json>(st.data, "SELECT home, title FROM threads WHERE surface LIKE 'feishu:%'").map((r) => [r.home, r.title]), [[null, null]]);
  } finally {
    await s.stop();
    await feishu.close();
  }
});

function slackStation(fake: FakeSlack) {
  const push = fake.sockets.push.bind(fake.sockets);
  fake.sockets.push = (...ws) => { for (const w of ws) w.send(JSON.stringify({ type: "hello", num_connections: 1 })); return push(...ws); };
  return [{ id: "ds", kind: "slack", mode: "multi-session", bind: { runtime: "claude", profile: "cc" }, slack: { appToken: "xapp-1-aaaaaaaaaaaa", botToken: "xoxb-bbbbbbbbbbbb", appId: "A0DS", team: { id: "T1", name: "Acme" }, botName: "ember" } }];
}

test("a vault card asked in a chat a Slack user began is theirs: its words and where to answer them in the thread, its card in the app's chat", { skip, timeout: 85_000 }, async () => {
  const fake = await FakeSlack.start();
  bot(fake, { teamId: "T1" });
  const { st, s } = await station(slackStation(fake), { STILLFAIL_SLACK_API: fake.base }, "save");
  try {
    await given("the Slack socket", () => fake.sockets.some((w) => w.readyState === w.OPEN) || null, s.err);
    fake.event("ev1", { type: "app_mention", channel: "C1", user: "U42", ts: "12.000001", thread_ts: "12.000001", text: "<@UBOT> keep my deploy token" });
    const saved = () => { try { return readFileSync(join(st.data, "save.json"), "utf8"); } catch { return "none"; } };
    const words = await given("the request's words said in the thread", () => fake.calls("chat.postMessage").find((c) => (c.params.text ?? "").includes("Deploy token")) ?? null, () => `${JSON.stringify(fake.calls("chat.postMessage").map((c) => c.params.text))} save=${saved()} ${s.err()}`);
    assert.ok(fake.calls("users.info").some((c) => c.params.user === "U42"), "who began it asked of Slack");
    assert.ok(!words.params.text!.endsWith(MARK), "the session's words, unmarked");
    assert.match(words.params.text!, /Fill it in and save it/, "where to answer it (station.vault.card.hintFill)");
    const card = await given("its card in the session's still.fail chat", () => rows<Json>(st.data, "SELECT t.surface, e.card FROM entries e JOIN threads t ON t.id = e.thread WHERE e.card LIKE '%\"vault\"%'")[0] ?? null, s.err);
    assert.equal(card.surface, "chat", JSON.stringify(rows<Json>(st.data, "SELECT t.id, t.surface, e.n, e.author_kind, e.text, e.card FROM entries e JOIN threads t ON t.id = e.thread ORDER BY t.id, e.n")));
    assert.equal(JSON.parse(card.card).assignee, "ada@example.test", "asked of whoever began the chat, by the email Slack said of them");
    assert.equal(rows<Json>(st.data, "SELECT 1 FROM entries e JOIN threads t ON t.id = e.thread WHERE t.surface = 'slack:T1' AND e.card IS NOT NULL").length, 0, "no card kept in the Slack thread");
  } finally {
    await s.stop();
    await fake.close();
  }
});

test("a Slack slow to say who began a chat holds its first turn a while, never for good", { skip, timeout: 85_000 }, async () => {
  const fake = await FakeSlack.start();
  bot(fake, { teamId: "T1" });
  // (users.info answers only once the turn was seen to start without it)
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  fake.answer("users.info", async (seen) => {
    if (seen.params.user !== "U42") return { ok: true, user: { id: seen.params.user, real_name: "ember", profile: { display_name: "ember" } } };
    await held;
    return { ok: true, user: { id: seen.params.user, name: "ada", real_name: "Ada L", profile: { display_name: "Ada", email: "Ada@Example.test" } } };
  });
  const { s } = await station(slackStation(fake), { STILLFAIL_SLACK_API: fake.base });
  try {
    await given("the Slack socket", () => fake.sockets.some((w) => w.readyState === w.OPEN) || null, s.err);
    fake.event("ev1", { type: "app_mention", channel: "C1", user: "U42", ts: "13.000001", thread_ts: "13.000001", text: "<@UBOT> deploy it" });
    await given("Slack asked who began it", () => fake.calls("users.info").some((c) => c.params.user === "U42") || null, s.err);
    // The turn ran (its failure said in the thread) while Slack had not answered: the wait ran out, the chat went on.
    await given("the turn ran without the answer", () => fake.calls("chat.postMessage").find((c) => (c.params.text ?? "").includes(FAILED)) ?? null, () => `${JSON.stringify(fake.calls("chat.postMessage").map((c) => c.params.text))} ${s.err()}`);
  } finally {
    release();
    await s.stop();
    await fake.close();
  }
});
