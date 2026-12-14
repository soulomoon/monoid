// still.fail's links as what is written names them (src/refLinks.ts), as every client reads them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markdown, mdForOrigin } from "../src/markdown.ts";
import { adbOfLink, chatOfLink, copiedRef, draftStyles, draftWords, itemAfter, isChatLink, linkTo, mentionLinksIn, parseMentions, personWords, REF_LINK, REF_MARK, screenOfLink, shareLink, splitBy, stationOfLink } from "../src/refLinks.ts";

const runs = (text: string, pattern: RegExp) => splitBy(text, pattern).map((p) => (typeof p === "string" ? p : [...p]));

test("references_are_found_as_the_composer_holds_them_and_as_they_are_sent", () => {
  assert.deepEqual(runs("看 @[修登录] 和 @[x]", REF_MARK), ["看 ", ["@[修登录]", "修登录"], " 和 ", ["@[x]", "x"]]);
  assert.deepEqual(runs("没有引用", REF_MARK), ["没有引用"]);
  const sent = "see [Fix](https://app.still.fail/w/ws/s/st/chats/7) and [Other](https://app.still.fail/o/ws/st/k1).";
  assert.deepEqual(runs(sent, REF_LINK), [
    "see ",
    ["[Fix](https://app.still.fail/w/ws/s/st/chats/7)", "Fix", "https://app.still.fail/w/ws/s/st/chats/7"],
    " and ",
    ["[Other](https://app.still.fail/o/ws/st/k1)", "Other", "https://app.still.fail/o/ws/st/k1"],
    ".",
  ]);
  // A link to anything else is words.
  assert.deepEqual(runs("[x](https://example.com/a)", REF_LINK), ["[x](https://example.com/a)"]);
});

test("a_chats_link_is_its_page_or_its_still_fail_link", () => {
  assert.equal(isChatLink("/w/ws/s/st/chats/7"), true);
  assert.equal(isChatLink("https://app.still.fail/w/ws/s/st/chats/7/?history=k2"), true);
  assert.equal(isChatLink("https://app.still.fail/o/ws/st/k1?history=k2"), true);
  assert.equal(isChatLink("https://app.youdid.wtf/o/ws/st/k1"), true);
  assert.equal(isChatLink("https://app.still.fail/O/ws/st/k1"), false);
  assert.equal(isChatLink("https://app.still.fail/o/a?next=evil.com/b/c"), false);
  assert.equal(isChatLink("https://app.still.fail/o#a/b/c"), false);
  assert.equal(isChatLink("https://app.still.fail/o/w s/st/k"), false);
  assert.equal(isChatLink("https://app.stillfail/o/ws/st/k1"), false);
  assert.equal(isChatLink("https://accounts.google.com/o/oauth2/auth?x=1"), false);
  assert.equal(isChatLink("http://app.still.fail/o/ws/st/k1"), false);
  assert.equal(isChatLink("https://app.still.fail:8443/o/ws/st/k1"), false);
  assert.equal(isChatLink("https://app.still.fail/o/ws/st/k1?service=job_1"), false);
  assert.equal(isChatLink("HTTPS://app.still.fail/o/ws/st/k1?service=preview"), false);
  assert.equal(isChatLink("https://app.still.fail/o/ws/st"), false);
  assert.equal(isChatLink("https://example.com/chats/"), false);
  assert.equal(isChatLink(undefined), false);
});

test("a_chat_is_given_away_by_its_still_fail_link_or_else_its_page", () => {
  const item = { station: "ws/st", session: "ds:C1 x", id: "7" };
  const at = { cloud: "https://app.still.fail/", here: "http://localhost:5173", root: "/w/ws/s/st/" };
  assert.equal(shareLink(item, at), "https://app.still.fail/o/ws/st/ds%3AC1%20x");
  assert.equal(shareLink(item, at, { key: "k 2", entry: 3 }), "https://app.still.fail/o/ws/st/ds%3AC1%20x?history=k%202&entry=3");
  assert.equal(shareLink(item, at, { key: "k2" }), "https://app.still.fail/o/ws/st/ds%3AC1%20x?history=k2");
  // No cloud known, or a station of no workspace: its page here.
  assert.equal(shareLink(item, { ...at, cloud: null }), "http://localhost:5173/w/ws/s/st/chats/7");
  assert.equal(shareLink({ ...item, station: "st", id: "a b" }, { ...at, here: null }), "/w/ws/s/st/chats/a%20b");
});

