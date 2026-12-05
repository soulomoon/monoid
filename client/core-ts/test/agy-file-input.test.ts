// An Antigravity chat's messages sent as a file its agent reads (experimental `agyFileInput`, src/agy-file-input.ts):
// what goes to the station, and what every page shows of it, sent from here or read back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { CoreError } from "../src/error.ts";
import { AGY_FILE_INPUT_NAME, AgyFileTexts, findAgyFileInputAttachment, isThreadCommand, makeAgyFileInputName } from "../src/agy-file-input.ts";
import { cleanReceivedMessageText, presentHistory, presentHistoryUncached } from "../src/history.ts";
import { sentAs } from "../src/views/local.ts";
import { apply as applyOps } from "../src/delta.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { base, entry, Raw, session, started, stationReplies } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// The station's own rule for a pasted text (station/src/agents/instructions.ts).
const STATION_PASTED = /^pasted-text-[0-9a-f-]{36}\.txt$/;

test("its_names_are_pasted_texts_to_the_station_and_no_paste_of_the_apps_is_one", () => {
  for (let i = 0; i < 64; i++) {
    const random = Uint8Array.from({ length: 16 }, (_, j) => (i * 37 + j * 11) & 0xff);
    const name = makeAgyFileInputName(random);
    assert.match(name, AGY_FILE_INPUT_NAME);
    assert.match(name, STATION_PASTED);
    assert.match(name, /^pasted-text-a9f10000-[0-9a-f-]{27}\.txt$/);
  }
  for (const other of ["pasted-text-0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b.txt", "pasted-text-a9f10001-0000-4000-8000-000000000000.txt", "a9f10000.txt"]) {
    assert.doesNotMatch(other, AGY_FILE_INPUT_NAME);
  }
  const file = { name: makeAgyFileInputName(new Uint8Array(16)), path: "/w/uploads/x.txt", size: 3 };
  assert.equal(findAgyFileInputAttachment([{ name: "a.png", path: "/w/a.png" }, file]), file);
  assert.equal(findAgyFileInputAttachment([{ name: "pasted-text-0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b.txt", path: "/w/p.txt" }]), null);
});

const viewer = "a@x.com";

/// A station whose chat 7 is k1's, an agent of `runtime`, the workspace switch on or not; what goes up and is posted, kept.
async function setup(runtime: string, on: boolean, extra: J = {}, reply?: Parameters<typeof stationReplies>[1], role = "owner") {
  const k1 = { ...session("k1"), runtime };
  const answers: J = {
    ...base(),
    "GET /workspace-settings": { workspaceSettings: null },
    "PUT /workspace-settings": { workspaceSettings: null },
    "GET /sessions": [k1],
    "GET /sessions/k1": { session: k1, threads: [], turns: [], jobs: [] },
    ...extra,
  };
  const s = await started(answers, 0, undefined, (h) => {
    h.cloud.role = role;
  });
  if (reply !== undefined) stationReplies(s.host, reply);
  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await s.host.settle();
      await s.host.time.pass(100);
    }
    await s.host.settle();
    apply(s.host, values);
  };
  if (on) call(s.core, ui, 9, "workspaceSettings.set", { workspace: "ws", agyFileInput: true });
  const inner = s.core.inner as J;
  inner.stations.requests.uploadName = () => Promise.resolve(null);
  const up: { name: string; text: string }[] = [];
  inner.stations.requests.uploadPart = (_addr: unknown, q: J, bytes: Uint8Array) => {
    up.push({ name: q.name, text: new TextDecoder().decode(bytes) });
    return Effect.succeed({ have: bytes.length, file: { name: q.name, path: `/w/uploads/2026-12-02-${up.length}-${q.name}`, size: bytes.length } });
  };
  const posted: J[] = [];
  // How its station answers a message: with its seq; never; or its answer lost (it may have it all the same).
  let answer: "seq" | "never" | "lost" = "seq";
  inner.stations.post = (_station: string, thread: number, message: J) => Effect.suspend(() => {
    posted.push({ thread, ...message });
    if (answer === "never") return Effect.never;
    if (answer === "lost") return Effect.fail(new CoreError("timeout", "no answer"));
    return Effect.succeed(3 + posted.length);
  });
  subscribe(s.core, ui, 1, { topic: "chat", station: "ws/st", thread: 7 });
  await settle();
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(" ")); };
  return {
    ...s, ui, values, settle, up, posted, warned, local: inner.views.local,
    hang: () => { answer = "never"; },
    lose: () => { answer = "lost"; },
    send: async (id: number, text: string, more: J = {}) => { call(s.core, ui, id, "chat.send", { station: "ws/st", thread: 7, text, ...more }); await settle(); },
    chat: () => v(values, 1),
    close: () => { console.warn = warn; s.core.close(); },
  };
}

