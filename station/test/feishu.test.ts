// The Feishu connect: its frames, what its events say, its cards, its threads, its app registration,
// and its surface against Feishu's stand-in (test/feishu-fake.ts), through a hub with scripted runtimes.
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { answeredCard, endedCard, questionCard, textPosts, took } from "../src/feishu/cards.ts";
import { CONTROL, DATA, Parts, decode, encode, header } from "../src/feishu/frame.ts";
import { messageOf, resourceOf } from "../src/feishu/parse.ts";
import { ADDONS, Registrations, encodeAddons } from "../src/feishu/register.ts";
import { NameBook } from "../src/connects/names.ts";
import { MEMBERS_MS } from "../src/connects/surface.ts";
import { FeishuSurface } from "../src/feishu/surface.ts";
import { FeishuThreads } from "../src/feishu/threads.ts";
import { FeishuClient } from "../src/feishu/web.ts";
import { type ChatEvent, markNotice } from "../src/sessions/chat.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { FakeFeishu } from "./feishu-fake.ts";
import { Rig, message, settle } from "./hub-fakes.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";

type Json = any;

const testClock = () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return { clock, adjust: (ms: number) => Effect.runPromise(clock.adjust(`${ms} millis`)), close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
};

test("frames: what is encoded decodes the same, negative ints and headers too; parts are put together once all are in", () => {
  const f = { seqId: 12345678901234n, logId: 7n, service: -3, method: DATA, headers: [["type", "event"], ["message_id", "m1"]] as [string, string][], payload: new Uint8Array([1, 2, 3]), logIdNew: "x" };
  const back = decode(encode(f));
  assert.deepEqual(back, { ...f, payload: new Uint8Array([1, 2, 3]) });
  assert.equal(header(back, "type"), "event");
  const parts = new Parts();
  const part = (seq: number, bytes: number[]) => ({ seqId: 0n, logId: 0n, service: 1, method: DATA, headers: [["message_id", "big"], ["sum", "2"], ["seq", String(seq)]] as [string, string][], payload: new Uint8Array(bytes) });
  assert.equal(parts.add(part(1, [3, 4]), 0), null);
  assert.deepEqual(parts.add(part(0, [1, 2]), 0), new Uint8Array([1, 2, 3, 4]));
  assert.equal(decode(encode({ seqId: 0n, logId: 0n, service: 0, method: CONTROL, headers: [] })).method, CONTROL);
});

test("messages: mentions as names and whether the bot was among them, rich text as Markdown with its images, files, direct messages, a new session asked for", () => {
  const ev = (message: Json, sender: Json = { sender_type: "user", sender_id: { open_id: "ou_ada" } }) => ({ sender, message: { message_id: "om_1", chat_id: "oc_g", chat_type: "group", ...message } });
  const mention = [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot" }];
  const m = messageOf(ev({ message_type: "text", content: JSON.stringify({ text: "@_user_1 看下这个" }), mentions: mention }), "ou_bot")!;
  assert.deepEqual([m.text, m.addressed, m.fresh, m.topic, m.fromBot], ["@Bot 看下这个", true, false, null, false]);
  const bothMentions = [
    { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot" },
    { key: "@_user_2", id: { open_id: "ou_peer" }, name: "PeerBot" },
  ];
  const withPeer = messageOf(ev({ message_type: "text", content: JSON.stringify({ text: "@_user_1 找 @_user_2 看看" }), mentions: bothMentions }), "ou_bot")!;
  assert.deepEqual([withPeer.text, withPeer.addressed], ["@Bot 找 @PeerBot (<at id=ou_peer></at>) 看看", true]);
  assert.equal(messageOf(ev({ message_type: "text", content: JSON.stringify({ text: "随便聊" }) }), "ou_bot")!.addressed, false);
  assert.equal(messageOf(ev({ message_type: "text", content: "{}" }, { sender_type: "app", sender_id: { open_id: "ou_bot" } }), "ou_bot", "cli_mine"), null, "an app's own by open_id");
  assert.equal(messageOf(ev({ message_type: "text", content: "{}" }, { sender_type: "app", sender_id: { app_id: "cli_mine" } }), "ou_bot", "cli_mine"), null, "an app's own by app_id");
  assert.equal(messageOf(ev({ message_type: "text", content: "{}" }, { sender_type: "app", sender_id: { open_id: "ou_peer" } }), "", ""), null, "fail closed when own identity unknown");
  const fromPeer = messageOf(
    ev({ message_type: "text", content: JSON.stringify({ text: "@_user_1 /new" }), mentions: mention }, { sender_type: "app", sender_id: { open_id: "ou_peer", app_id: "cli_peer" } }),
    "ou_bot",
    "cli_mine",
  )!;
  assert.deepEqual([fromPeer.user, fromPeer.text, fromPeer.addressed, fromPeer.fresh, fromPeer.fromBot], ["ou_peer", "@Bot /new", true, false, true]);
  const fromPeerAppOnly = messageOf(
    ev({ message_type: "text", content: JSON.stringify({ text: "@_user_1 hi" }), mentions: mention }, { sender_type: "app", sender_id: { app_id: "cli_peer" } }),
    "ou_bot",
    "cli_mine",
  )!;
  assert.deepEqual([fromPeerAppOnly.user, fromPeerAppOnly.addressed, fromPeerAppOnly.fromBot], ["cli_peer", true, true]);
  const post = messageOf(
    ev({ message_type: "post", content: JSON.stringify({ title: "标题", content: [[{ tag: "text", text: "粗", style: ["bold"] }, { tag: "a", text: "链接", href: "https://x.test" }], [{ tag: "img", image_key: "img_k" }], [{ tag: "code_block", language: "TS", text: "let a = 1\n" }]] }) }),
    "ou_bot",
  )!;
  assert.equal(post.text, "**标题**\n**粗**[链接](https://x.test)\n\n\n```ts\nlet a = 1\n```");
  assert.deepEqual(post.files.map((f) => [f.id, resourceOf(f.url!)]), [["img_k", { type: "image", message: "om_1", key: "img_k" }]]);
  const file = messageOf(ev({ message_type: "file", content: JSON.stringify({ file_key: "fk", file_name: "a.pdf" }) }), "ou_bot")!;
  assert.deepEqual(file.files.map((f) => [f.name, f.url]), [["a.pdf", "feishu:file:om_1:fk"]]);
  const dm = messageOf(ev({ message_type: "text", chat_type: "p2p", content: JSON.stringify({ text: "新会话" }) }), "ou_bot")!;
  assert.deepEqual([dm.addressed, dm.fresh, dm.p2p], [true, true, true]);
  assert.equal(messageOf(ev({ message_type: "sticker", content: "{}" }), "ou_bot")!.text, "[sticker]");
});

test("messages: a peer bot's live event says sender_type \"bot\" (open_id only); a rich text's @ placeholders resolve through mentions; its own echo is dropped", () => {
  // As `im.message.receive_v1` carries a bot's message: `sender_type: "bot"`, no app_id; a post's `at` elements name
  // the `@_user_N` placeholder, the open_id only in the outer `mentions`.
  const live = (sender_id: Json, mentions: Json[], content: Json) => ({
    sender: { sender_type: "bot", sender_id, tenant_key: "tk1" },
    message: { message_id: "om_live", chat_id: "oc_g", chat_type: "group", message_type: "post", content: JSON.stringify(content), mentions },
  });
  const mentions = [
    { key: "@_user_1", id: { open_id: "ou_bot", union_id: "on_bot" }, name: "Bot" },
    { key: "@_user_2", id: { open_id: "ou_other", union_id: "on_other" }, name: "Other" },
  ];
  const content = { title: "", content: [[{ tag: "at", user_id: "@_user_1", user_name: "Bot" }, { tag: "text", text: " 请和 " }, { tag: "at", user_id: "@_user_2", user_name: "" }, { tag: "text", text: " 一起看 /new" }]] };
  const peer = messageOf(live({ open_id: "ou_peer", union_id: "on_peer" }, mentions, content), "ou_bot", "cli_mine")!;
  assert.deepEqual([peer.user, peer.text, peer.addressed, peer.fresh, peer.fromBot], ["ou_peer", "@Bot 请和 @Other (<at id=ou_other></at>) 一起看 /new", true, false, true]);
  // Only the other bot named: not addressed, the other still shown with its tag.
  const elsewhere = messageOf(live({ open_id: "ou_peer" }, [{ ...mentions[1]!, key: "@_user_1" }], { title: "", content: [[{ tag: "at", user_id: "@_user_1", user_name: "Other" }, { tag: "text", text: " 你看" }]] }), "ou_bot", "cli_mine")!;
  assert.deepEqual([elsewhere.text, elsewhere.addressed, elsewhere.fromBot], ["@Other (<at id=ou_other></at>) 你看", false, true]);
  // A text event from a bot is taken as well.
  const said = messageOf(
    { sender: { sender_type: "bot", sender_id: { open_id: "ou_peer", union_id: "on_peer" } }, message: { message_id: "om_t", chat_id: "oc_g", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "@_user_1 hi" }), mentions } },
    "ou_bot",
    "cli_mine",
  )!;
  assert.deepEqual([said.user, said.text, said.addressed, said.fromBot], ["ou_peer", "@Bot hi", true, true]);
  assert.equal(messageOf(live({ open_id: "ou_bot", union_id: "on_bot" }, mentions, content), "ou_bot", "cli_mine"), null, "its own echo");
  assert.equal(messageOf(live({ open_id: "ou_peer" }, mentions, content), "", ""), null, "fail closed when own identity unknown");
  // Only this app's app_id known: a sender named by open_id alone cannot be told from this bot's own echo.
  assert.equal(messageOf(live({ open_id: "ou_bot", union_id: "on_bot" }, mentions, content), "", "cli_mine"), null, "own echo, own open_id unknown");
  assert.equal(messageOf(live({ open_id: "ou_peer", union_id: "on_peer" }, mentions, content), "", "cli_mine"), null, "peer by open_id, own open_id unknown");
  // Only this bot's open_id known: a sender named by app_id alone cannot be told either.
  const appOnly = (app_id: string) => ({ ...live({}, mentions, content), sender: { sender_type: "app", sender_id: { app_id } } });
  assert.equal(messageOf(appOnly("cli_mine"), "ou_bot", ""), null, "own app_id, own app_id unknown");
  assert.equal(messageOf(appOnly("cli_peer"), "ou_bot", ""), null, "peer app_id, own app_id unknown");
  assert.equal(messageOf(appOnly("cli_peer"), "ou_bot", "cli_mine")!.user, "cli_peer", "peer app_id with own app_id known");
  assert.equal(messageOf({ ...live({ open_id: "ou_peer" }, mentions, content), sender: { sender_type: "system", sender_id: { open_id: "ou_peer" } } }, "ou_bot", "cli_mine"), null, "other sender types");
  // A person's post with the same placeholders resolves the same way.
  const person = messageOf({ ...live({}, mentions, content), sender: { sender_type: "user", sender_id: { open_id: "ou_ada" } } }, "ou_bot")!;
  assert.deepEqual([person.text, person.addressed, person.fresh, person.fromBot], ["@Bot 请和 @Other (<at id=ou_other></at>) 一起看 /new", true, false, false]);
});

test("cards: long text in several rich-text messages, mentions as md writes them; a question's buttons with the recommended one last and filled, a text card's field", () => {
  const long = textPosts(`${"字".repeat(5000)}\n\n${"字".repeat(5000)}`);
  assert.equal(long.length, 2);
  assert.deepEqual(JSON.parse(textPosts("<at id=ou_ada></at> 好了\n\n| a |\n|---|\n| 1 |")[0]!), {
    zh_cn: { content: [[{ tag: "md", text: '<at user_id="ou_ada"></at> 好了\n\n| a |\n|---|\n| 1 |' }]] },
  });
  const q = questionCard("选一个", { type: "options", options: [{ label: "合并", recommended: true }, { label: "先不", detail: "留着分支" }] }, "om_t", "zh");
  const buttons = q.body.elements.filter((e: Json) => e.tag === "button");
  assert.deepEqual(buttons.map((b: Json) => [b.text.content, b.type, b.behaviors[0].value]), [
    ["先不", "default", { sf: "answer", t: "om_t", l: "先不" }],
    ["合并", "primary_filled", { sf: "answer", t: "om_t", l: "合并" }],
  ]);
  const t = questionCard("写个名字", { type: "text", placeholder: "名字" }, "om_t", "zh");
  // One to write: no form, an orange header marking it as a question, answered by a reply.
  assert.deepEqual([t.header.title.content, t.header.template], ["✍️ 需要你回答", "orange"]);
  assert.deepEqual(t.body.elements.map((e: Json) => e.content), ["写个名字", "<font color='grey'>直接回复作答 · 名字</font>"]);
  assert.equal(took(125_000, "zh"), "2 分 5 秒");
  const ans = answeredCard("合并吗", "Ada", "合并", "zh");
  assert.equal(ans.header.template, "green");
  const end = endedCard("合并吗", "这张卡已关闭");
  assert.equal(end.header.template, "grey");
  assert.equal(end.header.title.content, "这张卡已关闭");
});

