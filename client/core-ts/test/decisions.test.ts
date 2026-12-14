// The Rust core's decisions.rs tests, ported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conform } from "../src/conform.ts";
import * as d from "../src/decisions.ts";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import { rowStateLine } from "../src/present.ts";
import { deepFreeze } from "../src/util.ts";
import { shownMessage } from "../src/views/views.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;
const shape = (ty: string, v: unknown) => assert.ok("ok" in conform(ty, v), JSON.stringify(conform(ty, v)));

function decision(seq: number, dismissed: boolean): J {
  const v: J = {
    seq,
    options: [{ label: "按今天累计", detail: "重连不清零", recommended: true }, { label: " 先不改 " }, { label: "" }, { label: "改成本次", detail: " " }],
    message: { seq, ts: "9.000002", text: "**「共」改成按今天累计吗？**\n细节：重连、换中继不清零", authorName: "Claude" },
    before: [],
  };
  if (dismissed) v.dismissed = true;
  return v;
}

function textCard(seq: number): J {
  return { seq, card: { type: "text", placeholder: " sk_test_… " }, message: { seq, ts: "9.000003", text: "Stripe 的测试 key 是多少？", authorName: "Claude" }, before: [] };
}

test("only_the_assignee_gets_a_card_but_anyone_can_answer_in_chat", () => {
  const c = textCard(5);
  c.card.assignee = "owner@x.com";
  const row: J = { mine: true, card: c };
  assert.notEqual(d.forViewer(row, { email: "OWNER@x.com" }), null);
  assert.equal(d.forViewer(row, { email: "helper@x.com" }), null);
  assert.notEqual(d.reply(d.ofRow(row), "I can help", false), null);
  assert.equal(d.forViewer({ mine: true, card: textCard(6) }, { email: "owner@x.com" }), null);
  const dismissed = structuredClone(row);
  dismissed.card.dismissed = true;
  assert.equal(d.forViewer(dismissed, { email: "owner@x.com" }), null);
  let card = structuredClone(c.card);
  card = d.labelAssignee(card, { email: "helper@x.com" }, [{ email: "owner@x.com", name: "小王" }], null);
  assert.equal(card.assigneeText, "待小王决策");
  card = d.labelAssignee(card, { email: "owner@x.com" }, [], null);
  assert.equal(d.cardShown(card).assigneeText, "待你决策");
  let old: J = { type: "text" };
  old = d.labelAssignee(old, null, [], null);
  assert.equal(old.assigneeText, "尚未指定决策人");
});

test("what a chat an agent leads asks waits for its leader, not a person", () => {
  const starter = { id: "owner@x.com", name: "小王", email: "owner@x.com", via: "cloud" };
  const asked: J = { card: textCard(6), creator: starter, opener: { session: "lead", title: "性能", led: true } };
  assert.equal(d.forViewer(asked, { email: "owner@x.com" }), null);
  assert.equal(d.askOf(asked, d.asked(asked), { email: "owner@x.com" }).mine, false);
  // one an agent opened for its person (no led) is theirs as any chat is
  const theirs: J = { ...asked, opener: { session: "lead", title: "性能" } };
  assert.notEqual(d.forViewer(theirs, { email: "owner@x.com" }), null);
});

test("a_card_no_one_was_assigned_is_its_starters", () => {
  const starter = { id: "owner@x.com", name: "小王", email: "owner@x.com", via: "cloud" };
  const row: J = { card: textCard(6), creator: starter };
  assert.notEqual(d.forViewer(row, { email: "owner@x.com" }), null);
  assert.equal(d.forViewer(row, { email: "helper@x.com" }), null);
  const assigned = structuredClone(row);
  assigned.card.card.assignee = "helper@x.com";
  assert.equal(d.forViewer(assigned, { email: "owner@x.com" }), null);
  assert.notEqual(d.forViewer(assigned, { email: "helper@x.com" }), null);
  let card: J = { type: "text" };
  card = d.labelAssignee(card, { email: "helper@x.com" }, [], starter);
  assert.equal(card.assigneeText, "待小王决策");
  card = d.labelAssignee(card, { email: "owner@x.com" }, [], starter);
  assert.equal(card.assigneeText, "待你决策");
});

test("a_need_without_a_card_is_asked_as_a_text_card", () => {
  const starter = { id: "owner@x.com", email: "owner@x.com" };
  const need = { seq: 8, message: { seq: 8, ts: "9.000008", text: "要 Stripe 的测试 key", authorName: "Claude" }, before: [] };
  const row: J = { need, creator: starter };
  const asked = d.forViewer(row, { email: "owner@x.com" });
  assert.deepEqual([asked.seq, d.kind(asked.card)], [8, "text"]);
  assert.notEqual(d.reply(asked, "sk_test_1", false), null);
  assert.equal(d.forViewer(row, { email: "helper@x.com" }), null);
  assert.ok(!d.waits(row));
  const both = { need, card: textCard(6), creator: starter };
  assert.equal(d.asked(both)?.seq, 6);
  const dismissed = structuredClone(row);
  dismissed.need.dismissed = true;
  assert.equal(d.forViewer(dismissed, { email: "owner@x.com" }), null);
  assert.notEqual(d.asked(dismissed), null, "still answered in its chat");
  // (the person it was answering, as its station says: theirs to decide, not the starter's)
  const answering: J = { need: { ...need, decider: "helper@x.com" }, creator: starter };
  assert.equal(d.forViewer(answering, { email: "owner@x.com" }), null);
  assert.equal(d.forViewer(answering, { email: "helper@x.com" })?.seq, 8);
});