test("off_or_to_another_agent_a_message_goes_as_it_was_written", async () => {
  for (const [runtime, on] of [["agy", false], ["claude", true], ["codex", true]] as const) {
    const t = await setup(runtime, on);
    await t.send(501, "修一下登录");
    assert.equal(t.posted.length, 1, `${runtime} ${on}`);
    assert.equal(t.posted[0].text, "修一下登录");
    assert.deepEqual(t.posted[0].attachments ?? [], []);
    assert.deepEqual(t.up, []);
    t.close();
  }
});

test("to_an_antigravity_agent_its_words_go_as_a_file_and_show_as_words_sent_and_landed", async () => {
  const t = await setup("agy", true);
  const text = "请把下面这段日志看一下：\nERROR at line 3 — 「中文」 & emoji 🚀";
  t.hang();
  await t.send(501, text);
  // To the station: no words, one file named as a pasted text that holds them.
  assert.equal(t.posted.length, 1);
  assert.equal(t.posted[0].text, "");
  assert.equal(t.posted[0].attachments.length, 1);
  const file = t.posted[0].attachments[0];
  assert.match(file.name, /^pasted-text-a9f10000-[0-9a-f-]{27}\.txt$/);
  assert.match(file.name, STATION_PASTED);
  assert.deepEqual(t.up, [{ name: file.name, text }]);
  // On its way: its words, not that file nor its going up.
  const going = t.chat().outbox;
  assert.equal(going.length, 1);
  assert.equal(going[0].text, text);
  assert.ok(going[0].words !== undefined);
  assert.deepEqual(going[0].attachments ?? [], []);
  assert.equal(going[0].uploads, undefined);
  assert.equal(going[0].inlineUpload, undefined);
  // Landed: its words, read from nowhere (they were kept as it was sent).
  const asked: string[] = [];
  stationReplies(t.host, (req) => {
    if (req.url.includes("/files?")) asked.push(req.url);
    return undefined;
  });
  t.push("thread", { id: 7, entries: [{ ...entry(4, ""), attachments: [file] }] }, "abcdef.4");
  await t.settle();
  const landed = t.chat().messages.find((m: J) => m.seq === 4);
  assert.equal(landed.text, text);
  assert.deepEqual(landed.attachments, []);
  assert.deepEqual(t.chat().outbox, []);
  assert.deepEqual(asked, []);
  assert.deepEqual(t.warned.filter((w) => /shape|dropped/i.test(w)), []);
  t.close();
});

test("a_message_with_files_sends_them_beside_the_file_of_its_words_and_shows_them_alone", async () => {
  const t = await setup("agy", true);
  const shot = { name: "shot.png", path: "/w/uploads/shot.png", size: 9 };
  t.hang();
  await t.send(501, "看图", { attachments: [shot] });
  assert.equal(t.posted[0].text, "");
  assert.deepEqual(t.posted[0].attachments.map((a: J) => a.name === shot.name || AGY_FILE_INPUT_NAME.test(a.name)), [true, true]);
  assert.deepEqual(t.chat().outbox[0].attachments.map((a: J) => a.name), ["shot.png"]);
  const words = t.posted[0].attachments.find((a: J) => a.name !== "shot.png");
  t.push("thread", { id: 7, entries: [{ ...entry(4, ""), attachments: [shot, words] }] }, "abcdef.4");
  await t.settle();
  const landed = t.chat().messages.find((m: J) => m.seq === 4);
  assert.equal(landed.text, "看图");
  assert.deepEqual(landed.attachments.map((a: J) => a.name), ["shot.png"]);
  t.close();
});

test("two_sent_one_after_another_leave_the_outbox_each_as_its_own_arrives_in_order", async () => {
  const t = await setup("agy", true);
  // (their answers lost: what tells each from the other is its file alone, the words of both being none)
  t.lose();
  await t.send(501, "第一条");
  await t.send(502, "第二条");
  assert.equal(t.posted.length, 2);
  assert.deepEqual(t.chat().outbox.map((m: J) => m.text), ["第一条", "第二条"]);
  const [a, b] = t.posted.map((p) => p.attachments[0]);
  assert.notEqual(a.name, b.name);
  // Its station says the first alone: the second stays on its way.
  t.push("thread", { id: 7, entries: [{ ...entry(4, ""), attachments: [a] }] }, "abcdef.4");
  await t.settle();
  assert.deepEqual(t.chat().outbox.map((m: J) => m.text), ["第二条"]);
  t.push("thread", { id: 7, entries: [{ ...entry(5, ""), attachments: [b] }] }, "abcdef.5");
  await t.settle();
  assert.deepEqual(t.chat().outbox, []);
  assert.deepEqual(t.chat().messages.filter((m: J) => m.seq >= 4).map((m: J) => [m.seq, m.text]), [[4, "第一条"], [5, "第二条"]]);
  t.close();
});

