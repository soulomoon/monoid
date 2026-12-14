// The Rust core's history.rs tests, ported.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as format from "../src/format.ts";
import { args, doing } from "../src/activity.ts";
import { activity, hint, parsePrompt, parseTasks, presentHistory, presentHistoryUncached, type Context } from "../src/history.ts";
import { holdLanguage } from "../src/i18n.ts";
import { markdown } from "../src/markdown.ts";
import { heardFiles, readItem, sending } from "../src/elsewhere.ts";
import { sentHead } from "../src/sent-from.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

test("reads_a_call_cut_short", () => {
  const cut = '{\n  "file_path": "/a/b.ts",\n  "content": "line one\\nline t\n… (1200 more characters)';
  assert.equal(hint(cut), "/a/b.ts");
  assert.equal(args(cut)!.content, "line one\nline t…");
  assert.deepEqual(args('{"a": [1, 2,\n… (9 more characters)')!.a, [1, 2]);
});

const cx = (threads: J[], members: J[], slack: string[]): Context => ({
  threads,
  members,
  slackUsers: slack,
  botUserId: "UBOT",
  botName: "ds-ember",
  slackNames: [["U1", "Ada"]],
  runtime: "codex",
  started: true,
  offsetMin: 480,
  workspaces: new Map([["T1", { name: "Acme", url: "https://acme.slack.com/" }]]),
});

test("history and activity use the last unfinished thinking step in an old station snapshot", () => {
  const steps = Array.from({ length: 8 }, (_, i) => ({ id: "rs_" + i, step: "thinking", startedAt: i + 10 }));
  const live = { timeline: [], steps: [...steps, { id: "child", step: "text", subagent: true }, { id: "cmd", step: "tool" }], phase: { phase: "requesting", since: 1 } };
  assert.deepEqual(presentHistory(live, cx([], [], [])).live, [{ id: "rs_7", text: "正在思考…" }]);
  assert.equal(activity(live).now.key, "think");
  assert.equal(activity(live).now.since, 17);
});

test("a_web_call_in_history_says_how_many_pages_it_opens", () => {
  const text = JSON.stringify({ open: [{ ref_id: "turn8search2" }, { ref_id: "turn6search1" }] });
  const timeline = [
    { kind: "tool_call", tool: "web__run", callId: "w1", text },
    { kind: "tool_result", callId: "w1", ok: true, text: "results" },
  ];
  const h = presentHistory({ timeline }, cx([], [], []));
  const row = h.items[0].body.content.rows[0].content;
  assert.deepEqual([row.name, row.said], ["WebSearch", "打开 2 个网页"]);
  assert.equal(row.call, text, "the original references remain available in the expanded call");
});

test("a_chat_a_call_names_by_its_link_is_said_by_its_title", () => {
  const link = "https://app.still.fail/o/ws/st/chat%3Ac-90f61c4e4bcf74b3";
  const text = JSON.stringify({ chat: `@${link}`, limit: 15 });
  const timeline = [
    { kind: "tool_call", tool: "mcp__stillfail__session_history", callId: "h1", text },
    { kind: "tool_result", callId: "h1", ok: true, text: "entries" },
  ];
  const said = (c: Context) => presentHistory({ timeline }, c).items[0].body.content.rows[0].content.said;
  assert.equal(said({ ...cx([], [], []), chatTitle: (l) => (l === link ? "安卓启动超时" : undefined) }), "读取执行历史 安卓启动超时");
  assert.equal(said(cx([], [], [])), "读取执行历史", "a chat not listed yet: its link is not said in its place");
  assert.equal(said({ ...cx([], [], []), chatTitle: (l) => (l === link ? "安卓启动超时" : undefined) }), "读取执行历史 安卓启动超时", "said by its title once listed");
});

test("a_slack_place_is_named_with_its_workspace_and_links_to_its_thread", () => {
  const threads = [{ surface: "slack:T1", channel: "C1", threadTs: "1.000200", channelName: "ops", sessions: [{ session: "s1" }] }];
  const c = cx(threads, [], []);
  const place = format.place(c.threads, "C1/1.000200", c.offsetMin, c.workspaces) as J;
  assert.deepEqual([place.name, place.url], ["Acme#ops", "https://acme.slack.com/archives/C1/p1000200"]);
  // Into Slack's app: at the thread's root, or at a reply in it.
  assert.equal(place.app, "slack://channel?team=T1&id=C1&message=1.000200");
  const reply = format.place(c.threads, "C1/1.000200", c.offsetMin, c.workspaces, "1.000300") as J;
  assert.equal(reply.app, "slack://channel?team=T1&id=C1&message=1.000300&thread_ts=1.000200");
  const unknown = format.place(c.threads, "C9/2.0", c.offsetMin, c.workspaces) as J;
  assert.deepEqual([unknown.name, unknown.url, unknown.app], ["#C9", null, undefined]);
  // A thread whose team the station did not know yet ("slack:<connect id>") has no way into the app.
  const early = format.place([{ ...threads[0], surface: "slack:cl" }], "C1/1.000200", c.offsetMin, c.workspaces) as J;
  assert.equal(early.app, undefined);
  // A team this station has no connect of (a thread of a connect another station of the workspace lent it) is reached
  // by its id, in Slack's web client and its app.
  const lent = format.place([{ ...threads[0], surface: "slack:T09LH8NN1QR" }], "C1/1.000200", c.offsetMin, c.workspaces) as J;
  assert.deepEqual([lent.name, lent.url, lent.app], ["#ops", "https://app.slack.com/client/T09LH8NN1QR/C1/thread/C1-1.000200", "slack://channel?team=T09LH8NN1QR&id=C1&message=1.000200"]);
});

test("a_feishu_place_is_named_by_its_chat_and_opens_in_feishu_or_lark", () => {
  const threads = [
    { surface: "feishu:codex-bot", channel: "oc_a1b2", threadTs: "om_x1", channelName: "产品群", createdAt: 1_790_000_000_000, sessions: [{ session: "s1" }] },
    { surface: "feishu:lark-bot", channel: "oc_c3", threadTs: "omt_t9", sessions: [] },
  ];
  const workspaces = new Map([
    ["T1", { name: "Acme", url: "https://acme.slack.com/" }],
    ["feishu:lark-bot", { name: "Co", url: format.feishuApplink("lark") }],
  ]);
  assert.deepEqual(format.splitThread("oc_a1b2/om_x1"), ["oc_a1b2", "om_x1"]);
  assert.deepEqual(format.splitThread("oc_a1b2/omt_t9"), ["oc_a1b2", "omt_t9"]);
  assert.equal(format.splitThread("oc_a1b2/om x"), null);
  const p = format.place(threads, "oc_a1b2/om_x1", 480, workspaces) as J;
  assert.deepEqual([p.name, p.surface, p.session, p.url], ["产品群", "feishu", "s1", "https://applink.feishu.cn/client/chat/open?openChatId=oc_a1b2"]);
  const lark = format.place(threads, "oc_c3/omt_t9", 480, workspaces) as J;
  assert.deepEqual([lark.name, lark.surface, lark.url], ["飞书对话", "feishu", "https://applink.larksuite.com/client/chat/open?openChatId=oc_c3"]);
  // Begun when its thread was made (its ts is a message's id, not a time).
  assert.equal(format.threadName(threads, "oc_a1b2", "om_x1", 480)[1], format.threadName([{ channel: "C1", threadTs: "1790000000" }], "C1", "1790000000", 480)[1]);
});

test("a_comma_task_or_group_place_is_named_and_marked_as_its_own_never_as_a_slack_channel", () => {
  const threads = [
    { surface: "comma:cm1", channel: "TASK", threadTs: "699841874.641752", sessions: [{ session: "s1" }] },
    { surface: "group:g1", channel: "G1", threadTs: "1700000001.000100", channelName: "发布小组", sessions: [] },
    { surface: "group:g1", channel: "G2", threadTs: "1700000002.000100", sessions: [] },
  ];
  const task = format.place(threads, "TASK/699841874.641752", 480, new Map()) as J;
  assert.deepEqual([task.name, task.surface, task.session, task.url, task.app], ["Comma", "comma", "s1", undefined, undefined]);
  const group = format.place(threads, "G1/1700000001.000100", 480, new Map()) as J;
  assert.deepEqual([group.name, group.surface, group.url], ["发布小组", "group", undefined]);
  assert.equal((format.place(threads, "G2/1700000002.000100", 480, new Map()) as J).name, "Group");
  // The same name and mark where a chat's message can be copied to (its composer's 抄送) and before a post's ts is known.
  assert.deepEqual([format.placeName("comma:cm1", "TASK", ""), format.placeKind("comma:cm1", "TASK")], ["Comma", "comma"]);
  assert.deepEqual([format.placeName("group:g1", "G1", "发布小组"), format.placeKind("group:g1", "G1")], ["发布小组", "group"]);
  assert.deepEqual([format.placeKind("feishu:bot", "oc_a1"), format.placeKind("slack:T1", "C1"), format.placeKind("", "oc_a1")], ["feishu", "slack", "feishu"]);

  // Validated Comma Task links flow into Place `url` and `app`; untrusted schemes are rejected.
  const linked = [
    {
      surface: "comma:cm1",
      channel: "TASK",
      threadTs: "699841874.641753",
      sessions: [{ session: "s2" }],
      links: {
        web: "https://app.comma.surf/#/tasks/wsp_1/grp1_2/cnv_3",
        app: "comma://task?workspace=wsp_1&group=grp1_2&task=cnv_3",
      },
    },
    {
      surface: "comma:cm1",
      channel: "TASK",
      threadTs: "699841874.641754",
      sessions: [{ session: "s3" }],
      links: {
        web: "javascript:alert(1)",
        app: "file:///etc/passwd",
      },
    },
  ];
  const good = format.place(linked, "TASK/699841874.641753", 480, new Map()) as J;
  assert.deepEqual(
    [good.name, good.surface, good.url, good.app],
    ["Comma", "comma", "https://app.comma.surf/#/tasks/wsp_1/grp1_2/cnv_3", "comma://task?workspace=wsp_1&group=grp1_2&task=cnv_3"],
  );
  const bad = format.place(linked, "TASK/699841874.641754", 480, new Map()) as J;
  assert.deepEqual([bad.name, bad.surface, bad.url, bad.app], ["Comma", "comma", undefined, undefined]);
});

test("a_stillfail_place_is_its_title_or_the_agents_or_new_chat_never_its_first_message", () => {
  // Named as the station's titleOf names it: its first message, links and all, is never its name.
  const first = "看 [一起排查 lab-node 图片加载](https://app.still.fail/w/01TEST/s/example/chats/chat%3Ac-abcd) 要排队";
  const threads = [
    { surface: "ember", channel: "CHAT", threadTs: "1700000001.618000", title: null, firstText: first, sessions: [{ session: "s1" }] },
    { surface: "ember", channel: "CHAT", threadTs: "1700000002.000000", title: "排查 lab-node 图片加载", firstText: first, sessions: [] },
    // the agent's (chat_post title), a person's being none
    { surface: "ember", channel: "CHAT", threadTs: "1700000003.750000", title: null, autoTitle: "lab-node 发消息和图片卡顿", firstText: first, sessions: [] },
  ];
  const untitled = format.place(threads, "CHAT/1700000001.618000", 480, new Map()) as J;
  assert.deepEqual([untitled.name, untitled.surface, untitled.session], ["新对话", "chat", "s1"]);
  assert.equal((format.place(threads, "CHAT/1700000002.000000", 480, new Map()) as J).name, "排查 lab-node 图片加载");
  assert.equal((format.place(threads, "CHAT/1700000003.750000", 480, new Map()) as J).name, "lab-node 发消息和图片卡顿");
});

test("a_feishu_person_is_heard_as_a_slack_one_is", () => {
  const [said] = parsePrompt('<message via="feishu" connect="codex-bot" thread="oc_a1/om_1" from="Ada (slack:codex-bot:ou_1)" user="slack:codex-bot:ou_1" ts="om_2">\nhi\n</message>');
  assert.deepEqual([said.length, said[0].slack, said[0].text], [1, true, "hi"]);
});

test("a_prompt_is_the_messages_it_carried_and_embers_words_around_them", () => {
  const [said] = parsePrompt('<message via="slack" connect="cl" you="ember (<@UBOT>)" thread="C1/1.0" from="Ada (U1)" ts="1.2">\nhi\n</message>');
  assert.deepEqual([said.length, said[0].user, said[0].ts, said[0].text], [1, "U1", "1.2", "hi"]);
  const [messages, note] = parsePrompt('Heads up.\n<message via="slack" from="Ada &amp; Co (U1)" ts="1.2" thread="C1/1.0">\nhi <@UBOT>\n</message>\n(Thread C1/1.0 had messages before you were brought in; read them.)');
  assert.equal(note, "Heads up.");
  assert.deepEqual(messages, [{ user: "U1", name: "Ada & Co", ts: "1.2", text: "hi <@UBOT>", thread: "C1/1.0", slack: true, station: false, agent: false }]);
  const [old] = parsePrompt('<slack user="U2" bot ts="3.4">\nyo\n</slack>');
  assert.equal(old[0].user, "U2");
  assert.equal(old[0].text, "yo");
  assert.equal(old[0].agent, true);
});