test("a_link_copied_says_its_title_on_one_line_as_a_reference_is_sent", () => {
  assert.deepEqual(copiedRef("修 [登录]\n问题", "L"), { shown: "修  登录  问题", plain: "[修  登录  问题](L)" });
  assert.deepEqual(copiedRef(" \n", "https://a/o/w/s/k"), { shown: "https://a/o/w/s/k", plain: "[https://a/o/w/s/k](https://a/o/w/s/k)" });
  assert.equal(Array.from(copiedRef("字".repeat(200), "L").shown).length, 120);
});

test("the_chat_station_screen_or_shared_debugging_a_link_names", () => {
  assert.deepEqual(chatOfLink("https://app.still.fail/o/ws/st/ds%3Ak?history=k2&entry=5"), { station: "ws/st", id: "ds:k", history: "?history=k2&entry=5", message: "" });
  assert.deepEqual(chatOfLink("https://app.still.fail/w/ws/s/st/chats/7/"), { station: "ws/st", id: "7", history: "", message: "" });
  // One of its messages, as a notification and 复制消息链接 link it: still the chat, so a chip with its title.
  assert.deepEqual(chatOfLink("https://app.still.fail/o/ws/st/ds%3Ak?message=2"), { station: "ws/st", id: "ds:k", history: "", message: "?message=2" });
  assert.deepEqual(chatOfLink("https://app.still.fail/w/ws/s/st/chats/7/?message=11"), { station: "ws/st", id: "7", history: "", message: "?message=11" });
  assert.equal(chatOfLink("https://app.still.fail/o/ws/st/k?message=0"), null);
  assert.equal(chatOfLink("https://x.com/chats/7"), null);
  assert.equal(chatOfLink("/w/ws/s/st/chats/%E0%A4%A"), null);
  assert.equal(stationOfLink("https://app.still.fail/o/ws/st/k"), "ws/st");
  assert.equal(stationOfLink("/w/ws/s/st/chats/7"), "ws/st");
  assert.equal(stationOfLink("https://x.com/a"), null);
  assert.deepEqual(screenOfLink("https://app.still.fail/w/ws/s/st/screen/s%201"), { station: "ws/st", screen: "s 1" });
  assert.deepEqual(screenOfLink("/w/ws/s/st/screen/1/"), { station: "ws/st", screen: "1" });
  assert.equal(screenOfLink("/w/ws/s/st/screen"), null);
  assert.equal(adbOfLink("/w/ws/s/st/adb"), "ws/st");
  assert.equal(adbOfLink("https://app.still.fail/w/w%20s/s/st/adb/"), "w s/st");
  assert.equal(adbOfLink("/w/ws/s/st/adb/x"), null);
});

