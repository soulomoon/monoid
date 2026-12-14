// A member's keyed message a Pion station kept in the store with it (`kept_sends`, pion/station-host host_mesh
// member_once_store.pion) is answered again by a Node station taking the station up, however the Pion one ended (a
// crash leaves no kept-sends.json): the store's in its time stand over the file's for their keys, those past their ten
// minutes go with the archive upkeep, and both read by the `at` index. A message's thread written 012 is the key of 12,
// as the Pion station keys it.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin, canonicalSendPath } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { liveClock, wall } from "../src/ops/fibers.ts";
import { Readers } from "../src/read/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Hub, keptSendsFile } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { KEPT_SEND_MS, KEPT_SENDS_DROP, KEPT_SENDS_PAGE, Store } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";

const viewer = { sub: "u", email: "lin@example.com", name: "Lin", role: "member", workspace: "w", device: "d" };

/// Stations on one data directory, each with its hub, jobs and admin API wired as in production (`attachKeptSends`).
const pair = (data: string) => {
  const config = hubConfig({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] }, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = new Readers(data, 1);
  const station = (clock?: { currentTimeMillisUnsafe: () => number }) => {
    const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [], ...(clock ? { clock: clock as any } : {}) });
    const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
    hub.setJobs(jobs);
    const admin = new Admin(readers, { store, agents: { hub, jobs } as any, ...(clock ? { clock: clock as any } : {}) });
    hub.attachKeptSends(() => admin.keptSendsAll(), (sends) => admin.keepSends(sends));
    const ask = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r: Request = { method, path, query: [], headers, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer, lang: "en" };
      return admin.handle(r);
    };
    return { hub, jobs, admin, ask };
  };
  const rows = (thread: number) => (store.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND kind = 'message'").get(thread) as { n: number }).n;
  /// A message's answer as the Pion station keeps it, in the message's own transaction there.
  const keep = (thread: number, key: string, at: number, body: string, workspace = "w") =>
    store.db.prepare("INSERT INTO kept_sends(viewer, workspace, thread, key, at, status, headers, body) VALUES (?, ?, ?, ?, ?, 200, ?, ?)")
      .run(viewer.email, workspace, thread, key, at, JSON.stringify({ "content-type": "application/json" }), body);
  return { station, rows, keep, store, close: () => { readers.close(); store.close(); } };
};