test("workspace_projects_is_stripped_only_as_the_station_writes_it", () => {
  const note = (text: string) => parsePrompt(text)[1];
  // Prose that names the tag, not at a line start or not closed, is kept whole.
  assert.equal(note("Why does <workspace-projects> leak in history?"), "Why does <workspace-projects> leak in history?");
  assert.equal(note("Look at <workspace-projects>\nIt leaks.\nFix it."), "Look at <workspace-projects>\nIt leaks.\nFix it.");
  assert.equal(note("<workspace-projects>\nIt leaks.\nFix it."), "<workspace-projects>\nIt leaks.\nFix it.");
  assert.equal(note('Keep going.\n<workspace-projects>Projects: "alpha"'), 'Keep going.\n<workspace-projects>Projects: "alpha"');
  // An empty block is taken alone, the words after it kept.
  assert.equal(note("<workspace-projects>\n</workspace-projects>\n\nKeep going."), "Keep going.");
  // A block between lines leaves the lines around it apart.
  assert.equal(note('Before.\n<workspace-projects>\nTags: "ops"\n</workspace-projects>\nAfter.'), "Before.\nAfter.");
  // A block the station cut short runs to the end only when the text is clipped.
  assert.equal(note('Heads up.\n<workspace-projects>\nProjects: "alpha", "long-name\n… (40 more characters)'), "Heads up.");
  // A person's own message that mentions the tag keeps its words.
  const body = "Why does <workspace-projects> show?\n<workspace-projects>\nTags: \"x\"\n</workspace-projects>";
  const [messages, rest] = parsePrompt(
    '<workspace-projects>\nTags: "ops"\n</workspace-projects>\n\n' + `<message via="web" connect="chat" thread="CHT/1.0" from="Ada (ada@x)" ts="1.0">\n${body}\n</message>`,
  );
  assert.equal(rest, "");
  assert.deepEqual(messages.map((m) => m.text), [body]);
});

test("another_chats_letter_goes_by_that_chats_name_without_its_heading", () => {
  // station instructions.ts: a letter from a chat of another station is told `from="another agent"`; its heading names
  // the chat (Slack's form in a Slack thread, Markdown's in a chat), as the chat's page reads it (views.ts `sentFrom`).
  const link = "https://app.still.fail/o/w/s/chat%3Ac-1";
  for (const [via, head] of [["slack", `来自 <${link}|废弃 station>：`], ["web", `来自 [废弃 station](${link})：`]]) {
    const text = `<message via="${via}" thread="C1/1.0" from="another agent" bot ts="1.1">\n${head}\n\n**job** 停了\n</message>`;
    const h = presentHistory({ timeline: [{ kind: "user", text }], steps: [] }, cx([], [], []));
    const [letter] = h.items[0].body.content.messages;
    assert.deepEqual([letter.from.name, letter.text], ["废弃 station", "**job** 停了"]);
    assert.deepEqual(letter.md, markdown("**job** 停了"));
  }
});

test("a_letter_from_a_chat_titled_with_a_mention_goes_by_its_title_without_it", () => {
  // station messages.ts `chatNamed`: in a Slack thread the title's `&`, `<` and `>` are escaped.
  const link = "https://app.still.fail/o/w/s/chat%3Ac-src";
  const head = `来自 <${link}|&lt;@U0CHCD9FPKQ&gt; 你来领导 UIUX &amp; 设计>：`;
  assert.deepEqual(sentHead(`${head}\n\n同步`), { title: "<@U0CHCD9FPKQ> 你来领导 UIUX & 设计", link, rest: "同步", opened: false });
  const text = `<message via="slack" thread="C_EXT/1.0" from="<@U0CHCD9FPKQ> 你来领导 UIUX &amp; 设计" bot ts="1.1">\n${head}\n\n同步（cc <@UBOT>）\n</message>`;
  const h = presentHistory({ timeline: [{ kind: "user", text }], steps: [] }, cx([], [], []));
  const [letter] = h.items[0].body.content.messages;
  assert.deepEqual([letter.from.name, letter.text], ["你来领导 UIUX & 设计", "同步（cc @ds-ember）"]);
  // Only mentions: named as they are.
  const bare = `<message via="slack" thread="C_EXT/1.0" from="x" bot ts="1.1">\n来自 <${link}|&lt;@UBOT&gt;>：\n\n好\n</message>`;
  assert.equal(presentHistory({ timeline: [{ kind: "user", text: bare }], steps: [] }, cx([], [], [])).items[0].body.content.messages[0].from.name, "ds-ember");
});

test("another_chats_letter_given_from_a_slack_thread_is_not_kept_as_said_in_slack", () => {
  const at = "2026-11-19T10:15:00Z";
  const link = "https://app.still.fail/o/w/s/chat%3Ac-src";
  const given = (from: string, bot: boolean, body: string) => `<message via="slack" thread="C_EXT/1795000000.000100" from="${from}"${bot ? " bot" : ""} ts="1795083300.000000">\n${body}\n</message>`;
  // session_send: never said in Slack.
  assert.equal(readItem(0, { kind: "user", at, text: given("<@U0CHCD9FPKQ> 你来领导 UIUX", true, `来自 <${link}|&lt;@U0CHCD9FPKQ&gt; 你来领导 UIUX>：\n\n同步一个问题`) }), null);
  assert.equal(readItem(0, { kind: "user", at, text: given("another agent", true, `From [UIUX](${link}):\n\nsync`) }), null);
  // chat_create's first message was posted there; and a bot's or a person's own words are as they were.
  const opened = readItem(0, { kind: "user", at, text: given("x", true, `由 <${link}|标题> 开的 chat：\n\n开场`) }) as J;
  assert.equal(opened.said.length, 1);
  const bot = readItem(0, { kind: "user", at, text: given("<@U0CHCD9FPKQ>", true, "收到，我先跟 <@U0CHCD9FPKQ> 确认一下复现用例。") }) as J;
  assert.deepEqual(bot.said.map((s: J) => [s.user, s.who, s.text]), [["<@U0CHCD9FPKQ>", null, "收到，我先跟 <@U0CHCD9FPKQ> 确认一下复现用例。"]]);
  const person = readItem(0, { kind: "user", at, text: given("Mia (U9)", false, `来自 <${link}|x>：\n\n转一下`) }) as J;
  assert.equal(person.said.length, 1, "a person's words are theirs whatever they begin with");
});

test("a_telegram_persons_message_is_said_with_their_name_when_given_and_the_agents_post_to_its_chat_is_said_out", () => {
  // station telegram/surface.ts `userName`: the person named as Telegram calls them; their ts is the message's id in its
  // chat, no time (station instructions.ts `timeAttr`).
  const at = "2026-12-08T08:39:41.306Z";
  const heard = readItem(0, { kind: "user", at, text: '<message via="telegram" connect="mybot" thread="tg_987654321/tg_987654321" from="Alice（猫）｜🕊️ (987654321)" ts="3">\nhello\n</message>' }) as J;
  assert.deepEqual(heard.said.map((s: J) => [s.out, s.user, s.who, s.to, s.text, s.at]), [[false, "987654321", "Alice（猫）｜🕊️", "tg_987654321/tg_987654321", "hello", Date.parse(at)]]);
  const post = readItem(1, { kind: "tool_call", at, tool: "mcp__stillfail__chat_post", callId: "c1", text: JSON.stringify({ to: "tg_987654321/tg_987654321", text: "hi", kind: "all_done" }) }) as J;
  assert.deepEqual(post.said.map((s: J) => [s.out, s.to, s.text]), [[true, "tg_987654321/tg_987654321", "hi"]]);
});

test("a_weixin_messages_numeric_id_is_never_scaled_as_epoch_seconds", () => {
  // WeChat iLink message_id is an opaque 64-bit integer (up to 19 digits; fallback create_time_ms is 13 digits).
  // Multiplying it by 1000 overflowed i64 / MAX_SAFE_INTEGER and caused sqlite-wasm to return BigInt, crashing sort.
  const at = "2026-12-13T05:01:37.520Z";
  const thread = "o9cq80_user@im.wechat/o9cq80_user@im.wechat.wxreg-abcdef1234";
  for (const ts of ["7210348901234567890", "1797142897520", "1797142897"]) {
    const heard = readItem(0, {
      kind: "user",
      at,
      text: `<message via="weixin" connect="721034890123456-im-bot" thread="${thread}" from="o9cq80_user@im.wechat" ts="${ts}">\nhello\n</message>`,
    }) as J;
    assert.deepEqual(heard.said.map((s: J) => [s.out, s.user, s.to, s.text, s.at]), [[false, "o9cq80_user@im.wechat", thread, "hello", Date.parse(at)]]);
  }
  // Even on an unrecognized surface, an 11+ digit numeric ts is never Unix epoch seconds.
  const huge = readItem(0, {
    kind: "user",
    at,
    text: '<message via="slack" connect="c" thread="C0OPS/1797142897.000100" from="U1" ts="7210348901234567890">\nhi\n</message>',
  }) as J;
  assert.equal(huge.said[0].at, Date.parse(at));
});

test("an_agents_letter_reads_as_markdown_a_persons_words_as_they_wrote_them", () => {
  // station instructions.ts: another agent's message is marked `bot`; a person's name may say "bot" and is not one.
  const [said] = parsePrompt('<message via="web" thread="CHAT/1.0" from="Claude Code" bot ts="1.1">\n**根子**：`moves_in`\n</message>\n<message via="web" thread="CHAT/1.0" from="a bot fan (b@x)" ts="1.2">\n**hi**\n</message>');
  assert.deepEqual(said.map((m) => m.agent), [true, false]);
  const h = presentHistory({ timeline: [{ kind: "user", text: '<message via="web" thread="CHAT/1.0" from="Claude Code" bot ts="1.1">\n**根子**：`moves_in`\n</message>\n<message via="web" thread="CHAT/1.0" from="Ada (ada@x)" ts="1.2">\n**hi**\n</message>' }], steps: [] }, cx([], [], []));
  const [letter, person] = h.items[0].body.content.messages;
  assert.deepEqual(letter.md, markdown("**根子**：`moves_in`"));
  assert.equal(person.md, undefined);
});

test("the_instructions_a_continued_session_is_given_carry_no_messages", () => {
  // station instructions.ts `continuedHere`, its instructions showing a message's shape, then the first message.
  const told = 'This session began in a terminal.\n\n<stillfail-instructions>\n- <message via="slack" connect="…" you="name (<@ID>)" thread="CHANNEL/THREAD_TS" from="…" ts="…">…</message> names the conversation.\n</stillfail-instructions>';
  const [messages, note] = parsePrompt(`${told}\n\n<message via="ember" thread="CHAT/1.0" from="Ada (ada@x)" ts="2.0">\n具体什么问题\n</message>`);
  assert.deepEqual(messages.map((m) => [m.thread, m.text]), [["CHAT/1.0", "具体什么问题"]]);
  assert.equal(note, told);
  assert.equal(readItem(0, { kind: "user", text: told, at: "2026-10-26T06:14:00Z" }), null);
});

test("a_message_the_station_cut_short_is_still_read_as_one", () => {
  const cut = '<message via="ember" from="ember" ts="9.1">\nRemote task t1 on teststation: {"job":{"state":"done"\n… (1505 more characters)';
  const [messages, note] = parsePrompt(cut);
  assert.equal(note, "");
  assert.deepEqual(
    messages.map((m) => [m.station, m.text]),
    [[true, 'Remote task t1 on teststation: {"job":{"state":"done"\n… (1505 more characters)']],
  );
  // Words not cut by the station and missing their closing tag are not a message.
  assert.equal(parsePrompt('<message via="ember" from="ember" ts="9.1">\nhi')[0].length, 0);
});

