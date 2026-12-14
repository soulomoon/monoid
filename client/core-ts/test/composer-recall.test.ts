// A chat's composer's history (↑ in the app): what the viewer said in the chat (`chat.said.mine`, views.ts
// `saidMine`), and a message of it sent again with the draft's files and quotes, the draft's words left as they are
// (`composer.take`'s `text`, composer.ts), its changes kept with the draft (`composer.recall`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { SOON_MS } from "../src/data.ts";
import { answers, call } from "./helpers.ts";
import { base, entries, started, threadView } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const S = "ws/st";
const AT = Date.UTC(2026, 0, 5, 9, 30);
const said = (n: number, over: J = {}) => ({ thread: 7, n, kind: "message", target: null, ts: `${n}.0`, authorKind: "person", author: "a@x.com", text: `m${n}`, at: AT + n * 1000, ...over });
/// What a call answered, the messages before it taken.
const answer = (host: { takeEmitted: () => [number, unknown][] }, id: number) => answers(host.takeEmitted() as never, id) as J;

test("what_the_viewer_said_is_their_own_words_as_written_merged_with_edits_a_run_of_the_same_one_then_the_outbox", async () => {
  const { host, core } = await started({
    ...base(),
    "GET /threads": [threadView(7, 9)],
    "GET /threads/7/entries?limit=50": { first: 1, last: 9, entries: [
      said(1, { text: "先看列表" }),
      // Another person's, an agent's, still.fail's own: not the viewer's.
      said(2, { author: "b@x.com", text: "我也说一句" }),
      said(3, { authorKind: "agent", author: "k1", text: "好" }),
      // A mention kept as its mark (never as shown); only a picture, nothing said: left out.
      said(4, { text: "看 @[发布清单](chat:ws/st/s9) 这里" }),
      said(5, { text: "", attachments: [{ name: "shot.png", path: "/u/shot.png", size: 3 }] }),
      // The same words twice running: one, the latest.
      said(6, { text: "再跑一次" }),
      said(7, { text: "再跑一次" }),
      said(8, { text: "旧的说法" }),
      // An edit of 8: its words now.
      { thread: 7, n: 9, kind: "edit", target: 8, ts: "9.0", authorKind: "person", author: "a@x.com", text: "新的说法", at: AT + 9000 },
    ] },
  });
  const ui = core.connect();
  await host.time.pass(500, 10);
  host.takeEmitted();
  call(core, ui, 1, "chat.said.mine", { station: S, thread: 7 });
  await host.time.pass(100);
  const got = answer(host, 1).ok;
  assert.deepEqual(got.items.map((m: J) => [m.key, m.text]), [
    ["s:1", "先看列表"], ["s:4", "看 @[发布清单](chat:ws/st/s9) 这里"], ["s:7", "再跑一次"], ["s:8", "新的说法"],
  ]);
  assert.match(got.items[0].when, /\d\d:\d\d$/);
  assert.deepEqual([got.first, got.ceiling], [true, 9]);
  // Before one of them: the older alone, still the first reached (one of a run cut there is its own: the page joins it).
  call(core, ui, 2, "chat.said.mine", { station: S, thread: 7, before: 7, ceiling: 9 });
  await host.time.pass(100);
  const older = answer(host, 2).ok;
  assert.deepEqual([older.items.map((m: J) => m.key), older.first], [["s:1", "s:4", "s:6"], true]);
  // What waits in the outbox comes after, not refused; none of it before a seq.
  call(core, ui, 3, "chat.send", { station: S, thread: 7, text: "还没到" });
  await host.time.pass(1);
  call(core, ui, 4, "chat.said.mine", { station: S, thread: 7 });
  await host.time.pass(1);
  const outboxed = answer(host, 4).ok;
  assert.equal(outboxed.items.at(-1).text, "还没到");
  assert.match(outboxed.items.at(-1).key, /^o:/);
  core.close();
});

test("older_than_the_device_holds_is_read_a_page_at_a_time_till_some_of_the_viewers_is_found", async () => {
  // 120 entries, the device holding the last 50 at first; the viewer said something only in the first 20.
  const agent = (from: number, to: number) => entries(from, to).map((e) => ({ ...e, authorKind: "agent", author: "k1" }));
  const { host, core } = await started({
    ...base(),
    "GET /threads": [threadView(7, 120)],
    "GET /threads/7/entries?limit=50": { last: 120, entries: agent(71, 120) },
    "GET /threads/7/entries?from=21&to=70": { last: 120, entries: agent(21, 70) },
    "GET /threads/7/entries?from=1&to=20": { last: 120, entries: [...entries(1, 2), ...agent(3, 20)] },
  });
  const ui = core.connect();
  await host.time.pass(500, 10);
  host.takeEmitted();
  call(core, ui, 1, "chat.said.mine", { station: S, thread: 7 });
  await host.time.pass(2000, 50);
  const got = answer(host, 1).ok;
  assert.deepEqual(got.items.map((m: J) => [m.key, m.text]), [["s:1", "m1"], ["s:2", "m2"]]);
  assert.deepEqual([got.first, got.ceiling], [true, 120]);
  core.close();
});