test("a person's words in runs: a chat referenced, a web address written bare, a chat's page written bare", () => {
  const page = "https://app.still.fail/w/ws1/s/st1/chats/s-c2";
  assert.deepEqual(personWords(`看 [首页](${page}) 和 https://example.com/a。还有 ${page}`), [
    { text: "看 " },
    { text: "首页", link: page, ref: true, to: { chat: true } },
    { text: " 和 " },
    { text: "https://example.com/a", link: "https://example.com/a" },
    { text: "。还有 " },
    { text: page, link: page, ref: true, to: { chat: true } },
  ]);
  assert.deepEqual(personWords("没有链接"), [{ text: "没有链接" }]);
  // What is being written: a composer's mark a reference to its chat (its link the core's till sent), the rest as above.
  assert.deepEqual(draftWords("看 @[首页] 和 https://example.com/a"), [
    { text: "看 " },
    { text: "首页", ref: true },
    { text: " 和 " },
    { text: "https://example.com/a", link: "https://example.com/a" },
  ]);
  // The few of Markdown's marks a person wrote, read as how a run is set, the marks themselves gone; a link between a
  // pair set as the words round it; a list's item its bullet; a fenced block its code alone.
  assert.deepEqual(personWords("这是**重点**内容，*斜体* 和 ~~删掉~~ 以及 `a_b*c`"), [
    { text: "这是" },
    { text: "重点", b: true },
    { text: "内容，" },
    { text: "斜体", i: true },
    { text: " 和 " },
    { text: "删掉", s: true },
    { text: " 以及 " },
    { text: "a_b*c", code: true },
  ]);
  assert.deepEqual(personWords("***both*** __bold__ _it_"), [{ text: "both", b: true, i: true }, { text: " " }, { text: "bold", b: true }, { text: " " }, { text: "it", i: true }]);
  assert.deepEqual(personWords("**看 https://example.com/a_b 这里**"), [
    { text: "看 ", b: true },
    { text: "https://example.com/a_b", link: "https://example.com/a_b", b: true },
    { text: " 这里", b: true },
  ]);
  assert.deepEqual(personWords("列表：\n- 一\n  * 二 **粗**\n1. 有序"), [
    { text: "列表：\n• 一\n  • 二 ", li: [4, 10] },
    { text: "粗", b: true },
    { text: "\n1. 有序", li: [1] },
  ]);
  // (a mark opens after an item's mark as after a space; what only looks like an item is none)
  assert.deepEqual(personWords("- _斜_"), [{ text: "• ", li: [0] }, { text: "斜", i: true }]);
  assert.deepEqual(personWords("5 - 3 = 2\n1.5 倍\n-x"), [{ text: "5 - 3 = 2\n1.5 倍\n-x" }]);
  assert.deepEqual(personWords("[D1](https://app.stillfail/o/ws/st/k1)"), [
    { text: "[D1](" },
    { text: "https://app.stillfail/o/ws/st/k1", link: "https://app.stillfail/o/ws/st/k1" },
    { text: ")" },
  ]);
  assert.deepEqual(personWords("代码：\n```ts\nconst a = *b*;\n- x\n```\n后面"), [{ text: "代码：\n" }, { text: "const a = *b*;\n- x", pre: true }, { text: "\n后面" }]);
  // Words written with no thought of Markdown stay as written: a mark with no partner on its line, a name's or a
  // path's `_`, `*` in sums and file patterns, a `#`, a fence never closed.
  for (const plain of ["snake_case_name 和 /a/__init__.py", "2*3*4 a * b * c *.ts and *.js", "**未闭合\n下一行**", "# 123 > x 5 - 3 = 2", "~~~ x ~ y", "```\nnever closed", "```\n```"]) assert.deepEqual(personWords(plain), [{ text: plain }]);
  assert.deepEqual(draftWords("@[首页] - hi **@[首页] 粗**"), [{ text: "首页", ref: true }, { text: " - hi " }, { text: "首页", ref: true, b: true }, { text: " 粗", b: true }]);
  // How the field sets what is being written: the marks kept (`mark`), what they mark as its message will be, each
  // stretch where it stands in the words, in order and apart; one mark in another holds both; nothing marked, none.
  const said = (text: string) => draftStyles(text).map((s) => `${text.slice(s.start, s.end)}=${Object.keys(s).filter((k) => k !== "start" && k !== "end").sort().join("+")}`);
  assert.deepEqual(said("这是**重点**和`a_b`"), ["**=mark", "重点=b", "**=mark", "`=mark", "a_b=code", "`=mark"]);
  assert.deepEqual(said("*a **b** c* ~~d~~"), ["*=mark", "a =i", "**=i+mark", "b=b+i", "**=i+mark", " c=i", "*=mark", "~~=mark", "d=s", "~~=mark"]);
  assert.deepEqual(said("x\n```ts\nlet a\n```\n**@[首页] y**"), ["```ts=mark", "let a=code+pre", "```=mark", "**=mark", "@[首页] y=b", "**=mark"]);
  assert.deepEqual(draftStyles("snake_case 和 2*3*4，**没配对"), []);
  assert.deepEqual(draftStyles("这是**重点**")[1], { start: 4, end: 6, b: true });
  assert.deepEqual(said("- 一\n  12) 二 **粗**"), ["- =li", "12) =li", "**=mark", "粗=b", "**=mark"]);
  // A new line after a list's item: the next item's mark put in (a number one more, its indent kept); after an item
  // with no words the list ends, its mark and the break taken out; after any other line, nothing.
  assert.deepEqual(itemAfter("- 一\n", 4), { text: "- 一\n- ", caret: 6 });
  assert.deepEqual(itemAfter("x\n  9. 九\n后", 9), { text: "x\n  9. 九\n  10. 后", caret: 15 });
  assert.deepEqual(itemAfter("- 一\n- \n", 7), { text: "- 一\n", caret: 4 });
  assert.equal(itemAfter("abc\n", 4), null);
  assert.equal(itemAfter("- 一", 3), null);
  // What a link is to, as every client draws it: a screen's, a station's 共享调试, a chat's web service's.
  assert.deepEqual(linkTo("https://app.still.fail/w/ws1/s/st1/screen/browser%3Atab1"), { card: "screen", station: "ws1/st1", screen: "browser:tab1" });
  assert.deepEqual(linkTo("https://app.still.fail/w/ws1/s/st1/terminal/term-1"), { card: "terminal", station: "ws1/st1", terminal: "term-1" });
  assert.deepEqual(linkTo("/w/ws1/s/st1/adb"), { card: "adb", station: "ws1/st1" });
  assert.deepEqual(linkTo("https://app.still.fail/o/ws1/st1/c-1?service=job_1"), { card: "service", station: "ws1/st1", job: "job_1" });
  assert.deepEqual(linkTo("HTTPS://app.still.fail/o/ws1/st1/c-1?service=preview"), { card: "service", station: "ws1/st1", job: "preview" });
  assert.equal(linkTo("https://app.still.fail/O/ws1/st1/c-1"), null);
  assert.deepEqual(linkTo("HTTPS://APP.YOUDID.WTF/o/ws1/st1/c-1"), { chat: true });
  assert.equal(linkTo("https://app.still.fail/o/a?next=evil.com/b/c"), null);
  assert.equal(linkTo("https://app.stillfail/o/ws1/st1/c-1"), null);
  const bad = "https://app.stillfail/o/ws1/st1/c-1";
  assert.deepEqual(personWords(`[D1](${bad})`), [
    { text: "[D1](" },
    { text: bad, link: bad },
    { text: ")" },
  ]);
  const svc = "https://app.still.fail/o/ws1/st1/c-1?service=job_1";
  assert.deepEqual(personWords(`打开 [监控面板](${svc}) 或 ${svc}`), [
    { text: "打开 " },
    { text: "监控面板", link: svc, to: { card: "service", station: "ws1/st1", job: "job_1" } },
    { text: " 或 " },
    { text: svc, link: svc, to: { card: "service", station: "ws1/st1", job: "job_1" } },
  ]);
  assert.equal(linkTo("https://example.com/a"), null);
  // a pull request's or an issue's: its card the rich one
  assert.deepEqual(linkTo("https://github.com/a/b/pull/12?x=1"), { peek: "pull" });
  assert.deepEqual(linkTo("https://github.com/a/b/issues/3#c"), { peek: "issue" });
  assert.equal(linkTo("https://github.com/a/b/pulls"), null);
});

