// Whose workspace keeps a chat's file (`owner`, views.ts drawn): an agent's message's, its own session's, also while
// the chat's agents leave that agent out (its detail not had: refused here, or not answered on a phone's slow link).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { inlinePreviews, previewRow } from "../src/inline-previews.ts";
import { get } from "../src/util.ts";
import { call, subscribe } from "./helpers.ts";
import { base, session, started, status, threadView } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const sent = { thread: 7, n: 1, kind: "message", target: null, ts: "1.0", authorKind: "agent", author: "k2", text: "图", at: 1, attachments: [{ name: "a.png", path: "/w2/uploads/a.png", size: 3 }] };

async function drawn(detail: "read" | "refused"): Promise<[string[], string | undefined]> {
  const k1 = { ...session("k1"), workspace: "/w1" };
  const k2 = { ...session("k2"), workspace: "/w2" };
  const thread = { ...threadView(7, 1), sessions: [{ thread: 7, session: "k1", connect: "ember", joinedAt: 1 }, { thread: 7, session: "k2", connect: "ember", joinedAt: 2 }] };
  const answers: J = {
    ...base(),
    "GET /sessions": [k1, k2],
    "GET /sessions/k1": { session: k1, threads: [], turns: [], jobs: [] },
    "GET /sessions/k2": detail === "refused" ? status(404, { error: "unknown session k2" }) : { session: k2, threads: [], turns: [], jobs: [] },
    "GET /threads": [thread],
    "GET /threads/7/entries?limit=50": { last: 1, entries: [sent] },
  };
  const { host, core } = await started(answers);
  const ui = core.connect();
  subscribe(core, ui, 2, { topic: "chat", station: "ws/st", thread: 7 });
  for (let i = 0; i < 10; i++) {
    await host.settle();
    await host.time.pass(5_000);
  }
  const value = host.takeEmitted().map(([, m]) => m as J).filter((m) => m.id === 2 && "value" in m).at(-1)?.value;
  core.close();
  return [(value?.agents ?? []).map((a: J) => a.session?.key), value?.messages?.find((m: J) => m.seq === 1)?.attachments?.[0]?.owner];
}

test("an_agents_files_are_kept_by_its_own_session_whether_or_not_the_chat_has_its_detail", async () => {
  assert.deepEqual(await drawn("read"), [["k1", "k2"], "k2"]);
  assert.deepEqual(await drawn("refused"), [["k1"], "k2"]);
});

test("inline previews follow the placed attachment through a chat subscription only", async () => {
  const source = "<p>例🌊</p>\n";
  const file = { name: "page.HTML", path: "/w/page.HTML", size: Buffer.byteLength(source), inlinePreview: source, pv: "AAAAAAAAAAA" };
  const entry = { ...sent, author: "k1", text: "[page](page.HTML)", attachments: [file, { ...file, path: "/w/other.HTML" }] };
  const { host, core } = await started({
    ...base(),
    "GET /threads": [threadView(7, 1)],
    "GET /threads/7/entries?limit=50": { last: 1, entries: [entry] },
  });
  try {
    const ui = core.connect();
    const chat = { topic: "chat", station: "ws/st", thread: 7, session: null };
    for (const [i, topic] of ["chat", "chat", "thread", "letters", "chatLetters", "chatThings"].entries()) {
      subscribe(core, ui, i + 1, { ...chat, topic, ...(i === 1 ? { compact: true } : {}) });
    }
    await host.settle();
    const values = new Map(host.takeEmitted().map(([, m]) => m as J).filter((m) => "value" in m).map((m) => [m.id, m]));
    for (const id of [1, 2]) {
      const { inlinePreviews, ...rest } = (core.inner.store.value(id === 1 ? chat : { ...chat, compact: true }) as J).ok;
      const frame = values.get(id);
      assert.equal(frame.value.messages[0].attachments[0].pv, createHash("sha256").update(source).digest().subarray(0, 8).toString("base64").slice(0, 11));
      assert.ok(!("pv" in frame.value.messages[0].attachments[1]));
      assert.deepEqual(frame.value.inlinePreviews[file.path], [0, file.size]);
      assert.equal(Buffer.from(frame.bytes).toString(), source);
      assert.deepEqual(rest.messages[0].placed, [file.name]);
      assert.deepEqual(inlinePreviews, { [file.path]: source });
      assert.doesNotMatch(JSON.stringify(rest), /inlinePreview|例🌊/);
    }
    for (const id of [3, 4, 5, 6]) {
      assert.ok(values.has(id), "missing topic " + id);
      assert.doesNotMatch(JSON.stringify(values.get(id)), /"pv"|inlinePreview|例🌊/);
    }
    call(core, ui, 7, "chat.publishPreview", { station: "ws/st", thread: 7 });
    await host.settle();
    const published = host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === 7)?.ok;
    assert.equal(published?.list.length, 1);
    assert.doesNotMatch(JSON.stringify(published), /"pv"|inlinePreview|例🌊/);
  } finally {
    core.close();
  }
});

test("inline previews keep a placement's original by its version, whatever another placement at the path lacks", () => {
  const file = { name: "page.html", path: "/shared/page", size: 3, owner: "k1" };
  const chat = { station: "ws/st", thread: 7, sql: () => undefined };
  const row = (seq: number, owner: string, raw?: string) => {
    const shown = { ...file, owner };
    return previewRow({ seq, attachments: [shown], placed: [file.name] }, raw ? [{ ...file, inlinePreview: raw }] : [shown]);
  };
  const source = row(1, "k1", "abc");
  const other = row(2, "k2");
  // (the app takes text only where a placement names its digest: the one without a version never borrows it)
  assert.equal(get(source.message.attachments[0], "pv"), createHash("sha256").update("abc").digest().subarray(0, 8).toString("base64").slice(0, 11));
  assert.equal(get(other.message.attachments[0], "pv"), undefined);
  assert.deepEqual(other.sources, []);
  assert.deepEqual(inlinePreviews([source, other], null, chat), { [file.path]: "abc" });
  assert.deepEqual(inlinePreviews([other, source], null, chat), { [file.path]: "abc" });
  // (two versions at one path: the one nearest where the page opens is carried, the other placement reads its file)
  assert.deepEqual(inlinePreviews([source, row(2, "k2", "xyz")], null, chat), { [file.path]: "xyz" });
});

test("inline previews reject a malformed string even when replacement would match the declared size", async () => {
  const entry = {
    ...sent, author: "k1", text: "[a](a.htm) [b](b.mbui)",
    attachments: [
      { name: "a.htm", path: "/w/a.htm", inlinePreview: "\ud800", size: 3 },
      { name: "b.mbui", path: "/w/\udfff", inlinePreview: "{}", size: 2 },
    ],
  };
  const { host, core } = await started({
    ...base(), "GET /threads": [threadView(7, 1)], "GET /threads/7/entries?limit=50": { last: 1, entries: [entry] },
  });
  try {
    const chat = { topic: "chat", station: "ws/st", thread: 7 };
    subscribe(core, core.connect(), 1, chat);
    await host.settle();
    const value = (core.inner.store.value(chat) as J).ok;
    assert.deepEqual(value.messages[0].placed, ["a.htm", "b.mbui"]);
    assert.ok(!("inlinePreviews" in value));
    assert.doesNotMatch(JSON.stringify(value.messages), /"pv"/);
    assert.ok(host.takeEmitted().every(([, m]) => !(m as J).bytes));
  } finally {
    core.close();
  }
});