test("a_message_of_the_history_is_taken_to_send_with_the_drafts_quotes_and_files_its_words_left_as_they_are", async () => {
  const { host, core } = await started();
  const composers = core.inner.composers;
  const key = "ws/st:k";
  composers.text(key, "草稿 D");
  composers.quote(key, { id: "q1", author: "Opus", text: "引用", comment: "" }, false);
  composers.link(key, { url: "https://example.com/a" });
  const taken = composers.take(key, null, "改过的 B'");
  assert.equal(taken.text, "改过的 B'\nhttps://example.com/a");
  assert.equal(taken.quotes.length, 1);
  // The draft's words stay; its quotes and files went with it.
  const now = composers.value(key) as J;
  assert.deepEqual([now.text, now.quotes.length, now.files.length], ["草稿 D", 0, 0]);
  // Written meanwhile, then refused: its quotes and files back after what is there, the words as written now.
  composers.text(key, "草稿 D，又写了");
  const back = composers.restore(key, "没发出去", true);
  assert.equal(back.back, true);
  const after = composers.value(key) as J;
  assert.deepEqual([after.text, after.quotes.map((q: J) => q.id), after.files.length, after.error], ["草稿 D，又写了", ["q1"], 1, "没发出去"]);
  // Put back once only.
  assert.equal(composers.restore(key, null, false).back, false);
  assert.deepEqual([(composers.value(key) as J).quotes.length, (composers.value(key) as J).files.length], [1, 1]);
  core.close();
  await host.settle();
});

test("what_was_changed_of_the_history_is_kept_with_the_draft_on_the_device_its_words_empty_or_not", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  const key = "ws/st:k";
  call(core, ui, 1, "composer.recall", { key, edits: { "s:3": "改过的", "s:4": "  ", "o:x": "还没到的改了" } });
  await host.time.pass(SOON_MS + 100, 10);
  const set = answer(host, 1).ok;
  // Nothing written: no change kept.
  assert.deepEqual(set.edits, { "s:3": "改过的", "o:x": "还没到的改了" });
  // The draft holds no words, yet it is kept, with them.
  const kept = core.inner.data.get({ topic: "draft", station: "ws/st", chat: "k" }) as J;
  assert.deepEqual(kept?.recallEdits, { "s:3": "改过的", "o:x": "还没到的改了" });
  // Read back as the app asks it (no `edits`).
  call(core, ui, 2, "composer.recall", { key });
  await host.time.pass(10);
  assert.deepEqual(answer(host, 2).ok.edits, { "s:3": "改过的", "o:x": "还没到的改了" });
  // Let go of (sent): the draft, holding nothing else, no longer kept.
  call(core, ui, 3, "composer.recall", { key, edits: {} });
  await host.time.pass(SOON_MS + 100, 10);
  assert.equal(core.inner.data.get({ topic: "draft", station: "ws/st", chat: "k" }), undefined);
  core.close();
});

test("entry gap zero never covers an edit or the missing last entry", async () => {
  for (const hole of [501, 901]) {
    const edit = said(hole, { kind: "edit", target: 500, text: "edited" });
    const path = hole === 501 ? "from=501&to=501" : "after=900&limit=50";
    const { core, host } = await started({
      ...base(),
      ["GET /threads/7/entries?" + path]: { last: 901, entries: [edit] },
    });
    const ui = core.connect();
    const { data, views } = core.inner;
    const rows: [number, J][] = [];
    for (let n = 0; n <= 901; n++) {
      if (n !== hole) rows.push([n, n === 500 ? said(n) : said(n, { authorKind: "agent", author: "k1" })]);
    }
    data.putItems("entry", S, "7", rows);
    data.raiseLast(S, 7, 901);
    for (const top of [500, 501, 901, 902]) {
      const held = views.saidMine(S, 7, null, top);
      const low = top < hole ? 1 : top > 901 ? top + 1 : hole + 1;
      assert.deepEqual([held.low, held.first, held.items.map((m) => m.text)], [low, low === 1, low === 1 ? ["m500"] : []]);
    }
    host.takeEmitted();
    call(core, ui, 10, "chat.said.mine", { station: S, thread: 7, ceiling: 901 });
    await host.time.pass(500, 10);
    const result = answer(host, 10).ok;
    assert.deepEqual([result.first, result.ceiling, result.items.map((m: J) => [m.key, m.text])], [true, 901, [["s:500", "edited"]]]);
    core.close();
  }
});