test("a_station_notice_is_a_jobs_words_or_an_event_in_a_line", () => {
  const said = "OVER BUDGET: run 1 took 301 s\n\njobs:\n  +   0 s    13 s  plan";
  const notices = [
    `Job "ci-time-watch" (job_2b767635) says: ${said}`,
    'Service "web" (job_1, port 5173) says: up',
    'Job "shot" (job_2) ended with exit code 1.\nIts last lines:\n```\nboom\n```',
    'Service "web" (job_1, port 5173) ended with a signal; the station starts it again in 2 s.',
    'Job "shot" (job_2) was stopped by Ada from still.fail\'s page.',
    'The station restarted; Job "shot" (job_2) could not be started again: no such file',
    'The chat you opened, "Fix CI" (https://still.fail/chats/c-1), needs a person: pick one. They are asked there; help if you can, or wait. Read it with chat_read; write to its agent with session_send to its link.',
    'Remote task t1 on teststation: {"job":{"state":"running"}}',
  ];
  const text = notices.map((n) => `<message via="ember" from="ember" ts="9.1">\n${n}\n</message>`).join("\n");
  assert.equal(parsePrompt(text)[0][0].station, true);
  const h = presentHistory({ loaded: true, timeline: [{ kind: "user", text }] }, cx([], [], []));
  const { tasks, messages } = h.items[0].body.content;
  assert.deepEqual(messages.map((m: J) => [m.key, m.notice, m.from.name, m.text]), [
    ["9.1.0", "job", "ci-time-watch", said],
    ["9.1.1", "job", "web", "up"],
  ]);
  assert.deepEqual(tasks.map((x: J) => [x.text, x.agent, x.failed, x.result]), [
    ["任务已退出（退出码 1）：shot", false, true, "boom"],
    ["服务被信号终止，正在重新启动：web", false, true, null],
    ["任务已被 Ada 停止：shot", false, false, null],
    ["任务无法重新启动：shot", false, true, "no such file"],
    ["对话需要你处理：Fix CI", true, false, "pick one"],
    ["远程任务有新消息：t1 · teststat", false, false, null],
  ]);
});

test("a_remote_tasks_notice_is_its_end_in_a_line_or_what_it_said", () => {
  const job = (state: string, exitCode: number | null) => ({ id: "remote_1", name: "lint", command: "npx oxlint", state, exitCode, log: "/x/log" });
  const notices = [
    `Remote task k1 on st1aaaaaaaa: ${JSON.stringify({ key: "k1", job: job("exited", 0), log: "ok\ndone\n", notices: [] })}`,
    `Remote task k2 on st2bbbbbbbb: ${JSON.stringify({ key: "k2", job: job("exited", 2), log: "boom\n", notices: [] })}`,
    `Remote task k3 on st1aaaaaaaa: ${JSON.stringify({ key: "k3", job: job("running", null), log: "", notices: [{ at: 2, text: "half way" }, { at: 1, text: "began" }] })}`,
    `Remote task k4 on st1aaaaaaaa: ${JSON.stringify({ key: "k4", job: job("stopped", null), log: "", notices: [] })}`,
    `Remote task k5 on st1aaaaaaaa: {"key":"k5","job":{"id":"remote_5","name":"long","command":"${"x".repeat(40)}\n… (900 more characters)`,
    "Remote task k6 on st1aaaaaaaa: that station does not know it 10 minutes after its start was asked for, and is no longer followed. Ask with get, or prepare and start it again.",
  ];
  const text = notices.map((n, i) => `<message via="station" from="station" ts="9.${i}">\n${n}\n</message>`).join("\n");
  const h = presentHistory({ loaded: true, timeline: [{ kind: "user", text }] }, { ...cx([], [], []), stations: new Map([["st1aaaaaaaa", "Host-1"]]) });
  const { tasks, messages } = h.items[0].body.content;
  assert.deepEqual(tasks.map((x: J) => [x.text, x.failed, x.result]), [
    ["远程任务已退出（退出码 0）：lint · Host-1", false, "ok\ndone"],
    ["远程任务已退出（退出码 2）：lint · st2bbbbb", true, "boom"],
    ["远程任务已停止：lint · Host-1", false, null],
    ["远程任务有新消息：long · Host-1", false, null],
    ["远程任务没有启动，已不再跟进：k6 · Host-1", true, null],
  ]);
  assert.deepEqual(messages.map((m: J) => [m.notice, m.from.name, m.text]), [["job", "lint", "half way"]]);
});

test("a_task_notification_is_read_into_how_the_work_ended", () => {
  const note = (status: string, summary: string, more = "") =>
    `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/b1.output</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>${more}\n</task-notification>`;
  const [tasks, rest] = parseTasks(
    `Heads up.\n${note("completed", 'Background command "Push and wait for "CI"" completed (exit code 0)')}\n` +
      note("failed", 'Background command "Run tests" failed with exit code 2') +
      note("killed", 'Background command "Watch" was stopped after reaching its background time limit', "\n<note>more</note>") +
      note("completed", 'Agent "Map it" finished', "\n<note>n</note>\n<result>## Found\n**it**</result>\n<usage>u</usage>"),
  );
  assert.equal(rest, "Heads up.");
  assert.deepEqual(tasks, [
    { agent: false, name: 'Push and wait for "CI"', status: "completed", code: 0, result: null },
    { agent: false, name: "Run tests", status: "failed", code: 2, result: null },
    { agent: false, name: "Watch", status: "killed", code: null, result: null },
    { agent: true, name: "Map it", status: "completed", code: null, result: "## Found\n**it**" },
  ]);
  const h = presentHistory({ loaded: true, timeline: [{ kind: "user", text: note("failed", 'Background command "Run tests" failed with exit code 2') }] }, cx([], [], []));
  const received = h.items[0].body.content;
  assert.equal(received.note, null);
  assert.deepEqual(received.tasks, [{ text: "后台命令失败（退出码 2）：Run tests", agent: false, failed: true, result: null, md: null, line: null }]);
});

test("a_line_standing_for_words_closed_is_their_first_words_without_marks", () => {
  const note = '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/b1.output</output-file>\n<status>completed</status>\n<summary>Agent "Map it" finished</summary>\n<result>## Found\n**it**</result>\n</task-notification>';
  const timeline = [
    { kind: "user", text: note },
    { kind: "thinking", text: "**Planning the fix**\n\nRead `list.mbt` first." },
    { kind: "tool_call", tool: "Read", text: '{"file_path":"/a.ts"}', callId: "a" },
    { kind: "tool_result", callId: "a", ok: true, text: "x" },
    { kind: "assistant", text: "**Done.** The [list](https://a.b/c) is fixed.\n\n- one" },
  ];
  const items = presentHistory({ loaded: true, timeline }, cx([], [], [])).items;
  assert.deepEqual(items.map((i: J) => i.body.kind), ["received", "group", "text"]);
  // A sub-agent's answer, a thought (read as Markdown, drawn so), the agent's own words: each its line closed.
  assert.equal(items[0].body.content.tasks[0].line, "Found");
  const thought = items[1].body.content.rows[0].content;
  assert.deepEqual([thought.first, thought.md], ["Planning the fix", markdown(thought.text)]);
  assert.equal(items[2].body.content.line, "Done. The list is fixed.");
});

