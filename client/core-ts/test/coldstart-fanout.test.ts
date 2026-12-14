// What a station's link asks of it as it opens and as events come: a burst of events naming the viewer's marks becomes
// one read of them (sync.ts `#marksRead`, EVENTS_COALESCE_MS).
import assert from "node:assert/strict";
import { test } from "node:test";
import { EVENTS_COALESCE_MS, MARKS_AWAY_COALESCE_MS, READ_RETRY_MS } from "../src/station/sync.ts";
import { OTHER_WORKSPACE_MOST_MS } from "../src/station/link.ts";
import { Priority } from "../src/sync/scheduler.ts";
import { apply, call, subscribe } from "./helpers.ts";
import { run } from "./run.ts";
import { jsonResponse } from "../src/testing.ts";
import { base, started, stationLater, stationReplies, status } from "./station-fixture.ts";

/// The paths of the reads asked of the station since `from`, read one by one or in a batch (POST /batch).
const asked = (host: { requests: { method: string; url: string; body?: Uint8Array | null }[] }, from = 0): string[] =>
  host.requests.slice(from).flatMap((r) => {
    const path = r.url.replace("https://stillfail.test/admin/api", "");
    if (r.method === "POST" && path === "/batch") return (JSON.parse(new TextDecoder().decode(r.body ?? new Uint8Array())) as { gets: string[] }).gets;
    return [`${r.method === "GET" ? "" : `${r.method} `}${path}`];
  });

test("a burst of events naming the viewer's marks is one read of them, of all they named", async () => {
  const s = await started(base());
  try {
    await s.host.time.pass(5_000, 50);
    const from = s.host.requests.length;
    const person = (n: number) => ({ thread: 7, n, kind: "message", authorKind: "person", author: "a@x.com", text: `m${n}`, at: n });
    for (let n = 4; n < 10; n++) {
      s.push("said", { id: 7, entries: [person(n)] });
      s.push("chat-mark", { session: "k1", thread: 7 });
      s.push("chat-changed", { thread: 8 });
      await s.host.time.pass(20, 5);
    }
    await s.host.time.pass(EVENTS_COALESCE_MS * 4, 50);
    const marks = asked(s.host, from).filter((p) => p.startsWith("/chats?marks=1&own=1"));
    assert.equal(marks.length, 1, JSON.stringify(marks));
    assert.match(marks[0]!, /session=k1/);
    assert.match(marks[0]!, /thread=7/);
    assert.match(marks[0]!, /thread=8/);
  } finally {
    s.core.close();
  }
});

