// Node the judge: the same events given a Node station and a Pion station side by side (cross-engine-harness.ts's
// Twins: the real launcher, one control plane, one fake Claude Code, one member on the mesh; a fake Slack each), and
// what each did compared after each (rows-parity-compare.ts): its `stillfail.db` table by table and column by column,
// the calls it made of its Slack in order, and what each chat's agent was given, prompt by prompt. A difference not in
// rows-parity-baseline.json fails the test, and so does one listed there that no longer differs; tables a background
// step fills on its own schedule are listed there apart (`derived`), what differs in them said as following from a
// difference held or from none, the latter each listed by its key (a list that only falls).
//
// The events (the first slice): a chat made in the app and its turn; a Slack mention opening a thread and its turn; a
// chat moved by the member to another account (`cc` to `cc2`) and its turn there; a card in the app chat, chosen by
// the person, and their next message; a thread's commands, -stop (with a turn under way and with none), -compact and
// -clear. (A turn out of its allowance is no
// event here: both engines go on on another account, Pion in the same turn, Node in a turn after it once the account
// was marked spent, sessions_actors actor_run_turn.pion `spend`, whose time is not the test's to say.)
// ROWS_PARITY_OUT=<dir>: every difference written to <dir>/<form>/ too (`diffs.json`, `diffs.md`), each event's where
// it came first, and the calls and prompts as they were (`slack-judge.json`, `prompts-subject.json`, ...).
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mcp, script, settled, skip, until } from "./cross-engine-harness.ts";
import { COMPACTED, Pair, cardOf, endedAfter, givenAfter, lastEntry, lastOf, noticedAfter, promptsOf, threadOf, turnsOf } from "./rows-parity-stations.ts";