test("options_show_the_recommended_one_last", () => {
  const shown = d.optionsShown(decision(4, false).options);
  assert.deepEqual(shown, [{ label: "先不改" }, { label: "改成本次" }, { label: "按今天累计", detail: "重连不清零", recommended: true }]);
  for (const o of shown) shape("DecisionOption", o);
  assert.deepEqual(d.optionsShown(null), []);
  const closing = d.optionsShown([{ label: "合" }, { label: "不用了", action: "close" }]);
  assert.deepEqual(closing, [{ label: "合" }, { label: "不用了", closes: true }]);
  for (const o of closing) shape("DecisionOption", o);
});

test("a_cards_line_is_its_whole_first_line", () => {
  assert.equal(d.line("**「共」改成按今天累计吗？**\n细节"), "待处理 · 「共」改成按今天累计吗？");
  assert.equal(d.line("\n\n## 选哪个"), "待处理 · 选哪个");
  const text = "\r\n## [**预览版**](https://example.com/o/a/b/c) 可以合并吗？\r\n细节";
  assert.equal(d.line(text), "待处理 · 预览版 可以合并吗？");
  assert.equal(d.question(text), "预览版 可以合并吗？");
  assert.equal(d.question("保留 `a__b`"), "保留 a__b");
  for (const marker of ["##   ", "- ", "1. ", "---"]) {
    assert.equal(d.line(`${marker}\r\n细节`), "待处理");
    assert.equal(d.question(`${marker}\r\n细节`), "待处理");
  }
  assert.equal(d.question("\uFEFF\u3000\r\n\u00A0## **[运行 `**test**`](https://example.com) 吗？**\r\n细节"), "运行 **test** 吗？");
  const long = "字".repeat(50);
  assert.equal(d.line(long), `待处理 · ${long}`);
  assert.equal(d.line(""), "待处理");
});

test("pending_card_labels_are_localized_and_leave_the_question_separate", () => {
  setCurrent("en");
  try {
    const raw = { card: { seq: 2, card: { type: "text" }, message: { seq: 2, text: "**Which domain?**\nDetails" } } };
    const row = d.presentRow(raw);
    assert.equal(row.decision.text, "Needs attention · Which domain?");
    assert.deepEqual(rowStateLine(row), ["Needs attention · Which domain?", null, "Which domain?", { kind: "decision", text: "Needs attention", rest: " · Which domain?" }]);
    assert.equal(d.line(""), "Needs attention");
    assert.equal(d.line("Open [](https://example.com)"), "Needs attention · Open [link]");
  } finally {
    setCurrent("zh");
  }
});

test("a_rows_card_is_read_from_its_card_else_its_decision", () => {
  assert.equal(d.kind(d.ofRow({ decision: decision(4, false) }).card), "options");
  const row = { decision: decision(4, false), card: textCard(5) };
  assert.deepEqual([d.ofRow(row).seq, d.kind(d.ofRow(row).card)], [5, "text"]);
  assert.equal(d.ofRow({ card: null, decision: null }), null);
  assert.deepEqual(d.ofMessage({ options: [{ label: "A" }] }), { type: "options", options: [{ label: "A" }] });
  assert.deepEqual(d.ofMessage({ card: { type: "text" } }), { type: "text" });
  assert.equal(d.ofMessage({ options: [] }), null);
  assert.deepEqual(d.cardShown({ type: "text", placeholder: " sk_… " }), { type: "text", placeholder: "sk_…" });
  shape("MessageCard", d.cardShown(d.ofMessage({ options: [{ label: "A" }] })));
});

test("invalid asks fall through in order, but a dismissed or someone else's ask wins its place", () => {
  const creator = { email: "lin@example.com" };
  const other = { email: "ana@example.com" };
  const need = { seq: 8, message: { text: "Help" }, decider: other.email };
  const row = { creator, card: textCard(-1), decision: decision(0, false), need };
  deepFreeze(row);
  assert.equal(d.pending(row).seq, 0);
  assert.equal(d.attention(row, creator), "wait");
  assert.equal(d.attention(row, other), "busy");
  assert.equal(d.attention({ ...row, opener: { led: true } }, creator, "block"), "busy");
  const dismissed = { ...row, decision: decision(0, true) };
  assert.ok(d.letGo(dismissed));
  assert.equal(d.attention(dismissed, other, "block"), null);
  const fallback = { ...row, decision: decision(1.5, false) };
  assert.equal(d.pending(fallback), null);
  assert.equal(d.waits(fallback), false);
  assert.equal(d.forViewer(fallback, other).seq, 8);
  assert.equal(d.attention(fallback, other), "wait");
  assert.equal(d.attention(fallback, creator), "busy");
  assert.equal(d.asked({ ...fallback, need: { ...need, seq: "8" } }), null);
  assert.equal(d.asked({ ...fallback, need: { seq: 8 } }), null);
});

test("each public answer owns its message, card and options, including the old options beside the card", () => {
  const creator = { email: "lin@example.com" };
  const card = { seq: 5, message: { text: "Choose" }, card: { type: "options", options: [{ label: "A" }] } };
  for (const row of [
    { creator, card },
    { creator, decision: card },
    { creator, decision: decision(6, false) },
    { creator, need: { seq: 7, message: { text: "Help" } } },
  ]) {
    deepFreeze(row);
    const original = d.asked(row);
    const copies = [d.asked(row), d.forViewer(row, creator), d.undecided(row)[0]];
    if (!("need" in row)) copies.push(d.ofRow(row), d.pending(row));
    for (const copy of copies) {
      assert.deepEqual(copy, original);
      copy.message.text = "edited";
      copy.card.type = "edited";
      if (copy.card.options) copy.card.options[0].label = "edited";
      if (copy.options) {
        assert.deepEqual(copy.options, original.options);
        copy.options[0].label = "changed separately";
        assert.equal(copy.card.options[0].label, "edited");
      }
    }
    assert.deepEqual(d.asked(row), original);
  }
});