test("read_on_another_device_its_words_come_from_the_station_once_and_show_in_place_of_the_file", async () => {
  const name = "pasted-text-a9f10000-1234-4abc-8def-0123456789ab.txt";
  const file = { name, path: `/w/uploads/2026-12-02-x-${name}`, size: 12 };
  const paste = { name: "pasted-text-0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b.txt", path: "/w/uploads/p.txt", size: 5 };
  const extra = { "GET /threads/7/entries?limit=50": { last: 5, entries: [entry(1, "m1"), entry(2, "m2"), entry(3, "m3"), { ...entry(4, ""), attachments: [file] }, { ...entry(5, ""), attachments: [paste] }] } };
  const asked: string[] = [];
  const t = await setup("agy", false, extra, (req) => {
    if (!req.url.includes("/files?")) return undefined;
    asked.push(new URL(req.url).searchParams.get("name") ?? "");
    return new Raw({ status: 200, headers: [["content-type", "text/plain"]], body: new TextEncoder().encode("别处写的话 ✓") });
  });
  // (read again on a change of the chat: still once)
  t.push("thread", { id: 7, entries: [entry(6, "m6")] }, "abcdef.6");
  await t.settle();
  await t.settle();
  const shown = t.chat().messages;
  const landed = shown.find((m: J) => m.seq === 4);
  assert.equal(landed.text, "别处写的话 ✓");
  assert.deepEqual(landed.attachments, []);
  // An ordinary paste of the app's is the file it is.
  const pasted = shown.find((m: J) => m.seq === 5);
  assert.equal(pasted.text, "");
  assert.deepEqual(pasted.attachments.map((a: J) => a.name), [paste.name]);
  assert.deepEqual(asked, [`2026-12-02-x-${name}`]);
  t.close();
});

test("a_new_chat_asked_for_an_antigravity_agent_queues_its_first_words_as_a_file", async () => {
  // (asked for here and not made yet: its agent is to be an Antigravity one)
  const t = await setup("claude", true);
  t.local.pendingNew("ws/st", { runtime: "agy", model: "gemini" }, "new:chat-1");
  call(t.core, t.ui, 602, "chat.send", { station: "ws/st", session: "new:chat-1", text: "开个新对话" });
  await t.settle();
  const queued = t.local.pending("new:chat-1")?.queue ?? [];
  assert.equal(queued.length, 1);
  assert.equal(queued[0].text, "开个新对话");
  assert.equal(typeof queued[0].inlineUpload, "string");
  assert.equal(sentAs(queued[0]).text, "");
  assert.deepEqual(t.up.map((u) => u.text), ["开个新对话"]);
  t.close();
});