test("boundaries_stand_alone_and_the_work_between_folds_into_a_group", () => {
  const threads = [{ surface: "slack:T1", channel: "C1", threadTs: "1.0", channelName: "ops", sessions: [{ session: "s1" }] }];
  const members = [{ email: "a@x.com", name: "阿一" }];
  const slack = ["U1"];
  const live = {
    loaded: true,
    timeline: [
      { kind: "user", text: '<message via="slack" from="Ada (U1)" ts="1.2" thread="C1/1.0">\nhi <@UBOT>\n</message>' },
      { kind: "thinking", text: "\nplan it\nmore" },
      { kind: "tool_call", tool: "Read", text: '{"file_path":"/a.ts"}', callId: "a", at: "2026-09-27T00:00:00.000Z" },
      { kind: "tool_result", callId: "a", ok: true, text: "x", at: "2026-09-27T00:00:02.000Z" },
      { kind: "tool_call", tool: "Read", text: '{"file_path":"/a.ts"}', callId: "b" },
      { kind: "tool_call", tool: "Bash", text: '{"command":"ls","description":"看看目录"}', callId: "c" },
      { kind: "tool_result", callId: "c", ok: false, text: "no" },
      { kind: "tool_call", tool: "mcp__ember__chat_post", text: '{"to":"C1/1.0","text":"<@U1> done","kind":"block"}', callId: "d" },
      { kind: "tool_call", tool: "mcp__ember__chat_state", text: '{"kind":"final"}' },
      { kind: "assistant", text: "ok" },
    ],
    steps: [{ id: "s", step: "thinking" }, { id: "t", step: "tool", tool: "Bash" }],
    phase: { phase: "starting", since: 5 },
    usage: { modelCalls: 3, inputTokens: 2000, cachedTokens: 1000, outputTokens: 50 },
  };
  const h = presentHistory(live, cx(threads, members, slack));
  const items = h.items;
  assert.deepEqual(items.map((i: J) => i.body.kind), ["received", "group", "post", "mark", "text"]);
  // What 只看收发 leaves out: its steps and thoughts, and its words to itself; what came in and went out, and how it ended, stay.
  assert.deepEqual(items.map((i: J) => i.work === true), [false, true, false, false, true]);
  const m = items[0].body.content.messages[0];
  assert.deepEqual([m.from.name, m.text, m.place.name, m.place.session], ["你", "hi @ds-ember", "Acme#ops", "s1"]);
  // A message from Slack opens there at itself, in its thread; what was posted, at the thread.
  assert.equal(m.place.app, "slack://channel?team=T1&id=C1&message=1.2&thread_ts=1.0");
  assert.equal(items[2].body.content.place.app, "slack://channel?team=T1&id=C1&message=1.0");
  const g = items[1].body.content;
  assert.equal(g.summary, "看看目录 · 共 3 项");
  // Named by its latest call as the chat's activity says that call while it runs.
  assert.equal(presentHistory({ ...live, timeline: live.timeline.slice(0, 5) }, cx(threads, members, slack)).items[1].body.content.summary, `${doing("Read", '{"file_path":"/a.ts"}')} · 共 2 项`);
  assert.equal(g.title, "读取 1 个文件、运行 1 条命令");
  assert.deepEqual([g.failures, g.pending], [1, 1]);
  assert.deepEqual(g.rows.map((r: J) => r.kind), ["thought", "step", "step", "step"]);
  assert.equal(g.rows[0].content.first, "plan it");
  assert.equal(g.rows[1].content.meta, "2 秒");
  assert.equal(g.rows[2].content.meta, "进行中");
  assert.deepEqual(items[1].entries, [1, 6]);
  assert.deepEqual([items[2].body.content.block, items[2].body.content.place.name, items[2].body.content.ends], [true, "Acme#ops", "human"]);
  // A Slack person it mentions, by the name the station's agents heard them by.
  assert.deepEqual([items[2].body.content.text, items[2].body.content.md], ["@Ada done", markdown("@Ada done")]);
  assert.deepEqual([items[3].body.content.text, items[3].body.content.ends], ["标记为已完成", "done"]);
  assert.deepEqual(items[0].turn, {});
  const waits = (a: string, next: string | null) => {
    const timeline: J[] = [{ kind: "tool_call", tool: "mcp__ember__chat_state", text: a, at: "2026-09-27T00:00:00.000Z" }];
    if (next !== null) timeline.push({ kind: "user", text: '<message via="ember">done</message>', at: next });
    return presentHistory({ loaded: true, timeline }, cx(threads, members, slack)).items[0].body.content;
  };
  const back = waits('{"kind":"waiting","seconds":150}', "2026-09-27T00:01:20.000Z");
  assert.equal(back.text, "等待了 1m 20s / 2m 30s");
  assert.deepEqual(back.wait, { since: 1790467200000, until: 1790467280000, seconds: 150, what: null });
  assert.equal(waits('{"kind":"waiting","seconds":60}', "2026-09-27T01:00:00.000Z").text, "等待了 1m / 1m");
  const now = waits('{"kind":"waiting","seconds":600}', null);
  assert.deepEqual([now.text, now.wait.until], ["等待中，最长 10m", null]);
  // What it waited for (chat_state's `for`) leads its words, and goes with the wait for the pages' running count.
  const ci = waits('{"kind":"waiting","seconds":600,"for":"CI 跑完"}', "2026-09-27T00:05:00.000Z");
  assert.deepEqual([ci.text, ci.wait.what], ["CI 跑完 · 等待了 5m / 10m", "CI 跑完"]);
  // An agent that went on working after its mark never waited: no row says it did (another mark stands in its place).
  // What it posts as its turn ends, and a sub-agent's work, do not end the wait.
  const mark: J = { kind: "tool_call", tool: "mcp__stillfail__chat_state", text: '{"kind":"waiting","seconds":600}', at: "2026-09-27T00:00:00.000Z" };
  const waitRows = (more: J[], turnOpen = false) =>
    presentHistory({ loaded: true, timeline: [mark, ...more] }, { ...cx(threads, members, slack), turnOpen }).items.filter((i: J) => i.body.content.wait != null);
  const later = (k: number) => `2026-09-27T00:00:0${k}.000Z`;
  assert.equal(waitRows([{ kind: "assistant", text: "checking", at: later(1) }, { kind: "tool_call", tool: "Bash", text: '{"command":"gh pr checks"}', at: later(3) }]).length, 0);
  assert.equal(waitRows([{ kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"C/1","text":"done","kind":"all_done"}', at: later(2) }]).length, 0);
  const second = waitRows([{ kind: "tool_call", tool: "mcp__stillfail__chat_state", text: '{"kind":"waiting","seconds":60}', at: later(4) }]);
  assert.deepEqual(second.map((i: J) => [i.body.content.wait.seconds, i.body.content.wait.until]), [[60, null]]);
  assert.equal(waitRows([{ kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"C/1","text":"waiting on CI"}', at: later(2) }, { kind: "assistant", text: "waiting", at: later(3) }])[0].body.content.wait.until, null);
  assert.equal(waitRows([{ kind: "tool_call", tool: "Bash", text: '{"command":"ls"}', at: later(5), subagent: true }])[0].body.content.wait.until, null);
  // Said in a turn still running, it shows only once that turn ends as a wait; one a prompt ended stays.
  assert.equal(waitRows([], true).length, 0);
  assert.equal(waitRows([], false).length, 1);
  assert.equal(waitRows([{ kind: "user", text: '<message via="ember">done</message>', at: later(2) }], true).length, 1);
  assert.deepEqual(h.live, [{ id: "s", text: "正在思考…" }]);
  assert.equal(h.phase.text, "正在启动 Codex");
  // The model answering is said in the person's language, as the chat's activity says it.
  assert.equal(presentHistory({ ...live, phase: { phase: "responding", since: 5 } }, cx(threads, members, slack)).phase.text, "思考中");
  assert.equal(h.usage[4].value, "50%");
  assert.equal(h.usageLine, "调用 3 次 · 输入 2K（缓存 50%） · 输出 50");
  assert.equal(h.edge, "已到会话开头");
  // A station since tells the context and the cost too.
  const more = (usage: J) => presentHistory({ ...live, usage: { ...live.usage, ...usage } }, cx(threads, members, slack));
  const now2 = more({ contextTokens: 86_000, cost: 3.214, unpricedCalls: 0 });
  assert.deepEqual(now2.usage.slice(5), [{ label: "上下文", value: "86K" }, { label: "费用估算", value: "$3.21" }]);
  assert.equal(now2.usageLine, "调用 3 次 · 输入 2K（缓存 50%） · 输出 50 · 上下文 86K · 约 $3.21");
  assert.equal(more({ contextTokens: 86_000, contextWindow: 258_000, cost: 1, unpricedCalls: 1 }).usage[5].value, "86K / 258K（33%）");
  assert.equal(more({ contextTokens: 1, cost: 1, unpricedCalls: 1 }).usage[6].value, "≥$1.00");
  assert.equal(more({ contextTokens: 1, cost: 0, unpricedCalls: 3 }).usage[6].value, "该模型无价目");
});

test("an_empty_history_says_why", () => {
  const edge = (live: J, started: boolean) => presentHistory(live, { ...cx([], [], []), started }).edge;
  assert.equal(edge({ loaded: false }, true), "正在读取执行历史");
  assert.equal(edge({ loaded: true }, false), "运行时尚未开始此会话");
  assert.equal(edge({ loaded: true, offline: true }, true), "station 离线，此设备上暂无该会话的执行历史");
});

test("a_timeline_loaded_from_further_on_counts_entries_from_the_transcripts_start", () => {
  const live = {
    loaded: true,
    first: 400,
    timeline: [
      { kind: "user", text: "hi" },
      { kind: "tool_call", tool: "Bash", text: '{"command":"ls"}', callId: "a" },
      { kind: "tool_result", callId: "a", ok: true, text: "x" },
    ],
  };
  const h = presentHistory(live, cx([], [], []));
  assert.deepEqual([h.items[0].key, h.items[1].entries], ["e400", [401, 402]]);
  assert.deepEqual([h.more, h.edge, h.empty], [true, "正在读取更早的执行历史", false]);
  assert.equal(presentHistory({ loaded: true, first: 400, timeline: [] }, cx([], [], [])).more, true);
});

test("a_page_that_begins_within_a_group_leaves_it_to_the_page_before_so_an_item_is_the_same_however_many_pages_are_loaded", () => {
  const call = (id: string) => [{ kind: "tool_call", tool: "Bash", text: '{"command":"ls"}', callId: id }, { kind: "tool_result", callId: id, ok: true, text: "x" }];
  // Entries 96 to 107: the agent's words, a group of three calls (97 to 102), its words, a call, a message it posts.
  const all = [{ kind: "assistant", text: "first" }, ...call("a"), ...call("b"), ...call("c"), { kind: "assistant", text: "then" }, ...call("d"), { kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"C/1","text":"done"}', callId: "p" }];
  const page = (first: number) => presentHistory({ loaded: true, first, timeline: all.slice(first - 96) }, cx([], [], []));
  const keys = (h: J) => h.items.map((i: J) => `${i.key}:${i.body.kind}`);
  // From within the group (its second call's result on): nothing of it, the items after it as they are with all of it.
  assert.deepEqual(keys(page(100)), ["e103:text", "e104:group", "e106:post"]);
  assert.deepEqual(keys(page(96)), ["e96:text", "e97:group", "e103:text", "e104:group", "e106:post"]);
  assert.deepEqual(page(100).items, page(96).items.slice(2));
  assert.deepEqual([page(100).more, page(100).empty], [true, false]);
  // A page with nothing but calls of a group begun before it shows none of it, and says there is more before.
  const within = presentHistory({ loaded: true, first: 98, timeline: all.slice(2, 6) }, cx([], [], []));
  assert.deepEqual([within.items, within.more, within.empty, within.edge], [[], true, false, "正在读取更早的执行历史"]);
  // From the transcript's start, a group that opens it is its first item.
  assert.deepEqual(keys(presentHistory({ loaded: true, first: 0, timeline: [...call("a"), { kind: "assistant", text: "x" }] }, cx([], [], []))), ["e0:group", "e2:text"]);
});

test("a_groups_thinking_and_calls_keep_the_order_they_came_in", () => {
  const timeline = [
    { kind: "thinking", text: "first" },
    { kind: "tool_call", tool: "Read", text: '{"file_path":"/a.ts"}', callId: "a" },
    { kind: "tool_result", callId: "a", ok: true, text: "x" },
    { kind: "thinking", text: "second" },
    { kind: "tool_call", tool: "Bash", text: '{"command":"ls"}', callId: "b" },
    { kind: "tool_result", callId: "b", ok: true, text: "y" },
    { kind: "thinking", text: "third" },
  ];
  const g = presentHistory({ loaded: true, timeline }, cx([], [], [])).items[0].body.content;
  assert.deepEqual(g.rows.map((r: J) => (r.kind === "thought" ? r.content.text : r.content.name)), ["first", "Read", "second", "Bash", "third"]);
});

test("a_result_written_before_its_call_still_answers_that_call", () => {
  // Claude Code can write a quick call's result (ToolSearch's) before the call it answers: the result goes to its call
  // by id, not to the call before it, and neither shows running.
  const timeline = [
    { kind: "user", text: "go" },
    { kind: "tool_call", tool: "Skill", text: '{"skill":"x"}', callId: "a" },
    { kind: "tool_result", callId: "b", ok: true, text: "tools" },
    { kind: "tool_result", callId: "a", ok: true, text: "skill" },
    { kind: "tool_call", tool: "ToolSearch", text: '{"query":"select:mcp__stillfail__chat_post"}', callId: "b" },
  ];
  const g = presentHistory({ loaded: true, timeline }, cx([], [], [])).items.find((i: J) => i.body.kind === "group").body.content;
  assert.equal(g.pending, 0);
  assert.deepEqual(g.rows.map((r: J) => r.content.result), ["skill", "tools"]);
  assert.equal(activity({ timeline, phase: { phase: "thinking" } }).now.key, "think");
});

test("a_post_read_from_the_transcript_stands_where_it_was_made", () => {
  const timeline = [
    { kind: "thinking", text: "plan" },
    { kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"C1/1.0","text":"done"}', callId: "p" },
    { kind: "tool_result", callId: "p", ok: true, text: "Posted to C1/1.0." },
    { kind: "assistant", text: "after" },
  ];
  const items = presentHistory({ loaded: true, timeline }, cx([], [], [])).items;
  assert.deepEqual(items.map((i: J) => i.body.kind), ["group", "post", "text"]);
  assert.equal(items[1].body.content.text, "done");
});

test("a_post_held_back_by_a_new_message_is_marked_unsent_until_sent_by_its_id", () => {
  const held = "Not posted: a message you had not read came in CHAT/1.0 (ts 1.5), and it comes to you next; no state was recorded. Held as held-3. After reading it, …";
  const timeline: J[] = [
    { kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"CHAT/1.0","text":"done","kind":"all_done"}', callId: "p" },
    { kind: "tool_result", callId: "p", ok: true, text: held },
    { kind: "user", text: '<message via="web" from="Ada (a@x.com)" ts="1.5" thread="CHAT/1.0">\nwait\n</message>' },
  ];
  const posts = (t: J[]) => presentHistory({ loaded: true, timeline: t }, cx([], [], [])).items.filter((i: J) => i.body.kind === "post").map((i: J) => i.body.content);
  const [dropped] = posts(timeline);
  assert.equal(dropped.unsent, true);
  assert.equal(dropped.ends, undefined, "its state was not recorded");
  // Another post in its place: the held one stays unsent.
  const other = [...timeline, { kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"CHAT/1.0","text":"ok, waiting","kind":"all_done"}', callId: "q" }, { kind: "tool_result", callId: "q", ok: true, text: "Posted to CHAT/1.0." }];
  assert.deepEqual(posts(other).map((p: J) => p.unsent), [true, false]);
  // Sent as written by its id: it went out.
  const sent = [...timeline, { kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"CHAT/1.0","send":"held-3","kind":"all_done"}', callId: "s" }, { kind: "tool_result", callId: "s", ok: true, text: "Posted to CHAT/1.0." }];
  const [went] = posts(sent);
  assert.equal(went.unsent, false);
});

test("history checks later sends for each held result across appends and reordering", () => {
  const context = cx([], [], []);
  const post = (callId: string) => ({ kind: "tool_call", tool: "chat_post", callId, text: '{"text":"note","kind":"all_done"}' });
  const held = "Not posted: read first.\nHeld as held-7.";
  const answer = (callId: string, text = held) => ({ kind: "tool_result", callId, text });
  const send = (callId: string) => ({ ...post(callId), tool: "MCP Tool chat_post", text: '{"ServerName":"stillfail","ToolName":"chat_post","Arguments":{"send":"held-7"}}' });
  const entries: J[] = [
    answer("late"), send("early"), post("a"), answer("a"), post("late"),
    { ...send("child"), subagent: true }, send("fail"), answer("fail", "Failed to call chat_post: no"),
    send("again"), answer("again", "Not posted: still busy"), send("bad"), { ...answer("bad", "ok"), ok: false },
  ];
  const check = (unsent: boolean[]) => {
    const live = { timeline: entries.slice() };
    const page = presentHistory(live, context);
    assert.deepEqual(page, presentHistoryUncached(live, context));
    assert.equal(page.items, presentHistory(live, context).items);
    const posts = page.items.filter((i: J) => i.body.kind === "post");
    assert.deepEqual(posts.map((i: J) => i.body.content.unsent), unsent);
    return posts;
  };
  const old = check([true, false]);
  const snapshot = structuredClone(old);
  entries.push(send("pending"));
  const pending = check([false, false]);
  assert.equal(pending[1], old[1]);
  entries.push(send("later"), answer("later", "posted"));
  assert.equal(check([false, false])[0], pending[0], "another successful send leaves the post unchanged");
  entries.push(answer("pending", "posted"));
  const delivered = check([false, false]);
  assert.equal(delivered[0], pending[0], "delivery keeps the same unsent flag");
  entries.push(answer("pending"), answer("later"));
  check([true, false]);
  [entries[0], entries[3]] = [entries[3], entries[0]];
  check([false, true]);
  assert.deepEqual(old, snapshot);
  // The script's answer replaces its only post's inner result when the two fold.
  const folded = [{ kind: "tool_call", tool: "exec", callId: "s", text: "await tools.post()" },
    post("s#0"), answer("s#0", "ok"), answer("s")];
  const before = presentHistory({ timeline: folded }, context);
  assert.deepEqual(before.items.map((i: J) => [i.body.kind, i.body.content.unsent]), [["post", true]]);
  assert.equal(presentHistory({ timeline: [...folded, send("sent")] }, context).items[0].body.content.unsent, false);
});

test("a held post is reused until its resend changes the unsent flag", () => {
  const context = cx([], [], []);
  const entries: J[] = [
    { kind: "tool_call", tool: "chat_post", callId: "p", text: '{"text":"note","kind":"all_done"}' },
    { kind: "tool_result", callId: "p", text: "Not posted: wait. Held as held-7." },
  ];
  const pages: [J, J][] = [];
  const check = (unsent: boolean) => {
    const live = { timeline: entries.slice() };
    const page = presentHistory(live, context);
    assert.deepEqual(page, presentHistoryUncached(live, context));
    assert.equal(presentHistory(live, context).items, page.items);
    const post = page.items[0];
    assert.equal(post.body.content.unsent, unsent);
    assert.equal(post.body.content.ends, unsent ? undefined : "done");
    pages.push([page, structuredClone(page)]);
    return post;
  };
  const held = check(true);
  entries.push({ kind: "tool_call", tool: "chat_post", callId: "s", text: '{"send":"held-7"}' });
  const pending = check(false);
  assert.notEqual(pending, held);
  const receipt = { kind: "tool_result", callId: "s", text: "posted", ok: true };
  entries.push(receipt);
  assert.equal(check(false), pending);
  // Correct the same receipt in place in the timeline, keeping the page length fixed.
  entries[3] = { ...receipt, ok: false };
  const failed = check(true);
  assert.notEqual(failed, pending);
  entries[3] = { ...receipt, text: "Not posted: try again" };
  assert.equal(check(true), failed);
  entries[3] = { ...receipt };
  const sent = check(false);
  assert.notEqual(sent, failed);
  entries.push({ kind: "tool_call", tool: "chat_post", callId: "retry", text: '{"send":"held-7"}' });
  assert.equal(check(false), sent);
  entries.push({ ...receipt, callId: "retry", ok: false });
  assert.equal(check(false), sent);
  // The post's own call and result are still dependencies even when its flag stays the same.
  entries[1] = { ...entries[1] };
  const replaced = check(false);
  assert.notEqual(replaced, sent);
  entries[0] = { ...entries[0], text: '{"text":"revised","kind":"all_done"}' };
  assert.equal(check(false).body.content.text, "revised");
  for (const [page, snapshot] of pages) assert.deepEqual(page, snapshot);
});

test("history absorbs repeated text into the right post first and leaves failed and child echoes alone", () => {
  const text = { kind: "assistant", text: " note " };
  const post = (callId: string) => ({ kind: "tool_call", tool: "chat_post", callId, text: '{"text":"note"}' });
  const timeline = [post("a"), text, text, post("b"), text, { ...text, subagent: true }, post("c"), { kind: "tool_result", callId: "c", ok: false }, text];
  const page = presentHistory({ timeline }, cx([], [], []));
  assert.deepEqual(page.items.map((i: J) => [i.key, i.entries, i.body.kind]), [
    ["e0", [0, 0], "post"], ["e1", [1, 4], "post"], ["e5", [5, 5], "text"], ["e6", [6, 7], "post"], ["e8", [8, 8], "text"],
  ]);
});

test("history folds a trailing echo into its left post and agrees with the uncached page", () => {
  const text = { kind: "assistant", text: " note " };
  const other = { kind: "assistant", text: "other" };
  const post = (callId: string) => ({ kind: "tool_call", tool: "chat_post", callId, text: '{"text":"note"}' });
  const cases: [J[], [string, number[], string][]][] = [
    [[other, post("a"), text], [["e0", [0, 0], "text"], ["e1", [1, 2], "post"]]],
    [[text, post("a"), text], [["e0", [0, 2], "post"]]],
    [[post("a"), text, text], [["e0", [0, 1], "post"], ["e2", [2, 2], "text"]]],
    [[post("a"), text, post("b"), text], [["e0", [0, 0], "post"], ["e1", [1, 3], "post"]]],
    [[other, post("a"), text, other, post("b"), text], [["e0", [0, 0], "text"], ["e1", [1, 2], "post"], ["e3", [3, 3], "text"], ["e4", [4, 5], "post"]]],
  ];
  for (const [timeline, expected] of cases) {
    const page = presentHistory({ timeline }, cx([], [], []));
    assert.deepEqual(page, presentHistoryUncached({ timeline }, cx([], [], [])));
    assert.deepEqual(page.items.map((i: J) => [i.key, i.entries, i.body.kind]), expected);
  }
});

test("history counts full paths, carries all trailing thoughts and keeps script names in first-use order", () => {
  const timeline: J[] = [];
  const paths = ["/a/x", "/b/x", "/c/y", "/d/z", "/e/k", "/f/l", "/g/m", "/h/n", "/i/o", "/a/x"];
  for (const [i, file_path] of paths.entries()) {
    timeline.push({ kind: "tool_call", callId: String(i), tool: "Read", text: JSON.stringify({ file_path }) }, { kind: "tool_result", callId: String(i), text: "ok" });
  }
  const thoughts = Array.from({ length: 64 }, (_, i) => ({ kind: "thinking", text: "reason " + i }));
  timeline.push(...thoughts, { kind: "tool_call", tool: "Edit", text: "{}" });
  const page = presentHistory({ timeline }, cx([], [], []));
  assert.deepEqual(page.items.map((i: J) => i.entries), [[0, 19], [20, 84]]);
  assert.equal(page.items[0].body.content.summary, "读取 9 个文件（x、y 等） · 共 10 项");
  assert.deepEqual(page.items[1].body.content.rows.slice(0, -1).map((r: J) => [r.content.text, r.content.entries]), thoughts.map((t, i) => [t.text, [20 + i]]));
  const tools = ["read_file", "", "Read", "a", "b", "c", "d", "e", "f", "g", "read", ""];
  const script = [{ kind: "tool_call", tool: "exec", callId: "s", text: "await tools.run()" },
    ...tools.map((tool, i) => ({ kind: "tool_call", tool, callId: "s#" + i, text: "{}" }))];
  assert.equal(presentHistory({ timeline: script }, cx([], [], [])).items[0].body.content.rows[0].content.hint, "Read、、a、b、c、d、e、f、g");
});

test("each_prompt_that_woke_the_agent_begins_a_turn_and_merges_times_within_five_minutes", () => {
  const timeline = [
    { kind: "tool_call", tool: "Bash", text: '{"command":"ls"}', callId: "z" },
    { kind: "user", text: '<message via="web" from="Ada (a@x.com)" ts="1.2" thread="CHAT/1.0">\nhi\n</message>', at: "2026-09-27T01:02:00.000Z" },
    { kind: "tool_call", tool: "Read", text: '{"file_path":"/a.ts"}', callId: "a" },
    { kind: "tool_result", callId: "a", ok: true, text: "x" },
    { kind: "user", text: "do this", subagent: true },
    { kind: "tool_call", tool: "Bash", text: '{"command":"ls"}', callId: "b", subagent: true },
    { kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"CHAT/1.0","text":"done","kind":"all_done"}', callId: "p" },
    { kind: "user", text: "Your turn ended without a state.", at: "2026-09-27T01:04:00.000Z" },
    { kind: "assistant", text: "retrying" },
    { kind: "user", text: "Your turn ended without a state.", at: "2026-09-28T03:00:00.000Z" },
    { kind: "tool_call", tool: "mcp__stillfail__chat_state", text: '{"kind":"waiting","seconds":60,"for":"CI"}', at: "2026-09-28T03:00:01.000Z" },
    { kind: "assistant", text: "waiting on CI" },
  ];
  const at = (iso: string) => Date.parse(iso);
  const items = presentHistory({ loaded: true, timeline }, { ...cx([], [], []), now: at("2026-09-28T04:00:00.000Z") }).items;
  assert.deepEqual(items.map((i: J) => i.body.kind), ["group", "received", "group", "received", "group", "post", "received", "text", "received", "mark", "text"]);
  // A page that begins mid-turn has no turn for what came before its first prompt; a sub-agent's prompt begins none.
  // A turn within 5 minutes of the previous shown time still begins a turn (breaking the rail) without repeating `time`.
  assert.deepEqual(items.map((i: J) => i.turn === undefined ? null : i.turn.time ?? ""), [null, "9/27 09:02", null, null, null, null, "", null, "11:00", null, null]);
  // Said in the viewer's time (UTC+8 here): today's by its clock alone, an earlier day's with its date; no step/post summary text.
  assert.deepEqual(items[1].turn, { at: at("2026-09-27T01:02:00.000Z"), time: "9/27 09:02" });
  assert.deepEqual(items[6].turn, { at: at("2026-09-27T01:04:00.000Z") });
  assert.deepEqual(items[8].turn, { at: at("2026-09-28T03:00:00.000Z"), time: "11:00" });
  // How each post and mark left the turn.
  assert.equal(items[5].body.content.ends, "done");
  assert.equal(items[9].body.content.ends, "waiting");
  const state = (kind: string) => presentHistory({ loaded: true, timeline: [{ kind: "tool_call", tool: "mcp__stillfail__chat_state", text: `{"kind":"${kind}"}` }] }, cx([], [], [])).items[0].body.content;
  assert.deepEqual([state("all_done").ends, state("need_human").ends, state("need_human").text, state("odd").ends], ["done", "human", "已暂停，等待人工处理", undefined]);
  const post = presentHistory({ loaded: true, timeline: [{ kind: "tool_call", tool: "mcp__stillfail__chat_post", text: '{"to":"x","text":"t"}' }] }, cx([], [], [])).items[0].body.content;
  assert.equal(post.ends, undefined);
});

test("a_task_on_another_station_says_where_it_runs_and_what", () => {
  const office = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const call = (id: string, a: J) => ({ kind: "tool_call", tool: "mcp__stillfail__station_task", callId: id, text: JSON.stringify({ station: office, ...a }), at: "2026-10-18T00:00:00Z" });
  const done = (id: string) => ({ kind: "tool_result", callId: id, ok: true, text: "{}", at: "2026-10-18T00:00:01Z" });
  const live = {
    timeline: [
      { kind: "user", text: "check it" },
      call("a", { action: "prepare", key: "check", name: "typecheck web", command: "exec 2>&1\npnpm -C web tsc" }),
      done("a"),
      call("b", { action: "start", key: "check" }),
      done("b"),
    ],
  };
  const g = presentHistory(live, { ...cx([], [], []), stations: new Map([[office, "Office"]]) }).items[1].body.content;
  assert.deepEqual(g.rows.map((r: J) => r.content.said), ["在 Office 上准备 typecheck web", "在 Office 上运行 typecheck web"]);
  assert.equal(g.summary, "在 Office 上运行 typecheck web · 共 2 项");
});

test("activity_prefers_an_important_running_step_to_a_routine_one", () => {
  const call = (tool: string, id: string, input: J) => ({ kind: "tool_call", tool, callId: id, text: JSON.stringify(input) });
  const timeline = [
    { kind: "user", text: "fix it" },
    call("apply_patch", "edit", { patch: "fix" }),
    call("Read", "read", { file_path: "/a.ts" }),
  ];
  assert.equal(activity({ timeline }).now.key, "edit");
  assert.equal(activity({ timeline }).now.important, true);
  const afterEdit = [...timeline, { kind: "tool_result", callId: "edit", ok: true, text: "done" }];
  assert.equal(activity({ timeline: afterEdit }).now.key, "read");
  assert.notEqual(activity({ timeline: afterEdit }).now.important, true);
  assert.notEqual(activity({ timeline: [], phase: { phase: "thinking" } }).now.important, true);
});

test("activity_shows_the_running_command_not_the_tool_load_waiting_behind_it", () => {
  const call = (tool: string, id: string, input: J) => ({ kind: "tool_call", tool, callId: id, text: JSON.stringify(input) });
  const load = call("ToolSearch", "load", { query: "select:mcp__stillfail__search,mcp__stillfail__chat_list", max_results: 2 });
  const timeline = [{ kind: "user", text: "look" }, call("Bash", "grep", { command: "grep -rln x ." }), load];
  assert.equal(activity({ timeline }).now.key, "grep");
  assert.equal(activity({ timeline: [{ kind: "user", text: "look" }, load] }).now.key, "load");
  const afterLoad = [...timeline.slice(0, 1), load, call("Bash", "grep", { command: "grep -rln x ." })];
  assert.equal(activity({ timeline: afterLoad }).now.key, "grep");
});

test("activity_tells_a_remote_task_start_from_a_status_check", () => {
  const call = (action: string) => ({ kind: "tool_call", tool: "mcp__stillfail__station_task", callId: "a", text: JSON.stringify({ action, key: "test", station: "office" }) });
  assert.equal(activity({ timeline: [call("start")] }).now.important, true);
  assert.notEqual(activity({ timeline: [call("get")] }).now.important, true);
});

test("a_slack_messages_files_are_its_files_not_its_words", () => {
  const path = "/w/s/workspace/uploads/2026-10-27T09-15-34-F0-image.png";
  const text = `看这个\n\nAttached files:\n- ${path} (image.png, 1709315 bytes)\n- /w/s/workspace/uploads/b (a (1), b.txt, 3 bytes)`;
  const prompt = `<message via="slack" connect="c" thread="C1/1.0" from="Ada (U1)" ts="2.0">\n${text}\n</message>`;
  const read = readItem(0, { kind: "user", text: prompt, at: "2026-10-27T01:15:34Z" }) as J;
  assert.deepEqual(heardFiles(read.said[0].text), {
    text: "看这个",
    files: [{ path, name: "image.png", size: 1709315 }, { path: "/w/s/workspace/uploads/b", name: "a (1), b.txt", size: 3 }],
  });
  // Files alone: no words.
  assert.deepEqual(heardFiles(`Attached files:\n- ${path} (image.png, 9 bytes)`), { text: "", files: [{ path, name: "image.png", size: 9 }] });
  // Words that only look like it are words.
  for (const words of ["Attached files:\n- see below", "a\nAttached files:\n- /p (x, 1 bytes)"]) assert.deepEqual(heardFiles(words), { text: words, files: [] });
});

test("a_slack_messages_unfetched_files_are_stripped_and_mapped_to_deterministic_upload_names", () => {
  const unfetched = [
    "甚至还有提醒（",
    "",
    'Unfetched files (call chat_history with to="C0BAJ7A71H8/1795928306.995149" and fetch=["<id>"] to download what you need):',
    "- id=F0CMAB1E4LX (CleanShot 2026-11-29 at 2.14.10 PM.png, 107978 bytes)",
    "- id=F0BIGVIDEO (demo*1*.mp4, 60000000 bytes, over 50 MB limit)",
    "- id=F0NOSIZE (notes.txt)",
  ].join("\n");
  const prompt = `<message via="slack" connect="c" thread="C0BAJ7A71H8/1795928306.995149" from="Jimmfly (U1)" ts="1795932859.913539">\n${unfetched}\n</message>`;
  const read = readItem(0, { kind: "user", text: prompt, at: "2026-11-29T06:14:20Z" }) as J;
  assert.deepEqual(heardFiles(read.said[0].text), {
    text: "甚至还有提醒（",
    files: [
      { path: "F0CMAB1E4LX-CleanShot 2026-11-29 at 2.14.10 PM.png", name: "CleanShot 2026-11-29 at 2.14.10 PM.png", size: 107978 },
      { path: "F0BIGVIDEO-demo*1*.mp4", name: "demo*1*.mp4", size: 60000000 },
      { path: "F0NOSIZE-notes.txt", name: "notes.txt", size: 0 },
    ],
  });
  // Unfetched alone (no body text) and combined Attached + Unfetched blocks.
  const onlyUnfetched = 'Unfetched files (call chat_history with to="C1/1.0" and fetch=["<id>"] to download what you need):\n- id=F1 (a.png, 42 bytes)';
  assert.deepEqual(heardFiles(onlyUnfetched), { text: "", files: [{ path: "F1-a.png", name: "a.png", size: 42 }] });
  const both = `hi\n\nAttached files:\n- /w/uploads/a.txt (a.txt, 5 bytes)\n\nUnfetched files:\n- id=F2 (b.png, 9 bytes)`;
  assert.deepEqual(heardFiles(both), {
    text: "hi",
    files: [{ path: "/w/uploads/a.txt", name: "a.txt", size: 5 }, { path: "F2-b.png", name: "b.png", size: 9 }],
  });
  // Unmatched lines stay plain text.
  for (const words of ["Unfetched files:\n- not an id", "a\nUnfetched files:\n- id=F1 (x.png, 1 bytes)"]) {
    assert.deepEqual(heardFiles(words), { text: words, files: [] });
  }
});

test("agy_tools_coalesced_reads_and_stage_splitting_are_grouped_cleanly", () => {
  const ws = "/Users/zuozijian/.stillfail/sessions/chat/c-4282c9a37cb40bab469a3b91c261af05/workspace/stillfail";
  const readCall = (id: string, file: string, start: number, end: number) => ({
    kind: "tool_call",
    tool: `File ${ws}/${file}`,
    callId: id,
    text: JSON.stringify({ Path: `${ws}/${file}`, StartLine: start, EndLine: end }),
    at: "2026-11-13T04:00:00.000Z",
  });
  const readDone = (id: string, start: number, end: number, ms = 10) => ({
    kind: "tool_result",
    callId: id,
    ok: true,
    text: `Created At: 2026-11-13T04:00:00Z\nCompleted At: 2026-11-13T04:00:00Z\nShowing lines ${start}-${end} of 500\n${start}: const x = 1;`,
    at: new Date(Date.parse("2026-11-13T04:00:00.000Z") + ms).toISOString(),
  });
  const timeline: J[] = [
    { kind: "user", text: "refactor screens" },
    { kind: "thinking", text: "I'm thinking through how to approach this.\n先看下 screens.ts 和 history.ts 的结构。" },
    // 2 consecutive reads on the same file -> coalesced into 1 row
    readCall("r1", "station/src/mesh/screens.ts", 1, 120),
    readDone("r1", 1, 120, 0),
    readCall("r2", "station/src/mesh/screens.ts", 121, 240),
    readDone("r2", 121, 240, 20),
  ];
  // Add 7 more explore steps so groupSteps >= 8
  for (let i = 3; i <= 9; i++) {
    timeline.push(readCall(`r${i}`, `station/src/file${i}.ts`, 1, 50));
    timeline.push(readDone(`r${i}`, 1, 50, 1200));
  }
  // Transition to act phase after a thought -> splits into a second group
  timeline.push({ kind: "thinking", text: "现在开始修改代码并跑测试。" });
  timeline.push({
    kind: "tool_call",
    tool: `File ${ws}/station/src/mesh/screens.ts`,
    callId: "e1",
    text: JSON.stringify({ Path: `${ws}/station/src/mesh/screens.ts`, Target: "old", Replacement: "new" }),
    at: "2026-11-13T04:00:10.000Z",
  });
  timeline.push({
    kind: "tool_result",
    callId: "e1",
    ok: true,
    text: "Made 1 replacement",
    at: "2026-11-13T04:00:10.500Z",
  });
  timeline.push({
    kind: "tool_call",
    tool: `cd ${ws} && pnpm test`,
    callId: "c1",
    text: JSON.stringify({ CommandLine: `cd ${ws} && pnpm test`, toolSummary: "Unit test execution" }),
    at: "2026-11-13T04:00:11.000Z",
  });
  timeline.push({
    kind: "tool_result",
    callId: "c1",
    ok: true,
    text: "PASS",
    at: "2026-11-13T04:00:13.200Z",
  });

  const items = presentHistory({ timeline }, cx([], [], [])).items;
  // item[0] is user, item[1] is explore stage group, item[2] is act stage group
  assert.equal(items.length, 3);
  const g1 = items[1].body.content;
  const g2 = items[2].body.content;

  // Thought skips boilerplate opener
  assert.equal(g1.rows[0].content.first, "先看下 screens.ts 和 history.ts 的结构。");
  // Consecutive reads on screens.ts are coalesced into 1 row with combined line range and relative dir hint
  const coalesced = g1.rows[1].content;
  assert.equal(coalesced.name, "Read");
  assert.equal(coalesced.said, "screens.ts · 1–240 行（共 2 段）");
  assert.equal(coalesced.hint, "station/src/mesh");
  // < 50ms duration is hidden (not "0ms")
  assert.equal(coalesced.meta, "");
  // Group 1 summary uses category counts + primary file basenames (8 unique files across 9 steps)
  assert.equal(g1.summary, "读取 8 个文件（screens.ts、file3.ts 等） · 共 9 项");

  // Group 2 starts with the trailing thought before the edit, followed by Edit and Bash
  assert.equal(g2.rows[0].kind, "thought");
  assert.equal(g2.rows[0].content.first, "现在开始修改代码并跑测试。");
  assert.equal(g2.rows[1].content.name, "Edit");
  assert.equal(g2.rows[1].content.said, "screens.ts");
  assert.equal(g2.rows[1].content.hint, "station/src/mesh");
  assert.equal(g2.rows[1].content.meta, "500ms");
  assert.equal(g2.rows[2].content.name, "Bash");
  assert.equal(g2.rows[2].content.said, "Unit test execution");
  assert.equal(g2.rows[2].content.hint, "pnpm test");
  assert.equal(g2.rows[2].content.meta, "2 秒");
  assert.equal(g2.summary, "编辑 1 个文件（screens.ts）、运行 1 条命令 · 共 2 项");
});

test("stillfail_tools_coalesced_edits_and_clean_thoughts_across_runtimes", () => {
  const ws = "/Users/zuozijian/.stillfail/sessions/chat/c-4282c9a37cb40bab469a3b91c261af05/workspace/stillfail";
  const timeline: J[] = [
    { kind: "user", text: "optimize history" },
    // Pure placeholder thought is skipped completely
    { kind: "thinking", text: "I'm thinking through how to approach this." },
    // Devin-style Process: header is stripped
    { kind: "thinking", text: "Process:\n1. 先读取 skill 并检查 station 列表。" },
    {
      kind: "tool_call",
      tool: "mcp_stillfail_skill_read",
      callId: "s1",
      text: JSON.stringify({ name: "stillfail-login", toolSummary: "Read stillfail-login skill" }),
    },
    { kind: "tool_result", callId: "s1", ok: true, text: "skill content" },
    {
      kind: "tool_call",
      tool: "mcp_stillfail_station_list",
      callId: "s2",
      text: JSON.stringify({ toolSummary: "List workspace stations" }),
    },
    { kind: "tool_result", callId: "s2", ok: true, text: "{}" },
    {
      kind: "tool_call",
      tool: "manage_task",
      callId: "s3",
      text: JSON.stringify({ Action: "status", TaskId: "3bd3d52b-1785-4f59-a73e-22a25fe11938/task-42" }),
    },
    { kind: "tool_result", callId: "s3", ok: true, text: "running" },
    // 2 consecutive edits on the same file coalesce into 1 row
    {
      kind: "tool_call",
      tool: "edit_file",
      callId: "e1",
      text: JSON.stringify({ Path: `${ws}/client/core-ts/src/history.ts`, Target: "a", Replacement: "b" }),
      at: "2026-11-13T04:00:00.000Z",
    },
    { kind: "tool_result", callId: "e1", ok: true, text: "Made 1 replacement", at: "2026-11-13T04:00:01.000Z" },
    {
      kind: "tool_call",
      tool: "edit_file",
      callId: "e2",
      text: JSON.stringify({ Path: `${ws}/client/core-ts/src/history.ts`, Target: "c", Replacement: "d" }),
      at: "2026-11-13T04:00:01.000Z",
    },
    { kind: "tool_result", callId: "e2", ok: true, text: "Made 1 replacement", at: "2026-11-13T04:00:02.000Z" },
    // Grep hint prefers pattern over path; command hint skips leading export/cd lines
    {
      kind: "tool_call",
      tool: "grep",
      callId: "g1",
      text: JSON.stringify({ pattern: "presentHistory", path: `${ws}/client/core-ts/src/history.ts` }),
    },
    { kind: "tool_result", callId: "g1", ok: true, text: "found" },
    {
      kind: "tool_call",
      tool: "bash",
      callId: "b1",
      text: JSON.stringify({ command: "export MBUI_TOOLS=/tmp/tools\ncd apps/mbui\n./scripts/check.sh" }),
    },
    { kind: "tool_result", callId: "b1", ok: true, text: "ok" },
  ];
  const g = presentHistory({ timeline }, cx([], [], [])).items[1].body.content;
  assert.equal(g.rows[0].kind, "thought");
  assert.equal(g.rows[0].content.first, "先读取 skill 并检查 station 列表。");
  assert.equal(g.rows[1].content.said, "读取技能 stillfail-login");
  assert.equal(g.rows[2].content.said, "查看 station 列表");
  assert.equal(g.rows[3].content.said, "查看后台命令状态 task-42");
  assert.equal(g.rows[4].content.name, "Edit");
  assert.equal(g.rows[4].content.said, "history.ts · 2 处修改");
  assert.equal(g.rows[4].content.hint, "client/core-ts/src");
  assert.equal(g.rows[4].content.meta, "2 秒");
  assert.equal(g.rows[5].content.name, "Grep");
  assert.equal(g.rows[5].content.hint, "presentHistory");
  assert.equal(g.rows[6].content.name, "Bash");
  assert.equal(g.rows[6].content.hint, "./scripts/check.sh");
});

test("a Codex script that failed after its one call went well shows both, the call not failed", () => {
  const exec = (callId: string, failed: boolean, innerOk: boolean): J[] => [
    { kind: "tool_call", tool: "exec", callId, text: 'const r = await tools.exec_command({ cmd: "ls" });\ntext(r.nope.length);' },
    { kind: "tool_call", tool: "exec_command", callId: `${callId}#0`, text: JSON.stringify({ cmd: "ls" }) },
    { kind: "tool_result", callId: `${callId}#0`, ok: innerOk, text: "", inScript: true },
    { kind: "tool_result", callId, ok: !failed, text: failed ? "Script failed\nWall time 0.1 seconds\nOutput:\n" : "a.txt" },
  ];
  const rows = (timeline: J[]) => {
    const h = presentHistory({ timeline: [{ kind: "user", text: '<message via="web" thread="CHAT/1" from="a@b.com" ts="1">go</message>' }, ...timeline] }, cx([], [], []));
    return h.items[1].body.kind === "group" ? h.items[1].body.content.rows.map((r: J) => [r.content.name, r.content.meta]) : [[h.items[1].body.content.name, h.items[1].body.content.meta]];
  };
  // Its call went well and the script failed after it: two steps, only the script failed.
  assert.deepEqual(rows(exec("c1", true, true)), [["exec", "失败"], ["Bash", ""]]);
  // Its call failed: one step, failed.
  assert.deepEqual(rows(exec("c2", true, false)), [["Bash", "失败"]]);
  // Done well: one step.
  assert.deepEqual(rows(exec("c3", false, true)), [["Bash", ""]]);
  // A post done well and the script failed after it: the post shows, and the script's failure with it.
  const post: J[] = [
    { kind: "tool_call", tool: "exec", callId: "c4", text: 'await tools.mcp__stillfail__chat_post({ to: "CHAT/1", text: "Done" });\ntext(x.y);' },
    { kind: "tool_call", tool: "mcp__stillfail__chat_post", callId: "c4#0", text: JSON.stringify({ to: "CHAT/1", text: "Done" }) },
    { kind: "tool_result", callId: "c4#0", ok: true, text: "", inScript: true },
    { kind: "tool_result", callId: "c4", ok: false, text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
  ];
  const kinds = (timeline: J[]) =>
    presentHistory({ timeline: [{ kind: "user", text: '<message via="web" thread="CHAT/1" from="a@b.com" ts="1">go</message>' }, ...timeline] }, cx([], [], [])).items.map((it: J) => it.body.kind);
  assert.deepEqual(kinds(post), ["received", "group", "post"]);
  assert.deepEqual(kinds(post.map((e) => (e.callId === "c4" && e.kind === "tool_result" ? { ...e, ok: true } : e))), ["received", "post"]);
  // Two posts done well and the script failed after them: the script's step stays beside them.
  const posts: J[] = [
    post[0],
    post[1],
    post[2],
    { kind: "tool_call", tool: "mcp__stillfail__chat_post", callId: "c4#1", text: JSON.stringify({ to: "CHAT/1", text: "Again" }) },
    { kind: "tool_result", callId: "c4#1", ok: true, text: "", inScript: true },
    post[3],
  ];
  const folded = (timeline: J[]) => kinds(timeline).filter((k: string) => k !== "post");
  assert.deepEqual(folded(posts), ["received", "group"]);
  assert.deepEqual(folded(posts.map((e) => (e.callId === "c4" && e.kind === "tool_result" ? { ...e, ok: true } : e))), ["received"]);
});

test("codex_exec_wrappers_and_multi_runtime_tools_are_unwrapped_and_labeled", () => {
  const timeline: J[] = [
    { kind: "user", text: "<message via=\"web\" thread=\"CHAT/1\" from=\"a@b.com\" ts=\"1\">check multi-runtime</message>" },
    // 1. Single-call Codex exec wrapping exec_command: unwraps into 1 Bash step with real output
    {
      kind: "tool_call",
      tool: "exec",
      callId: "c1",
      text: 'const r = await tools.exec_command({ cmd: "git status -sb" });\ntext(r.output);',
    },
    {
      kind: "tool_call",
      tool: "exec_command",
      callId: "c1#0",
      text: JSON.stringify({ cmd: "git status -sb" }),
    },
    { kind: "tool_result", callId: "c1#0", ok: true, text: "", inScript: true },
    { kind: "tool_result", callId: "c1", ok: true, text: "## main" },
    // 2. Multi-call Codex exec batch: labeled with call count and inner tools
    {
      kind: "tool_call",
      tool: "exec",
      callId: "c2",
      text: "const results = await Promise.allSettled([tools.mcp__stillfail__station_list({}), tools.exec_command({ cmd: \"ls\" })]);",
    },
    { kind: "tool_call", tool: "mcp__stillfail__station_list", callId: "c2#0", text: "{}" },
    { kind: "tool_result", callId: "c2#0", ok: true, text: "", inScript: true },
    { kind: "tool_call", tool: "exec_command", callId: "c2#1", text: JSON.stringify({ cmd: "ls" }) },
    { kind: "tool_result", callId: "c2#1", ok: true, text: "", inScript: true },
    { kind: "tool_result", callId: "c2", ok: true, text: "batch output" },
    // 3. Cross-runtime tools: AGY WebSearch, Codex write_stdin, manage_subagents, Devin find_file_by_name, DSH skill
    { kind: "tool_call", tool: '"moonbit wasm-gc" on Web', callId: "w1", text: "{}" },
    { kind: "tool_result", callId: "w1", ok: true, text: "results" },
    { kind: "tool_call", tool: "write_stdin", callId: "p1", text: JSON.stringify({ session_id: 42, chars: "" }) },
    { kind: "tool_result", callId: "p1", ok: true, text: "still running" },
    { kind: "tool_call", tool: "Agent", callId: "a1", text: JSON.stringify({ Action: "list" }) },
    { kind: "tool_result", callId: "a1", ok: true, text: "[]" },
    { kind: "tool_call", tool: "find_file_by_name", callId: "f1", text: JSON.stringify({ query: "*.mbt" }) },
    { kind: "tool_result", callId: "f1", ok: true, text: "a.mbt" },
    { kind: "tool_call", tool: "skill", callId: "sk1", text: JSON.stringify({ command: "invoke", skill: "stillfail-show" }) },
    { kind: "tool_result", callId: "sk1", ok: true, text: "ok" },
    // 4. Codex exec wrapping chat_post + chat_state: no bogus exec group before post/mark
    {
      kind: "tool_call",
      tool: "exec",
      callId: "c3",
      text: 'await tools.mcp__stillfail__chat_post({ to: "CHAT/1", text: "Done!" });\nawait tools.mcp__stillfail__chat_state({ kind: "all_done", done: "PR #5968 CI passed" });',
    },
    {
      kind: "tool_call",
      tool: "mcp__stillfail__chat_post",
      callId: "c3#0",
      text: JSON.stringify({ to: "CHAT/1", text: "Done!" }),
    },
    { kind: "tool_result", callId: "c3#0", ok: true, text: "", inScript: true },
    {
      kind: "tool_call",
      tool: "mcp__stillfail__chat_state",
      callId: "c3#1",
      text: JSON.stringify({ kind: "all_done", done: "PR #5968 CI passed" }),
    },
    { kind: "tool_result", callId: "c3#1", ok: true, text: "", inScript: true },
    { kind: "tool_result", callId: "c3", ok: true, text: "{}" },
  ];
  const h = presentHistory({ timeline }, cx([], [], []));
  assert.deepEqual(
    h.items.map((it: J) => it.body.kind),
    ["received", "group", "post", "mark"],
  );
  const g = h.items[1].body.content;
  assert.equal(g.rows.length, 9);
  // Row 0: unwrapped single-call exec_command with real output from c1
  assert.equal(g.rows[0].content.name, "Bash");
  assert.equal(g.rows[0].content.hint, "git status -sb");
  assert.equal(g.rows[0].content.result, "## main");
  assert.deepEqual(g.rows[0].content.entries, [1, 4]);
  // Row 1: multi-call exec batch
  assert.equal(g.rows[1].content.name, "exec");
  assert.equal(g.rows[1].content.said, "执行脚本（含 2 项调用）");
  // Cross-runtime rows
  assert.equal(g.rows[4].content.name, "WebSearch");
  assert.equal(g.rows[4].content.said, "网页搜索「moonbit wasm-gc」");
  assert.equal(g.rows[5].content.name, "Bash");
  assert.equal(g.rows[5].content.said, "等待命令输出 #42");
  assert.equal(g.rows[6].content.name, "Agent");
  assert.equal(g.rows[6].content.said, "查看子 agent 列表");
  assert.equal(g.rows[7].content.name, "Glob");
  assert.equal(g.rows[7].content.hint, "*.mbt");
  assert.equal(g.rows[8].content.name, "skill");
  assert.equal(g.rows[8].content.said, "读取技能 stillfail-show");
  // Mark includes done reason
  assert.equal(h.items[3].body.content.text, "标记为已完成：PR #5968 CI passed");
  assert.equal(h.items[3].body.content.ends, "done");

  // 5. Devin/Claude boilerplate headings, inline env command hints, send_message group counts, and Grok duplicate/failed posts
  const multi = presentHistory(
    {
      timeline: [
        { kind: "user", text: "test multi-runtime edge cases" },
        { kind: "thinking", text: "1. **Analyze the Request:**\n先检查多运行时边界情况。" },
        { kind: "tool_call", tool: "send_message", callId: "sm1", text: JSON.stringify({ Recipient: "main", Message: "ok" }) },
        { kind: "tool_result", callId: "sm1", ok: true, text: "sent" },
        { kind: "tool_call", tool: "exec_command", callId: "ec1", text: JSON.stringify({ cmd: 'PATH="/usr/bin:$PATH" cd apps/mbui && . scripts/env.sh && moon test' }) },
        { kind: "tool_result", callId: "ec1", ok: true, text: "PASS" },
        { kind: "assistant", text: "已完成修复" },
        { kind: "tool_call", tool: "mcp__stillfail__chat_post", callId: "p1", text: JSON.stringify({ to: "CHAT/1", text: "已完成修复", kind: "all_done" }) },
        { kind: "tool_result", callId: "p1", ok: true, text: "ok" },
        { kind: "tool_call", tool: "mcp__stillfail__chat_post", callId: "p2", text: JSON.stringify({ to: "CHAT/1", text: "bad post", kind: "all_done" }) },
        { kind: "tool_result", callId: "p2", ok: true, text: "Failed to call mcp__stillfail__chat_post: invalid argument" },
      ],
    },
    cx([], [], []),
  );
  assert.deepEqual(
    multi.items.map((it: J) => it.body.kind),
    ["received", "group", "post", "post"],
  );
  const mg = multi.items[1].body.content;
  assert.equal(mg.rows[0].content.first, "先检查多运行时边界情况。");
  assert.equal(mg.rows[1].content.name, "Agent");
  assert.equal(mg.rows[1].content.said, "向主 agent 发送结果：ok");
  assert.equal(mg.rows[2].content.hint, "moon test");
  assert.equal(mg.summary, "运行 1 条命令 · 共 2 项");
  assert.equal(multi.items[2].body.content.ends, "done");
  assert.equal(multi.items[3].body.content.failed, true);
  assert.equal(multi.items[3].body.content.ends, undefined);

  // 6. <card-state> and [Delivered at ...] prompt wrappers are stripped from note, and [Quote] From ... / Attached files wrappers are cleaned in received messages
  const withQuoteAndCard = presentHistory(
    {
      timeline: [
        {
          kind: "user",
          text:
            "[Delivered at 2026-11-15T09:44:25.449Z (UTC)]\n" +
            '<message via="web" connect="ember" thread="CHAT/1794537623.780000" from="Peng Xiao (pengxiao@cue.surf)" ts="1794646800.000000">\n' +
            "[Quote] From your own earlier message 1794646762.896000 in this conversation:\n" +
            "> 根因找到了。不是 Remotion 渲染慢，是 **Claude Code 的 Bash 工具把后台进程 stdout 管道握住了 12 分钟**。\n" +
            ">\n" +
            "> 时间线（东京站实测）：\n" +
            "> - 16:46:40 启动\n\n" +
            "那现在怎么修？\n\n" +
            "Attached files:\n" +
            "- /Users/admin/.stillfail/sessions/chat/c-1/workspace/uploads/shot.png (shot.png, 222389 bytes)\n" +
            "</message>\n" +
            '<card-state thread="CHAT/1794537623.780000" ts="1794646462.001000">Your card is no longer pending after this message. The message is not necessarily a decision; read what it says. No newer card is pending.</card-state>',
        },
      ],
    },
    cx([], [], []),
  );
  const rec = withQuoteAndCard.items[0].body.content;
  assert.equal(rec.note, null, "<card-state> and [Delivered at ...] must not leak as a still.fail reminder note");
  assert.equal(
    rec.messages[0].text,
    "> 根因找到了。不是 Remotion 渲染慢，是 **Claude Code 的 Bash 工具把后台进程 stdout 管道握住了 12 分钟**。 …\n\n那现在怎么修？\n[附件: shot.png]",
  );

  // 6b. <workspace-projects> header (including adversarial names containing closing tag, clipped blocks, and single-line form) is stripped from note
  const withWorkspaceProjects = presentHistory(
    {
      timeline: [
        {
          kind: "user",
          text:
            "[Delivered at 2026-12-06T10:00:00.000Z (UTC)]\n" +
            "<workspace-projects>\n" +
            'Tags: "ops", "backend"\n' +
            "</workspace-projects>\n\n" +
            '<message via="web" connect="chat" thread="CHAT/1.0" from="Ada (ada@x)" ts="1.0">check status</message>',
        },
        {
          kind: "user",
          text:
            "[Delivered at 2026-12-06T10:01:00.000Z (UTC)]\n" +
            "<workspace-projects>\n" +
            'Projects: "alpha", "x</workspace-projects>y"\n' +
            'Tags: "ops"\n' +
            "</workspace-projects>\n\n" +
            "Keep going.\n" +
            '<message via="web" connect="chat" thread="CHAT/1.0" from="Ada (ada@x)" ts="2.0">next</message>',
        },
        {
          kind: "user",
          text:
            '<workspace-projects>Projects: "alpha"</workspace-projects>\n' +
            '<message via="web" connect="chat" thread="CHAT/1.0" from="Ada (ada@x)" ts="3.0">single</message>',
        },
        {
          kind: "user",
          text:
            '<message via="web" connect="chat" thread="CHAT/1.0" from="Ada (ada@x)" ts="4.0">clipped</message>\n' +
            "<workspace-projects>\n" +
            'Projects: "alpha", "long-name\n' +
            "… (40 more characters)",
        },
      ],
    },
    cx([], [], []),
  );
  assert.equal(withWorkspaceProjects.items[0].body.content.note, null, "<workspace-projects> must not leak as a still.fail reminder note");
  assert.equal(withWorkspaceProjects.items[1].body.content.note, "Keep going.", "real reminder survives while adversarial <workspace-projects> is stripped whole");
  assert.equal(withWorkspaceProjects.items[2].body.content.note, null, "single-line <workspace-projects> is stripped");
  assert.equal(withWorkspaceProjects.items[3].body.content.note, null, "clipped <workspace-projects> is stripped");

  // 7. Turn-state marks preserve full multi-line / >200-char reasons uncut so the UI can fold to one line and expand the whole text
  const longDoneReason =
    "已完成全部执行历史条目的展开收起统一与对齐修复：\n" +
    "1. 发送消息与收到消息超过 3 行默认折叠，展开与收起按钮固定在标题右侧原位不跳动，收起态保留三行完整预览不裁半行；\n" +
    "2. 结束、等待人工与等待中状态说明保留完整原因不再在 200 字处硬截断，单行放不下时折叠为单行省略并支持点开在下方浅底圆角框查看全文；\n" +
    "3. 全部行首图标、行内平台小图标与右侧箭头统一锁在 20pt 首行文字中线上，单行与折行均严格居中对齐（commit 82f108a5，测试版 0.1.9450 已发版并在大屏与小屏实测验证通过）。";
  assert.ok(longDoneReason.length > 200);
  const withLongMark = presentHistory(
    {
      timeline: [
        { kind: "user", text: '<message via="web" thread="CHAT/1" from="Ada (ada@x)" ts="1.0">check</message>' },
        {
          kind: "tool_call",
          tool: "mcp__stillfail__chat_state",
          callId: "st1",
          text: JSON.stringify({ kind: "all_done", done: longDoneReason }),
        },
        { kind: "tool_result", callId: "st1", ok: true, text: "Recorded state all_done." },
      ],
    },
    cx([], [], []),
  );
  assert.equal(withLongMark.items[1].body.kind, "mark");
  assert.equal(withLongMark.items[1].body.content.ends, "done");
  assert.ok(withLongMark.items[1].body.content.text.endsWith(`：${longDoneReason}`), "full mark reason must be preserved uncut");
});

test("windows backslash paths show basenames in history attachments and step summaries", () => {
  const h = presentHistory(
    {
      timeline: [
        {
          kind: "user",
          text:
            '<message via="web" thread="CHAT/1" from="Ada (ada@x)" ts="1.0">\n' +
            "看截图\n\n" +
            "Attached files:\n" +
            "- C:\\Users\\alice\\.stillfail\\uploads\\win-shot.png (win-shot.png, 1024 bytes)\n" +
            "- D:\\Work\\notes\\todo.md\n" +
            "</message>",
        },
        { kind: "tool_call", tool: "Read", callId: "r1", text: JSON.stringify({ file_path: "D:\\Work\\src\\app.ts" }) },
        { kind: "tool_result", callId: "r1", ok: true, text: "ok" },
        { kind: "tool_call", tool: "Read", callId: "r2", text: JSON.stringify({ file_path: "D:\\Work\\src\\main.ts" }) },
        { kind: "tool_result", callId: "r2", ok: true, text: "ok" },
      ],
    },
    cx([], [], []),
  );
  assert.equal(h.items[0].body.content.messages[0].text, "看截图\n[附件: win-shot.png, todo.md]");
  const step = h.items[1].body.content;
  assert.equal(step.rows[0].content.said, "D:\\Work\\src\\app.ts");
  assert.ok(String(step.summary).includes("（app.ts、main.ts）"), `expected basenames in summary, got ${String(step.summary)}`);
  assert.ok(!String(step.summary).includes("D:\\Work"), `expected no full Windows path in summary, got ${String(step.summary)}`);
});

test("agy 1.5.26+ MCP Tool calls unwrap in elsewhere, history, and activity", () => {
  const feishuCall = JSON.stringify({
    Arguments: { to: "oc_67c6/om_x100", text: "plain L1 masking rule" },
    ServerName: "stillfail",
    ToolName: "chat_post",
  });
  assert.deepEqual(sending("MCP Tool chat_post", feishuCall), { to: "oc_67c6/om_x100", text: "plain L1 masking rule" });
  const read = readItem(7, {
    at: "2026-12-08T05:45:00.000Z",
    kind: "tool_call",
    tool: "MCP Tool chat_post",
    callId: "c-feishu",
    text: feishuCall,
  });
  assert.ok(read !== null && "said" in read && read.said.length === 1);
  assert.equal(read.said[0]!.to, "oc_67c6/om_x100");
  assert.equal(read.said[0]!.text, "plain L1 masking rule");

  // Third-party MCP tool named chat_post must not be mistaken for stillfail chat_post.
  const thirdPartyCall = JSON.stringify({
    Arguments: { to: "oc_67c6/om_x100", text: "not stillfail" },
    ServerName: "github",
    ToolName: "chat_post",
  });
  assert.equal(sending("MCP Tool chat_post", thirdPartyCall), null);

  // Truncated before ServerName/ToolName when Arguments is the sole parsed key.
  const truncatedCall = '{"Arguments":{"to":"oc_67c6/om_x100","text":"kept"}\n… (40 more characters)';
  assert.deepEqual(sending("MCP Tool chat_post", truncatedCall), { to: "oc_67c6/om_x100", text: "kept" });

  // History renders unwrapped MCP Tool chat_post, chat_state, and skill_read cleanly.
  const h = presentHistory(
    {
      timeline: [
        { kind: "user", text: '<message via="feishu" thread="oc_67c6/om_x100" from="Lin (lin@example.com)" ts="1.0">what is L1</message>' },
        {
          kind: "tool_call",
          tool: "MCP Tool skill_read",
          callId: "sk1",
          text: JSON.stringify({ Arguments: { name: "stillfail" }, ServerName: "stillfail", ToolName: "skill_read" }),
        },
        { kind: "tool_result", callId: "sk1", ok: true, text: "ok" },
        { kind: "tool_call", tool: "MCP Tool chat_post", callId: "p1", text: feishuCall },
        { kind: "tool_result", callId: "p1", ok: true, text: "Posted to oc_67c6/om_x100." },
        {
          kind: "tool_call",
          tool: "MCP Tool chat_state",
          callId: "st1",
          text: JSON.stringify({ Arguments: { kind: "need_human", need: "confirm public key" }, ServerName: "stillfail", ToolName: "chat_state" }),
        },
        { kind: "tool_result", callId: "st1", ok: true, text: "Recorded state need_human." },
      ],
    },
    cx([], [], []),
  );
  assert.deepEqual(
    h.items.map((it: J) => it.body.kind),
    ["received", "group", "post", "mark"],
  );
  assert.equal(h.items[1].body.content.rows[0].content.said, "读取技能 stillfail");
  assert.equal(h.items[2].body.content.text, "plain L1 masking rule");
  assert.equal(h.items[3].body.content.ends, "human");
  assert.equal(
    activity({
      steps: [{ step: "tool", tool: "MCP Tool chat_post", input: feishuCall, ended: false }],
    }).now.key,
    "reply",
  );
});

test("activity_says_when_its_step_began_and_when_the_turn_last_moved_on", () => {
  const call = { kind: "tool_call", tool: "Bash", callId: "c1", text: JSON.stringify({ command: "pnpm test" }), at: "2026-10-18T00:00:00Z" };
  const before = { kind: "tool_result", callId: "c0", ok: true, text: "{}", at: "2026-10-17T23:59:30Z" };
  const timeline = [{ kind: "user", text: "test it" }, before, call];
  const t0 = Date.parse("2026-10-18T00:00:00Z");
  // (a call running: since it was called; moved on last as it was called)
  const running = activity({ timeline }).now;
  assert.equal(running.since, t0);
  assert.equal(running.lastProgressAt, t0);
  // (where the turn stands: since it stood there; a step's start later than the transcript moves it on, to the minute)
  const asking = activity({ timeline: [{ kind: "user", text: "hi" }], phase: { phase: "requesting", since: t0 + 90_000 } }).now;
  assert.equal(asking.key, "requesting");
  assert.equal(asking.since, t0 + 90_000);
  assert.equal(asking.lastProgressAt, t0 + 60_000);
  const thinking = activity({ timeline: [], steps: [{ id: "s", step: "thinking", startedAt: t0 + 5_000 }], phase: { phase: "requesting", since: t0 } }).now;
  assert.equal(thinking.key, "think");
  assert.equal(thinking.since, t0 + 5_000);
  assert.equal(asking.lastProgressClock, "00:01");
  // (a step writing as it is told moves on all the while: no since, never taken as stuck)
  const streaming = activity({ timeline: [], rate: 45, steps: [{ id: "s", step: "text", startedAt: t0 }], phase: { phase: "responding", since: t0 } }).now;
  assert.equal(streaming.key, "write");
  assert.equal(streaming.since, undefined);
  assert.equal(streaming.lastProgressAt, undefined);
  // (nothing known: neither said)
  const none = activity({ timeline: [] }).now;
  assert.equal(none.since, undefined);
  assert.equal(none.lastProgressAt, undefined);
});

test("one history page keeps the first thread, its session and each message's own link", () => {
  const threads = [
    { channel: "C1", threadTs: "1.0", surface: "slack:T1", channelName: "one", sessions: [{ session: "a" }, { session: "b" }] },
    { channel: "C1", threadTs: "1.0", surface: "group:g", channelName: "duplicate" },
    { channel: "C1", threadTs: "2.0", surface: "group:g", channelName: "two" },
    { channel: "oc_room", threadTs: "om_a", surface: "feishu:f", channelName: "room" },
    { channel: "wxid_a", threadTs: "wxid_a", surface: "weixin:w", channelName: "friend" },
    { channel: "CHAT", threadTs: "3.0", title: "own" },
    { channel: "TASK", threadTs: "4.0", surface: "comma:t", links: { web: "https://example.com/task" } },
    { channel: "D1", threadTs: "5.0", surface: "slack:T1" },
  ];
  const addresses = ["C1/1.0", "D1/5.0", "C1/2.0", "C1/1.0", "oc_room/om_a", "wxid_a/wxid_a", "CHAT/3.0", "TASK/4.0", "C1/bad", "C2/9.0"];
  const text = addresses.map((to, i) => `<message via="slack" thread="${to}" from="Lin (U3)" ts="7.${i}">note</message>`).join("\n");
  const live = { timeline: [{ kind: "user", text }] };
  const context = cx(threads, [], []);
  const first = presentHistory(live, context);
  const original = JSON.stringify(first);
  const messages = first.items[0].body.content.messages;
  assert.deepEqual(messages.map((m: J) => m.place), addresses.map((to, i) => format.place(threads, to, 480, context.workspaces, `7.${i}`)));
  assert.deepEqual([messages[0].place.name, messages[0].place.session, messages[2].place.name, messages[2].place.session], ["Acme#one", "a", "two", null]);
  assert.equal(messages[3].place.app, "slack://channel?team=T1&id=C1&message=7.3&thread_ts=1.0");
  assert.equal(presentHistory(live, context).items[0], first.items[0]);
  const changed = cx([{ ...threads[0], channelName: "new" }, ...threads.slice(1)], [], []);
  assert.equal(presentHistory(live, changed).items[0].body.content.messages[0].place.name, "Acme#new");
  assert.equal(JSON.stringify(first), original);
});