test("a_vault_requests_card_says_the_request_and_how_it_ended", () => {
  const vault = { request: "r_1", name: "GitHub token", reason: "重跑 CI", command: "gh run rerun 1", mode: "proxy", hosts: ["api.github.com"] };
  const waiting = d.cardShown({ type: "options", options: [{ label: "仅本次" }], vault });
  assert.equal(waiting.vault, "r_1");
  assert.deepEqual(waiting.vaultAsk, { name: "GitHub token", reason: "重跑 CI", command: "gh run rerun 1", mode: "proxy", hosts: ["api.github.com"], howText: "代理 · 限 api.github.com" });
  shape("MessageCard", waiting);
  const granted = d.cardShown({ type: "options", vault: { ...vault, outcome: { status: "granted", scope: "hour" } } });
  assert.deepEqual([granted.vaultAsk.status, granted.vaultAsk.scope], ["granted", "hour"]);
  const save = d.cardShown({ type: "options", vault: { ...vault, save: { kind: "login", username: "user" } } });
  assert.equal(save.vaultAsk.howText, undefined, "a future allowed mode is not how the item is saved");
  shape("MessageCard", save);
  assert.equal(d.cardShown({ type: "options", vault: { request: "r_1" } }).vaultAsk, undefined, "a card from before: its words say it");
});

test("a_row_with_a_card_says_so_and_is_marked_wait_until_dismissed", () => {
  let row: J = { state: "run", unread: true, decision: decision(4, false) };
  row = d.presentRow(row);
  assert.equal(row.tone, "wait");
  assert.equal(row.decision.text, "待处理 · 「共」改成按今天累计吗？");
  assert.equal(row.decision.options[2].label, "按今天累计");
  assert.equal(row.decision.card.type, "options");
  assert.equal(row.decision.message, undefined);
  shape("RowDecision", row.decision);
  assert.equal(d.ofRow(row)?.seq, 4);
  row = { state: null, card: textCard(6) };
  row = d.presentRow(row);
  assert.deepEqual([row.card, row.decision.options, row.decision.card], [undefined, [], { type: "text", placeholder: "sk_test_…" }]);
  assert.equal(row.tone, "wait");
  row = { state: null, unread: false, decision: decision(4, true) };
  row = d.presentRow(row);
  assert.deepEqual([row.tone, row.decision.text, row.decision.dismissed], [undefined, undefined, true]);
  row = { state: null, unread: true, decision: decision(4, true) };
  row = d.presentRow(row);
  assert.equal(row.tone, "done");
  assert.equal(d.tone({ state: "block" }), "wait");
  // Let go by the viewer (忽略), a card or a need: no mark for its agent asking, and no state of it on the row.
  assert.equal(d.tone({ state: "block", decision: decision(4, true) }), null);
  assert.equal(d.tone({ state: "block", unread: true, need: { seq: 9, message: { seq: 9, text: "要 key" }, dismissed: true } }), "done");
  row = { state: "block", need: { seq: 9, message: { seq: 9, text: "要 key" }, dismissed: true } };
  row = d.presentRow(row);
  assert.deepEqual([row.state, row.tone], [undefined, undefined]);
  assert.equal(d.tone({ state: "failed", decision: decision(4, false) }), "alert");
  assert.equal(d.tone({ state: "run", decision: decision(4, false) }), "wait");
  assert.equal(d.tone({ state: "run" }), "busy");
  assert.equal(d.tone({ state: null, unread: true }), "done");
  assert.equal(d.tone({ state: null }), null);
  row = { state: null, decision: null };
  row = d.presentRow(row);
  assert.deepEqual([row.decision, row.tone], [undefined, undefined]);
});

test("a_rows_mark_for_its_viewer_waits_only_on_what_they_decide", () => {
  const lin = { id: "lin@x.com", email: "lin@x.com" };
  const ana = { id: "ana@x.com", email: "ana@x.com" };
  const row: J = { state: "block", creator: { email: "lin@x.com" }, card: { ...textCard(5), card: { type: "text", assignee: "ana@x.com" } } };
  assert.equal(d.tone(row, ana), "wait");
  assert.equal(d.tone(row, lin), "busy", "a colleague decides it: at work for the viewer");
  assert.equal(d.tone(row), "wait", "with no viewer said: whoever looks");
  assert.equal(d.presentRow(row, lin).tone, "busy");
  assert.equal(d.presentRow(row, ana).tone, "wait");
  // (a need its starter decides; one a chat's agent leads asks that agent: at work for every person)
  const need: J = { state: "block", creator: { email: "ana@x.com" }, need: { seq: 7, message: { seq: 7, text: "要 key" } } };
  assert.deepEqual([d.tone(need, ana), d.tone(need, lin)], ["wait", "busy"]);
  assert.equal(d.tone({ ...need, opener: { led: true } }, ana), "busy");
  // (an agent needing someone where its station says not what, e.g. an external-connect thread with no still.fail chat
  // thread: not running and nothing the viewer can answer here, so neither 等你处理 nor 工作中)
  assert.equal(d.tone({ state: "block" }, lin), null);
  assert.equal(d.presentRow({ state: "block", mine: true, unread: true }, lin).tone, undefined);
  // (a failure is its starter's alone, as the bell tells it: another's lights nothing red)
  // (another's failure whose card a colleague decides: at work for the viewer, as any card of a colleague's)
  assert.equal(d.tone({ state: "failed", card: row.card }, lin), "busy");
  assert.equal(d.tone({ state: "failed" }, lin), null);
  assert.equal(d.tone({ state: "failed", mine: true, creator: { email: "lin@x.com" } }, lin), "alert");
  assert.equal(d.tone({ state: "failed", mine: true, creator: { email: "ana@x.com" } }, lin), null);
  // (one they take part in and did not start is read or unread as any other)
  assert.equal(d.tone({ state: "failed", mine: true, unread: true, creator: { email: "ana@x.com" } }, lin), "done");
});