test("registration: the link carries what the app is to get; asked until its id and secret come; denied ends it", async () => {
  const t = testClock();
  const polls: Json[] = [];
  let answer: Json = { error: "authorization_pending" };
  const reg = new Registrations({
    clock: t.clock,
    post: async (domain, form) => {
      if (form.action === "init") return { supported_auth_methods: ["client_secret"] };
      if (form.action === "begin") return { device_code: "dc", verification_uri_complete: "https://accounts.feishu.cn/x?user_code=AB", interval: 5, expires_in: 600 };
      polls.push([domain, form]);
      return answer;
    },
  });
  try {
    const r = await reg.begin("a@x.test", "feishu", "Codex 机器人");
    const url = new URL(r.url);
    assert.equal(url.searchParams.get("user_code"), "AB");
    assert.equal(url.searchParams.get("name"), "Codex 机器人");
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(url.searchParams.get("addons")!, "base64url")).toString()), ADDONS);
    assert.ok(ADDONS.scopes.tenant.includes("im:message.group_at_msg.include_bot:readonly"));
    assert.ok(ADDONS.scopes.tenant.includes("im:message.group_msg.include_bot:read"));
    assert.equal((await encodeAddons({ a: 1 })).includes("="), false);
    await t.adjust(5000);
    await settle();
    assert.equal(reg.get(r.id)!.state, "waiting");
    answer = { client_id: "cli_new", client_secret: "sec", user_info: { open_id: "ou_me" } };
    await t.adjust(5000);
    await settle();
    assert.equal(reg.get(r.id)!.state, "done");
    assert.equal(await reg.complete(r.id, "b@x.test", "", async () => "wrong"), null, "only its maker's");
    assert.equal(await reg.complete(r.id, "a@x.test", "", async (made) => {
      assert.deepEqual(made.app, { appId: "cli_new", appSecret: "sec", openId: "ou_me" });
      return "saved";
    }), "saved");
    const again = await reg.begin("a@x.test", "feishu", null);
    answer = { error: "access_denied" };
    await t.adjust(5000);
    await settle();
    assert.equal(reg.get(again.id)!.state, "denied");
    assert.equal(polls.length, 3);
  } finally {
    await reg.close();
    await t.close();
  }
});

test("registration: a temporary save failure is retried with the same app while the station stays up", async () => {
  const t = testClock();
  let attempts = 0;
  const reg = new Registrations({ clock: t.clock, post: async (_domain, form) =>
    form.action === "init" ? { supported_auth_methods: ["client_secret"] }
      : form.action === "begin" ? { device_code: "dc", verification_uri_complete: "https://accounts.feishu.cn/x", interval: 5 }
      : { client_id: "cli_new", client_secret: "sec" },
  });
  reg.start(async (r) => {
    assert.equal(r.app?.appId, "cli_new");
    if (++attempts === 1) throw new Error("temporary failure");
    return "my-connect";
  });
  try {
    const viewer = { sub: "s", email: "a@x.test", name: "A", role: "owner", workspace: "w", device: "d" };
    const r = await reg.begin(viewer.email, "feishu", null, { viewer, lang: "zh", input: { bind: { runtime: "claude" } } }, viewer.workspace);
    await t.adjust(5000);
    await settle();
    assert.equal(attempts, 1);
    assert.equal(reg.get(r.id)?.app?.appSecret, "sec");
    await t.adjust(5000);
    await settle();
    assert.equal(attempts, 2);
    assert.deepEqual([reg.get(r.id)?.connectId, reg.get(r.id)?.app], ["my-connect", null]);
  } finally {
    await reg.close();
    await t.close();
  }
});

/// A surface on Feishu's stand-in, with its threads in a temporary directory.
async function surfaceRig(o: { topics?: boolean; threadMode?: boolean; directThreads?: boolean; names?: boolean; before?: (threads: FeishuThreads, fake: FakeFeishu) => void; held?: Promise<void> } = {}) {
  const fake = await FakeFeishu.start();
  if (o.topics) fake.answer("GET /open-apis/im/v1/chats/oc_t", { code: 0, data: { name: "话题群", chat_mode: "group", group_message_type: "thread" } });
  const dir = mkdtempSync(join(tmpdir(), "fs-"));
  const t = testClock();
  const threads = new FeishuThreads(join(dir, "threads.json"));
  o.before?.(threads, fake);
  const book = o.names ? new NameBook(join(dir, "names.json"), { clock: t.clock }) : null;
  const surface = new FeishuSurface({ connect: "fs", appId: "cli_test", appSecret: "s", domain: "feishu", threads, threadMode: o.threadMode, directThreads: o.directThreads, book, client: new FeishuClient("cli_test", "s", "feishu", fake.base), clock: t.clock });
  const events: ChatEvent[] = [];
  await surface.start(async (e) => {
    events.push(e);
    await o.held;
  });
  await fake.until("connected", () => surface.socket().connected);
  return {
    fake, surface, events, threads, t,
    close: async () => {
      await surface.stop();
      await book?.close();
      await threads.written();
      await fake.close();
      await t.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("surface: the first @ begins the chat's conversation, the rest of the chat follows it without @, a new session begins another; events are acknowledged once kept", async () => {
  const r = await surfaceRig();
  try {
    assert.equal(r.surface.botUserId(), "ou_bot");
    const first = r.fake.message({ id: "om_a", text: "帮我看看", at: true });
    await r.fake.until("acked", () => r.fake.ack(first) !== undefined);
    assert.deepEqual(r.fake.ack(first), { code: 200 });
    r.fake.message({ id: "om_b", text: "补充一句" });
    r.fake.message({ id: "om_c", text: "新会话", at: true });
    r.fake.message({ id: "om_d", text: "接着说" });
    await r.fake.until("all four", () => r.events.length === 4);
    const said = r.events.map((e) => (e.type === "message" ? [e.message.threadTs, e.message.ts, e.message.addressed] : null));
    assert.deepEqual(said, [
      ["om_a", "om_a", true],
      ["om_a", "om_b", false],
      ["om_c", "om_c", true],
      ["om_c", "om_d", false],
    ]);
    assert.equal(r.threads.current("fs", "oc_g"), "om_c");
    // Chatter before anyone @s the bot begins nothing.
    r.fake.message({ id: "om_x", chat: "oc_other", text: "闲聊" });
    await r.fake.until("heard", () => r.events.length === 5);
    assert.equal(r.threads.current("fs", "oc_other"), null);
    // Peer bot @mention is accepted with fromBot: true; own app echo is still dropped.
    r.fake.event("im.message.receive_v1", {
      sender: { sender_id: { open_id: "ou_peer", app_id: "cli_peer" }, sender_type: "app", tenant_key: "tk1" },
      message: {
        message_id: "om_peer_bot",
        chat_id: "oc_g",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 你好" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Codex 机器人" }],
      },
    });
    r.fake.event("im.message.receive_v1", {
      sender: { sender_id: { app_id: "cli_test" }, sender_type: "app", tenant_key: "tk1" },
      message: { message_id: "om_own_echo", chat_id: "oc_g", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "own" }) },
    });
    await r.fake.until("peer bot heard", () => r.events.length === 6);
    const peerEv = r.events[5]!;
    assert.equal(peerEv.type, "message");
    if (peerEv.type === "message") {
      assert.deepEqual([peerEv.message.ts, peerEv.message.user, peerEv.message.addressed, peerEv.message.fromBot], ["om_peer_bot", "ou_peer", true, true]);
    }
    // A live bot event says sender_type "bot" with only its open_id: taken; this bot's own such echo is dropped.
    r.fake.event("im.message.receive_v1", {
      sender: { sender_id: { open_id: "ou_bot", union_id: "on_bot" }, sender_type: "bot", tenant_key: "tk1" },
      message: { message_id: "om_own_live", chat_id: "oc_g", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "own" }) },
    });
    r.fake.event("im.message.receive_v1", {
      sender: { sender_id: { open_id: "ou_peer", union_id: "on_peer" }, sender_type: "bot", tenant_key: "tk1" },
      message: {
        message_id: "om_peer_live",
        chat_id: "oc_g",
        chat_type: "group",
        message_type: "post",
        content: JSON.stringify({ title: "", content: [[{ tag: "at", user_id: "@_user_1", user_name: "Codex 机器人" }, { tag: "text", text: " 帮看下" }]] }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot", union_id: "on_bot" }, name: "Codex 机器人" }],
      },
    });
    await r.fake.until("live peer bot heard", () => r.events.length === 7);
    const liveEv = r.events[6]!;
    assert.equal(liveEv.type, "message");
    if (liveEv.type === "message") {
      assert.deepEqual([liveEv.message.ts, liveEv.message.user, liveEv.message.addressed, liveEv.message.fromBot], ["om_peer_live", "ou_peer", true, true]);
    }
  } finally {
    await r.close();
  }
});

test("surface: stopping it (a move) waits for what it is taking, conversations begun one after another kept to the last; after, nothing is taken or begun", async () => {
  const gate = Promise.withResolvers<void>();
  const r = await surfaceRig({ held: gate.promise });
  try {
    r.fake.message({ id: "om_r1", text: "开始", at: true });
    await r.fake.until("first held", () => r.events.length === 1);
    r.fake.message({ id: "om_r2", text: "新会话", at: true });
    await r.fake.until("second held", () => r.events.length === 2);
    r.fake.message({ id: "om_r3", text: "新会话", at: true });
    await r.fake.until("third held", () => r.events.length === 3);
    let stopped = false;
    const stopping = r.surface.stop().then(() => void (stopped = true));
    await settle();
    assert.equal(stopped, false, "waits for what it is taking");
    gate.resolve();
    await stopping;
    assert.equal(r.threads.current("fs", "oc_g"), "om_r3", "the last conversation begun kept");
    await assert.rejects(r.surface.take({ header: { event_type: "im.message.receive_v1" } }, async () => {}), /stopped/);
    await assert.rejects(r.surface.begin("oc_g", "hi"), /stopped/);
    assert.equal(r.threads.current("fs", "oc_g"), "om_r3", "nothing written after");
  } finally {
    gate.resolve();
    await r.close();
  }
});

test("surface: stopping it as it reads what was said while away waits for the message it is taking, reads no more, and keeps its position there", async () => {
  const gate = Promise.withResolvers<void>();
  const r = await surfaceRig({
    held: gate.promise,
    before: (threads, fake) => {
      threads.begin("fs", "oc_g", "om_a");
      threads.heard("fs", "oc_g", 1_000_000);
      const said = (id: string, at: number) => ({ message_id: id, chat_id: "oc_g", create_time: String(at), msg_type: "text", body: { content: JSON.stringify({ text: id }) }, sender: { id: "ou_ada", sender_type: "user" } });
      fake.answer("GET /open-apis/im/v1/messages", () => ({ code: 0, data: { has_more: false, items: [said("om_away1", 1_000_100), said("om_away2", 1_000_200)] } }));
    },
  });
  try {
    await r.fake.until("first held", () => r.events.length === 1);
    const stopping = r.surface.stop();
    gate.resolve();
    await stopping;
    assert.deepEqual(r.events.map((e) => (e.type === "message" ? e.message.ts : null)), ["om_away1"], "no more read once stopped");
    // (its run cut short: kept just before the last it took, so the connection that runs it next reads on from there,
    // the store keeping each message once, and none after it skipped)
    assert.deepEqual(r.threads.conversations("fs"), [["oc_g", 1_000_099]], "read on from there by the connection that runs it next");
  } finally {
    gate.resolve();
    await r.close();
  }
});