test("events naming the viewer's marks on a station of a workspace not in view are one read of them over MARKS_AWAY_COALESCE_MS, in the background; in view, behind what is shown", async () => {
  const s = await started(base());
  const ui = s.core.connect();
  const scheduler = s.core.inner.scheduler;
  const enqueue = scheduler.enqueue.bind(scheduler);
  const asks: number[] = [];
  scheduler.enqueue = (lane, key, priority, work, owner) => {
    if (key === "ws/st marks") asks.push(priority);
    return enqueue(lane, key, priority, work, owner);
  };
  try {
    call(s.core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(OTHER_WORKSPACE_MOST_MS + 5_000, 50);
    assert.ok(s.core.inner.stations.link("ws/st"), "linked behind the workspace in view");
    const person = (n: number) => ({ thread: 7, n, kind: "message", authorKind: "person", author: "a@x.com", text: `m${n}`, at: n });
    const burst = async (from: number) => {
      for (let n = from; n < from + 6; n++) {
        s.push("said", { id: 7, entries: [person(n)] });
        s.push("chat-mark", { session: "k1", thread: 7 });
        await s.host.time.pass(250, 5);
      }
    };
    let from = s.host.requests.length;
    await burst(4);
    const marks = () => asked(s.host, from).filter((p) => p.startsWith("/chats?marks=1&own=1"));
    assert.deepEqual(marks(), [], "not read while the burst goes on");
    await s.host.time.pass(MARKS_AWAY_COALESCE_MS, 50);
    assert.equal(marks().length, 1, JSON.stringify(marks()));
    assert.deepEqual(asks, [Priority.background], "in the background");
    // In view: read EVENTS_COALESCE_MS after the first, behind what is shown.
    call(s.core, ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(1_000, 50);
    asks.length = 0;
    from = s.host.requests.length;
    s.push("said", { id: 7, entries: [person(10)] });
    s.push("chat-mark", { session: "k1", thread: 7 });
    await s.host.time.pass(EVENTS_COALESCE_MS + 100, 10);
    assert.equal(marks().length, 1, JSON.stringify(marks()));
    assert.deepEqual(asks, [Priority.shown]);
  } finally {
    s.core.close();
  }
});

/// What a station holds that no log of its events keeps, read only while something shows it (sync.ts `SHOWN_BY`,
/// views/transfers.ts, core.ts rigs and devices): each path and the topic that shows it.
const SHOWN: [string, Record<string, unknown>][] = [
  ["/screens", { topic: "screens", station: "ws/st" }],
  ["/terminals", { topic: "terminals", station: "ws/st" }],
  ["/machine-logins", { topic: "machineLogins", station: "ws/st" }],
  ["/drive/transfers", { topic: "driveTransfers", workspace: "ws" }],
  ["/rigs", { topic: "rigs", workspace: "ws" }],
  ["/devices", { topic: "devices", workspace: "ws" }],
];

test("a station's stream opening reads none of what nothing shows; each is read once as a page shows it", async () => {
  const s = await started(base());
  try {
    await s.host.time.pass(5_000, 50);
    const opened = asked(s.host);
    assert.deepEqual(SHOWN.map(([path]) => path).filter((path) => opened.includes(path)), [], JSON.stringify(opened));
    const ui = s.core.connect();
    let id = 10;
    for (const [path, topic] of SHOWN) {
      const from = s.host.requests.length;
      subscribe(s.core, ui, ++id, topic as never);
      await s.host.time.pass(1_000, 50);
      const read = asked(s.host, from).filter((p) => SHOWN.some(([q]) => p === q));
      // (the devices' list has the rigs' devices too)
      assert.deepEqual(read, path === "/devices" ? ["/rigs", "/devices"] : [path], `${JSON.stringify(topic)}: ${JSON.stringify(read)}`);
    }
    // Shown, a stream opened again reads them again.
    const from = s.host.requests.length;
    s.core.inner.stations.snapshot("ws/st");
    await s.host.time.pass(5_000, 50);
    const again = asked(s.host, from);
    for (const [path] of SHOWN) assert.ok(again.includes(path), `${path} again: ${JSON.stringify(again)}`);
  } finally {
    s.core.close();
  }
});

test("Home's long jobs shown, a stream opening reads its station's screens and terminals; a login a card waits on, its logins", async () => {
  const s = await started(base());
  try {
    await s.host.time.pass(5_000, 50);
    const ui = s.core.connect();
    subscribe(s.core, ui, 1, { topic: "longJobs", scope: "ws" } as never);
    await s.host.time.pass(1_000, 50);
    const from = s.host.requests.length;
    s.core.inner.stations.snapshot("ws/st");
    await s.host.time.pass(5_000, 50);
    const again = asked(s.host, from);
    assert.ok(again.includes("/screens") && again.includes("/terminals"), JSON.stringify(again));
    assert.ok(!again.includes("/machine-logins"), JSON.stringify(again));
    // A login a chat's card in 待处理 names that is not held: its station's logins read, once.
    const before = s.host.requests.length;
    s.core.inner.views.loginOf("ws/st", "login-1");
    s.core.inner.views.loginOf("ws/st", "login-1");
    await s.host.time.pass(1_000, 50);
    assert.deepEqual(asked(s.host, before).filter((p) => p === "/machine-logins"), ["/machine-logins"]);
  } finally {
    s.core.close();
  }
});

for (const [list, path] of [["shared", "/admin/api/chats?shared=1"], ["marks", "/admin/api/chats?marks=1&own=1"], ["threads", "/admin/api/threads?archived=0"]] as const) {
  test(`a reading whose ${list} failed once in passing writes where the device is down once the read tried again brings it`, async () => {
    let failed = 0;
    const s = await started(base(), 0, undefined, (f) => {
      f.gate.marks = true;
      stationReplies(f.host, (req) => (req.method === "GET" && req.url.endsWith(path) && failed++ === 0 ? status(503, { error: "busy" }) : undefined));
    });
    try {
      await s.host.time.pass(500, 50);
      await run(s.core.inner.data.written);
      assert.equal(failed > 0, true);
      assert.equal(s.core.inner.data.record("heard", "ws/st"), undefined, "not while it is owed");
      await s.host.time.pass(READ_RETRY_MS * 2, 50);
      await run(s.core.inner.data.written);
      assert.ok(failed >= 2, "tried again");
      assert.equal(typeof s.core.inner.data.record("heard", "ws/st"), "string", "written once it is read: the next start goes on from it");
    } finally {
      s.core.close();
    }
  });
}

test("a chat opened alone on a station whose screens nothing read reads them once: its bar offers a browser tab", async () => {
  const s = await started({ ...base(), "GET /screens": { screens: [{ id: "desktop", kind: "desktop", title: "桌面", width: 1280, height: 800, viewers: [] }], browser: true } });
  try {
    await s.host.time.pass(5_000, 50);
    assert.ok(!asked(s.host).includes("/screens"), "nothing shows them yet");
    const ui = s.core.connect();
    const from = s.host.requests.length;
    subscribe(s.core, ui, 1, { topic: "chat", station: "ws/st", thread: 7, session: null });
    await s.host.time.pass(1_000, 50);
    assert.deepEqual(asked(s.host, from).filter((p) => p === "/screens"), ["/screens"]);
    const values = new Map<number, unknown>();
    apply(s.host, values);
    const chat = values.get(1) as { screens?: { id: string }[]; canBrowser?: boolean };
    assert.deepEqual((chat.screens ?? []).map((x) => x.id), ["desktop"]);
    assert.equal(chat.canBrowser, true, "its bar's way to the station's browser");
  } finally {
    s.core.close();
  }
});

test("Home shown after a chat of the same station has its screens as read, nothing owed", async () => {
  const s = await started({ ...base(), "GET /screens": { screens: [{ id: "desktop", kind: "desktop", title: "桌面", width: 1280, height: 800, viewers: [] }], browser: true } });
  try {
    await s.host.time.pass(5_000, 50);
    const ui = s.core.connect();
    subscribe(s.core, ui, 1, { topic: "chat", station: "ws/st", thread: 7, session: null });
    await s.host.time.pass(1_000, 50);
    subscribe(s.core, ui, 2, { topic: "longJobs", scope: "ws" } as never);
    await s.host.time.pass(1_000, 50);
    assert.equal(s.core.inner.stations.isConfirmed("screens", "ws/st"), true, "the station's screens read in this run");
    assert.equal(s.core.inner.stations.link("ws/st")!.owed.has("screens"), false);
    assert.equal(asked(s.host).filter((p) => p === "/screens").length, 1);
  } finally {
    s.core.close();
  }
});

test("a login a card names before its station's stream opened is read as the stream opens", async () => {
  const s = await started(base(), 0, undefined, (f) => {
    f.gate.stream = "hang";
  });
  try {
    await s.host.time.pass(1_000, 50);
    // (the card made before the station was reached: nothing owed yet, the want kept)
    s.core.inner.views.loginOf("ws/st", "login-1");
    await s.host.time.pass(100, 10);
    assert.ok(!asked(s.host).includes("/machine-logins"));
    s.gate.stream = "open";
    const from = s.host.requests.length;
    s.core.inner.stations.openEvents("ws/st", true);
    await s.host.time.pass(5_000, 50);
    assert.deepEqual(asked(s.host, from).filter((p) => p === "/machine-logins"), ["/machine-logins"]);
  } finally {
    s.core.close();
  }
});

test("a station's rigs, devices and transfers are read again as their page is shown again, one read each at a time", async () => {
  const s = await started(base());
  try {
    await s.host.time.pass(5_000, 50);
    const ui = s.core.connect();
    for (const [id, topic, path] of [[1, { topic: "rigs", workspace: "ws" }, "/rigs"], [2, { topic: "devices", workspace: "ws" }, "/devices"], [3, { topic: "driveTransfers", workspace: "ws" }, "/drive/transfers"]] as const) {
      subscribe(s.core, ui, id, topic as never);
      await s.host.time.pass(1_000, 50);
      s.core.inner.store.unsubscribe(ui, id);
      await s.host.time.pass(1_000, 50);
      // Shown again before it is let go: what changed meanwhile is read; the transfers, which the stream told whether
      // shown or not, are not read again on the same stream (views/transfers.ts `stale`).
      const from = s.host.requests.length;
      subscribe(s.core, ui, id, topic as never);
      await s.host.time.pass(1_000, 50);
      if (path === "/drive/transfers") assert.ok(!asked(s.host, from).includes(path), `${path} again: ${JSON.stringify(asked(s.host, from))}`);
      else assert.ok(asked(s.host, from).includes(path), `${path} again: ${JSON.stringify(asked(s.host, from))}`);
    }
    // Shown, a stream opening reads each once, not once for the page and once for the stream.
    const from = s.host.requests.length;
    s.core.inner.stations.snapshot("ws/st");
    await s.host.time.pass(5_000, 50);
    const again = asked(s.host, from);
    for (const path of ["/rigs", "/devices", "/drive/transfers"]) assert.equal(again.filter((p) => p === path).length, 1, `${path}: ${JSON.stringify(again)}`);
  } finally {
    s.core.close();
  }
});

test("a reading whose marks failed is not held back once a read of all the marks asked by an event brings them", async () => {
  let fail = false;
  const s = await started(base(), 0, undefined, (f) => {
    f.gate.marks = true;
    stationReplies(f.host, (req) => {
      if (fail && req.method === "GET" && req.url.endsWith("/admin/api/chats?marks=1&own=1")) {
        fail = false;
        return status(503, { error: "busy" });
      }
      return undefined;
    });
  });
  try {
    await s.host.time.pass(1_000, 50);
    await run(s.core.inner.data.written);
    assert.equal(typeof s.core.inner.data.record("heard", "ws/st"), "string");
    // Read afresh, its marks failing once; before their read is tried again, the station tells all of them changed.
    fail = true;
    s.core.inner.stations.snapshot("ws/st");
    await s.host.time.pass(100, 10);
    await run(s.core.inner.data.written);
    assert.equal(s.core.inner.data.record("heard", "ws/st"), undefined, "not while the marks are owed");
    s.push("chat-changed", {});
    await s.host.time.pass(READ_RETRY_MS / 2, 10);
    await run(s.core.inner.data.written);
    assert.equal(typeof s.core.inner.data.record("heard", "ws/st"), "string", "the read of all the marks brings what was owed");
  } finally {
    s.core.close();
  }
});

for (const what of ["rigs", "devices"] as const) {
  test(`a read of a station's ${what} answered after its event told a newer list keeps the event's`, async () => {
    const held: (() => void)[] = [];
    const s = await started(base(), 0, undefined, (f) => {
      f.cloud.also = { rigs: [{ id: "r1", name: "box", owner: "u1" }] };
    });
    try {
      await s.host.time.pass(1_000, 50);
      const older = what === "rigs"
        ? { workspace: "ws", rigs: [{ id: "r1", open: true, at: 1 }] }
        : { workspace: "ws", devices: [{ id: "d1", name: "old", kind: "tcp", target: "127.0.0.1:1" }], phones: [] };
      const newer = what === "rigs"
        ? { workspace: "ws", rigs: [{ id: "r1", open: false, at: 2 }] }
        : { workspace: "ws", devices: [], phones: [] };
      stationLater(s.host, (req) => (req.method === "GET" && req.url.endsWith(`/admin/api/${what}`) ? new Promise((resolve) => held.push(() => resolve(jsonResponse(200, older)))) : undefined));
      const part = what === "rigs" ? s.core.inner.rigs : s.core.inner.devices;
      s.core.inner.runner.fork(part.read("ws/st"));
      await s.host.settle();
      assert.equal(held.length, 1);
      part.heard("ws/st", what, newer);
      held[0]!();
      await s.host.settle();
      if (what === "rigs") assert.equal(s.core.inner.rigs.value("ws").rigs[0].open, false, "the event's, newer than the read's answer");
      else assert.deepEqual(s.core.inner.devices.value("ws").devices.filter((d: { via: string }) => d.via === "station"), [], "the event's, newer than the read's answer");
    } finally {
      s.core.close();
    }
  });
}

test("the transfers are read once a stream, shown or not: left and shown again, told meanwhile, or the stream anew", async () => {
  let fail = false;
  const s = await started(base(), 0, undefined, (f) => {
    stationReplies(f.host, (req) => {
      if (req.method !== "GET" || !req.url.endsWith("/admin/api/drive/transfers")) return undefined;
      return fail ? status(503, { error: "busy" }) : { transfers: [] };
    });
  });
  const topic = { topic: "driveTransfers", workspace: "ws" } as never;
  const reads = (from: number) => asked(s.host, from).filter((p) => p === "/drive/transfers").length;
  try {
    await s.host.time.pass(5_000, 50);
    const ui = s.core.connect();
    // Not shown: nothing read as the stream opened.
    assert.equal(reads(0), 0, "none read while nothing shows them");
    // Shown the first time on this stream: read once.
    let from = s.host.requests.length;
    subscribe(s.core, ui, 1, topic);
    await s.host.time.pass(1_000, 50);
    assert.equal(reads(from), 1, "read as first shown");
    // Left and shown again (a chat over Home and back): the stream told every change, nothing read.
    s.core.inner.store.unsubscribe(ui, 1);
    await s.host.time.pass(1_000, 50);
    from = s.host.requests.length;
    s.push("drive-transfers", { transfer: { id: "t9", state: "copying", from: { station: "st", names: ["a.png"] }, to: { root: "/r", path: "" }, createdAt: 9, total: 10, copied: 5 } });
    subscribe(s.core, ui, 2, topic);
    await s.host.time.pass(1_000, 50);
    assert.equal(reads(from), 0, "not read again on the same stream");
    const values = new Map<number, unknown>();
    apply(s.host, values);
    const shown = values.get(2) as { transfers: { id: string }[] };
    assert.deepEqual(shown.transfers.map((t) => t.id), ["t9"], "what the stream told while not shown is there at once");
    // The stream opened anew while nothing shows them: none read then, one as they are shown next.
    s.core.inner.store.unsubscribe(ui, 2);
    await s.host.time.pass(1_000, 50);
    from = s.host.requests.length;
    s.core.inner.stations.snapshot("ws/st");
    await s.host.time.pass(5_000, 50);
    assert.equal(reads(from), 0, "none read while nothing shows them");
    fail = true;
    subscribe(s.core, ui, 3, topic);
    await s.host.time.pass(1_000, 50);
    assert.equal(reads(from), 1, "read once as shown again");
    // That read failed: still not known current, read again as shown next.
    s.core.inner.store.unsubscribe(ui, 3);
    await s.host.time.pass(1_000, 50);
    fail = false;
    from = s.host.requests.length;
    subscribe(s.core, ui, 4, topic);
    await s.host.time.pass(1_000, 50);
    assert.equal(reads(from), 1, "read again after a failed read");
    s.core.inner.store.unsubscribe(ui, 4);
    await s.host.time.pass(1_000, 50);
    from = s.host.requests.length;
    subscribe(s.core, ui, 5, topic);
    await s.host.time.pass(1_000, 50);
    assert.equal(reads(from), 0, "current again: nothing read");
  } finally {
    s.core.close();
  }
});

test("the transfers shown with a page opening are asked behind its first values, in the background", async () => {
  const s = await started(base());
  try {
    await s.host.time.pass(5_000, 50);
    const asks: { priority: number; pagesWaited: boolean }[] = [];
    const scheduler = s.core.inner.scheduler;
    const enqueue = scheduler.enqueue.bind(scheduler);
    scheduler.enqueue = (lane, key, priority, work, owner) => {
      if (key.endsWith(" driveTransfers")) asks.push({ priority, pagesWaited: s.core.inner.store.firstValuesPending() });
      return enqueue(lane, key, priority, work, owner);
    };
    const ui = s.core.connect();
    // (as Home's key of them comes with the chats' list and a chat opened over it)
    subscribe(s.core, ui, 1, { topic: "driveTransfers", workspace: "ws" } as never);
    subscribe(s.core, ui, 2, { topic: "chats", scope: "ws" } as never);
    subscribe(s.core, ui, 3, { topic: "chat", station: "ws/st", thread: 7, session: null } as never);
    assert.deepEqual(asks, [], "nothing asked as it is subscribed");
    await s.host.time.pass(1_000, 50);
    assert.deepEqual(asks, [{ priority: Priority.background, pagesWaited: false }]);
  } finally {
    s.core.close();
  }
});