test("the_sidebars_mark_and_the_bells_are_one_rule", () => {
  const lin = { id: "lin@example.com", email: "lin@example.com" };
  const card = (assignee: string): J => ({ ...textCard(5), card: { type: "text", assignee } });
  // Unread, of a chat someone else started and the viewer takes no part in: no blue mark (the bell lists none either).
  assert.equal(d.attention({ state: null, unread: true, mine: false }, lin), null);
  assert.equal(d.presentRow({ state: null, unread: true, mine: false }, lin).tone, undefined);
  assert.equal(d.presentRow({ state: null, unread: true }, lin).tone, undefined, "a row that does not say: none");
  assert.equal(d.presentRow({ state: null, unread: true, mine: true }, lin).tone, "done");
  // An agent still asking what the viewer let go of: nothing asks them, nor is it unread under it.
  const letGo: J = { state: "block", mine: true, unread: true, creator: { email: "lin@example.com" }, card: { ...card("lin@example.com"), dismissed: true } };
  assert.equal(d.attention(letGo, lin, "block"), null);
  const shown = d.presentRow(letGo, lin);
  assert.deepEqual([shown.state, shown.tone], [undefined, undefined]);
  // A card of theirs in a chat that then went wrong: theirs to answer first, as the bell lists it.
  assert.equal(d.attention({ mine: true, creator: { email: "lin@example.com" }, card: card("lin@example.com") }, lin, "failed"), "wait");
  // A colleague deciding: at work for the viewer, unread or not (the bell counts nothing of it).
  assert.equal(d.attention({ state: null, mine: true, unread: true, card: card("ana@example.com") }, lin), "busy");
  // What it asks left out (`asks` false, as rowTone reads it once answered here and for the `chat.tone` column).
  assert.equal(d.attention({ state: null, mine: true, unread: true, card: card("ana@example.com") }, lin, null, false), "done");
  assert.equal(d.attention({ state: "block", mine: true, unread: true }, null, "block", false), null);
});

const said = (seq: number, kind: string, text: string): J => ({ seq, ts: `9.00000${seq}`, authorKind: kind, text, quotes: [], mine: false, by: { name: kind === "person" ? "林晓" : "Claude" } });
const askedMsg = (seq: number): J => ({ ...said(seq, "agent", "选哪个？"), options: [{ label: "A", recommended: true }, { label: "B" }] });
const typed = (seq: number): J => ({ ...said(seq, "agent", "key？"), card: { type: "text", placeholder: "sk_" } });

test("cards_in_a_chat_say_whether_they_wait_and_who_answered_how", () => {
  let messages: J[] = [said(1, "person", "做吧"), askedMsg(2), said(3, "agent", "顺便说下进度")];
  messages = d.inMessages(messages, [2, true]);
  // let go by the viewer: said so where its options were, so what it asked stays in the chat
  assert.deepEqual(messages[1].decision, { resolved: false, dismissed: true, text: "已忽略" });
  assert.deepEqual(messages[1].options, [{ label: "B" }, { label: "A", recommended: true }]);
  assert.deepEqual(messages[1].card, { type: "options", options: [{ label: "B" }, { label: "A", recommended: true }] });
  assert.equal(messages[0].decision, undefined);
  const pick = said(3, "person", " B ");
  pick.quotes = [{ author: "Claude", text: "选哪个？", ts: "9.000002", role: "agent" }];
  messages = [askedMsg(2), pick];
  messages = d.inMessages(messages, null);
  assert.deepEqual(messages[0].decision, { resolved: true, answeredBy: "林晓", chosen: "B", text: "林晓 选择了「B」" });
  shape("MessageDecision", messages[0].decision);
  const mine = said(3, "person", "都不要");
  mine.mine = true;
  messages = [askedMsg(2), mine];
  messages = d.inMessages(messages, null);
  assert.equal(messages[0].decision.text, "你 回复了");
  messages = [askedMsg(2), said(3, "person", "A")];
  messages = d.inMessages(messages, null);
  assert.equal(messages[0].decision.chosen, undefined);
  messages = [askedMsg(2), said(3, "agent", "进度"), typed(4)];
  messages = d.inMessages(messages, undefined);
  assert.deepEqual(messages[0].decision, { resolved: true, text: "已替换为新问题" });
  assert.deepEqual(messages[2].decision, { resolved: false });
  assert.deepEqual([messages[2].card, messages[2].options], [{ type: "text", placeholder: "sk_" }, undefined]);
  messages = [typed(2), said(3, "person", "sk_test_1")];
  messages = d.inMessages(messages, null);
  assert.deepEqual(messages[0].decision, { resolved: true, answeredBy: "林晓", text: "林晓 回复了" });
});

test("a_login_asked_for_again_is_the_later_posts_card_alone", () => {
  // An agent asking again for the login its earlier post asked for: two cards of one login would be two code fields
  // of one login on screen (the Android app closed as such a chat opened, 2026-11-04).
  const login = (seq: number, ts: string, station?: string): J => ({
    seq,
    ts,
    authorKind: "agent",
    text: "授权后把授权码填进卡片",
    card: { type: "login", login: "mw1g340d1ylnm", ...(station ? { station } : {}) },
  });
  let messages: J[] = d.inMessages([login(2, "9.000002"), said(3, "person", "我没有号"), login(4, "9.000004")], [4, false]);
  assert.deepEqual(messages[0].card, { type: "login" });
  assert.deepEqual(messages[0].decision, { resolved: true, answeredBy: "林晓", text: "林晓 回复了" });
  assert.deepEqual(messages[2].card, { type: "login", login: "mw1g340d1ylnm" });
  assert.deepEqual(messages[2].decision, { resolved: false });
  shape("MessageCard", messages[0].card);
  // Another station's login of the same id is another login: both keep their cards.
  messages = d.inMessages([login(2, "9.000002"), login(4, "9.000004", "willow")], [4, false]);
  assert.equal(messages[0].card.login, "mw1g340d1ylnm");
  assert.equal(messages[1].card.login, "mw1g340d1ylnm");
});