test("surface: what was said in a conversation's chat while the station was away is read once it connects", async () => {
  const r = await surfaceRig({
    before: (threads, fake) => {
      threads.begin("fs", "oc_g", "om_a");
      threads.heard("fs", "oc_g", 1_000_000);
      fake.answer("GET /open-apis/im/v1/messages", (s: Json) => ({
        code: 0,
        data: {
          has_more: false,
          items:
            s.query.container_id === "oc_g" && s.query.start_time === "1000"
              ? [
                  { message_id: "om_old", chat_id: "oc_g", create_time: "1000000", msg_type: "text", body: { content: JSON.stringify({ text: "已经听过" }) }, sender: { id: "ou_ada", sender_type: "user" } },
                  { message_id: "om_away", chat_id: "oc_g", create_time: "1000500", msg_type: "text", body: { content: JSON.stringify({ text: "@_user_1 不在时说的" }) }, sender: { id: "ou_ada", sender_type: "user" }, mentions: [{ key: "@_user_1", id: "ou_bot", name: "Bot" }] },
                  { message_id: "om_mine", chat_id: "oc_g", create_time: "1000600", msg_type: "interactive", body: { content: "{}" }, sender: { id: "cli_test", sender_type: "app" } },
                ]
              : [],
        },
      }));
    },
  });
  try {
    await r.fake.until("caught up", () => r.events.length === 1);
    const e = r.events[0]!;
    assert.deepEqual(e.type === "message" ? [e.message.threadTs, e.message.ts, e.message.text, e.message.addressed] : null, ["om_a", "om_away", "@Bot 不在时说的", true]);
    assert.deepEqual(r.threads.conversations("fs"), [["oc_g", 1_000_500]]);
  } finally {
    await r.close();
  }
});

test("surface: a topic group's topics are conversations of their own, answered in the topic", async () => {
  const r = await surfaceRig({ topics: true });
  try {
    r.fake.message({ id: "om_q", chat: "oc_t", text: "问题", at: true, thread: "omt_1", root: "om_root" });
    await r.fake.until("heard", () => r.events.length === 1);
    assert.equal(r.events[0]!.type === "message" && r.events[0]!.message.threadTs, "omt_1");
    await r.surface.post({ channel: "oc_t", threadTs: "omt_1" }, "答案", []);
    const reply = r.fake.calls("POST", "/open-apis/im/v1/messages/om_root/reply");
    assert.equal(reply.length, 1);
    assert.equal(reply[0]!.body.reply_in_thread, true);
    assert.deepEqual([reply[0]!.body.msg_type, JSON.parse(reply[0]!.body.content).zh_cn.content[0][0].text], ["post", "答案"]);
  } finally {
    await r.close();
  }
});

test("surface: thread mode: an @ begins a thread answered in it, a thread goes by its first message, and what calls nobody is no one's", async () => {
  const r = await surfaceRig({ threadMode: true });
  try {
    r.fake.message({ id: "om_a", text: "看看", at: true });
    r.fake.message({ id: "om_b", text: "闲聊" });
    r.fake.message({ id: "om_c", text: "接着说", thread: "omt_1", root: "om_a" });
    await r.fake.until("heard", () => r.events.length === 3);
    assert.deepEqual(r.events.map((e) => (e.type === "message" ? e.message.threadTs : null)), ["om_a", "om_b", "om_a"]);
    assert.equal(r.threads.current("fs", "oc_g"), null, "the group has no conversation of its own");
    await r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "答案", []);
    const reply = r.fake.calls("POST", "/open-apis/im/v1/messages/om_a/reply");
    assert.equal(reply.length, 1);
    assert.equal(reply[0]!.body.reply_in_thread, true);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").length, 0);
    r.fake.message({ id: "om_d", text: "私聊", p2p: true });
    await r.fake.until("direct", () => r.events.length === 4);
    await r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "仍在 thread", []);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_a/reply").length, 2);
    r.fake.answer("GET /open-apis/im/v1/messages/om_a", { code: 0, data: { items: [{ message_id: "om_a", thread_id: "omt_1" }] } });
    r.fake.answer("GET /open-apis/im/v1/messages", { code: 0, data: { items: [], has_more: false } });
    assert.deepEqual(await r.surface.history({ channel: "oc_g", threadTs: "om_a" }, "om_c", 10), []);
    assert.equal(r.fake.calls("GET", "/open-apis/im/v1/messages").at(-1)!.query.container_id, "omt_1");
  } finally {
    await r.close();
  }
});

test("surface: a direct chat's threads: each message outside a thread begins one, answered in it; a reply in it goes on there", async () => {
  const r = await surfaceRig({ directThreads: true });
  try {
    r.fake.message({ id: "om_a", chat: "oc_dm", text: "看看", p2p: true });
    r.fake.message({ id: "om_b", chat: "oc_dm", text: "另一件事", p2p: true });
    r.fake.message({ id: "om_c", chat: "oc_dm", text: "接着说", p2p: true, thread: "omt_1", root: "om_a" });
    await r.fake.until("heard", () => r.events.length === 3);
    assert.deepEqual(r.events.map((e) => (e.type === "message" ? [e.message.threadTs, e.message.addressed] : null)), [["om_a", true], ["om_b", true], ["om_a", true]]);
    assert.equal(r.threads.current("fs", "oc_dm"), null, "the direct chat has no conversation of its own");
    await r.surface.post({ channel: "oc_dm", threadTs: "om_a" }, "答案", []);
    const reply = r.fake.calls("POST", "/open-apis/im/v1/messages/om_a/reply");
    assert.equal(reply.length, 1);
    assert.equal(reply[0]!.body.reply_in_thread, true);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").length, 0);
    // A group's words stay the group's conversation: the switch is the direct chats' alone.
    r.fake.message({ id: "om_g", text: "群里", at: true });
    await r.fake.until("group", () => r.events.length === 4);
    assert.equal(r.threads.current("fs", "oc_g"), "om_g");
  } finally {
    await r.close();
  }
});

test("surface: thread mode: an @ quoting a message from the chat begins a thread of its own, answered under the reply, not the quoted message", async () => {
  const r = await surfaceRig({ threadMode: true });
  try {
    r.fake.message({ id: "om_old", text: "旧讨论" });
    // Quoting from the chat itself: Feishu gives the quoted message as parent and root, and no thread.
    r.fake.message({ id: "om_q", text: "这是什么意思", at: true, parent: "om_old" });
    // Quoting a message that is a thread's first message, from the chat (not inside that thread): still the chat's.
    r.fake.message({ id: "om_q2", text: "这个呢", at: true, parent: "om_t", root: "om_t" });
    // A reply inside a thread (it quotes, and has the thread): that thread's.
    r.fake.message({ id: "om_in", text: "接着说", at: true, parent: "om_q", thread: "omt_q", root: "om_q" });
    await r.fake.until("heard", () => r.events.length === 4);
    assert.deepEqual(r.events.map((e) => (e.type === "message" ? [e.message.threadTs, e.message.quoted ?? null] : null)), [
      ["om_old", null],
      ["om_q", "om_old"],
      ["om_q2", "om_t"],
      ["om_q", "om_q"],
    ]);
    await r.surface.post({ channel: "oc_g", threadTs: "om_q" }, "答案", []);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_q/reply").length, 1);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_q/reply")[0]!.body.reply_in_thread, true);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_old/reply").length, 0);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").length, 0);
  } finally {
    await r.close();
  }
});

test("surface: a direct chat's threads: a message quoting one from the chat begins a thread of its own; a reply in a thread goes on there", async () => {
  const r = await surfaceRig({ directThreads: true });
  try {
    r.fake.message({ id: "om_a", chat: "oc_dm", text: "看看", p2p: true });
    r.fake.message({ id: "om_q", chat: "oc_dm", text: "这条呢", p2p: true, parent: "om_a" });
    r.fake.message({ id: "om_c", chat: "oc_dm", text: "接着说", p2p: true, parent: "om_a", thread: "omt_1", root: "om_a" });
    await r.fake.until("heard", () => r.events.length === 3);
    assert.deepEqual(r.events.map((e) => (e.type === "message" ? [e.message.threadTs, e.message.quoted ?? null] : null)), [
      ["om_a", null],
      ["om_q", "om_a"],
      ["om_a", "om_a"],
    ]);
    await r.surface.post({ channel: "oc_dm", threadTs: "om_q" }, "答案", []);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_q/reply").length, 1);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_a/reply").length, 0);
  } finally {
    await r.close();
  }
});

test("surface: without its threads a direct chat is one conversation, answered in the chat", async () => {
  const r = await surfaceRig({ threadMode: true });
  try {
    r.fake.message({ id: "om_a", chat: "oc_dm", text: "看看", p2p: true });
    r.fake.message({ id: "om_b", chat: "oc_dm", text: "接着说", p2p: true });
    await r.fake.until("heard", () => r.events.length === 2);
    assert.deepEqual(r.events.map((e) => (e.type === "message" ? e.message.threadTs : null)), ["om_a", "om_a"]);
    await r.surface.post({ channel: "oc_dm", threadTs: "om_a" }, "答案", []);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_a/reply").length, 0);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").length, 1);
  } finally {
    await r.close();
  }
});

test("surface: outside thread mode a group's thread is the group's conversation, answered in the group", async () => {
  const r = await surfaceRig();
  try {
    r.fake.message({ id: "om_a", text: "看看", at: true });
    r.fake.message({ id: "om_c", text: "接着说", thread: "omt_1", root: "om_a" });
    await r.fake.until("heard", () => r.events.length === 2);
    assert.deepEqual(r.events.map((e) => (e.type === "message" ? e.message.threadTs : null)), ["om_a", "om_a"]);
    await r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "答案", []);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").length, 1);
  } finally {
    await r.close();
  }
});