test("rows parity: an app chat, a Slack thread, a chat moved to another account and a card chosen, Node the judge", { skip, timeout: 600_000 }, async () => {
  const pair = new Pair("side-by-side");
  try {
    await pair.start("pion", true);
    // (the chat of ③, made before any other: see there)
    const loose = await pair.chat("moved");

    // ① a chat made in the app, and its turn
    const made = await pair.chat("app", "cc");
    writeFileSync(join(pair.twins.scripts, "hi.sh"), script([["post", mcp(1, "chat_post", { to: "$TO", text: "hello", kind: "all_done", done: "said hello" })]]));
    await pair.say("app-chat", made, "do: hi");

    // ② a Slack mention opening a thread, and its turn
    await pair.each("slack-thread", async (s) => {
      const slack = pair.slacks.get(s)!;
      const id = `env-${s.kind}-1`;
      slack.send({ type: "events_api", envelope_id: id, payload: { team_id: "T1", event: { type: "app_mention", channel: "C1", user: "U1", text: "<@UBOT> do: hi", ts: "1800000000.000100" } } });
      await slack.until(`${s.kind}: the mention acknowledged`, () => slack.acks.some((a) => a?.envelope_id === id));
      const key = await until(`${s.kind}: the Slack thread's session made`, () => lastOf(s, "sl"), s.tail, 60_000, s.exited);
      pair.role(s, "slack", key);
      await until(`${s.kind}: the Slack thread's turn ended with its state`, () => endedAfter(s, key, new Set()), s.tail, 60_000, s.exited);
    });

    // ③ a chat moved to another account (made first of all, while no account has a session: on the first of its
    // accounts by either engine's pick, `cc`)
    await pair.each("account-move", async (s, i) => {
      // (the member moves the chat to the other account, then says something there: as either engine is asked it)
      const moved = await s.ask("POST", `/sessions/${encodeURIComponent(loose[i]!.key)}/settings`, { profile: "cc2" });
      assert.equal(moved.status, 200, `${s.kind}: ${moved.text}`);
      const before = turnsOf(s, loose[i]!.key);
      const sent = await s.ask("POST", `/threads/${loose[i]!.thread}/messages`, { text: "do: hi" });
      assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}`);
      await until(`${s.kind}: the moved chat's turn ended with its state`, () => endedAfter(s, loose[i]!.key, before), s.tail, 60_000, s.exited);
    });


    // ④ a card in the app chat, chosen by the person (an option closing it: no turn), then the person's next message,
    // which tells the agent the choice
    writeFileSync(join(pair.twins.scripts, "ask.sh"), script([["post", mcp(1, "chat_post", { to: "$TO", text: "go on?", kind: "need_human", need: "say yes or no", card: { type: "options", options: [{ label: "yes", action: "close" }, { label: "no" }] } })]]));
    await pair.say("card", made, "do: ask card");
    await pair.each("card-chosen", async (s, i) => {
      const chose = await s.ask("PUT", `/threads/${made[i]!.thread}/closed-card`, { n: cardOf(s, made[i]!), option: "yes" });
      assert.equal(chose.status, 200, `${s.kind}: ${chose.text}`);
    });
    await pair.say("after-card", made, "do: hi after card");

    // ⑤ a thread's commands in the app chat (args.ts threadCommand, hub.ts deliver): -stop with a turn under way, -stop
    // with none, -compact, -clear, each done by the station and none handed to the agent as words. What each waits for
    // is what it is done by: the station's notice of it (stopped, compacted, cleared), or, where the station took it as
    // words, its prompt given and the turn it began ended.
    writeFileSync(join(pair.twins.scripts, "hq.sh"), `/bin/echo started > "$FAKE_OUT/started-hq"\nwhile [ ! -f "$FAKE_OUT/release-hq" ]; do /bin/sleep 0.1; done\n`);
    await pair.each("stop-turn", async (s, i) => {
      const sent = await s.ask("POST", `/threads/${made[i]!.thread}/messages`, { text: "do: hq held" });
      assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}`);
      await until(`${s.kind}: the agent holding its turn`, () => existsSync(join(s.out, "started-hq")), s.tail, 60_000, s.exited);
      // (the fake agent holds whatever it is told until let go: let go once the command is in)
      await pair.command(s, made[i]!, "-stop", ["station.notice.stopped"], () => writeFileSync(join(s.out, "release-hq"), ""));
    });
    // a mention's -STOP in the Slack thread, with a turn under way there: the turn stopped, the message taken as given,
    // its words never the agent's
    writeFileSync(join(pair.twins.scripts, "hs.sh"), `/bin/echo started > "$FAKE_OUT/started-hs"\nwhile [ ! -f "$FAKE_OUT/release-hs" ]; do /bin/sleep 0.1; done\n`);
    await pair.each("slack-stop", async (s) => {
      const slack = pair.slacks.get(s)!;
      const key = pair.roles.get(s)!.get("slack")!;
      const thread = threadOf(s, key);
      const held = `env-${s.kind}-held`;
      slack.send({ type: "events_api", envelope_id: held, payload: { team_id: "T1", event: { type: "app_mention", channel: "C1", user: "U1", text: "<@UBOT> do: hs held", ts: "1800000000.000300", thread_ts: "1800000000.000100" } } });
      await until(`${s.kind}: the Slack agent holding its turn`, () => existsSync(join(s.out, "started-hs")), s.tail, 60_000, s.exited);
      const after = lastEntry(s, { key, thread });
      const stop = `env-${s.kind}-stop`;
      slack.send({ type: "events_api", envelope_id: stop, payload: { team_id: "T1", event: { type: "app_mention", channel: "C1", user: "U1", text: "<@UBOT> -STOP", ts: "1800000000.000400", thread_ts: "1800000000.000100" } } });
      await slack.until(`${s.kind}: the -STOP acknowledged`, () => slack.acks.some((a) => a?.envelope_id === stop));
      await until(`${s.kind}: -STOP taken`, () => givenAfter(s, { key, thread }, after, "<@UBOT> -STOP"), s.tail, 60_000, s.exited);
      writeFileSync(join(s.out, "release-hs"), "");
      const said = () => promptsOf(s, key).some((p) => p.includes("-STOP"));
      await until(`${s.kind}: -STOP done`, () => noticedAfter(s, { key, thread }, after, ["station.notice.stopped"]) || (said() && settled(s, key)), s.tail, 60_000, s.exited);
    });

    // (a -stop with nothing under way says nothing and gives the agent no prompt: it is waited for by its delivery's row,
    // marked given as it is done (Node in the request, Pion as its sessions actor takes it), before the next event's
    // time begins)
    await pair.each("stop-idle", async (s, i) => {
      const after = lastEntry(s, made[i]!);
      const sent = await s.ask("POST", `/threads/${made[i]!.thread}/messages`, { text: "-stop" });
      assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}`);
      await until(`${s.kind}: -stop with nothing under way taken`, () => givenAfter(s, made[i]!, after, "-stop"), s.tail, 60_000, s.exited);
    });
    await pair.each("compact", async (s, i) => await pair.command(s, made[i]!, "-compact", COMPACTED));
    await pair.each("clear", async (s, i) => await pair.command(s, made[i]!, "-clear", ["station.notice.cleared", "station.context.busy"]));
    // (and what the app is given of both, by one reader: the subject handed to Node once its database was copied)
    await pair.end(true);
  } finally {
    await pair.close();
  }
  pair.compactionsInOrder();
  pair.hold();
});