test("a_vault_request_asked_again_is_the_later_posts_card_alone", () => {
  // An agent putting its request to keep a secret in the chat again (secret_reask): two cards of one request would be
  // two fields for its secret on screen, and the chat showed 这部分显示出错了 as it opened (2026-11-04).
  const asked = (seq: number, ts: string, request: string): J => ({
    seq,
    ts,
    authorKind: "agent",
    text: "请填入令牌并存入密钥库",
    card: { type: "options", options: [{ label: "存入密钥库" }], vault: { request, name: "Cloudflare API 令牌", mode: "proxy", save: { kind: "token", typed: true } } },
  });
  let messages: J[] = d.inMessages([asked(2, "9.000002", "r_1"), said(3, "person", "讲详细点"), asked(4, "9.000004", "r_1")], [4, false]);
  assert.equal(messages[0].card.vault, undefined);
  assert.equal(messages[0].card.vaultAsk, undefined);
  assert.deepEqual(messages[0].decision, { resolved: true, answeredBy: "林晓", text: "林晓 回复了" });
  assert.equal(messages[2].card.vault, "r_1");
  assert.equal(messages[2].card.vaultAsk.name, "Cloudflare API 令牌");
  assert.deepEqual(messages[2].decision, { resolved: false });
  shape("MessageCard", messages[0].card);
  // Another request: both keep their cards.
  messages = d.inMessages([asked(2, "9.000002", "r_1"), asked(4, "9.000004", "r_2")], [4, false]);
  assert.equal(messages[0].card.vault, "r_1");
  assert.equal(messages[1].card.vault, "r_2");
  // Any ask living beyond its post, not one kind at a time: a sign-in, a phone request asked again.
  const signin = (seq: number): J => ({ seq, ts: `9.00000${seq}`, authorKind: "agent", text: "登录", card: { type: "options", options: [{ label: "填入" }], signin: { id: "s_1", site: "github.com", screen: "t1" } } });
  messages = d.inMessages([signin(2), signin(4)], [4, false]);
  assert.equal(messages[0].card.signinAsk, undefined);
  assert.equal(messages[1].card.signinAsk.id, "s_1");
  const phone = (seq: number): J => ({ seq, ts: `9.00000${seq}`, authorKind: "agent", text: "借手机", card: { type: "options", options: [{ label: "允许" }], adb: { request: "p_1" } } });
  messages = d.inMessages([phone(2), phone(4)], [4, false]);
  assert.equal(messages[0].card.phoneAsk, undefined);
  assert.equal(messages[1].card.phoneAsk.request, "p_1");
});

test("what_the_viewer_sent_answers_the_last_card_before_the_station_has_it", () => {
  // Written in the composer instead of picking: settled at once, as the viewer's reply.
  let messages: J[] = [askedMsg(2)];
  messages = d.inMessages(messages, null, [{ text: "都不要，换个做法" }]);
  assert.deepEqual(messages[0].decision, { resolved: true, answeredBy: "你", text: "你 回复了" });
  // A picked option on its way says which.
  messages = [askedMsg(2)];
  messages = d.inMessages(messages, null, [{ text: "B", quotes: [{ author: "Claude", text: "选哪个？", ts: "9.000002", role: "agent" }] }]);
  assert.equal(messages[0].decision.text, "你 选择了「B」");
  // The row not known yet: what is sent settles it too; an older card stays replaced.
  messages = [askedMsg(2), said(3, "agent", "进度"), typed(4)];
  messages = d.inMessages(messages, undefined, [{ text: "sk_test_1" }]);
  assert.deepEqual(messages[0].decision, { resolved: true, text: "已替换为新问题" });
  assert.deepEqual(messages[2].decision, { resolved: true, answeredBy: "你", text: "你 回复了" });
  // Its station still saying it waits (its row not told the answer yet): what is on its way settles it all the same,
  // the card closing with the answer coming in, not a moment after it (mbui's view/list_motion.mbt).
  messages = [askedMsg(2)];
  messages = d.inMessages(messages, [2, false], [{ text: "B", quotes: [{ author: "Claude", text: "选哪个？", ts: "9.000002", role: "agent" }] }]);
  assert.equal(messages[0].decision.resolved, true);
  assert.equal(messages[0].decision.text, "你 选择了「B」");
  // A system card is never settled by words on their way from here: it stays waiting until its station closes it.
  const loginMsg = { seq: 2, ts: "9.000002", authorKind: "agent", text: "登录一下", card: { type: "login", login: "l1" } };
  const loginOut = d.inMessages([loginMsg], [2, false], [{ text: "稍等" }]);
  assert.deepEqual(loginOut[0].decision, { resolved: false });
});

test("a_picked_option_or_a_written_answer_quotes_the_post", () => {
  const c = d.ofRow({ decision: decision(4, false) });
  const [text, quotes] = d.answer(c, "先不改")!;
  assert.equal(text, "先不改");
  assert.deepEqual(quotes, [{ author: "Claude", text: "**「共」改成按今天累计吗？**\n细节：重连、换中继不清零", comment: "", role: "agent", ts: "9.000002" }]);
  assert.equal(d.answer(c, "别的"), null);
  const [text2, quotes2] = d.reply(c, "  先调间距\n颜色不动  ", false)!;
  assert.equal(text2, "先调间距\n颜色不动");
  assert.equal(quotes2[0].ts, "9.000002");
  assert.equal(d.reply(c, " ", false), null);
  assert.equal(d.reply(c, "", true)![0], "");
  assert.equal(d.reply({ card: { type: "date" } }, "明天", false), null);
  const tc = textCard(5);
  const [text3, quotes3] = d.reply(tc, "  sk_test_123 ", false)!;
  assert.deepEqual([text3, quotes3[0].ts], ["sk_test_123", "9.000003"]);
  assert.equal(d.reply(tc, " ", false), null);
  assert.equal(d.answer(tc, "sk"), null, "a text card has no options");
});