test("surface: a turn for a message that called nobody shows no card until the agent does something, and a card is never taken back: it ends saying the turn is done (FB-145)", async () => {
  const r = await surfaceRig();
  try {
    const cards = () => r.fake.calls("POST", "/open-apis/im/v1/messages").length;
    const recalls = () => r.fake.calls("DELETE", /^\/open-apis\/im\/v1\/messages\//).length;
    const done = () => r.fake.calls("PUT", /^\/open-apis\/cardkit\/v1\/cards\//).length;
    const here = { channel: "oc_g", threadTs: "om_a" };
    r.fake.message({ id: "om_a", text: "看看", at: true });
    r.fake.message({ id: "om_b", text: "闲聊" });
    await r.fake.until("heard", () => r.events.length === 2);
    // Only thought and read the chat, said nothing: no card at all.
    r.surface.working(here, "om_b", "正在思考…", null);
    await settle();
    await r.t.adjust(1000);
    r.surface.working(here, "om_b", "正在读取对话…", null);
    await settle();
    await r.t.adjust(1000);
    r.surface.working(here, "om_b", "", null);
    await settle();
    assert.equal(cards(), 0);
    // It went to work, then said nothing: the card went up, and stays, saying the turn is over (Feishu leaves
    // 「撤回了一条消息」 in the chat for each one taken back).
    await r.t.adjust(1000);
    r.surface.working(here, "om_b", "正在运行命令…", null);
    await r.fake.until("card made", () => cards() === 1);
    await r.t.adjust(1000);
    r.surface.working(here, "om_b", "", null);
    await r.fake.until("said done", () => done() === 1);
    assert.equal(recalls(), 0, "never taken back");
    assert.equal(JSON.stringify(r.fake.calls("PUT", /^\/open-apis\/cardkit\/v1\/cards\//)[0]!.body).includes("完成"), true, "the card says the turn is done");
    // It said something: no card for thinking, and none left to change.
    await r.t.adjust(1000);
    r.surface.working(here, "om_b", "正在思考…", null);
    await settle();
    await r.surface.post(here, "补一句", []);
    await r.t.adjust(1000);
    r.surface.working(here, "om_b", "", null);
    await settle();
    assert.equal(done(), 1);
    assert.equal(cards(), 2, "the card before, and what it said");
    // Called by an @: the card at once; it ends saying the turn is over, though the agent said nothing.
    await r.t.adjust(1000);
    r.fake.answer("POST /open-apis/im/v1/messages", { code: 0, data: { message_id: "om_at" } });
    r.surface.working(here, "om_a", "正在思考…", null);
    await r.fake.until("card at once", () => cards() === 3);
    await r.t.adjust(1000);
    r.surface.working(here, "om_a", "", null);
    await r.fake.until("said done again", () => done() === 2);
    assert.equal(recalls(), 0, "never taken back");
  } finally {
    await r.close();
  }
});

test("surface: a post with replyTo goes under that message, in its thread; one without stays where the conversation is", async () => {
  const r = await surfaceRig();
  try {
    r.fake.message({ id: "om_a", text: "看看", at: true });
    r.fake.message({ id: "om_b", text: "补充" });
    await r.fake.until("heard", () => r.events.length === 2);
    await r.surface.post({ channel: "oc_g", threadTs: "om_a", replyTo: "om_b" }, "在话题里", []);
    const under = r.fake.calls("POST", "/open-apis/im/v1/messages/om_b/reply");
    assert.equal(under.length, 1);
    assert.equal(under[0]!.body.reply_in_thread, true);
    await r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "在群里", []);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").length, 1);
    assert.equal(r.fake.calls("POST", /\/reply$/).length, 1);
  } finally {
    await r.close();
  }
});

test("surface: turns woken by no one's message here (a letter, a notice), after one an @ called, show no card and recall none (FB-61)", async () => {
  const r = await surfaceRig();
  try {
    const cards = () => r.fake.calls("POST", "/open-apis/im/v1/messages").length;
    const recalls = () => r.fake.calls("DELETE", /^\/open-apis\/im\/v1\/messages\//).length;
    const here = { channel: "oc_g", threadTs: "om_a" };
    r.fake.message({ id: "om_a", text: "带五个子会话干活", at: true });
    await r.fake.until("heard", () => r.events.length === 1);
    // Called by an @: its card at once, and it answered.
    r.surface.working(here, "om_a", "正在思考…", null);
    await r.fake.until("card at once", () => cards() === 1);
    await r.surface.post(here, "开工", []);
    await r.t.adjust(1000);
    r.surface.working(here, "om_a", "", null);
    await r.fake.until("done", () => r.fake.calls("PUT", /^\/open-apis\/cardkit\/v1\/cards\//).length === 1);
    assert.equal(cards(), 2, "the card, and what it said");
    // Woken again and again by what no one said here (a sub-chat's letter, a station notice, none at all), each doing
    // more than think and read, each ending with chat_state alone: no card goes up, none is taken back.
    for (const woke of ["letter-1", null, "om_notice", "letter-2", null]) {
      await r.t.adjust(1000);
      r.surface.working(here, woke, "正在思考…", null);
      await settle();
      await r.t.adjust(1000);
      r.surface.working(here, woke, "正在编辑文件…", null);
      await settle();
      await r.t.adjust(1000);
      r.surface.working(here, woke, "正在给另一个对话写信…", null);
      await settle();
      await r.t.adjust(1000);
      r.surface.working(here, woke, "", null);
      await settle();
    }
    assert.equal(cards(), 2, "no card for a turn no one here called");
    assert.equal(recalls(), 0, "nothing recalled: no 「消息已撤回」 left in the topic");
    // Someone @s it again: its card at once as ever.
    r.fake.answer("POST /open-apis/im/v1/messages", { code: 0, data: { message_id: "om_card2" } });
    r.fake.message({ id: "om_c", text: "进度？", at: true });
    await r.fake.until("heard again", () => r.events.length === 2);
    await r.t.adjust(1000);
    r.surface.working(here, "om_c", "正在思考…", null);
    await r.fake.until("card at once again", () => cards() === 3);
  } finally {
    await r.close();
  }
});

test("surface: a card whose turn got only a station notice ends saying done too, never taken back (FB-145)", async () => {
  const r = await surfaceRig();
  try {
    const cards = () => r.fake.calls("POST", "/open-apis/im/v1/messages").length;
    const recalls = () => r.fake.calls("DELETE", /^\/open-apis\/im\/v1\/messages\//).length;
    const done = () => r.fake.calls("PUT", /^\/open-apis\/cardkit\/v1\/cards\//).length;
    const here = { channel: "oc_g", threadTs: "om_a" };
    r.fake.message({ id: "om_a", text: "看看", at: true });
    await r.fake.until("heard", () => r.events.length === 1);
    // Called by an @: its card at once; the station posts a notice of its own (a failure, a switch) and the turn ends.
    // (A start its account's cap queues says nothing of working, so it opens no card at all: sessions_actors `say`.)
    r.fake.answer("POST /open-apis/im/v1/messages", { code: 0, data: { message_id: "om_card" } });
    r.surface.working(here, "om_a", "正在思考…", null);
    await r.fake.until("card at once", () => cards() === 1);
    await r.surface.post(here, markNotice("⚠️ 已切换账号"), []);
    await r.t.adjust(1000);
    r.surface.working(here, "om_a", "", null);
    await r.fake.until("its end shown", () => done() === 1);
    assert.equal(recalls(), 0, "never taken back");
    // The next turn's card, the agent answering, ends the same.
    await r.t.adjust(1000);
    r.fake.answer("POST /open-apis/im/v1/messages", { code: 0, data: { message_id: "om_card2" } });
    r.surface.working(here, "om_a", "正在思考…", null);
    await r.fake.until("card again", () => cards() === 3);
    await r.surface.post(here, "好了", []);
    await r.t.adjust(1000);
    r.surface.working(here, "om_a", "", null);
    await r.fake.until("done", () => done() === 2);
    assert.equal(recalls(), 0);
  } finally {
    await r.close();
  }
});

test("surface: the people in a group, by their name in it, kept a minute", async () => {
  const r = await surfaceRig();
  try {
    r.fake.answer("GET /open-apis/im/v1/chats/oc_g/members", (seen: Json) =>
      seen.query?.page_token === "p2"
        ? { code: 0, data: { items: [{ member_id: "ou_2", name: "李四" }], has_more: false } }
        : { code: 0, data: { items: [{ member_id: "ou_1", name: "张三" }, { member_id: "ou_x", name: "" }], has_more: true, page_token: "p2" } },
    );
    const people = [{ id: "ou_1", name: "张三" }, { id: "ou_2", name: "李四" }];
    assert.deepEqual(await r.surface.peopleIn("oc_g"), people);
    assert.deepEqual(await r.surface.peopleIn("oc_g"), people);
    assert.equal(r.fake.calls("GET", "/open-apis/im/v1/chats/oc_g/members").length, 2, "asked again soon: kept");
    await r.t.adjust(MEMBERS_MS);
    await r.surface.peopleIn("oc_g");
    assert.equal(r.fake.calls("GET", "/open-apis/im/v1/chats/oc_g/members").length, 4);
  } finally {
    await r.close();
  }
});

test("surface: relaying lists the groups the bot is in, topic group or not; begins a topic in a topic group, the conversation of a group", async () => {
  const r = await surfaceRig({ topics: true });
  try {
    r.fake.answer("GET /open-apis/im/v1/chats", { code: 0, data: { items: [{ chat_id: "oc_t", name: "话题群" }, { chat_id: "oc_g", name: "项目群" }], has_more: false } });
    assert.deepEqual(await r.surface.places(), [{ id: "oc_t", name: "话题群", kind: "topics" }, { id: "oc_g", name: "项目群", kind: "group" }]);
    let n = 0;
    r.fake.answer("POST /open-apis/im/v1/messages", (seen: Json) => ({ code: 0, data: { message_id: `om_r${++n}`, ...(seen.body.receive_id === "oc_t" && n === 1 ? { thread_id: "omt_9" } : {}) } }));
    // A topic group: the message is a topic, answered in it from now on.
    assert.deepEqual(await r.surface.begin("oc_t", "接力到这里"), { thread: { channel: "oc_t", threadTs: "omt_9" }, ts: "om_r1" });
    assert.equal(r.threads.topicRoot("fs", "omt_9"), "om_r1");
    await r.surface.post({ channel: "oc_t", threadTs: "omt_9" }, "摘要", []);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_r1/reply").length, 1);
    // Its first message changed in place, when what it says fits in one message.
    r.fake.answer("PUT /open-apis/im/v1/messages/om_r1", { code: 0, data: {} });
    assert.equal(await r.surface.edit({ channel: "oc_t", threadTs: "omt_9" }, "om_r1", "接力到这里\n\n摘要"), true);
    const put = r.fake.calls("PUT", "/open-apis/im/v1/messages/om_r1");
    assert.equal(put[0]!.body.msg_type, "post");
    assert.equal(JSON.parse(put[0]!.body.content).zh_cn.content[0][0].text, "接力到这里\n\n摘要");
    assert.equal(await r.surface.edit({ channel: "oc_t", threadTs: "omt_9" }, "om_r1", `${"甲".repeat(6000)}\n\n乙`), false);
    assert.equal(r.fake.calls("PUT", "/open-apis/im/v1/messages/om_r1").length, 1);
    // A topic Feishu did not name in its answer is read back from the message.
    r.fake.answer("GET /open-apis/im/v1/messages/om_r2", { code: 0, data: { items: [{ message_id: "om_r2", thread_id: "omt_10" }] } });
    assert.deepEqual((await r.surface.begin("oc_t", "再接力")).thread, { channel: "oc_t", threadTs: "omt_10" });
    // A group: the chat's conversation from now on, followed without @.
    assert.deepEqual(await r.surface.begin("oc_g", "接力到这里"), { thread: { channel: "oc_g", threadTs: "om_r3" }, ts: "om_r3" });
    assert.equal(r.threads.current("fs", "oc_g"), "om_r3");
    r.fake.message({ id: "om_x", chat: "oc_g", text: "收到" });
    await r.fake.until("heard", () => r.events.length === 1);
    assert.equal(r.events[0]!.type === "message" && r.events[0]!.message.threadTs, "om_r3");
    assert.equal(r.surface.permalink({ channel: "oc_g", threadTs: "om_r3" }), "https://applink.feishu.cn/client/chat/open?openChatId=oc_g");
  } finally {
    await r.close();
  }
});

test("surface: posts as rich text in the chat, files after them; a question's button answers as the person and the card shows the answer", async () => {
  const r = await surfaceRig();
  const dir = mkdtempSync(join(tmpdir(), "fsf-"));
  try {
    writeFileSync(join(dir, "shot.png"), "png");
    writeFileSync(join(dir, "report.pdf"), "pdf");
    const ts = await r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "**好了**", [
      { name: "shot.png", path: join(dir, "shot.png"), size: 3 },
      { name: "report.pdf", path: join(dir, "report.pdf"), size: 3 },
    ]);
    const sent = r.fake.calls("POST", "/open-apis/im/v1/messages");
    assert.deepEqual(sent.map((s) => [s.query.receive_id_type, s.body.receive_id, s.body.msg_type]), [
      ["chat_id", "oc_g", "post"],
      ["chat_id", "oc_g", "image"],
      ["chat_id", "oc_g", "file"],
    ]);
    assert.match(ts, /^om_bot\d+$/, "the first message's id");
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/files")[0]!.body.file_type, "pdf");
    const asked = await r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "合并吗", [], { type: "options", options: [{ label: "合并", recommended: true }] });
    const frame = r.fake.event("card.action.trigger", { operator: { open_id: "ou_ada" }, action: { tag: "button", value: { sf: "answer", t: "om_a", l: "合并" } }, context: { open_message_id: asked, open_chat_id: "oc_g" } }, "ev-card");
    await r.fake.until("acked", () => r.fake.ack(frame) !== undefined);
    const e = r.events.at(-1)!;
    assert.deepEqual(e.type === "message" ? [e.message.threadTs, e.message.ts, e.message.text, e.message.user, e.message.addressed] : null, ["om_a", "card-ev-card", "合并", "ou_ada", true]);
    const answer = JSON.parse(Buffer.from(r.fake.ack(frame).data, "base64").toString());
    assert.equal(answer.toast.type, "success");
    assert.equal(answer.card.data.header.template, "green");
    assert.equal(answer.card.data.body.elements.some((el: Json) => el.tag === "button"), false, "nothing to press any more");
    // Even if the card wasn't tracked in memory (e.g. after a restart), pressing a button still returns the settled green card.
    const unknownFrame = r.fake.event("card.action.trigger", { operator: { open_id: "ou_ada" }, action: { tag: "button", value: { sf: "answer", t: "om_a", l: "确认" } }, context: { open_message_id: "om_old_restart", open_chat_id: "oc_g" } }, "ev-card-restart");
    await r.fake.until("acked restart", () => r.fake.ack(unknownFrame) !== undefined);
    const restartAnswer = JSON.parse(Buffer.from(r.fake.ack(unknownFrame).data, "base64").toString());
    assert.equal(restartAnswer.toast.type, "success");
    assert.equal(restartAnswer.card.data.header.template, "green");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await r.close();
  }
});

test("surface: each file goes as the message type its upload's file_type takes: .mp4 as media, .opus as audio, .mov as a plain file (FB-41)", async () => {
  const r = await surfaceRig();
  const dir = mkdtempSync(join(tmpdir(), "fsf-"));
  try {
    const names = ["clip.mp4", "voice.opus", "movie.mov", "report.pdf", "shot.png"];
    for (const name of names) writeFileSync(join(dir, name), name);
    await r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "说明文字", names.map((name) => ({ name, path: join(dir, name), size: name.length })));
    assert.deepEqual(r.fake.calls("POST", "/open-apis/im/v1/files").map((s) => [s.body.file_name, s.body.file_type]), [
      ["clip.mp4", "mp4"],
      ["voice.opus", "opus"],
      ["movie.mov", "stream"],
      ["report.pdf", "pdf"],
    ]);
    const sent = r.fake.calls("POST", "/open-apis/im/v1/messages");
    assert.deepEqual(sent.map((s) => s.body.msg_type), ["post", "media", "audio", "file", "file", "image"]);
    assert.deepEqual(Object.keys(JSON.parse(sent[1]!.body.content)), ["file_key"], "a video goes with its file_key alone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await r.close();
  }
});

test("surface: a file that cannot be uploaded or read fails the post before anything is sent, so no words are left alone (FB-41)", async () => {
  const r = await surfaceRig();
  const dir = mkdtempSync(join(tmpdir(), "fsf-"));
  try {
    writeFileSync(join(dir, "clip.mp4"), "mp4");
    r.fake.answer("POST /open-apis/im/v1/files", { code: 234001, msg: "Invalid request param." });
    await assert.rejects(r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "说明文字", [{ name: "clip.mp4", path: join(dir, "clip.mp4"), size: 3 }]));
    await assert.rejects(r.surface.post({ channel: "oc_g", threadTs: "om_a" }, "说明文字", [{ name: "gone.pdf", path: join(dir, "gone.pdf"), size: 3 }]));
    assert.equal(r.fake.calls("POST", /^\/open-apis\/im\/v1\/messages(\/[^/]+\/reply)?$/).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await r.close();
  }
});

test("surface: a question that stops waiting otherwise says why, nothing left to press; one its own button answered is left as it shows", async () => {
  const r = await surfaceRig();
  try {
    const here = { channel: "oc_g", threadTs: "om_a" };
    const options = { type: "options", options: [{ label: "合并", recommended: true }] };
    const asked = await r.surface.post(here, "合并吗", [], options);
    await r.surface.cardEnded(here, asked, "合并吗", options, { why: "message", by: "ou_ada", byTs: "om_m" });
    const patched = r.fake.calls("PATCH", `/open-apis/im/v1/messages/${asked}`);
    assert.equal(patched.length, 1);
    const card = JSON.parse(patched[0]!.body.content);
    assert.equal(card.header.template, "grey");
    assert.equal(card.body.elements.some((el: Json) => el.tag === "button"), false, "nothing to press any more");
    assert.match(JSON.stringify(card), /这张卡已关闭/);
    await r.surface.cardEnded(here, asked, "合并吗", options, { why: "withdrawn" });
    assert.equal(r.fake.calls("PATCH", `/open-apis/im/v1/messages/${asked}`).length, 1, "closed once");
    // Its button's answer is a message of its own (card-…): the card shows that answer already.
    const pressed = await r.surface.post(here, "再合并吗", [], options);
    await r.surface.cardEnded(here, pressed, "再合并吗", options, { why: "message", by: "ou_ada", byTs: "card-ev-1" });
    assert.equal(r.fake.calls("PATCH", `/open-apis/im/v1/messages/${pressed}`).length, 0);
    // A text question answered by a chat reply turns green.
    const textCard = { type: "text", placeholder: "名字" };
    const textAsked = await r.surface.post(here, "写个名字", [], textCard);
    await r.surface.cardEnded(here, textAsked, "写个名字", textCard, { why: "message", by: "ou_ada", byTs: "om_reply" });
    const textPatched = r.fake.calls("PATCH", `/open-apis/im/v1/messages/${textAsked}`);
    assert.equal(textPatched.length, 1);
    assert.equal(JSON.parse(textPatched[0]!.body.content).header.template, "green");
  } finally {
    await r.close();
  }
});

test("surface: the status card follows the agent's steps at most once a second and ends saying how long it took, with the history's link", async () => {
  const r = await surfaceRig();
  try {
    const here = { channel: "oc_g", threadTs: "om_a" };
    r.fake.message({ id: "om_a", text: "看看", at: true });
    await r.fake.until("heard", () => r.events.length === 1);
    r.surface.working(here, "om_a", "正在思考…", "https://still.test/o/w/s/k");
    await r.fake.until("card made", () => r.fake.calls("POST", "/open-apis/im/v1/messages").length === 1);
    assert.equal(JSON.parse(r.fake.calls("POST", "/open-apis/im/v1/messages")[0]!.body.content).type, "card");
    r.surface.working(here, "om_a", "正在运行命令…", null);
    await settle();
    assert.equal(r.fake.calls("PUT", /^\/open-apis\/cardkit\/v1\/cards\//).length, 0, "not within the second");
    await r.t.adjust(1000);
    await r.fake.until("changed", () => r.fake.calls("PUT", /^\/open-apis\/cardkit\/v1\/cards\//).length === 1);
    await r.t.adjust(64_000);
    await r.surface.post(here, "好了", []);
    r.surface.working(here, "om_a", "", null);
    await r.fake.until("done", () => r.fake.calls("PUT", /^\/open-apis\/cardkit\/v1\/cards\//).length === 2);
    const puts = r.fake.calls("PUT", /^\/open-apis\/cardkit\/v1\/cards\//);
    assert.deepEqual(puts.map((p) => p.body.sequence), [1, 2]);
    const done = JSON.parse(puts[1]!.body.card.data).body.elements[0].content;
    assert.ok(done.includes("1 分 5 秒") && done.includes("(https://still.test/o/w/s/k)"), done);
  } finally {
    await r.close();
  }
});

test("hub: a Feishu connect's chat is one session, its threads on the connect's own surface; chat_post takes options cards there", async () => {
  const rig = new Rig();
  const r = await surfaceRig();
  try {
    rig.edit((raw) => raw.connects.push({ id: "fs", kind: "feishu", feishu: { appId: "cli_test", appSecret: "s" }, bind: { runtime: "claude" } }));
    await rig.hub.shutdown();
    rig.hub = rig.newHub({ chats: (id) => (id === "fs" ? r.surface : undefined) });
    assert.equal(hubConfig(rig.raw, rig.dir).connects.find((c) => c.id === "fs")!.kind, "feishu");
    await rig.accept({ channel: "oc_g", threadTs: "om_a", ts: "om_a", user: "ou_ada", text: "@Bot 帮忙", addressed: true }, "fs");
    await rig.accept({ channel: "oc_g", threadTs: "om_a", ts: "om_b", user: "ou_ada", text: "没 @ 也算", addressed: false }, "fs");
    await settle();
    const key = "fs:oc_g:om_a";
    assert.ok(rig.store.getSession(key));
    const thread = rig.store.threadAt("feishu:fs", "oc_g", "om_a")!;
    assert.deepEqual(rig.said(thread.id).map((m) => m.text), ["@Bot 帮忙", "没 @ 也算"]);
    rig.claude.last().reads();
    const answer = await rig.call(key, "chat_post", { to: "oc_g/om_a", text: "选哪个", card: { type: "options", options: [{ label: "A" }, { label: "B" }] }, kind: "need_human", need: "选 A 或 B" });
    assert.ok(answer.startsWith("Posted to oc_g/om_a"), answer);
    const card = r.fake.calls("POST", "/open-apis/im/v1/messages").map((c) => JSON.parse(c.body.content)).find((c) => JSON.stringify(c).includes("button"));
    assert.deepEqual(card.body.elements.filter((e: Json) => e.tag === "button").map((b: Json) => b.text.content), ["A", "B"]);
    // Where it answers is the agent's: under a message of the conversation it names, in that message's thread; a ts
    // the conversation does not have is refused, nothing posted.
    const posts = () => r.fake.calls("POST", /^\/open-apis\/im\/v1\/messages(\/[^/]+\/reply)?$/).length;
    const before = posts();
    assert.ok((await rig.call(key, "chat_post", { to: "oc_g/om_a", text: "在话题里答", reply_to: "om_b" })).startsWith("Posted to oc_g/om_a"));
    const under = r.fake.calls("POST", "/open-apis/im/v1/messages/om_b/reply");
    assert.equal(under.length, 1);
    assert.equal(under[0]!.body.reply_in_thread, true);
    assert.equal(await rig.refused(key, "chat_post", { to: "oc_g/om_a", text: "答", reply_to: "om_nowhere" }), "reply_to must be the ts of a message in oc_g/om_a, got om_nowhere");
    assert.equal(posts(), before + 1);
    const loginPost = await rig.call(key, "chat_post", { to: "oc_g/om_a", text: "登录 https://app.still.fail/w/ws/s/st/login/abc", card: { type: "login", login: "abc" } });
    assert.ok(loginPost.startsWith("Posted to oc_g/om_a"), loginPost);
    assert.deepEqual(rig.store.cardAt(thread.id, rig.store.messagesBefore(thread.id, null, 1)[0]!.ts), { type: "login", login: "abc" });
  } finally {
    await r.close();
    await rig.close();
  }
});

/// A hub whose Feishu connect `fs` is `r`'s surface, and a session of it (a chat its first message began in oc_g).
async function feishuHub(r: Awaited<ReturnType<typeof surfaceRig>>) {
  const rig = new Rig();
  rig.edit((raw) => raw.connects.push({ id: "fs", kind: "feishu", feishu: { appId: "cli_test", appSecret: "s" }, bind: { runtime: "claude" } }));
  await rig.hub.shutdown();
  rig.hub = rig.newHub({ chats: (id) => (id === "fs" ? r.surface : undefined) });
  await rig.accept({ channel: "oc_g", threadTs: "om_a", ts: "om_a", user: "ou_ada", text: "@Bot 建个群", addressed: true }, "fs");
  await settle();
  rig.claude.last().reads();
  return { rig, key: "fs:oc_g:om_a" };
}

test("hub: a chat opened from a Feishu thread is said there as a Markdown link Feishu shows, not Slack's <link|title> (FB-47)", async () => {
  const r = await surfaceRig();
  const rig = new Rig();
  try {
    rig.edit((raw) => raw.connects.push({ id: "fs", kind: "feishu", feishu: { appId: "cli_test", appSecret: "s" }, bind: { runtime: "claude" } }));
    await rig.hub.shutdown();
    rig.hub = rig.newHub({ chats: (id) => (id === "fs" ? r.surface : undefined), link: true });
    await rig.accept({ channel: "oc_g", threadTs: "om_a", ts: "om_a", user: "ou_ada", text: "@Bot 开个对话", addressed: true }, "fs");
    await settle();
    const key = "fs:oc_g:om_a";
    rig.claude.last().reads();
    await rig.call(key, "chat_create", { for: "me", key: "android", text: "build the android app", title: "安卓构建" });
    const child = rig.store.openedBy(key)[0]!.child;
    const link = `https://ember.test/o/ws/st/${child.replaceAll(":", "%3A")}`;
    const said = tr(stationLang(), "station.session.opened", { chat: `[安卓构建](${link})` });
    // Kept in the opener's thread as said there, and sent to Feishu as a rich-text post's Markdown.
    const thread = rig.store.threadAt("feishu:fs", "oc_g", "om_a")!;
    const notice = rig.said(thread.id).at(-1)!;
    assert.deepEqual([notice.authorKind, notice.text], ["station", said]);
    const posts = r.fake.calls("POST", "/open-apis/im/v1/messages").filter((c) => c.body.msg_type === "post");
    const md = JSON.parse(posts.at(-1)!.body.content).zh_cn.content[0][0];
    assert.equal(md.tag, "md");
    assert.ok(md.text.startsWith(said), md.text);
    assert.ok(!md.text.includes(`<${link}|`), md.text);
  } finally {
    await r.close();
    await rig.close();
  }
});

/// What the surface heard last, given to the hub as the connect gives it.
async function heardLast(rig: Rig, r: Awaited<ReturnType<typeof surfaceRig>>, count: number) {
  await r.fake.until("heard", () => r.events.length === count);
  const e = r.events.at(-1)!;
  assert.equal(e.type, "message");
  if (e.type === "message") await rig.accept(e.message, "fs");
  await settle();
  return e.type === "message" ? e.message : null;
}

test("hub: chat_post to a Feishu chat with no conversation yet (oc_…, a group its bot made) begins one there, the session's: what is said in it comes to that session, which posts on there (FB-43)", async () => {
  const r = await surfaceRig({ topics: true });
  const { rig, key } = await feishuHub(r);
  try {
    let n = 0;
    r.fake.answer("POST /open-apis/im/v1/messages", (seen: Json) => ({ code: 0, data: { message_id: `om_n${++n}`, ...(seen.body.receive_id === "oc_t" ? { thread_id: "omt_1" } : {}) } }));
    // A group: the chat's conversation from now on, followed without @.
    const answer = await rig.call(key, "chat_post", { to: "oc_new", text: "大家好", title: "项目同步", kind: "all_done", done: "已在新建群发出首条消息" });
    assert.ok(answer.startsWith("Posted to oc_new/om_n1 (now one of your conversations), and recorded state all_done."), answer);
    assert.ok(answer.includes('Titled the chat "项目同步".'), answer);
    const first = r.fake.calls("POST", "/open-apis/im/v1/messages").at(-1)!;
    assert.deepEqual([first.query.receive_id_type, first.body.receive_id, first.body.msg_type], ["chat_id", "oc_new", "post"]);
    const thread = rig.store.threadAt("feishu:fs", "oc_new", "om_n1")!;
    assert.equal(rig.store.sessionThread(key, "oc_new", "om_n1")?.connect, "fs");
    assert.equal(rig.store.autoTitle(thread.id).title, "项目同步");
    assert.deepEqual(rig.said(thread.id).map((m) => [m.authorKind, m.text]), [["agent", "大家好"]]);
    // Said in the group without @, and a quote of the first message: the same session's.
    r.fake.message({ id: "om_p1", chat: "oc_new", text: "收到" });
    await heardLast(rig, r, 1);
    r.fake.message({ id: "om_p2", chat: "oc_new", text: "引用一下", parent: "om_n1" });
    await heardLast(rig, r, 2);
    assert.deepEqual(rig.said(thread.id).map((m) => m.text), ["大家好", "收到", "引用一下"]);
    assert.deepEqual(rig.store.threadSessions(thread.id).map((m) => m.session), [key]);
    rig.claude.last().reads();
    const on = await rig.call(key, "chat_post", { to: "oc_new/om_n1", text: "好的" });
    assert.ok(on.startsWith("Posted to oc_new/om_n1."), on);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").at(-1)!.body.receive_id, "oc_new");
    // A topic group (and `oc_…/`): the message is a topic, answered in it; a reply in the topic is the session's.
    const topic = await rig.call(key, "chat_post", { to: "oc_t/", text: "开个话题" });
    assert.ok(topic.startsWith("Posted to oc_t/omt_1 (now one of your conversations)."), topic);
    const inTopic = rig.store.threadAt("feishu:fs", "oc_t", "omt_1")!;
    r.fake.message({ id: "om_p3", chat: "oc_t", text: "话题里回复", thread: "omt_1", root: "om_n3" });
    assert.equal((await heardLast(rig, r, 3))?.threadTs, "omt_1");
    assert.deepEqual(rig.said(inTopic.id).map((m) => m.text), ["开个话题", "话题里回复"]);
    rig.claude.last().reads();
    await rig.call(key, "chat_post", { to: "oc_t/omt_1", text: "话题里接着说" });
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages/om_n3/reply").length, 1);
    // What only an existing conversation takes is refused, saying so.
    assert.equal(await rig.refused(key, "chat_post", { to: "oc_x", text: "hi", kind: "all_done", done: "已在新建群发出首条消息，群里已有人回复", about: "om_a" }), "about must be the ts of a message in an existing conversation (leave about out when starting a new Feishu chat)");
    assert.equal(await rig.refused(key, "chat_post", { to: "oc_x", withdraw: "om_1" }), "withdraw needs an existing CHANNEL/THREAD_TS conversation");
    assert.equal(await rig.refused(key, "chat_post", { to: "oc_x", title: "群名" }), "cannot set title before starting the Feishu conversation: give text or files with chat_post");
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").filter((c) => c.body.receive_id === "oc_x").length, 0);
  } finally {
    await r.close();
    await rig.close();
  }
});

test("hub: chat_post to a Feishu chat_id with files and an options card (thread mode): files uploaded first, the card's buttons answer in the thread it began, its press the session's; a file that fails sends nothing and keeps no thread (FB-43)", async () => {
  const r = await surfaceRig({ threadMode: true });
  const { rig, key } = await feishuHub(r);
  const dir = mkdtempSync(join(tmpdir(), "fsb-"));
  try {
    writeFileSync(join(dir, "shot.png"), "png");
    writeFileSync(join(dir, "report.pdf"), "pdf");
    const answer = await rig.call(key, "chat_post", {
      to: "oc_card", text: "选哪个", files: [join(dir, "shot.png"), join(dir, "report.pdf")],
      card: { type: "options", options: [{ label: "A" }, { label: "B" }] }, kind: "need_human", need: "选 A 或 B",
    });
    const id = /^Posted to oc_card\/(om_bot\d+) \(now one of your conversations\), and recorded state need_human\./.exec(answer)?.[1];
    assert.ok(id, answer);
    // Uploaded before anything is sent; the card first, the files in its thread after it.
    const order = r.fake.calls("POST", /^\/open-apis\/im\/v1\/(images|files|messages(\/[^/]+\/reply)?)$/).map((c) => c.path.replace(/om_bot\d+/, "ID"));
    assert.deepEqual(order, ["/open-apis/im/v1/images", "/open-apis/im/v1/files", "/open-apis/im/v1/messages", "/open-apis/im/v1/messages/ID/reply", "/open-apis/im/v1/messages/ID/reply"]);
    const first = r.fake.calls("POST", "/open-apis/im/v1/messages").at(-1)!;
    assert.deepEqual([first.body.receive_id, first.body.msg_type], ["oc_card", "interactive"]);
    assert.deepEqual(r.fake.calls("POST", `/open-apis/im/v1/messages/${id}/reply`).map((c) => c.body.msg_type), ["image", "file"]);
    const buttons = (content: string) => JSON.parse(content).body.elements.filter((e: Json) => e.tag === "button");
    assert.deepEqual(buttons(first.body.content).map((b: Json) => b.behaviors[0].value.t), ["", ""], "its thread not known yet");
    // Changed once its thread is: the buttons answer there.
    const patched = r.fake.calls("PATCH", `/open-apis/im/v1/messages/${id}`);
    assert.equal(patched.length, 1);
    const pressed = buttons(patched[0]!.body.content);
    assert.deepEqual(pressed.map((b: Json) => [b.text.content, b.behaviors[0].value.t]), [["A", id], ["B", id]]);
    const thread = rig.store.threadAt("feishu:fs", "oc_card", id!)!;
    assert.equal((rig.store.cardAt(thread.id, id!) as Json)?.type, "options");
    assert.deepEqual(rig.said(thread.id)[0]!.attachments.map((a) => a.name), ["shot.png", "report.pdf"]);
    // Its button pressed: the person's answer in that thread, the same session's.
    const frame = r.fake.event("card.action.trigger", { operator: { open_id: "ou_ada" }, action: { tag: "button", value: pressed[0].behaviors[0].value }, context: { open_message_id: id, open_chat_id: "oc_card" } }, "ev-b");
    await r.fake.until("acked", () => r.fake.ack(frame) !== undefined);
    const said = await heardLast(rig, r, 1);
    assert.deepEqual([said?.threadTs, said?.text], [id, "A"]);
    assert.deepEqual(rig.said(thread.id).map((m) => m.text), ["选哪个", "A"]);
    assert.deepEqual(rig.store.threadSessions(thread.id).map((m) => m.session), [key]);
    // A file Feishu refuses: nothing is sent there, and no conversation is kept for it.
    r.fake.answer("POST /open-apis/im/v1/files", { code: 234001, msg: "Invalid request param." });
    const before = r.fake.calls("POST", /^\/open-apis\/im\/v1\/messages/).length;
    await assert.rejects(rig.call(key, "chat_post", { to: "oc_fail", text: "附件", files: [join(dir, "report.pdf")] }));
    assert.equal(r.fake.calls("POST", /^\/open-apis\/im\/v1\/messages/).length, before);
    assert.equal(rig.store.db.prepare("SELECT count(*) AS n FROM threads WHERE channel = 'oc_fail'").get()!.n, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await r.close();
    await rig.close();
  }
});

test("hub: chat_post to a Feishu chat_id from a chat with no Feishu bot is refused, saying so (FB-43)", async () => {
  const rig = new Rig();
  try {
    const first = message({ text: "<@UBOT> hi" });
    await rig.accept(first);
    await settle();
    const key = sessionKey("cl", first.channel, first.threadTs);
    assert.equal(await rig.refused(key, "chat_post", { to: "oc_new", text: "大家好" }), "this station has no Feishu bot in this chat's workspace");
  } finally {
    await rig.close();
  }
});

test("thread mode: kept in a connect's Feishu part as asked, and only where each conversation has its own session", async () => {
  const { feishuConnects } = await import("../src/feishu/index.ts");
  const { feishuEntry } = await import("../src/api/routes/feishu.ts");
  const had = { appId: "cli_1", appSecret: "s", domain: "feishu" };
  const on = feishuEntry({ threads: true }, had)!;
  assert.deepEqual(on, { ...had, threads: true });
  assert.deepEqual(feishuEntry({ appId: "cli_1" }, on), on, "an edit that does not say keeps it");
  assert.deepEqual(feishuEntry({ threads: false }, on), { ...had, threads: false });
  const of = (mode: string, feishu: Json) => feishuConnects({ connects: [{ id: "f", kind: "feishu", mode, feishu }] })[0]!.threads;
  assert.deepEqual([of("multi-session", on), of("single-session", on), of("multi-session", had)], [true, false, false]);
});

test("routes: a connect of an app given by its id and secret, or made by a scan; edits keep its app; its secret replaced once checked", async () => {
  const fake = await FakeFeishu.start();
  fake.answer("POST /oauth/v1/app/registration", (s: Json) =>
    s.body.action === "init"
      ? { supported_auth_methods: ["client_secret"] }
      : s.body.action === "begin"
        ? { device_code: "dc", verification_uri_complete: `${fake.base}/verify?code=1`, interval: 0, expires_in: 600 }
        : { client_id: "cli_scan", client_secret: "sec2" },
  );
  const was = process.env.STILLFAIL_FEISHU_API;
  process.env.STILLFAIL_FEISHU_API = fake.base;
  const data = mkdtempSync(join(tmpdir(), "fr-"));
  delete process.env.STILLFAIL_CONFIG;
  delete process.env.EMBER_CONFIG;
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }], connects: [] }));
  const { ConfigFile } = await import("../src/ops/config.ts");
  const { Store } = await import("../src/store/store.ts");
  const { makeFeishu } = await import("../src/feishu/index.ts");
  const { feishuRoutes } = await import("../src/api/routes/feishu.ts");
  const config = new ConfigFile(data);
  const store = Store.open(":memory:", null);
  const feishu = makeFeishu({ data, store, config, receive: async () => {}, bound: () => true });
  const viewer = { sub: "s", email: "owner@example.com", name: "Owner", role: "owner", workspace: "ws", device: "d" } as Json;
  let failOverview = false;
  const table = feishuRoutes({ feishu, config, data, hub: () => undefined, overview: () => { if (failOverview) throw new Error("overview unavailable"); return { connects: config.raw().connects }; } });
  const ask = async (method: string, path: string, body?: unknown): Promise<[number, Json]> => {
    for (const route of table) {
      const found = route.method === method ? route.pattern.exec(path) : null;
      if (found) {
        const a = await route.handle({ method, path, query: [], headers: {}, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer, lang: "zh" }, found.slice(1));
        return [a.status, JSON.parse(String(a.body))];
      }
    }
    return [404, null];
  };
  try {
    const [bad, said] = await ask("POST", "/feishu/verify", { appId: "nope", appSecret: "x" });
    assert.deepEqual([bad, said.identity, said.errors], [200, null, ["App ID 应形如 cli_xxx"]]);
    const [made, answer] = await ask("POST", "/feishu/connects", { feishu: { appId: "cli_test", appSecret: "s" }, bind: { runtime: "claude" } });
    assert.equal(made, 200, JSON.stringify(answer));
    assert.equal(answer.id, "codex");
    const kept = config.raw().connects.find((c: Json) => c.id === "codex");
    assert.deepEqual([kept.kind, kept.feishu.appId, kept.feishu.appSecret, kept.feishu.botOpenId, kept.feishu.tenant, kept.bind], ["feishu", "cli_test", "s", "ou_bot", { key: "tk1", name: "Acme" }, { runtime: "claude" }]);
    await fake.until("connected", () => feishu.state("codex")?.state === "connected");
    // Its app stays through an edit of what every connect has.
    const { connectEdits } = await import("../src/api/routes/connects.ts");
    const { feishuEntry } = await import("../src/api/routes/feishu.ts");
    await connectEdits({ config, data, hub: () => undefined, overview: () => ({}), entry: (kind) => (kind === "feishu" ? feishuEntry : undefined) }).putConnect({ method: "PUT", path: "", query: [], headers: {}, body: Buffer.from(""), viewer, lang: "zh" }, "codex", { enabled: false });
    assert.deepEqual([config.raw().connects[0].enabled, config.raw().connects[0].feishu.appId], [false, "cli_test"]);
    const [secret] = await ask("PUT", "/feishu/connects/codex/secret", { appSecret: "s2" });
    assert.equal(secret, 200);
    assert.equal(config.raw().connects[0].feishu.appSecret, "s2");
    // Made by a scan: followed until its app came, then a connect of it.
    const [begun, reg] = await ask("POST", "/feishu/registrations", { name: "Codex 机器人" });
    assert.equal(begun, 200);
    await fake.until("registered", () => feishu.registrations.get(reg.id)?.state === "done");
    const [refused] = await ask("POST", "/feishu/connects", { feishu: { registration: reg.id }, bind: { runtime: "not-a-runtime" } });
    assert.equal(refused, 400);
    assert.equal(feishu.registrations.get(reg.id)?.state, "done", "a failed save keeps the app for another attempt");
    const [scanned, second] = await ask("POST", "/feishu/connects", { feishu: { registration: reg.id }, bind: { runtime: "claude" } });
    assert.equal(scanned, 200, JSON.stringify(second));
    assert.equal(second.id, "codex-2");
    assert.equal(config.raw().connects[1].feishu.appId, "cli_scan");
    assert.equal(feishu.registrations.get(reg.id)?.connectId, second.id, "the saved result makes a repeated request idempotent");
    const [again, repeated] = await ask("POST", "/feishu/connects", { feishu: { registration: reg.id }, bind: { runtime: "claude" } });
    assert.deepEqual([again, repeated.id, config.raw().connects.length], [200, second.id, 2]);
    const [, reg2] = await ask("POST", "/feishu/registrations");
    await fake.until("registered again", () => feishu.registrations.get(reg2.id)?.state === "done");
    failOverview = true;
    const [answerLost] = await ask("POST", "/feishu/connects", { feishu: { registration: reg2.id }, bind: { runtime: "claude" } });
    assert.equal(answerLost, 500, "the overview failed after the connection was written");
    assert.equal(config.raw().connects.length, 3);
    failOverview = false;
    const [retry, afterLost] = await ask("POST", "/feishu/connects", { feishu: { registration: reg2.id }, bind: { runtime: "claude" } });
    assert.deepEqual([retry, afterLost.id, config.raw().connects.length], [200, config.raw().connects[2].id, 3], "retry finds the committed connection");
  } finally {
    if (was === undefined) delete process.env.STILLFAIL_FEISHU_API;
    else process.env.STILLFAIL_FEISHU_API = was;
    await feishu.close();
    store.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("connects: one whose move is under way is not connected until it is settled; one stopped to move (pause) is disconnected and stays so through config edits until let go (resume), then connects again", async () => {
  const fake = await FakeFeishu.start();
  const was = process.env.STILLFAIL_FEISHU_API;
  process.env.STILLFAIL_FEISHU_API = fake.base;
  const data = mkdtempSync(join(tmpdir(), "fp-"));
  delete process.env.STILLFAIL_CONFIG;
  delete process.env.EMBER_CONFIG;
  writeFileSync(join(data, "config.json"), JSON.stringify({ connects: [{ id: "fl", kind: "feishu", feishu: { appId: "cli_test", appSecret: "s" } }] }));
  const { ConfigFile } = await import("../src/ops/config.ts");
  const { Store } = await import("../src/store/store.ts");
  const { makeFeishu } = await import("../src/feishu/index.ts");
  const config = new ConfigFile(data);
  const store = Store.open(":memory:", null);
  // (a move of it kept under way, from before a stop: not connected until settled)
  let moving = true;
  const feishu = makeFeishu({ data, store, config, receive: async () => {}, bound: () => true, moving: () => moving });
  try {
    await feishu.reconcile();
    assert.equal(feishu.chat("fl"), undefined, "its move under way: not connected");
    moving = false;
    await feishu.resume("fl");
    await fake.until("connected", () => feishu.state("fl")?.state === "connected");
    await feishu.pause("fl");
    assert.equal(feishu.chat("fl"), undefined, "disconnected once it settles");
    await config.updateSoon((raw) => void (raw.language = "en"));
    await feishu.reconcile();
    assert.equal(feishu.chat("fl"), undefined, "an edit of config.json does not connect it");
    await feishu.resume("fl");
    await fake.until("connected again", () => feishu.state("fl")?.state === "connected");
  } finally {
    if (was === undefined) delete process.env.STILLFAIL_FEISHU_API;
    else process.env.STILLFAIL_FEISHU_API = was;
    await feishu.close();
    store.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("scan: the station resumes a waiting scan and retries a failed save after restarts, without a client or another app", async () => {
  const fake = await FakeFeishu.start();
  let confirmed = false;
  fake.answer("POST /oauth/v1/app/registration", (s: Json) =>
    s.body.action === "init" ? { supported_auth_methods: ["client_secret"] }
      : s.body.action === "begin" ? { device_code: "dc", verification_uri_complete: `${fake.base}/verify?code=1`, interval: 5, expires_in: 600 }
      : confirmed ? { client_id: "cli_scan", client_secret: "scan-secret" } : { error: "authorization_pending" },
  );
  const was = process.env.STILLFAIL_FEISHU_API;
  process.env.STILLFAIL_FEISHU_API = fake.base;
  const data = mkdtempSync(join(tmpdir(), "fr-restart-"));
  const t = testClock();
  delete process.env.STILLFAIL_CONFIG;
  writeFileSync(join(data, "config.json"), JSON.stringify({ connects: [] }));
  const { ConfigFile } = await import("../src/ops/config.ts");
  const { Store } = await import("../src/store/store.ts");
  const { makeFeishu } = await import("../src/feishu/index.ts");
  const { feishuRoutes } = await import("../src/api/routes/feishu.ts");
  const config = new ConfigFile(data);
  const store = Store.open(":memory:", null);
  const viewer = { sub: "s", email: "owner@example.com", name: "Owner", role: "owner", workspace: "joined", device: "d" } as Json;
  let failures = 0;
  let failSave = true;
  config.check = () => { if (failSave) { failures++; throw new Error("injected config write failure"); } };
  let feishu = makeFeishu({ data, store, config, clock: t.clock, receive: async () => {}, bound: () => false });
  const routes = () => feishuRoutes({ feishu, config, data, hub: () => undefined, overview: () => ({ connects: config.raw().connects }), place: () => ({ origin: "x", station: "st", workspace: "home" }) });
  let table = routes();
  const ask = async (method: string, path: string, body?: unknown): Promise<[number, Json]> => {
    const route = table.find((route) => route.method === method && route.pattern.test(path))!;
    const a = await route.handle({ method, path, query: [], headers: {}, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer, lang: "zh" }, route.pattern.exec(path)!.slice(1));
    return [a.status, JSON.parse(String(a.body))];
  };
  try {
    const [status, reg] = await ask("POST", "/feishu/registrations", { bind: { runtime: "claude", model: "chosen-model" }, mode: "multi-session", requireMention: false, threads: true });
    assert.equal(status, 200);
    const journal = join(data, "feishu-registrations.json");
    assert.equal(statSync(journal).mode & 0o777, 0o600);
    await feishu.close();
    confirmed = true;
    feishu = makeFeishu({ data, store, config, clock: t.clock, receive: async () => {}, bound: () => false });
    table = routes();
    await feishu.registrations.ready();
    await t.adjust(5000);
    await fake.until("save failed", () => failures > 0);
    assert.equal(config.raw().connects.length, 0);
    assert.equal(feishu.registrations.get(reg.id)?.app?.appSecret, "scan-secret", "the app survives a rejected config write");
    assert.match(readFileSync(journal, "utf8"), /scan-secret/);
    const polls = fake.calls("POST", "/oauth/v1/app/registration").filter((c) => c.body.action === "poll").length;
    await feishu.close();
    failSave = false;
    feishu = makeFeishu({ data, store, config, clock: t.clock, receive: async () => {}, bound: () => false });
    table = routes();
    await feishu.registrations.ready();
    await fake.until("saved after restart", () => typeof feishu.registrations.get(reg.id)?.connectId === "string");
    await feishu.registrations.written();
    const kept = config.raw().connects;
    assert.equal(kept.length, 1);
    assert.deepEqual([kept[0].feishu.appId, kept[0].feishu.appSecret, kept[0].bind, kept[0].workspace, kept[0].requireMention, kept[0].feishu.threads], ["cli_scan", "scan-secret", { runtime: "claude", model: "chosen-model" }, "joined", false, true]);
    assert.doesNotMatch(readFileSync(journal, "utf8"), /scan-secret|device_code|verify\?code/);
    const [one, two] = await Promise.all([ask("POST", "/feishu/connects", { feishu: { registration: reg.id }, bind: { runtime: "claude" } }), ask("POST", "/feishu/connects", { feishu: { registration: reg.id }, bind: { runtime: "claude" } })]);
    assert.deepEqual([one[0], two[0], one[1].id, two[1].id, config.raw().connects.length], [200, 200, kept[0].id, kept[0].id, 1]);
    viewer.workspace = "other";
    const [wrongWorkspace] = await ask("POST", "/feishu/connects", { feishu: { registration: reg.id }, bind: { runtime: "claude" } });
    assert.equal(wrongWorkspace, 400, "a registration belongs to its creator and workspace");
    viewer.workspace = "joined";
    assert.equal(fake.calls("POST", "/oauth/v1/app/registration").filter((c) => c.body.action === "begin").length, 1);
    assert.equal(fake.calls("POST", "/oauth/v1/app/registration").filter((c) => c.body.action === "poll").length, polls, "saving the app never starts another scan");
  } finally {
    if (was === undefined) delete process.env.STILLFAIL_FEISHU_API;
    else process.env.STILLFAIL_FEISHU_API = was;
    await feishu.close();
    await t.close();
    store.close();
    await fake.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("surface: a person known without an email is asked for again after a day, one with an email never", async () => {
  const r = await surfaceRig({ names: true });
  try {
    const known = () => r.surface.knownPerson("ou_bo");
    const asked = () => r.fake.calls("GET", "/open-apis/contact/v3/users/ou_bo").length;
    // Another person's answer: what the book would have asked about Bo by then has been asked.
    const others = (id: string) => r.fake.until(id, () => r.surface.knownPerson(id) !== null);
    let email = "";
    r.fake.answer("GET /open-apis/contact/v3/users/ou_bo", () => ({ code: 0, data: { user: { name: "Bo", email } } }));
    assert.equal(known(), null);
    await r.fake.until("Bo learned", () => known() !== null);
    assert.deepEqual(known(), { name: "Bo", email: "" });
    await others("ou_a");
    assert.equal(asked(), 1, "not again within the day");
    email = "bo@example.test";
    await r.t.adjust(24 * 60 * 60_000);
    assert.deepEqual(known(), { name: "Bo", email: "" }, "what is known answers at once");
    await r.fake.until("Bo's email", () => known()?.email === "bo@example.test");
    assert.equal(asked(), 2);
    await r.t.adjust(24 * 60 * 60_000);
    known();
    await others("ou_b");
    assert.equal(asked(), 2, "an email found stays");
  } finally {
    await r.close();
  }
});

test("surface: a person found by their email (contact batch_get_id), their open_id, kept once found; none where not found or the app may not ask", async () => {
  const r = await surfaceRig();
  try {
    let may = true;
    r.fake.answer("POST /open-apis/contact/v3/users/batch_get_id", (seen: Json) =>
      !may ? { code: 99991672, msg: "Access denied. One of the following scopes is required: [contact:user.id:readonly]" }
        : { code: 0, data: { user_list: (seen.body.emails as string[]).map((email) => (email === "ada@example.test" ? { email, user_id: "ou_ada" } : { email })) } },
    );
    assert.deepEqual([await r.surface.userOf("Ada@example.test"), await r.surface.userOf("bo@example.test")], ["ou_ada", null]);
    const asked = r.fake.calls("POST", "/open-apis/contact/v3/users/batch_get_id");
    assert.deepEqual(asked.map((s) => [s.query.user_id_type, s.body]), [["open_id", { emails: ["ada@example.test"] }], ["open_id", { emails: ["bo@example.test"] }]]);
    may = false;
    assert.deepEqual([await r.surface.userOf("ada@example.test"), await r.surface.userOf("bo@example.test")], ["ou_ada", null], "one found is kept");
    assert.equal(r.surface.mention("ou_ada"), "<at id=ou_ada></at>");
  } finally {
    await r.close();
  }
});

test("hub: chat_post to a Feishu user by open_id with directThreads on joins the new DM thread to the sender (FB-87)", async () => {
  const r = await surfaceRig({ directThreads: true });
  const { rig, key } = await feishuHub(r);
  try {
    let n = 0;
    r.fake.answer("POST /open-apis/im/v1/messages", (seen: Json) => {
      if (seen.query.receive_id_type === "open_id") return { code: 0, data: { message_id: `om_dm${++n}`, chat_id: "oc_dmbob" } };
      return { code: 0, data: { message_id: `om_m${++n}` } };
    });
    const answer = await rig.call(key, "chat_post", { to: "ou_bob", text: "你好 Bob", title: "跟进 Bob" });
    assert.ok(answer.startsWith("Posted to oc_dmbob/om_dm1 (now one of your conversations)."), answer);
    const sent = r.fake.calls("POST", "/open-apis/im/v1/messages").at(-1)!;
    assert.deepEqual([sent.query.receive_id_type, sent.body.receive_id, sent.body.msg_type], ["open_id", "ou_bob", "post"]);
    assert.equal(r.threads.topicRoot("fs", "om_dm1"), "om_dm1");
    assert.equal(rig.store.sessionThread(key, "oc_dmbob", "om_dm1")?.connect, "fs");
    // A reply in that DM thread reaches the sender session.
    r.fake.message({ id: "om_r1", chat: "oc_dmbob", user: "ou_bob", text: "收到", p2p: true, thread: "omt_dm1", root: "om_dm1" });
    assert.equal((await heardLast(rig, r, 1))?.threadTs, "om_dm1");
    const thread = rig.store.threadAt("feishu:fs", "oc_dmbob", "om_dm1")!;
    assert.deepEqual(rig.said(thread.id).map((m) => m.text), ["你好 Bob", "收到"]);
    assert.deepEqual(rig.store.threadSessions(thread.id).map((m) => m.session), [key]);
  } finally {
    await r.close();
    await rig.close();
  }
});

test("hub: chat_post to a Feishu user in flat DM mode (directThreads off) never hijacks existing DMs or binds new ones; replies see the cross-session note (FB-87)", async () => {
  const r = await surfaceRig({ directThreads: false });
  const rig = new Rig();
  try {
    rig.edit((raw) => raw.connects.push({ id: "fs", kind: "feishu", feishu: { appId: "cli_test", appSecret: "s" }, bind: { runtime: "claude" } }));
    await rig.hub.shutdown();
    rig.hub = rig.newHub({ chats: (id) => (id === "fs" ? r.surface : undefined), link: true });
    await rig.accept({ channel: "oc_g", threadTs: "om_a", ts: "om_a", user: "ou_ada", text: "@Bot 发周报", addressed: true }, "fs");
    await settle();
    const senderKey = "fs:oc_g:om_a";
    const senderRuntime = rig.claude.last();
    senderRuntime.reads();
    await rig.call(senderKey, "chat_post", { to: "oc_g/om_a", title: "外骨骼周报" });

    // Existing flat DM session B for ou_bob on oc_dmbob.
    r.fake.message({ id: "om_b1", chat: "oc_dmbob", user: "ou_bob", text: "帮我查一下日志", p2p: true });
    await heardLast(rig, r, 1);
    const bobKey = "fs:oc_dmbob:om_b1";
    const bobRuntime = rig.claude.last();
    bobRuntime.reads();
    await rig.call(bobKey, "chat_post", { to: "oc_dmbob/om_b1", text: "好的，正在查", kind: "all_done", done: "已在日志中核对完错误并回复 Bob" });
    bobRuntime.complete();
    await settle();
    assert.equal(r.threads.current("fs", "oc_dmbob"), "om_b1");
    const bobPromptsBefore = bobRuntime.prompts.length;

    let n = 0;
    let dmN = 0;
    r.fake.answer("POST /open-apis/im/v1/messages", (seen: Json) => {
      if (seen.query.receive_id_type === "open_id") {
        const chatMap: Record<string, string> = { ou_new: "oc_dmnew", ou_bob: "oc_dmbob", ou_self: "oc_dmself", ou_fallback: "oc_dmfb" };
        const id = `om_dm${++dmN}`;
        if (seen.body.receive_id === "ou_fallback") return { code: 0, data: { message_id: id } };
        return { code: 0, data: { message_id: id, chat_id: chatMap[seen.body.receive_id] ?? "oc_dmother" } };
      }
      return { code: 0, data: { message_id: `om_m${++n}` } };
    });
    r.fake.answer("GET /open-apis/im/v1/messages/om_dm3", { code: 0, data: { items: [{ message_id: "om_dm3", chat_id: "oc_dmfb" }] } });

    // Interactive cards are refused in flat DM mode before sending anything.
    const callsBeforeCard = r.fake.calls("POST", "/open-apis/im/v1/messages").length;
    await assert.rejects(
      rig.call(senderKey, "chat_post", { to: "ou_new", text: "选一个", card: { type: "options", options: [{ label: "A" }] }, kind: "need_human", need: "选 A" }),
      /directThreads is off/,
    );
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").length, callsBeforeCard);

    // 1. Brand-new user (never chatted before): sends via open_id, does not join senderKey, does not eagerly spawn a session.
    const ansNew = await rig.call(senderKey, "chat_post", { to: "ou_new", text: "本周外骨骼周报内容" });
    assert.match(ansNew, /Feishu DM oc_dmnew.*cross-session note.*session_send/);
    assert.equal(r.threads.current("fs", "oc_dmnew"), "om_dm1");
    const newThread = rig.store.threadAt("feishu:fs", "oc_dmnew", "om_dm1")!;
    assert.deepEqual(rig.store.threadSessions(newThread.id), [], "sender is not joined and no empty session is spawned eagerly");
    assert.equal(rig.store.getSession("fs:oc_dmnew:om_dm1"), null);

    // When ou_new later replies in Feishu, their own DM session spawns and receives both the cross-session note and their reply.
    const senderPromptsBefore = senderRuntime.prompts.length;
    const senderSteersBefore = senderRuntime.steers.length;
    r.fake.message({ id: "om_newr1", chat: "oc_dmnew", user: "ou_new", text: "收到，第 3 条怎么算？", p2p: true });
    await heardLast(rig, r, 2);
    const newSessionKey = "fs:oc_dmnew:om_dm1";
    assert.ok(rig.store.getSession(newSessionKey), "recipient gets their own DM session on reply");
    const newPrompt = rig.claude.last().prompts.at(-1) ?? "";
    assert.ok(newPrompt.includes("外骨骼周报"), `recipient session sees sender title: ${newPrompt}`);
    assert.ok(newPrompt.includes("本周外骨骼周报内容"), `recipient session sees proactive message: ${newPrompt}`);
    assert.ok(newPrompt.includes("收到，第 3 条怎么算？"), `recipient session sees user reply: ${newPrompt}`);
    assert.equal(senderRuntime.prompts.length, senderPromptsBefore, "sender session is not woken by recipient reply");
    assert.equal(senderRuntime.steers.length, senderSteersBefore, "sender session is not steered by recipient reply");

    // 2. Existing flat DM user (ou_bob): does NOT overwrite threads.current and does NOT wake Bob's session immediately.
    const ansBob = await rig.call(senderKey, "chat_post", { to: "ou_bob", text: "给 Bob 的周报" });
    assert.match(ansBob, /Feishu DM oc_dmbob.*cross-session note in fs:oc_dmbob:om_b1/);
    assert.equal(r.threads.current("fs", "oc_dmbob"), "om_b1", "existing flat DM thread pointer is preserved");
    await settle();
    assert.equal(bobRuntime.prompts.length, bobPromptsBefore, "Bob's session is not woken before Bob replies");
    assert.equal(rig.store.hasPending(bobKey), false, "no pending delivery queued while Bob has not replied");

    // When ou_bob replies in Feishu, Bob's existing session wakes with the cross-session note AND Bob's reply.
    r.fake.message({ id: "om_bobr1", chat: "oc_dmbob", user: "ou_bob", text: "帮我回一下收到", p2p: true });
    await heardLast(rig, r, 3);
    const bobPrompt = bobRuntime.prompts.at(-1) ?? "";
    assert.ok(bobPrompt.includes("外骨骼周报"), `Bob sees sender title: ${bobPrompt}`);
    assert.ok(bobPrompt.includes("给 Bob 的周报"), `Bob sees interjected proactive message: ${bobPrompt}`);
    assert.ok(bobPrompt.includes("帮我回一下收到"), `Bob sees his own reply: ${bobPrompt}`);

    // 3. Fallback GET /open-apis/im/v1/messages/:id when POST omits chat_id.
    const ansFb = await rig.call(senderKey, "chat_post", { to: "ou_fallback", text: "兜底查 chat_id" });
    assert.match(ansFb, /Feishu DM oc_dmfb/);
    assert.equal(r.fake.calls("GET", "/open-apis/im/v1/messages/om_dm3").length, 1);

    // 4. Flat DM already owned by sender itself: posts directly into sender's existing thread (no self-letter).
    r.fake.message({ id: "om_s1", chat: "oc_dmself", user: "ou_self", text: "开始私聊", p2p: true });
    await heardLast(rig, r, 4);
    const selfKey = "fs:oc_dmself:om_s1";
    rig.claude.last().reads();
    const selfThread = rig.store.threadAt("feishu:fs", "oc_dmself", "om_s1")!;
    const lettersBeforeSelf = rig.store.lastLetter(selfThread.id);
    const ansSelf = await rig.call(selfKey, "chat_post", { to: "ou_self", text: "自己线程里说" });
    assert.equal(ansSelf, "Posted to oc_dmself/om_s1.");
    assert.equal(rig.store.lastLetter(selfThread.id), lettersBeforeSelf, "no self-letter written");
    assert.equal(rig.said(selfThread.id).at(-1)?.text, "自己线程里说");

    // 5. Email target lookup: success, not found, and missing scope error.
    let scopeOk = true;
    r.fake.answer("POST /open-apis/contact/v3/users/batch_get_id", (seen: Json) =>
      !scopeOk
        ? { code: 99991672, msg: "Access denied. One of the following scopes is required: [contact:user.id:readonly]" }
        : { code: 0, data: { user_list: (seen.body.emails as string[]).map((email) => (email === "alice@example.com" ? { email, user_id: "ou_new" } : { email })) } },
    );
    const ansEmail = await rig.call(senderKey, "chat_post", { to: "Alice@Example.com", text: "按邮箱发周报" });
    assert.match(ansEmail, /Feishu DM oc_dmnew/);
    assert.equal(r.fake.calls("POST", "/open-apis/im/v1/messages").at(-1)!.body.receive_id, "ou_new");
    await assert.rejects(rig.call(senderKey, "chat_post", { to: "nobody@example.com", text: "hi" }), /no Feishu user found for email nobody@example\.com/);
    scopeOk = false;
    await assert.rejects(rig.call(senderKey, "chat_post", { to: "other@example.com", text: "hi" }), /contact:user\.id:readonly/);
  } finally {
    await r.close();
    await rig.close();
  }
});