test("a workflow run or a specific attempt in a message opens a rich preview", () => {
  const url = "https://github.com/acme/shop/actions/runs/44147606865";
  assert.deepEqual(linkTo(url), { peek: "run" });
  assert.deepEqual(linkTo(url + "/attempts/2#summary"), { peek: "run" });
  assert.equal(linkTo(url + "/job/123"), null);
});

test("self-hosted /o/ links work with matching origin while mdForOrigin leaves cached trees untouched", () => {
  const selfOrigin = "https://cloud.example.com";
  const selfLink = "https://cloud.example.com/o/other/st/chat%3Ac-1";
  const cloudLink = "https://app.still.fail/o/other/st/chat%3Ac-1";
  const badLink = "https://app.stillfail/o/other/st/chat%3Ac-1";

  assert.equal(isChatLink(selfLink), false);
  assert.equal(isChatLink(selfLink, selfOrigin), true);
  assert.equal(isChatLink(cloudLink, selfOrigin), false);
  assert.equal(isChatLink(cloudLink, "https://app.youdid.wtf"), true);
  assert.equal(isChatLink(badLink, selfOrigin), false);

  assert.equal(parseMentions(`[D1](${selfLink})`, selfOrigin).text, "@D1");
  assert.equal(mentionLinksIn(`[D1](${selfLink})`, selfOrigin).length, 1);
  assert.equal(mentionLinksIn(`[D1](${badLink})`, selfOrigin).length, 0);

  assert.deepEqual(personWords(`[D1](${selfLink})`, selfOrigin), [
    { text: "D1", link: selfLink, ref: true, to: { chat: true } },
  ]);
  assert.deepEqual(personWords(`[D1](${selfLink})`, "https://app.still.fail"), [
    { text: "[D1](" },
    { text: selfLink, link: selfLink },
    { text: ")" },
  ]);

  const rawText = `[self](${selfLink}) and [cloud](${cloudLink})`;
  const cached = markdown(rawText);
  const onCloud = mdForOrigin(cached, "https://app.youdid.wtf");
  assert.equal(onCloud, cached);
  const onSelf = mdForOrigin(cached, selfOrigin);
  assert.notEqual(onSelf, cached);
  assert.equal(JSON.stringify(cached).includes(`"href":"${selfLink}","to":{"chat":true}`), false);
  assert.equal(JSON.stringify(onSelf).includes(`"href":"${selfLink}","to":{"chat":true}`), true);
  assert.equal(JSON.stringify(onSelf).includes(`"href":"${cloudLink}","to":{"chat":true}`), false);
});

test("odd and even escapes agree with parseMentions", () => {
  const token = "[title](https://app.still.fail/w/ws1/s/st1/chats/c2)";
  for (const prefix of ["\\", "\\\\", "\\\\\\"]) {
    const text = prefix + token;
    const runs = personWords(text);
    const count = prefix.length === 2 ? 1 : 0;
    assert.equal(runs.filter((r) => r.ref).length, count);
    assert.equal(parseMentions(text).mentions.length, count);
    assert.equal(runs.map((r) => r.text).join(""), count ? prefix + "title" : text);
  }
});