test("what_waits_in_a_chat_says_the_agents_need_else_its_posts_first_line", () => {
  const me = { id: "u1", email: "me@x.com" };
  const need = { seq: 9, message: { text: "测试版发好了\n你滑一下看看" } };
  const row = { creator: me, agents: [{ key: "k", lastTurn: { declared: "block", need: " 要你在手机上确认滑动 " } }], need };
  assert.deepEqual(d.undecided(row).map((a: J) => d.askOf(row, a, me)), [{ seq: 9, card: false, mine: true, text: "要你在手机上确认滑动" }]);
  // A card, whoever is to decide it.
  const card = { seq: 4, card: { type: "options", options: [{ label: "A" }], assignee: "other@x.com" }, message: { text: "选哪个方案？\n细节" } };
  const carded = { creator: me, agents: [{ key: "k" }], card };
  const asks = d.undecided(carded).map((a: J) => d.askOf(carded, a, me));
  assert.deepEqual(asks, [{ seq: 4, card: true, mine: false, text: "选哪个方案？" }]);
  shape("ChatAsk", asks[0]);
  // None once the viewer let it go, or with nothing asked.
  assert.deepEqual(d.undecided({ creator: me, card: { ...card, dismissed: true } }), []);
  assert.deepEqual(d.undecided({ creator: me }), []);
});

test("legacy_password_card_without_type_is_normalized_and_conforms", () => {
  const legacy = {
    seq: 22,
    ts: "9.000022",
    authorKind: "agent",
    text: "请求使用密码管理器条目「路由器」：登录配置页",
    card: {
      assignee: "owner@x.com",
      password: {
        request: "p_01TEST",
        query: "路由器",
        reason: "登录配置页",
        mode: "env",
        hosts: [],
        owner: "owner@x.com",
        box: "box_1",
      },
    },
  };
  const card = d.ofMessage(legacy);
  assert.equal(card?.type, "password");
  const out = d.inMessages([legacy], undefined);
  shape("MessageCard", out[0].card);
  assert.equal(out[0].card.type, "password");
  assert.equal(out[0].card.passwordAsk?.request, "p_01TEST");

  const malformed = shownMessage({ seq: 23, ts: "9.000023", authorKind: "agent", text: "bad card", card: { foo: "bar" } }, [], { email: "owner@x.com" }, [], [], [], null);
  assert.equal("card" in malformed, false);
});

// The station's approval cards as their station posted them (in Chinese): with option ids, and from before ids.
const mcpCard = (ids: boolean): J => ({
  type: "options",
  options: [
    { ...(ids ? { id: "confirm" } : {}), label: "批准并应用", detail: "立即应用此 MCP 服务变更", action: "close", recommended: true },
    { ...(ids ? { id: "decline" } : {}), label: "拒绝", detail: "取消此次变更", action: "close" },
  ],
  mcpServer: { ask: "mcp_1", action: "upsert", name: "docs" },
});
const retireCard = (kind: string): J => ({
  type: "options",
  options: [
    { id: "confirm", label: "开始迁移", detail: "先传文件", action: "close", recommended: true },
    { id: "decline", label: "先不迁移", detail: "通知 agent，什么都不做", action: "close" },
  ],
  retire: { ask: "r_1", kind, station: "st", name: "Mac", to: "st2", toName: "Linux" },
});
const moveCard = (ids: boolean): J => ({
  type: "options",
  options: [
    { ...(ids ? { id: "confirm" } : {}), label: "全部迁走", detail: "依次迁过去", action: "close", recommended: true },
    { ...(ids ? { id: "decline" } : {}), label: "先不迁", detail: "什么都不迁", action: "close" },
  ],
  move: { ask: "m_1", to: "st2", toName: "Linux" },
});
const inLang = (lang: "zh" | "zh-TW" | "en" | "ja" | "ko", f: () => void) => {
  setCurrent(lang);
  try {
    f();
  } finally {
    setCurrent("zh");
  }
};

test("a_station_approval_cards_options_are_in_the_viewers_language", () => {
  const said: Record<string, [string, string, string, string]> = {
    en: ["Refuse", "Cancel this change", "Approve and apply", "Apply this MCP server change now"],
    ja: ["拒否", "この変更を取り消します", "承認して適用", "この MCP サーバーの変更をすぐに適用します"],
    ko: ["거부", "이 변경을 취소합니다", "승인 후 적용", "이 MCP 서버 변경을 바로 적용합니다"],
    "zh-TW": ["拒絕", "取消此次變更", "核准並套用", "立即套用此 MCP 服務變更"],
    zh: ["拒绝", "取消此次变更", "批准并应用", "立即应用此 MCP 服务变更"],
  };
  for (const [lang, [decline, declineDetail, confirm, confirmDetail]] of Object.entries(said)) {
    for (const ids of [true, false]) {
      inLang(lang as "en", () => {
        const shown = d.cardShown(mcpCard(ids)).options;
        assert.deepEqual(shown, [
          { label: decline, detail: declineDetail, closes: true },
          { label: confirm, detail: confirmDetail, recommended: true, closes: true },
        ], `${lang} ${ids ? "with" : "without"} ids`);
        for (const o of shown) shape("DecisionOption", o);
      });
    }
  }
  inLang("en", () => {
    // (a retirement's two moments word their options apart; its decline's detail is shared)
    assert.deepEqual(d.cardShown(retireCard("start")).options.map((o: J) => [o.label, o.detail]), [["Not now", "Tell the agent; nothing is done"], ["Start moving", "Send the files first while the chats keep working; confirm the hand-over after"]]);
    assert.deepEqual(d.cardShown(retireCard("hand_over")).options.map((o: J) => o.label), ["Not yet", "Pause the chats and hand over"]);
    assert.deepEqual(d.cardShown(retireCard("other")).options.map((o: J) => o.label), ["先不迁移", "开始迁移"], "a retirement of a kind not known stays as posted");
    for (const ids of [true, false]) assert.deepEqual(d.cardShown(moveCard(ids)).options.map((o: J) => [o.label, o.detail]), [["Not now", "Nothing is moved"], ["Move everything", "Each chat, its jobs, accounts and connects go to that station in turn; one that cannot move is said"]]);
  });
  inLang("ja", () => assert.deepEqual(d.cardShown(moveCard(true)).options.map((o: J) => o.label), ["今はしない", "すべて移行"]));
  inLang("ko", () => assert.deepEqual(d.cardShown(retireCard("hand_over")).options.map((o: J) => o.label), ["아직 인계 안 함", "대화 일시 중지 및 인계"]));
  inLang("zh-TW", () => assert.deepEqual(d.cardShown(retireCard("start")).options.map((o: J) => o.label), ["先不遷移", "開始遷移"]));
});

