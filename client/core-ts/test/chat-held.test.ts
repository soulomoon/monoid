// A chat's files whose pictures this device keeps (AccountDb.file_kept: an image's thumbnail, a video's still): its
// view says so (`held`, views.ts drawn), through the shape it is sent in (shapes/schema.ts Attachment), so the app's
// first page waits for them as for the rest of what it shows; one not kept says nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { answers, apply, call, subscribe, v } from "./helpers.ts";
import { base, entry, session, started, threadView } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const reply = { thread: 7, n: 1, kind: "message", target: null, ts: "1.0", authorKind: "agent", author: "k1", text: "两张图", at: 1, attachments: [{ name: "a.png", path: "/w/k1/a.png", size: 3 }, { name: "b.png", path: "/w/k1/b.png", size: 3 }] };

test("a_chats_files_whose_pictures_the_device_keeps_say_so_in_its_view", async () => {
  const answers = { ...base(), "GET /threads/7/entries?limit=50": { last: 1, entries: [reply] }, "GET /sessions/k1/files?name=a.png&thumb=1": "small" };
  const { host, core } = await started(answers);
  const ui = core.connect();
  // a.png's thumbnail asked once (kept on the device as it comes), b.png's never
  call(core, ui, 1, "station.file", { station: "ws/st", key: "k1", name: "a.png", thumb: true });
  await host.settle();
  subscribe(core, ui, 2, { topic: "chat", station: "ws/st", thread: 7 });
  await host.settle();
  await host.settle();
  const value = host.takeEmitted().map(([, m]) => m as J).filter((m) => m.id === 2 && "value" in m).at(-1)?.value;
  const files = value?.messages?.find((m: J) => m.seq === 1)?.attachments ?? [];
  assert.deepEqual(files.map((f: J) => [f.name, f.owner, f.held]), [["a.png", "k1", true], ["b.png", "k1", undefined]]);
  core.close();
});

test("migrated external uploads use the surviving session through previews and kept files", async () => {
  const k2 = { ...session("k2"), workspace: "/repo" };
  const k3 = { ...session("k3"), workspace: "/repo" };
  const thread = { ...threadView(7, 3), sessions: [k2, k3].map((s, i) => ({ thread: 7, session: s.key, connect: s.connect, joinedAt: i + 1 })) };
  const file = (path: string) => ({ name: "shot.png", path, size: 3 });
  // The station's upload tags are the first 24 hex characters of SHA-256 of k3 and k2.
  const moved = file("/data/session-uploads/2f5052c9fd15b19a18c584d0/shot.png");
  const windows = file(String.raw`C:\data\session-uploads\015f7e6bc5aeaf483724089e\shot.png`);
  const person = file(String.raw`C:\data\session-uploads\2f5052c9fd15b19a18c584d0\other.png`);
  const nested = file("/data/session-uploads/2f5052c9fd15b19a18c584d0/nested/shot.png");
  const unknown = file("/data/session-uploads/000000000000000000000000/shot.png");
  const deleted = { ...entry(1, "Moved"), authorKind: "agent", author: "deleted", authorName: "Original agent", attachments: [moved, windows] };
  const { host, core } = await started({
    ...base(),
    "GET /sessions": [k2, k3],
    "GET /threads": [thread],
    "GET /threads/7": thread,
    "GET /chats?shared=1": [{ ...(base()["GET /chats?shared=1"] as J[])[0], id: "k2", session: "k2", agents: [k2, k3] }],
    "GET /sessions/k2": { session: k2, threads: [thread], turns: [], jobs: [] },
    "GET /sessions/k3": { session: k3, threads: [], turns: [], jobs: [] },
    "GET /threads/7/entries?limit=50": { last: 3, entries: [deleted, { ...entry(2, "A person's file"), attachments: [person] }, { ...deleted, n: 3, ts: "3.0", attachments: [nested, unknown] }] },
    "GET /sessions/k3/files?name=shot.png&thumb=1": "small",
    "GET /sessions/k3/files?name=other.png&thumb=1": "small",
    "GET /sessions/k3/files?name=shot.png": "full",
  });
  try {
    const ui = core.connect();
    const values = new Map<number, unknown>();
    call(core, ui, 1, "station.file", { station: "ws/st", key: "k3", name: "shot.png", thumb: true });
    call(core, ui, 5, "station.file", { station: "ws/st", key: "k3", name: "other.png", thumb: true });
    await host.settle();
    subscribe(core, ui, 2, { topic: "chat", station: "ws/st", thread: 7 });
    await host.time.pass(3000, 100);
    apply(host, values);
    const view = v(values, 2);
    assert.deepEqual(view?.agents?.map((a: J) => a.session.key), ["k2", "k3"]);
    const messages = view.messages;
    assert.equal(messages[0].author, "deleted");
    assert.equal(messages[0].by.name, "Original agent");
    assert.deepEqual(messages.map((m: J) => m.attachments.map((f: J) => [f.owner, f.held])), [
      [["k3", true], ["k2", undefined]],
      [["k3", true]],
      [["deleted", undefined], ["deleted", undefined]],
    ], "migrated files project the surviving session and its kept thumbnail");
    subscribe(core, ui, 3, { topic: "imageNear", station: "ws/st", thread: 7, path: windows.path });
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 3).before?.owner, "k3");
    call(core, ui, 4, "station.file", { station: "ws/st", key: messages[0].attachments[0].owner, name: "shot.png" });
    await host.settle();
    assert.ok(answers(host.takeEmitted(), 4)?.ok);
  } finally {
    core.close();
  }
});