test("execution_history_cleans_pasted_wrapper_and_inlines_agy_message_words", () => {
  const name = "pasted-text-a9f10000-e872-4cee-937f-28742949d3eb.txt";
  const path = `/Users/example/.stillfail/sessions/chat/c-1/workspace/uploads/2026-12-02T14-04-53-1e291e-${name}`;
  const raw =
    "The user pasted text into the composer; its full contents are in these text attachments. Read them as part of the user's message:\n" +
    `- ${path}\n\n` +
    "Attached files:\n" +
    `- ${path} (${name}, 6 bytes)`;
  // Without cached text: Attached files block is still cleaned (no raw path / duplicate filename leak).
  const withoutCache = cleanReceivedMessageText(raw);
  assert.ok(!withoutCache.includes("Attached files:"), withoutCache);
  assert.ok(!withoutCache.includes("/Users/example"), withoutCache);
  assert.equal(withoutCache.split(name).length - 1, 1);
  // With cached text: shows the original message text directly.
  assert.equal(cleanReceivedMessageText(raw, (p) => (p === path ? "你好" : undefined)), "你好");
  // Alongside another attachment: keeps both original words and the real attachment name.
  const withImage = `${raw}\n- /Users/example/uploads/shot.png (shot.png, 1024 bytes)`;
  const both = cleanReceivedMessageText(withImage, (p) => (p === path ? "你好" : undefined));
  assert.ok(both.startsWith("你好\n"), both);
  assert.ok(both.includes("shot.png"), both);
  assert.ok(!both.includes(name), both);
  // Non-empty text before pasted-text wrapper + Attached files: both wrappers clean cleanly.
  const normalPaste =
    "看这段日志\n\n" +
    "The user pasted text into the composer; its full contents are in these text attachments. Read them as part of the user's message:\n" +
    "- /Users/example/uploads/2026-pasted-text-0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b.txt\n\n" +
    "Attached files:\n" +
    "- /Users/example/uploads/2026-pasted-text-0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b.txt (pasted-text-0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b.txt, 18000 bytes)";
  const cleanedNormal = cleanReceivedMessageText(normalPaste);
  assert.ok(cleanedNormal.startsWith("看这段日志\n"), cleanedNormal);
  assert.ok(!cleanedNormal.includes("Attached files:"), cleanedNormal);
  assert.ok(!cleanedNormal.includes("/Users/example"), cleanedNormal);

  // presentHistory invalidates page & item cache once agyText resolves.
  const live = {
    loaded: true,
    timeline: [
      { kind: "user", at: "2026-12-02T14:05:00Z", text: `<message via="web" thread="CHAT/1" from="Lin (lin@example.com)" ts="1.0">\n${raw}\n</message>` },
    ],
  };
  let kept: string | undefined = undefined;
  const cx = {
    threads: [{ id: 1, address: "CHAT/1", title: "" }],
    members: [],
    slackUsers: [],
    botUserId: null,
    botName: "bot",
    runtime: "agy",
    started: true,
    offsetMin: 0,
    workspaces: new Map(),
    agyText: (p: string) => (p === path ? kept : undefined),
  };
  const before = presentHistory(live, cx);
  assert.equal(before.items[0].body.content.messages[0].text, withoutCache);
  kept = "你好";
  const after = presentHistory(live, cx);
  const fresh = presentHistoryUncached(live, cx);
  assert.equal(after.items[0].body.content.messages[0].text, "你好");
  assert.deepEqual(after, fresh);
});

test("workspace_settings_sync_via_station_sse_isolate_workspaces_and_gate_members", async () => {
  const puts: J[] = [];
  let stationRecord: J = null;
  const k1 = { ...session("k1"), runtime: "agy" };
  const answers: J = { ...base(), "GET /sessions": [k1], "GET /sessions/k1": { session: k1, threads: [], turns: [], jobs: [] } };
  const s = await started(answers, 0, undefined, (h) => {
    h.cloud.role = "owner";
    h.cloud.me = { relay_urls: ["https://relay.test"] };
    h.cloud.more = [{ id: "ws2", name: "Other", role: "owner", stations: [] }];
  });
  stationReplies(s.host, (req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (req.method === "GET" && path === "/admin/api/workspace-settings") return { workspaceSettings: stationRecord };
    if (req.method === "PUT" && path === "/admin/api/workspace-settings") {
      const body = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array()));
      puts.push(body.workspaceSettings);
      stationRecord = body.workspaceSettings;
      return { workspaceSettings: stationRecord };
    }
    return undefined;
  });
  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await s.host.settle();
      await s.host.time.pass(100);
    }
    await s.host.settle();
    apply(s.host, values);
  };
  subscribe(s.core, ui, 10, { topic: "workspaceWays", workspace: "ws" });
  subscribe(s.core, ui, 11, { topic: "workspaceWays", workspace: "ws2" });
  await settle();
  assert.equal((v(values, 10) as J).agyFileInput, false);
  assert.equal((v(values, 11) as J).agyFileInput, false);

  // Turning on in ws updates ws alone and pushes PUT /workspace-settings to ws's station.
  call(s.core, ui, 20, "workspaceSettings.set", { workspace: "ws", agyFileInput: true });
  await settle();
  assert.equal((v(values, 10) as J).agyFileInput, true);
  assert.equal((v(values, 11) as J).agyFileInput, false);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].agyFileInput, true);

  // Remote change announced via SSE updates the client after GET /workspace-settings.
  stationRecord = { agyFileInput: false, rev: puts[0].rev + 10, at: puts[0].at + 10 };
  s.push("workspaceSettings", { workspace: "ws" });
  await settle();
  assert.equal((v(values, 10) as J).agyFileInput, false);
  s.core.close();

  // Member reads station's setting via GET + SSE, cannot call workspaceSettings.set, and never PUTs.
  const memberPuts: J[] = [];
  let memberRemote: J = { agyFileInput: true, rev: 1796223000000, at: 1796223000000 };
  const sm = await started(answers, 0, undefined, (h) => {
    h.cloud.role = "member";
    h.cloud.me = { relay_urls: ["https://relay.test"] };
    stationReplies(h.host, (req) => {
      const path = req.url.replace("https://stillfail.test", "");
      if (req.method === "GET" && path === "/admin/api/workspace-settings") return { workspaceSettings: memberRemote };
      if (req.method === "PUT" && path === "/admin/api/workspace-settings") {
        memberPuts.push(req.body);
        return { workspaceSettings: memberRemote };
      }
      return undefined;
    });
  });
  const mui = sm.core.connect();
  const mvals = new Map<number, unknown>();
  const mreplies = new Map<number, J>();
  const msettle = async () => {
    for (let i = 0; i < 4; i++) {
      await sm.host.settle();
      await sm.host.time.pass(100);
    }
    await sm.host.settle();
    for (const [, message] of sm.host.takeEmitted()) {
      const m = message as Record<string, unknown>;
      if ("value" in m) mvals.set(m.id as number, m.value);
      else if ("delta" in m) mvals.set(m.id as number, applyOps(mvals.get(m.id as number), m.delta as never));
      else if ("error" in m || "result" in m) mreplies.set(m.id as number, m);
    }
  };
  subscribe(sm.core, mui, 30, { topic: "workspaceWays", workspace: "ws" });
  await msettle();
  assert.equal((v(mvals, 30) as J).agyFileInput, true);
  assert.equal(memberPuts.length, 0);
  call(sm.core, mui, 31, "workspaceSettings.set", { workspace: "ws", agyFileInput: false });
  await msettle();
  assert.equal(mreplies.get(31)?.error?.code, "http_403");
  assert.equal((v(mvals, 30) as J).agyFileInput, true);
  assert.equal(memberPuts.length, 0);
  // Remote SSE turns it off for the member too.
  memberRemote = { agyFileInput: false, rev: 1796223000005, at: 1796223000005 };
  sm.push("workspaceSettings", { workspace: "ws" });
  await msettle();
  assert.equal((v(mvals, 30) as J).agyFileInput, false);
  sm.core.close();
});