test("only_the_stations_own_approval_options_are_said_again", () => {
  inLang("en", () => {
    // An agent's card (no system field), recommended or not, with or without ids, is shown as its agent wrote it.
    const agent: J = { type: "options", options: [{ id: "confirm", label: "部署", action: "close", recommended: true }, { label: "不部署", action: "close" }] };
    assert.deepEqual(d.cardShown(agent).options, [{ label: "不部署", closes: true }, { label: "部署", recommended: true, closes: true }]);
    // A card from before ids that is not two closing options, one recommended, is not guessed at.
    const three: J = { ...mcpCard(false), options: [...mcpCard(false).options, { label: "再想想", action: "close" }] };
    assert.deepEqual(d.cardShown(three).options.map((o: J) => o.label), ["拒绝", "再想想", "批准并应用"]);
    const none: J = { ...moveCard(false), options: moveCard(false).options.map((o: J) => ({ ...o, recommended: false })) };
    assert.deepEqual(d.cardShown(none).options.map((o: J) => o.label), ["全部迁走", "先不迁"]);
    // An option that does not close is no approval.
    const open: J = { ...mcpCard(true), options: [{ ...mcpCard(true).options[0], action: undefined }, mcpCard(true).options[1]] };
    assert.deepEqual(d.cardShown(open).options.map((o: J) => o.label), ["Refuse", "批准并应用"]);
    assert.equal(d.systemOptionId(open, open.options[0], open.options), null);
    assert.equal(d.systemCardKind({ type: "options", options: [] }), null);
  });
  // (nothing given is written: shared values are frozen)
  const frozen = Object.freeze({ ...mcpCard(true), options: Object.freeze(mcpCard(true).options.map((o: J) => Object.freeze(o))) });
  assert.equal(d.cardShown(frozen).options.length, 2);
});

test("a_picked_approval_option_is_the_cards_own_label_and_id_however_it_was_shown", () => {
  const row = (card: J) => ({ seq: 4, card, message: { seq: 4, ts: "9.000004", text: "批准这个 MCP 变更吗？", authorName: "Claude" } });
  inLang("en", () => {
    const c = row(mcpCard(true));
    const confirm = { label: "批准并应用", shownLabel: "Approve and apply", id: "confirm", closes: true };
    assert.deepEqual(d.resolveOption(c, " Approve and apply "), confirm, "by the words shown");
    assert.deepEqual(d.resolveOption(c, "批准并应用"), confirm, "by the card's own label");
    assert.deepEqual(d.resolveOption(c, "confirm"), confirm, "by its id");
    assert.deepEqual(d.resolveOption(c, "Refuse"), { label: "拒绝", shownLabel: "Refuse", id: "decline", closes: true });
    assert.equal(d.resolveOption(c, "Approve"), null);
    assert.equal(d.resolveOption(c, " "), null);
    assert.equal(d.closes(c, "Approve and apply"), true);
    assert.deepEqual(d.answer(c, "批准并应用")![0], "Approve and apply");
    // From before ids: the recommended of its two closing options confirms.
    assert.deepEqual(d.resolveOption(row(moveCard(false)), "Not now"), { label: "先不迁", shownLabel: "Not now", id: "decline", closes: true });
    assert.deepEqual(d.resolveOption(row(retireCard("hand_over")), "Pause the chats and hand over"), { label: "开始迁移", shownLabel: "Pause the chats and hand over", id: "confirm", closes: true });
    // An agent's card: as written, its own id kept, an option that sends a message not closing.
    const agent = row({ type: "options", options: [{ id: "ship", label: " 部署 " }, { label: "不需要部署", action: "close" }] });
    assert.deepEqual(d.resolveOption(agent, "部署"), { label: "部署", shownLabel: "部署", id: "ship", closes: false });
    assert.deepEqual(d.resolveOption(agent, "不需要部署"), { label: "不需要部署", shownLabel: "不需要部署", closes: true });
    assert.equal(d.closes(agent, "部署"), false);
    assert.equal(d.resolveOption(textCard(5), "sk"), null);
  });
  inLang("ja", () => assert.deepEqual(d.resolveOption(row(mcpCard(true)), "承認して適用")?.label, "批准并应用"));
  inLang("ko", () => assert.deepEqual(d.resolveOption(row(retireCard("start")), "이전 시작")?.id, "confirm"));
  inLang("zh-TW", () => assert.deepEqual(d.resolveOption(row(moveCard(true)), "先不遷")?.id, "decline"));
});