test("a Pion station's kept send in the store, its process gone with no file: a Node station answers the retry from it, written once", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-store-"));
  const p = pair(data);
  const first = p.station();
  let second: ReturnType<typeof p.station> | null = null;
  try {
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    const sent = await first.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, { "Idempotency-Key": "pion-crash-1" });
    assert.equal(sent.status, 200, String(sent.body));
    const before = p.rows(thread);
    // (as the Pion station kept it, then ended with nothing handed over)
    p.keep(thread, "pion-crash-1", wall.now(), String(sent.body));
    await first.hub.shutdown();
    await first.jobs.shutdown();
    second = p.station();
    await second.hub.takeUp();
    const again = await second.ask("POST", `/threads/${thread}/messages`, { text: "only once" }, { "Idempotency-Key": "pion-crash-1" });
    assert.equal(again.status, 200);
    assert.equal(String(again.body), String(sent.body), "the first answer given again");
    assert.equal(p.rows(thread), before, "not written again");
  } finally {
    await first.hub.shutdown().catch(() => {});
    if (second !== null) {
      await second.hub.shutdown();
      await second.jobs.shutdown();
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("the store's answer in its time stands over an old file's for its key; the file's own keys still answered", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-store-file-"));
  const p = pair(data);
  let station: ReturnType<typeof p.station> | null = null;
  try {
    const first = p.station();
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    await first.hub.shutdown();
    await first.jobs.shutdown();
    const now = wall.now();
    p.keep(thread, "ka", now, JSON.stringify({ n: 2 }));
    const sent = (key: string, at: number, n: number) => ({ viewer: viewer.email, workspace: "w", thread, key, at, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ n })).toString("base64") });
    mkdirSync(join(data, "run"), { recursive: true });
    // Both ka (in-window, slightly older than the store row) and kb are valid in the file: the store's ka must win.
    writeFileSync(keptSendsFile(data), JSON.stringify({ keptSends: [sent("ka", now - 60_000, 1), sent("kb", now, 4)] }));
    station = p.station();
    await station.hub.takeUp();
    const before = p.rows(thread);
    const a = await station.ask("POST", `/threads/${thread}/messages`, { text: "again" }, { "Idempotency-Key": "ka" });
    const b = await station.ask("POST", `/threads/${thread}/messages`, { text: "again" }, { "Idempotency-Key": "kb" });
    assert.equal(String(a.body), JSON.stringify({ n: 2 }), "the store's, not the old file's");
    assert.equal(String(b.body), JSON.stringify({ n: 4 }), "the file's own key");
    assert.equal(p.rows(thread), before, "neither written");
  } finally {
    if (station !== null) {
      await station.hub.shutdown();
      await station.jobs.shutdown();
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("kept sends are read and let go by the at index, a page at a time: those past their ten minutes neither read nor kept", () => {
  const store = Store.open(":memory:");
  try {
    const db = store.db;
    const put = db.prepare("INSERT INTO kept_sends(viewer, workspace, thread, key, at, status, headers, body) VALUES ('lin@example.com', ?, 7, ?, ?, 200, '{}', '{\"n\":1}')");
    const now = 10_000_000;
    db.exec("BEGIN");
    for (let i = 0; i < 5_000; i++) put.run("w", `old${i}`, now - KEPT_SEND_MS - i);
    for (let i = 0; i < 600; i++) put.run(i === 0 ? "" : "w", `live${i}`, now - i);
    db.exec("COMMIT");
    const plan = (sql: string, ...args: (number | string)[]) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join(" | ");
    assert.match(plan(KEPT_SENDS_PAGE, 1, 1, -1, 512), /SEARCH kept_sends USING INDEX kept_sends_at \(at>\?\)/);
    assert.match(plan(KEPT_SENDS_DROP, 1, 64), /kept_sends_at/);
    assert.doesNotMatch(plan(KEPT_SENDS_PAGE, 1, 1, -1, 512) + plan(KEPT_SENDS_DROP, 1, 64), /SCAN kept_sends/);
    const read = store.keptSendsWithin(now);
    assert.equal(read.length, 600, "all within their time, over two pages");
    assert.ok(read.every((s) => s.key.startsWith("live")), "none past it");
    assert.equal(read.filter((s) => s.workspace === undefined).length, 1, "one kept with no workspace said with none, as Node's file says it");
    assert.equal(Buffer.from(read[0]!.body, "base64").toString("utf8"), "{\"n\":1}", "its body in base64");
    assert.equal(store.dropKeptSendsPast(now), 4_096, "a round's worth let go");
    assert.equal(store.dropKeptSendsPast(now), 5_000 - 4_096, "the rest");
    assert.equal((db.prepare("SELECT COUNT(*) AS c FROM kept_sends").get() as { c: number }).c, 600, "those in their time stay");
  } finally {
    store.close();
  }
});

test("a message's thread written 012 is the key of 12, as the Pion station keys it", async () => {
  assert.equal(canonicalSendPath("POST", "/threads/012/messages"), "/threads/12/messages");
  assert.equal(canonicalSendPath("POST", "/threads/12/messages"), "/threads/12/messages");
  assert.equal(canonicalSendPath("POST", "/threads/x12/messages"), "/threads/x12/messages");
  assert.equal(canonicalSendPath("POST", "/threads/0/messages"), "/threads/0/messages");
  assert.equal(canonicalSendPath("PUT", "/threads/012/messages"), "/threads/012/messages");
  const data = mkdtempSync(join(tmpdir(), "kept-sends-zero-"));
  const p = pair(data);
  const station = p.station();
  try {
    const made = JSON.parse(String((await station.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    const before = p.rows(thread);
    const first = await station.ask("POST", `/threads/0${thread}/messages`, { text: "zero" }, { "Idempotency-Key": "kz" });
    assert.equal(first.status, 200, String(first.body));
    assert.equal(p.rows(thread), before + 1, "written to the thread");
    const again = await station.ask("POST", `/threads/${thread}/messages`, { text: "zero" }, { "Idempotency-Key": "kz" });
    assert.equal(String(again.body), String(first.body), "the same key: the first answer");
    assert.equal(p.rows(thread), before + 1, "written once");
    const kept = station.hub.handOver !== undefined ? (await station.hub.handOver()).keptSends ?? [] : [];
    assert.equal(kept.find((s) => s.key === "kz")?.thread, thread, "handed over under thread " + thread);
  } finally {
    await station.hub.shutdown().catch(() => {});
    await station.jobs.shutdown();
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("an older store without kept_sends takes up cleanly and still reads kept-sends.json", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-notable-"));
  const p = pair(data);
  let station: ReturnType<typeof p.station> | null = null;
  try {
    const first = p.station();
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    await first.hub.shutdown();
    await first.jobs.shutdown();
    p.store.db.exec("DROP TABLE kept_sends");
    mkdirSync(join(data, "run"), { recursive: true });
    const now = wall.now();
    writeFileSync(keptSendsFile(data), JSON.stringify({
      keptSends: [{ viewer: viewer.email, workspace: "w", thread, key: "old-file", at: now, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ n: 9 })).toString("base64") }],
    }));
    station = p.station();
    await station.hub.takeUp();
    assert.equal(station.hub.keptSendsRead(), true, "missing table is treated as empty, not a read error");
    const before = p.rows(thread);
    const replayed = await station.ask("POST", `/threads/${thread}/messages`, { text: "again" }, { "Idempotency-Key": "old-file" });
    assert.equal(replayed.status, 200);
    assert.equal(String(replayed.body), JSON.stringify({ n: 9 }));
    assert.equal(p.rows(thread), before, "not written again");
    const fresh = await station.ask("POST", `/threads/${thread}/messages`, { text: "new" }, { "Idempotency-Key": "new-key" });
    assert.equal(fresh.status, 200);
    assert.equal(p.rows(thread), before + 1, "new keyed send works");
  } finally {
    if (station !== null) {
      await station.hub.shutdown();
      await station.jobs.shutdown();
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("a store read failure on takeUp refuses keyed sends with 503 until read succeeds, without blocking non-send routes", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-readfail-"));
  const p = pair(data);
  let station: ReturnType<typeof p.station> | null = null;
  const orig = p.store.keptSendsWithin.bind(p.store);
  try {
    const first = p.station();
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    const sent = await first.ask("POST", `/threads/${thread}/messages`, { text: "once" }, { "Idempotency-Key": "fail-key" });
    assert.equal(sent.status, 200);
    const before = p.rows(thread);
    p.keep(thread, "fail-key", wall.now(), String(sent.body));
    await first.hub.shutdown();
    await first.jobs.shutdown();
    let fail = true;
    p.store.keptSendsWithin = (now: number) => {
      if (fail) throw new Error("database is locked");
      return orig(now);
    };
    station = p.station();
    await station.hub.takeUp();
    // Non-send routes remain unblocked.
    const list = await station.ask("GET", "/sessions");
    assert.equal(list.status, 200, "non-send route is not blocked");
    // Keyed send refuses with starting 503 and does not write a duplicate.
    const refused = await station.ask("POST", `/threads/${thread}/messages`, { text: "once" }, { "Idempotency-Key": "fail-key" });
    assert.equal(refused.status, 503);
    assert.match(String(refused.body), /station\.refused\.station\.starting/);
    assert.equal(p.rows(thread), before, "not written while store is unread");
    // Once the store reads again, the retry replays the stored receipt with no duplicate write.
    fail = false;
    const again = await station.ask("POST", `/threads/${thread}/messages`, { text: "once" }, { "Idempotency-Key": "fail-key" });
    assert.equal(again.status, 200);
    assert.equal(String(again.body), String(sent.body), "replayed from store after recovery");
    assert.equal(p.rows(thread), before, "still written once");
  } finally {
    p.store.keptSendsWithin = orig;
    if (station !== null) {
      await station.hub.shutdown();
      await station.jobs.shutdown();
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("an expired legacy empty-workspace slot at the exact expiry boundary does not shadow an active workspace slot or capture new writes", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-legacy-exp-"));
  const p = pair(data);
  let station: ReturnType<typeof p.station> | null = null;
  try {
    const first = p.station();
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    await first.hub.shutdown();
    await first.jobs.shutdown();
    const clockNow = 1_700_000_000_000;
    const clock = { ...liveClock, currentTimeMillisUnsafe: () => clockNow };
    const expiredLegacy = clockNow - KEPT_SEND_MS;
    const activeWs = clockNow - 1_000;
    const before = p.rows(thread);
    p.keep(thread, "k-both", activeWs, JSON.stringify({ n: 42 }), "w");
    p.keep(thread, "k-claim", activeWs, JSON.stringify({ n: 77 }), "w");
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(keptSendsFile(data), JSON.stringify({
      keptSends: [
        { viewer: viewer.email, thread, key: "k-both", at: expiredLegacy, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ n: 1 })).toString("base64") },
        { viewer: viewer.email, thread, key: "k-claim", at: expiredLegacy, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ n: 3 })).toString("base64") },
        { viewer: viewer.email, thread, key: "k-only-exp", at: expiredLegacy, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ n: 2 })).toString("base64") },
      ],
    }));
    station = p.station(clock);
    await station.hub.takeUp();
    // k-both (handle): expired legacy at exact boundary must be dropped so the active workspace slot is replayed.
    const both = await station.ask("POST", `/threads/${thread}/messages`, { text: "again" }, { "Idempotency-Key": "k-both" });
    assert.equal(both.status, 200);
    assert.equal(String(both.body), JSON.stringify({ n: 42 }), "handle: active workspace slot wins over expired legacy");
    assert.equal(p.rows(thread), before, "not written again");
    // k-claim (claimSay): expired legacy at exact boundary must be dropped so the active workspace slot is replayed.
    const claimed = await station.admin.claimSay(viewer, `/threads/${thread}/messages`, "k-claim", "en");
    assert.ok("kept" in claimed, "claimSay replays active workspace slot");
    assert.equal(String(claimed.kept.body), JSON.stringify({ n: 77 }), "claimSay: active workspace slot wins over expired legacy");
    // k-only-exp: expired legacy must be dropped so the new write is stored under the workspace-scoped key.
    const fresh = await station.ask("POST", `/threads/${thread}/messages`, { text: "fresh" }, { "Idempotency-Key": "k-only-exp" });
    assert.equal(fresh.status, 200);
    assert.equal(p.rows(thread), before + 1, "new write after legacy expiry");
    const handed = (await station.hub.handOver()).keptSends ?? [];
    assert.equal(handed.find((s) => s.key === "k-only-exp")?.workspace, "w", "stored under workspace-scoped key");
  } finally {
    if (station !== null) {
      await station.hub.shutdown();
      await station.jobs.shutdown();
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("when store read fails on takeUp, kept-sends.json is retained across restart, handOver and abandonHandover, and DB still wins once readable", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-retain-"));
  const p = pair(data);
  const orig = p.store.keptSendsWithin.bind(p.store);
  let s1: ReturnType<typeof p.station> | null = null;
  let s2: ReturnType<typeof p.station> | null = null;
  let s3: ReturnType<typeof p.station> | null = null;
  try {
    const init = p.station();
    const made = JSON.parse(String((await init.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    await init.hub.shutdown();
    await init.jobs.shutdown();

    const now = wall.now();
    p.keep(thread, "k-shared", now, JSON.stringify({ n: 200 }));
    const fileEntry = (key: string, at: number, n: number) => ({
      viewer: viewer.email, workspace: "w", thread, key, at, status: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify({ n })).toString("base64"),
    });
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(keptSendsFile(data), JSON.stringify({
      keptSends: [fileEntry("k-shared", now - 60_000, 100), fileEntry("k-file-only", now - 30_000, 300)],
    }));

    // 1. Store read fails during takeUp: file must NOT be deleted; handOver while unread preserves file-only key.
    let fail = true;
    p.store.keptSendsWithin = (t: number) => {
      if (fail) throw new Error("database is locked");
      return orig(t);
    };
    s1 = p.station();
    await s1.hub.takeUp();
    assert.equal(existsSync(keptSendsFile(data)), true, "kept-sends.json retained while store is unread");
    const handed = await s1.hub.handOver();
    assert.ok((handed.keptSends ?? []).some((s) => s.key === "k-file-only"), "handOver preserves file-only key");
    assert.equal(existsSync(keptSendsFile(data)), true, "handOver keeps kept-sends.json with valid file-only key");
    await s1.jobs.shutdown();
    s1 = null;

    // 2. Next process also sees store read failure and abandons handover: file-only key still preserved on disk.
    s2 = p.station();
    await s2.hub.takeUp();
    assert.equal(existsSync(keptSendsFile(data)), true, "still on disk after second failed takeUp");
    await s2.hub.abandonHandover();
    const onDisk = JSON.parse(readFileSync(keptSendsFile(data), "utf8")) as { keptSends?: { key: string }[] };
    assert.ok((onDisk.keptSends ?? []).some((s) => s.key === "k-file-only"), "abandonHandover preserves file-only key");
    await s2.jobs.shutdown();
    s2 = null;

    // 3. Store recovers: successor takes up cleanly, removes file, replays both keys, and DB wins for k-shared.
    fail = false;
    s3 = p.station();
    await s3.hub.takeUp();
    assert.equal(existsSync(keptSendsFile(data)), false, "file removed once store read succeeds");
    const before = p.rows(thread);
    const shared = await s3.ask("POST", `/threads/${thread}/messages`, { text: "again" }, { "Idempotency-Key": "k-shared" });
    const fileOnly = await s3.ask("POST", `/threads/${thread}/messages`, { text: "again" }, { "Idempotency-Key": "k-file-only" });
    assert.equal(String(shared.body), JSON.stringify({ n: 200 }), "DB still wins for k-shared");
    assert.equal(String(fileOnly.body), JSON.stringify({ n: 300 }), "file-only key survived unread handOver + abandonHandover");
    assert.equal(p.rows(thread), before, "neither written again");
  } finally {
    p.store.keptSendsWithin = orig;
    for (const s of [s1, s2, s3]) {
      if (s !== null) {
        await s.hub.shutdown().catch(() => {});
        await s.jobs.shutdown().catch(() => {});
      }
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("handover snapshot keptSends do not shadow DB on same-process recovery: order is strictly DB -> file -> snapshot with expired filtered", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-snap-order-"));
  const p = pair(data);
  const orig = p.store.keptSendsWithin.bind(p.store);
  let station: ReturnType<typeof p.station> | null = null;
  try {
    const init = p.station();
    const made = JSON.parse(String((await init.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    await init.hub.shutdown();
    await init.jobs.shutdown();

    const now = wall.now();
    const mk = (key: string, at: number, n: number) => ({
      viewer: viewer.email, workspace: "w", thread, key, at, status: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify({ n })).toString("base64"),
    });
    // DB has k-all (n=10). File has k-all (n=20) and k-file-snap (n=30). Snapshot has k-all (n=40), k-file-snap (n=50),
    // k-snap-only (n=60), and k-snap-expired (expired).
    p.keep(thread, "k-all", now, JSON.stringify({ n: 10 }));
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(keptSendsFile(data), JSON.stringify({
      keptSends: [mk("k-all", now - 30_000, 20), mk("k-file-snap", now - 30_000, 30)],
    }));
    writeFileSync(join(data, "run", "handover.json"), JSON.stringify({
      sessions: [],
      keptSends: [
        mk("k-all", now - 60_000, 40),
        mk("k-file-snap", now - 60_000, 50),
        mk("k-snap-only", now - 60_000, 60),
        mk("k-snap-expired", now - KEPT_SEND_MS - 1_000, 70),
      ],
    }));

    // Fail store read during takeUp so snapshot is read while DB is still unread.
    let fail = true;
    p.store.keptSendsWithin = (t: number) => {
      if (fail) throw new Error("database is locked");
      return orig(t);
    };
    station = p.station();
    await station.hub.takeUp();
    const before = p.rows(thread);
    // While unread, keyed send must still return 503 (snapshot did NOT leak into admin).
    const refused = await station.ask("POST", `/threads/${thread}/messages`, { text: "wait" }, { "Idempotency-Key": "k-all" });
    assert.equal(refused.status, 503);
    assert.equal(p.rows(thread), before);

    // Same-process recovery: DB -> file -> snapshot, expired filtered.
    fail = false;
    const rAll = await station.ask("POST", `/threads/${thread}/messages`, { text: "x" }, { "Idempotency-Key": "k-all" });
    const rFileSnap = await station.ask("POST", `/threads/${thread}/messages`, { text: "x" }, { "Idempotency-Key": "k-file-snap" });
    const rSnapOnly = await station.ask("POST", `/threads/${thread}/messages`, { text: "x" }, { "Idempotency-Key": "k-snap-only" });
    assert.equal(String(rAll.body), JSON.stringify({ n: 10 }), "DB wins over file and snapshot");
    assert.equal(String(rFileSnap.body), JSON.stringify({ n: 30 }), "file wins over snapshot");
    assert.equal(String(rSnapOnly.body), JSON.stringify({ n: 60 }), "live snapshot-only key replays");
    assert.equal(p.rows(thread), before, "no duplicate writes for live keys");
    // Expired snapshot key was filtered out, so sending it writes a new message.
    const rExp = await station.ask("POST", `/threads/${thread}/messages`, { text: "new-after-exp" }, { "Idempotency-Key": "k-snap-expired" });
    assert.equal(rExp.status, 200);
    assert.equal(p.rows(thread), before + 1, "expired snapshot key was filtered");
  } finally {
    p.store.keptSendsWithin = orig;
    if (station !== null) {
      await station.hub.shutdown().catch(() => {});
      await station.jobs.shutdown().catch(() => {});
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("legacy expiry crossing 599999->600000ms between adjacent clock reads sweeps before selecting for both handle and claimSay without reading clock on unkeyed requests", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-clock-step-"));
  const p = pair(data);
  let station: ReturnType<typeof p.station> | null = null;
  try {
    const first = p.station();
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    await first.hub.shutdown();
    await first.jobs.shutdown();

    const base = 1_700_000_000_000;
    let clockNow = base;
    let reads = 0;
    let stepOnRead = false;
    const clock = {
      ...liveClock,
      currentTimeMillisUnsafe: () => {
        reads++;
        const v = clockNow;
        if (stepOnRead) clockNow += 1;
        return v;
      },
    };
    const before = p.rows(thread);
    // Load BOTH legacy (at = base) and workspace-scoped (at = base + 10_000) while non-expired during takeUp.
    p.keep(thread, "k-step-handle", base + 10_000, JSON.stringify({ n: 420 }), "w");
    p.keep(thread, "k-step-claim", base + 10_000, JSON.stringify({ n: 770 }), "w");
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(keptSendsFile(data), JSON.stringify({
      keptSends: [
        { viewer: viewer.email, thread, key: "k-step-handle", at: base, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ n: 1 })).toString("base64") },
        { viewer: viewer.email, thread, key: "k-step-claim", at: base + 2, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ n: 2 })).toString("base64") },
      ],
    }));
    station = p.station(clock);
    await station.hub.takeUp();

    // Unkeyed request must not read the idempotency clock.
    const beforeUnkeyed = reads;
    const unkeyed = await station.ask("GET", "/sessions");
    assert.equal(unkeyed.status, 200);
    assert.equal(reads, beforeUnkeyed, "unkeyed request does not read clock");

    // Advance to 599999ms after legacy.at, and step +1ms on each clock read so a second read would hit 600000ms.
    // A single-read sweep-then-select at 599999ms keeps legacy; advancing to 600000ms drops legacy and replays workspace slot without rewriting.
    clockNow = base + KEPT_SEND_MS - 1;
    stepOnRead = true;
    const readsBeforeHandle = reads;
    const h599 = await station.ask("POST", `/threads/${thread}/messages`, { text: "again" }, { "Idempotency-Key": "k-step-handle" });
    assert.equal(h599.status, 200);
    assert.equal(String(h599.body), JSON.stringify({ n: 1 }), "single read at 599999ms replays live legacy without deleting it on a second read");
    assert.equal(reads - readsBeforeHandle, 1, "handle reads clock once");
    assert.equal(p.rows(thread), before, "handle at 599999ms did not rewrite");

    // Now clockNow is 600000ms: legacy expires on sweep, workspace slot is selected and replayed without rewriting.
    const readsBeforeHandle600 = reads;
    const h600 = await station.ask("POST", `/threads/${thread}/messages`, { text: "again" }, { "Idempotency-Key": "k-step-handle" });
    assert.equal(h600.status, 200);
    assert.equal(String(h600.body), JSON.stringify({ n: 420 }), "handle at 600000ms drops expired legacy and replays workspace slot");
    assert.equal(reads - readsBeforeHandle600, 1, "handle at 600000ms reads clock once");
    assert.equal(p.rows(thread), before, "handle at 600000ms did not rewrite");

    // Monotonic clock is now base + 600001 (599999ms after k-step-claim.at = base + 2): test claimSay 599999 -> 600000ms.
    const readsBeforeClaim = reads;
    const c599 = await station.admin.claimSay(viewer, `/threads/${thread}/messages`, "k-step-claim", "en");
    assert.ok("kept" in c599, "claimSay at 599999ms replays live legacy");
    assert.equal(String(c599.kept.body), JSON.stringify({ n: 2 }));
    assert.equal(reads - readsBeforeClaim, 1, "claimSay reads clock once");

    const readsBeforeClaim600 = reads;
    const c600 = await station.admin.claimSay(viewer, `/threads/${thread}/messages`, "k-step-claim", "en");
    assert.ok("kept" in c600, "claimSay at 600000ms drops expired legacy and replays workspace slot");
    assert.equal(String(c600.kept.body), JSON.stringify({ n: 770 }));
    assert.equal(reads - readsBeforeClaim600, 1, "claimSay at 600000ms reads clock once");
    assert.equal(p.rows(thread), before, "neither handle nor claimSay rewrote");
  } finally {
    if (station !== null) {
      await station.hub.shutdown().catch(() => {});
      await station.jobs.shutdown().catch(() => {});
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("mixed kept-sends.json and handover snapshot skip null and missing-body items without throwing or shadowing valid keys", async () => {
  const data = mkdtempSync(join(tmpdir(), "kept-sends-mixed-bad-"));
  const p = pair(data);
  let station: ReturnType<typeof p.station> | null = null;
  try {
    const first = p.station();
    const made = JSON.parse(String((await first.ask("POST", "/sessions", { runtime: "claude" })).body));
    const thread: number = made.thread.id;
    await first.hub.shutdown();
    await first.jobs.shutdown();

    const now = wall.now();
    const valid = (key: string, n: number) => ({
      viewer: viewer.email, workspace: "w", thread, key, at: now, status: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify({ n })).toString("base64"),
    });
    mkdirSync(join(data, "run"), { recursive: true });
    writeFileSync(keptSendsFile(data), JSON.stringify({
      keptSends: [
        null,
        { viewer: viewer.email, workspace: "w", thread, key: "k-file-ok", at: now, status: 200, headers: {} },
        { viewer: viewer.email, workspace: "w", thread, key: "k-bad-only", at: now, status: 200, headers: {}, body: null },
        valid("k-file-ok", 111),
      ],
    }));
    writeFileSync(join(data, "run", "handover.json"), JSON.stringify({
      sessions: [],
      keptSends: [
        null,
        { viewer: viewer.email, workspace: "w", thread, key: "k-snap-ok", at: now, status: 200, headers: "bad", body: "e30=" },
        { viewer: viewer.email, workspace: "w", thread, key: "k-snap-ok", at: now, status: 200, headers: {} },
        valid("k-snap-ok", 222),
      ],
    }));

    station = p.station();
    await station.hub.takeUp();
    const before = p.rows(thread);
    const rFile = await station.ask("POST", `/threads/${thread}/messages`, { text: "x" }, { "Idempotency-Key": "k-file-ok" });
    const rSnap = await station.ask("POST", `/threads/${thread}/messages`, { text: "x" }, { "Idempotency-Key": "k-snap-ok" });
    assert.equal(rFile.status, 200);
    assert.equal(String(rFile.body), JSON.stringify({ n: 111 }), "valid file entry recovered without being shadowed");
    assert.equal(rSnap.status, 200);
    assert.equal(String(rSnap.body), JSON.stringify({ n: 222 }), "valid snapshot entry recovered without throwing or quarantining");
    assert.equal(p.rows(thread), before, "valid entries replayed with zero writes");
    const rBad = await station.ask("POST", `/threads/${thread}/messages`, { text: "new" }, { "Idempotency-Key": "k-bad-only" });
    assert.equal(rBad.status, 200);
    assert.equal(p.rows(thread), before + 1, "malformed-only key was skipped so new write proceeds");
  } finally {
    if (station !== null) {
      await station.hub.shutdown().catch(() => {});
      await station.jobs.shutdown().catch(() => {});
    }
    p.close();
    rmSync(data, { recursive: true, force: true });
  }
});