test("thread_commands_stay_plain_text_and_meta_writes_coalesce", async () => {
  for (const cmd of ["-stop", "  -STOP ", "-compact", "-clear", "<@U123> -stop", "<@A1> <@B2> -compact"]) {
    assert.equal(isThreadCommand(cmd), true, cmd);
  }
  for (const normal of ["hello", "-stop please", "/plan do work", "<@bad id> -stop", ""]) {
    assert.equal(isThreadCommand(normal), false, normal);
  }

  // End-to-end: -stop / -compact / -clear bypass file upload in an agy chat even when agyFileInput is on.
  const s = await setup("agy", true);
  await s.send(60, "-stop");
  await s.send(61, "<@U99> -compact");
  await s.send(62, "-clear");
  assert.equal(s.up.length, 0);
  assert.deepEqual(
    s.posted.map((p) => p.text),
    ["-stop", "<@U99> -compact", "-clear"],
  );

  // End-to-end: messages with CC ticked bypass file upload so Slack/Feishu copies receive readable text.
  call(s.core, s.ui, 63, "chat.cc", { station: "ws/st", thread: 7, to: 99, on: true });
  await s.settle();
  await s.send(64, "发给抄送的原文");
  assert.equal(s.up.length, 0);
  assert.equal(s.posted.at(-1).text, "发给抄送的原文");
  assert.deepEqual(s.posted.at(-1).cc, [99]);
  s.close();

  // AgyFileTexts coalesces burst puts into a single AccountDb.setMeta write per microtask.
  let writes = 0;
  let lastWritten = "";
  const fakeDb = {
    meta: () => null,
    setMeta: (_k: string, val: string) => {
      writes++;
      lastWritten = val;
    },
  } as unknown as Parameters<AgyFileTexts["put"]>[3];
  const texts = new AgyFileTexts();
  for (let i = 0; i < 5; i++) {
    texts.put("ws/st1", `/w/uploads/pasted-text-a9f10000-0000-4000-8000-00000000000${i}.txt`, `msg ${i}`, fakeDb);
  }
  assert.equal(writes, 0);
  await Promise.resolve();
  assert.equal(writes, 1);
  assert.equal(JSON.parse(lastWritten).length, 5);
});