// (the same cards and what they show as pion/client-core's views `chat_password_card_test.pion` holds the Pion core to)
const PLUGIN_CARDS: [string, string][] = [
  [
    '{"type":"plugin","plugin":{"request":"pa_0123456789abcdef0123456789abcdef","ws":"ws-plugins","kind":"install","pluginId":"dev.example.ask","version":"1.2.0","name":"Ask demo","wasmSize":524288,"status":"pending"}}',
    '{"type":"plugin","pluginAsk":{"request":"pa_0123456789abcdef0123456789abcdef","ws":"ws-plugins","kind":"install","pluginId":"dev.example.ask","version":"1.2.0","name":"Ask demo","wasmSize":524288}}',
  ],
  [
    `{"type":"plugin","assignee":"lin@example.com","plugin":{"request":" pa_1 ","ws":"ws-plugins","kind":"reapprove","pluginId":"dev.example.ask","version":"1.2.0","name":"${"名".repeat(22)}","wasmSize":4194305,"status":"pending","outcome":{"status":"approved"}}}`,
    '{"type":"plugin","assignee":"lin@example.com","pluginAsk":{"request":"pa_1","ws":"ws-plugins","kind":"reapprove","pluginId":"dev.example.ask","version":"1.2.0","name":"","wasmSize":0,"status":"approved"}}',
  ],
  ['{"type":"plugin","plugin":{"request":"pa_2","pluginId":"p.q","kind":"other","status":"expired"}}', '{"type":"plugin","pluginAsk":{"request":"pa_2","ws":"","kind":"install","pluginId":"p.q","version":"","name":"","wasmSize":0,"status":"expired"}}'],
  ['{"type":"plugin","plugin":{"request":"pa_3","pluginId":"p.q","status":"weird"}}', '{"type":"plugin","pluginAsk":{"request":"pa_3","ws":"","kind":"install","pluginId":"p.q","version":"","name":"","wasmSize":0}}'],
  ['{"type":"plugin","plugin":{"pluginId":"p.q"}}', '{"type":"plugin"}'],
  [`{"type":"plugin","plugin":{"request":"pa_4","pluginId":"${"p".repeat(65)}"}}`, '{"type":"plugin"}'],
];

test("a plugin ask's card says which plugin, its module's size and how it ended, nothing it may do", () => {
  for (const [raw, shown] of PLUGIN_CARDS) {
    const v = d.cardShown(JSON.parse(raw));
    assert.equal(JSON.stringify(v), shown, raw);
    shape("MessageCard", v);
  }
  // (the same ask twice is one: the earlier card keeps no ask)
  const card = JSON.parse(PLUGIN_CARDS[0]![0]);
  const msgs = [1, 2].map((seq) => ({ seq, ts: `9.00000${seq}`, authorKind: "agent", card }));
  const out = d.inMessages(msgs as J, null, []);
  assert.equal((out[0] as J).card.pluginAsk, undefined);
  assert.equal((out[1] as J).card.pluginAsk.request, "pa_0123456789abcdef0123456789abcdef");
});

test("quick_options_are_a_plain_cards_few_short_answers_the_recommended_last", () => {
  const opts = (labels: J[]) => ({ type: "options", options: labels });
  assert.deepEqual(d.quickOptions(opts([{ label: "合", recommended: true }, { label: " 先不合 " }, { label: "" }])), { labels: ["先不合", "合"] });
  // too many, one too long, none, a text card, a station's approval, an ask of a vault item
  assert.equal(d.quickOptions(opts([1, 2, 3, 4, 5].map((n) => ({ label: `选 ${n}` })))), null);
  assert.equal(d.quickOptions(opts([{ label: "好" }, { label: "x".repeat(d.QUICK_LONGEST + 1) }])), null);
  assert.deepEqual(d.quickOptions(opts([{ label: "x".repeat(d.QUICK_LONGEST) }])), { labels: ["x".repeat(d.QUICK_LONGEST)] });
  assert.equal(d.quickOptions(opts([])), null);
  // (one that says more of itself: its detail with it, read before it is pressed; "" for one that says none)
  assert.deepEqual(d.quickOptions(opts([{ label: "删库", detail: "不可恢复" }, { label: "先不" }])), { labels: ["删库", "先不"], details: ["不可恢复", ""] });
  assert.deepEqual(d.quickOptions(opts([{ label: "好", detail: "  " }])), { labels: ["好"] });
  assert.equal(d.quickOptions({ type: "text" }), null);
  assert.equal(d.quickOptions({ ...opts([{ label: "确认", action: "close", id: "confirm" }]), move: { station: "s" } }), null);
  assert.equal(d.quickOptions({ ...opts([{ label: "同意" }]), vault: { request: "r" } }), null);
  for (const ask of ["password", "signin", "adb", "rig", "plugin", "mcpServer", "retire"]) {
    assert.equal(d.quickOptions({ ...opts([{ label: "同意", detail: "d" }]), [ask]: { id: "x" } }), null, ask);
  }
});

test("a_quick_answers_detail_is_cut_to_its_bar_never_between_a_characters_halves", () => {
  assert.equal(d.quickDetail("x".repeat(d.QUICK_DETAIL)), "x".repeat(d.QUICK_DETAIL));
  const long = d.quickDetail("y".repeat(d.QUICK_DETAIL + 5));
  assert.equal(long, "y".repeat(d.QUICK_DETAIL - 1) + "…");
  assert.equal(long.length, d.QUICK_DETAIL);
  // a character of two halves across the cut is left out whole
  const pair = d.quickDetail("z".repeat(d.QUICK_DETAIL - 2) + "😀😀😀");
  assert.equal(pair, "z".repeat(d.QUICK_DETAIL - 2) + "…");
  assert.ok(!/[\ud800-\udbff]…/.test(pair));
  const recommended = d.quickOptions({ type: "options", options: [{ label: "合", recommended: true, detail: "x".repeat(80) }, { label: "等等" }] });
  assert.deepEqual(recommended, { labels: ["等等", "合"], details: ["", "x".repeat(d.QUICK_DETAIL - 1) + "…"] });
});
