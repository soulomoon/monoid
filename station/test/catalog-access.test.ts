import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { routes } from "../src/api/routes/copies.ts";
import { assertDeleteTarget, assertReceiptTarget, catalogAccess, catalogRead, cloudCatalogScopes, cloudTier,
  deleteRoutes, deleteTargetScope, exportWatermark, receiptTargetScope } from "../src/replica/catalog-access.ts";
import { Bucket } from "./cloud-archive-fakes.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { idOf } from "../src/drive/thumbs.ts";
import { Rig } from "./hub-fakes.ts";
import { transcriptCopy } from "../src/sessions/lifecycle.ts";
import { cloudDeletes, compactRequests, sessionReplays } from "../src/replica/cloud-deletes.ts";
import { S3Client } from "../src/replica/s3.ts";
import { S3Fence } from "../src/replica/s3-fence.ts";
import { newCtx } from "../src/store/handover.ts";
import { enqueueCloudDeletesOnDeleteInTx, pendingLegacy } from "../src/store/cloud-archive.ts";
import { Store } from "../src/store/store.ts";

const target = {
  id: "r2", name: "R2", bucket: "bucket", endpoint: "https://s3.example.com", region: "auto", prefix: "backup",
  forcePathStyle: true, accessKeyId: "example", secretAccessKey: "example", encryptionKey: "0123456789abcdef".repeat(4),
  includeTranscripts: true,
};
const moved = { ...target, endpoint: "https://elsewhere.example.com" };
const owner = "a".repeat(64), old = "b".repeat(64);
const backup = () => ({ mode: "auto" as const, stations: [], acceptOthers: false, s3: [target] });
const pin = { owner, epoch: 1, revision: 1, hash: "1".repeat(64), ledger: null };
const access = (store: Store) => catalogAccess(store, target, "w", owner, owner, [], backup);
const fence = new S3Fence(new S3Client(target), "w", owner);
const remove = (key: string, at = 11) => ({ sessionTag: fence.sessionTag(key, at), deletedAt: 15, archiveId: null });
async function replay(a: ReturnType<typeof access>, events: ReturnType<typeof remove>[], dest = target) {
  const batch = a.replay(dest, "w", owner);
  await batch.observe(events);
  batch.submit();
}
function open(t: TestContext) {
  const store = Store.open(":memory:");
  t.after(() => store.close());
  t.mock.method(store, "now", () => 15);
  store.cloudDeleteRoutes = () => deleteRoutes(backup(), owner, [], "w");
  return store;
}
function insert(store: Store, key: string, at = 11, ws = "w", anchor = key) {
  store.db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,conv,ws) VALUES(?1,'ember',?1,'claude','cc','/a',?1,?2,1,?3,?4)")
    .run(key, at, anchor, ws);
}

test("deletion records each Live and former target and keeps a shared cold receipt", (t) => {
  const store = open(t);
  const s3 = [target, { ...target, id: "other", bucket: "other" }];
  store.cloudDeleteRoutes = () => deleteRoutes({ ...backup(), s3 }, owner, [old, old], "w");
  insert(store, "a");
  insert(store, "b", 12, "w", "a");
  const own = store.openThread("ember", "CHAT", "own", null, null).id;
  const shared = store.openThread("ember", "CHAT", "shared", null, null).id;
  store.joinThread(own, "a", "ember");
  store.joinThread(shared, "a", "ember");
  store.joinThread(shared, "b", "ember");
  assert.equal(store.putCloudReceiptIf({
    conversationKey: "a", targetId: target.id, ws: "w", origin: old, archiveId: "1".repeat(32),
    manifestKey: "m", manifestSha256: pin.hash, maxArchivedAt: 1, maxN: {}, hasChat: true, hasTranscripts: true,
    uploadedAt: 2, evictedAt: 3, touchedAt: null, bytesChat: 1, bytesUploads: 0, bytesTranscripts: 1,
  }, () => true), true);
  store.db.exec("UPDATE cloud_archives SET evicted_at=3");
  store.db.exec("CREATE TRIGGER reject_queue BEFORE INSERT ON cloud_delete_queue BEGIN SELECT RAISE(ABORT,'queue'); END");
  assert.throws(() => store.deleteSession("a"), /queue/);
  assert.ok(store.getSession("a"));
  store.db.exec("DROP TRIGGER reject_queue");
  assert.throws(() => store.deleteSession("a", false, () => false));
  assert.equal(exportWatermark(store, "w"), 0);
  store.deleteSession("a");
  const rows = store.cloudDeleteQueueList();
  assert.equal(rows.length, 4);
  assert.equal(rows.filter(r => r.manifestKey === "m" && r.origin === old).length, 1);
  for (const r of rows) {
    assert.deepEqual([r.sessionKey, r.sessionCreatedAt, r.survivor, r.removedThreads], ["a", 11, "b", [own]]);
    assertDeleteTarget(r, s3.find(v => v.id === r.targetId)!);
    assert.throws(() => assertDeleteTarget(r, moved));
    store.cloudDeleteQueueDone(r.id);
  }
  assert.deepEqual(store.cloudDeleteQueueList(), []);
  const receipt = store.cloudReceipts("b")[0]!;
  assert.equal(receipt.evictedAt, 3);
  assertReceiptTarget(store, receipt, target);
  assertReceiptTarget(store, receipt, { ...target, id: "renamed" });
  assert.ok(receiptTargetScope(store, receipt));
  assert.throws(() => receiptTargetScope(store, { ...receipt, conversationKey: "missing" }));
  assert.throws(() => assertReceiptTarget(store, receipt, moved));
  const first = store.retireOldGensNeeded("w", "r2");
  assert.equal(first, 15);
  store.clearRetireOldGens("w", "r2", first);
  store.deleteSession("b");
  assert.ok(store.retireOldGensNeeded("w", "r2") > first);
});

test("a pin survives an empty workspace and cache invalidation never authorizes retirement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pin-"));
  const file = join(dir, "db");
  let store = Store.open(file);
  try {
    const stale = access(store);
    await access(store).save(pin, true);
    await assert.rejects(stale.save(pin, true));
    store.close();
    store = Store.open(file);
    assert.deepEqual(access(store).pin, pin);
    assert.deepEqual(cloudCatalogScopes(store, { ...target, id: "alias" }), [["w", owner]]);
    assert.deepEqual(cloudCatalogScopes(store, moved), []);
    assert.throws(() => catalogAccess(store, moved, "w", owner, owner, [], () => ({ ...backup(), s3: [moved] })));
    assert.ok(exportWatermark(store, "w") > 0);
    assert.equal(store.retireOldGensNeeded("w", "r2"), 0);
    assert.equal(exportWatermark(store, "other"), 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replay stops on failure and deletes just the matching member and instance without echo", async (t) => {
  const rig = new Rig();
  t.after(() => rig.close());
  const { store, hub } = rig;
  const work: (() => Promise<unknown>)[] = [];
  store.cloudDeleteRoutes = () => deleteRoutes(backup(), owner, [], "w");
  store.cloudReplay = sessionReplays(hub, { spawn(f) { work.push(f); } });
  insert(store, "a");
  insert(store, "b", 12, "w", "a");
  insert(store, "other", 11, "other");
  for (let n = 0; n < 256; n++) insert(store, "q" + n);
  insert(store, "z");
  const events = ["a", "b", "other", "z"].map(k => remove(k));
  const failed = access(store);
  store.db.exec("CREATE TRIGGER fail_z BEFORE DELETE ON sessions WHEN OLD.key='z' BEGIN SELECT RAISE(ABORT,'stop'); END");
  await assert.rejects(replay(failed, events), /pending/);
  assert.equal(work.length, 2);
  for (const run of work.splice(0)) await run();
  assert.equal(store.getSession("a"), null);
  assert.ok(store.getSession("z"));
  await assert.rejects(failed.save(pin, true));
  assert.equal(access(store).pin, null);
  store.db.exec("DROP TRIGGER fail_z");
  insert(store, "a", 16);
  await assert.rejects(replay(access(store), events), /pending/);
  await work.shift()!();
  const current = access(store);
  await replay(current, events);
  await replay(current, events);
  await current.save(pin, true);
  assert.equal(store.getSession("a")?.createdAt, 16);
  assert.ok(store.getSession("other"));
  assert.ok(store.getSession("b"));
  assert.ok(!store.getSession("z"));
  assert.deepEqual(store.cloudDeleteQueueList(), []);
  assert.ok(store.retireOldGensNeeded("w", target.id) > 0);
  assert.deepEqual(cloudTier(store, "b"), ["T1", ""]);
  store.db.exec("INSERT INTO pins(viewer,session,at) VALUES('person','b',1)");
  assert.deepEqual(cloudTier(store, "b"), ["T2", ""]);
});

test("a wake during deletion runs again immediately and failed work has a retry", async () => {
  let next: (() => unknown) | undefined;
  let delay = -1;
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let attempts: number | undefined = 0;
  const worker = cloudDeletes({ after(ms, f) { delay = ms; next = f; return () => { next = undefined; }; } },
    () => attempts === undefined ? undefined : { id: 1, attempts }, async () => {
      if (++calls === 1) await gate.promise;
      attempts = calls === 3 ? undefined : 1;
      return 0;
    });
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  worker.kick();
  await turn();
  worker.kick();
  await turn();
  assert.equal(calls, 2);
  gate.resolve();
  await turn();
  assert.ok(delay > 0 && delay <= 30000);
  next!();
  await turn();
  await worker.close();
  assert.equal(calls, 3);
});

test("an admin can request cleanup only for the current workspace and configured target", async (t) => {
  const jobs: (() => Promise<unknown>)[] = [];
  const calls: unknown[][] = [];
  let s3 = [target];
  const store = open(t);
  store.cloudDeleteRoutes = () => deleteRoutes({ ...backup(), s3 }, owner, [], "w");
  const worker = compactRequests({ spawn(f) { jobs.push(f); } }, store, () => 25, async (...args) => { calls.push(args); });
  const deps = { copies: { backupView: () => ({ s3 }) } as any, retire: {} as any, starts: false };
  const list = routes({ ...deps, compact: worker.request });
  const legacy = routes(deps).find(x => x.method === "GET" && x.pattern.test("/copies/settings"))!;
  const oldView = await legacy.handle({ viewer: { workspace: "w", role: "admin" } } as any, "/copies/settings".match(legacy.pattern)!);
  assert.equal(JSON.parse(oldView.body.toString()).canCompact, undefined);
  const run = async () => { while (jobs.length) await jobs.shift()!(); };
  const call = async (body: string, role = "owner", path = "/copies/compact") => {
    const r = list.find(x => x.method === (path.endsWith("settings") ? "GET" : "POST") && x.pattern.test(path))!;
    return r.handle({ body: Buffer.from(body), viewer: { workspace: "w", role } } as any, path.match(r.pattern)!);
  };
  assert.equal((await call("{}", "member")).status, 403);
  for (const bad of ["", "null", "[]", '{"workspace":"other"}']) assert.equal((await call(bad)).status, 400);
  s3 = [];
  assert.equal((await call("{}")).status, 409);
  assert.equal(jobs.length, 0);
  s3 = [target];
  assert.equal(JSON.parse((await call("", "admin", "/copies/settings")).body.toString()).canCompact, true);
  const result = await call("{}", "admin");
  assert.equal(result.status, 202);
  assert.deepEqual(JSON.parse(result.body.toString()), { accepted: true });
  await run();
  await call("{}");
  s3 = [moved];
  await run();
  assert.deepEqual(calls, [[25, true, "w", deleteTargetScope(target)]]);
  await call("{}");
  worker.close();
  await run();
  assert.equal(calls.length, 1);
  assert.equal((await call("{}")).status, 503);
});

test("a historical station name allows only the exact old manifest read", (t) => {
  const store = open(t);
  const tag = (s: string) => createHmac("sha256", Buffer.from(target.encryptionKey, "hex")).update(s).digest("hex").slice(0, 32);
  const id = "abcdef0123456789abcdef0123456789";
  for (const origin of ["station-a", "", "../old", "a".repeat(65)]) {
    const path = [target.prefix, "archive", tag("ws:w"), tag("origin:" + (origin || owner)), "conv", id, "manifest.json.enc"].join("/");
    store.db.prepare(`INSERT OR REPLACE INTO cloud_archives(conversation_key,target_id,ws,origin,archive_id,manifest_key,
      manifest_sha256,max_archived_at,max_entry_n_json,has_chat,has_transcripts,uploaded_at)
      VALUES('a','r2','w',?,?,?,'hash',1,'{}',1,1,2)`).run(origin, id, path);
    const receipt = store.cloudReceipts("a")[0]!;
    if (origin === "station-a") {
      assert.equal(receiptTargetScope(store, receipt), "");
      assertReceiptTarget(store, receipt, target);
      assert.throws(() => assertReceiptTarget(store, receipt, { ...target, id: "renamed" }));
    }
    else assert.throws(() => assertReceiptTarget(store, receipt, target));
    if (origin === "") {
      assertReceiptTarget(store, receipt, target, owner);
      assert.throws(() => assertReceiptTarget(store, receipt, target, old));
      assert.throws(() => assertReceiptTarget(store, { ...receipt, manifestSha256: pin.hash }, target, owner));
      assert.throws(() => assertReceiptTarget(store, { ...receipt, origin: owner }, target, owner));
    }
    store.db.exec(`INSERT INTO cloud_delete_queue(target_id,ws,origin,conversation_key,archive_id,manifest_key,created_at)
      SELECT target_id,ws,origin,conversation_key,archive_id,manifest_key,1 FROM cloud_archives`);
    const item = store.cloudDeleteQueueList()[0]!;
    assert.throws(() => assertDeleteTarget(item, target));
    store.cloudDeleteQueueDone(item.id);
    store.db.exec("UPDATE cloud_archives SET manifest_key='other/' || manifest_key");
    assert.throws(() => assertReceiptTarget(store, store.cloudReceipts("a")[0]!, target));
  }
});

test("the worker drains 513 deletions even if the first 64 fail once", async (t) => {
  const store = open(t);
  store.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<513)
    INSERT INTO cloud_delete_queue(target_id,ws,origin,conversation_key,archive_id,manifest_key,created_at)
    SELECT 'r2','w','${owner}',i,'','',1 FROM n`);
  store.cloudDeleteQueueEnqueueOne({ targetId: "old", ws: "w", origin: "", conversationKey: "blocked",
    archiveId: "a", manifestKey: "m", manifestSha256: "hash" });
  store.cloudDeleteQueueFail(514, "offline");
  const batches: number[] = [];
  const waits: number[] = [];
  let next: (() => unknown) | undefined;
  const worker = cloudDeletes({ after(ms, f) { waits.push(ms); next = f; return () => { next = undefined; }; } },
    () => store.cloudDeleteQueueList(1, true)[0], async limit => {
      const rows = store.cloudDeleteQueueList(limit, true);
      batches.push(rows.length);
      let done = 0;
      for (const row of rows) {
        if (row.id <= 64 && row.attempts === 0) store.cloudDeleteQueueFail(row.id, "offline");
        else { store.cloudDeleteQueueDone(row.id); done++; }
      }
      return done;
    });
  next = worker.kick;
  for (let i = 0; i < 10; i++) {
    next!();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  await worker.close();
  assert.deepEqual(batches, [...Array(9).fill(64), 1]);
  assert.deepEqual(waits, [...Array(8).fill(0), 1000]);
  assert.deepEqual(store.cloudDeleteQueueList(1, true), []);
  assert.equal(store.cloudDeleteUnverified(["old"]), true);
  assert.equal(store.cloudDeleteUnverified(["r2"]), false);
  assert.match(store.cloudDeleteQueueList()[0].lastError, /original station/);
});

test("a removed Live target keeps its deletion across replacement and rollback never requests one", async (t) => {
  const store = open(t);
  await access(store).save(pin, true);
  await catalogAccess(store, target, "other", owner, owner, [], backup).save(pin, true);
  insert(store, "import");
  const ctx = newCtx({ from: old, fromData: "/old", toData: "/new", connects: {}, profiles: {}, ws: "w" });
  ctx.made.sessions.push({ key: "import", before: null });
  store.dropImport(ctx);
  assert.ok(!store.getSession("import"));
  assert.equal(store.retireOldGensNeeded("w", target.id), 0);
  assert.deepEqual(store.cloudDeleteQueueList(), []);
  let s3: typeof target[] = [];
  store.cloudDeleteRoutes = () => deleteRoutes({ ...backup(), s3 }, owner, [], "w");
  insert(store, "a");
  store.deleteSession("a");
  const items = store.cloudDeleteQueueList();
  assert.equal(items.length, 1);
  assert.equal(items[0].ws, "w");
  s3 = [{ ...target, bucket: "replacement" }];
  assert.throws(() => assertDeleteTarget(items[0], s3[0]));
  assert.equal(store.cloudDeletePending([target.id]), 0);
  store.cloudDeleteQueueFail(items[0].id, "offline");
  s3 = [{ ...target, id: "alias" }];
  assert.equal(store.cloudDeletePending(["alias"]), 1);
  const worker = cloudDeletes({ after() { return () => {}; } }, () => store.cloudDeleteQueueList(1)[0], async limit => {
    for (const row of store.cloudDeleteQueueList(limit)) {
      assertDeleteTarget(row, s3[0]);
      store.cloudDeleteQueueDone(row.id);
    }
    return 1;
  });
  worker.kick();
  await worker.close();
  assert.deepEqual(store.cloudDeleteQueueList(), []);
  s3 = [target];
  s3.push({ ...target, id: "another" });
  insert(store, "b");
  store.deleteSession("b");
  assert.equal(store.cloudDeleteQueueList().length, 1);
});

test("short retention uses the same transaction and rechecks the instance before deletion", t => {
  const store = open(t);
  insert(store, "short");
  store.db.exec(`UPDATE sessions SET connect='channel', archived_at=1 WHERE key='short';
    CREATE TABLE cmft_short_lived(session TEXT PRIMARY KEY,first_id TEXT,version INTEGER,days INTEGER,explicit INTEGER,due INTEGER);
    CREATE TABLE cloud_channel_sessions(chat_key TEXT,transport TEXT,outbound_mode TEXT,meta_json TEXT);
    CREATE TABLE cloud_channel_inbound(id TEXT,chat_key TEXT);
    INSERT INTO threads(id,surface,channel,thread_ts,created_at,home,default_hidden) VALUES(1,'ember','CHAT','own',1,'short',1);
    INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(1,'short','channel',1);
    INSERT INTO cloud_channel_sessions VALUES('short','connect','mcp_only','{}');
    INSERT INTO cloud_channel_inbound VALUES('first','short');
    INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared) VALUES('turn','short','chat',1,2,'completed','final');
    INSERT INTO cmft_short_lived VALUES('short','first',1,2,0,172800001);`);
  assert.deepEqual(cloudTier(store, "short"), ["T0", "2"]);
  store.db.exec("UPDATE sessions SET shown_at=1");
  assert.throws(() => store.deleteSession("short", false, () => cloudTier(store, "short")[0] === "T0"));
  assert.deepEqual(store.cloudDeleteQueueList(), []);
  store.db.exec("UPDATE sessions SET shown_at=NULL");
  store.deleteSession("short", false, () => cloudTier(store, "short")[0] === "T0");
  assert.equal(store.cloudDeleteQueueList()[0].sessionCreatedAt, 11);
});

test("settings explain when an old deletion cannot prove its source", async (t) => {
  const store = open(t);
  const raw = { backup: { s3: [target] } };
  const list = routes({ copies: {} as any, retire: {} as any, starts: false,
    config: { raw: () => raw, updateSoon: async (apply: (config: unknown) => void) => apply(raw) } as any,
    cloudDeletePending: ids => store.cloudDeletePending(ids),
    cloudDeleteUnverified: ids => store.cloudDeleteUnverified(ids) });
  const path = "/copies/settings";
  const route = list.find(x => x.method === "PUT" && x.pattern.test(path))!;
  for (const origin of ["", owner]) {
    store.cloudDeleteQueueEnqueueOne({ targetId: target.id, ws: "w", origin, conversationKey: "old",
      archiveId: "a", manifestKey: "m", manifestSha256: "hash" }, "");
    const item = store.cloudDeleteQueueList()[0];
    store.cloudDeleteQueueFail(item.id, "offline");
    const result = await route.handle({ body: Buffer.from('{"s3":[]}'), viewer: { workspace: "w", role: "admin" } } as any, path.match(route.pattern)!);
    assert.equal(result.status, 409);
    assert.match(result.body.toString(), origin ? /wait for remote cleanup/ : /check the original station/);
    assert.equal(store.cloudDeleteQueueList(1, true).length, origin ? 1 : 0);
    store.cloudDeleteQueueDone(item.id);
  }
});

test("after rollback the hub closes once, cleans the transcript and preserves the offline target", async t => {
  const rig = new Rig();
  t.after(() => rig.close());
  const { store, hub } = rig;
  const b = { ...target, id: "b", bucket: "offline" };
  const config = () => ({ ...backup(), s3: [target, b] });
  store.cloudDeleteRoutes = () => deleteRoutes(config(), owner, [], "w");
  insert(store, "chat:a");
  store.db.exec(`INSERT INTO threads(id,surface,channel,thread_ts,created_at,cloud_evicted_at) VALUES(1,'ember','CHAT','own',1,2);
    INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(1,'chat:a','ember',1);
    INSERT INTO evicted_attachments(thread,path) VALUES(1,'/early');`);
  const thumb = join(rig.dir, "thumbs", idOf("/early") + ".p.jpg");
  mkdirSync(dirname(thumb), { recursive: true });
  writeFileSync(thumb, "thumbnail");
  const copy = transcriptCopy(hub, "chat:a");
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, "copy");
  for (const dest of config().s3) {
    store.db.prepare(`INSERT INTO cloud_archives(conversation_key,target_id,ws,origin,archive_id,manifest_key,
      manifest_sha256,max_archived_at,max_entry_n_json,has_chat,has_transcripts,uploaded_at,target_scope)
      VALUES('chat:a',?,'w',?,?,'manifest','hash',1,'{}',1,1,2,?)`).run(dest.id, owner, dest.id, deleteTargetScope(dest));
  }
  const events = [remove("chat:a")];
  const open = (dest = target) => catalogAccess(store, dest, "w", owner, owner, [], config);
  const bucket = new Bucket();
  const client = bucket.s3Client(target);
  const fence = new S3Fence(client, "w", owner);
  const published = await fence.commit(await fence.claim(owner), owner, null, events);
  const read = () => Catalog.open(client, "w", owner, open());
  const work: (() => Promise<unknown>)[] = [];
  const start = () => sessionReplays(hub, { spawn(f) { work.push(f); } });
  store.cloudReplay = start();
  const objects = bucket.objectsFor(target.bucket);
  const page = [...objects.keys()].find(k => k.endsWith("/tombstones.enc"))!;
  const saved = objects.get(page)!;
  objects.set(page, Buffer.from("broken"));
  await assert.rejects(read());
  assert.equal(work.length, 0);
  assert.equal(open().pin, null);
  objects.set(page, saved);
  await assert.rejects(read(), /pending/);
  assert.equal(work.length, 1);
  // A restart loses the scheduled task. A's pin still points before the deletion.
  work.length = 0;
  store.cloudReplay = start();
  assert.equal(open().pin, null);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  hub.cloudArchive = { async cancelConversation() { entered.resolve(); await release.promise; },
    releaseConversation() {}, kick() {} } as any;
  const pending = open();
  await assert.rejects(replay(pending, events), /pending/);
  await assert.rejects(pending.save(pin, true));
  await assert.rejects(read(), /pending/);
  const second = new S3Fence(new S3Client(b), "w", owner);
  await assert.rejects(replay(open(b), [{ ...events[0], sessionTag: second.sessionTag("chat:a", 11) }], b), /pending/);
  assert.equal(work.length, 1);
  const done = work.shift()!();
  await entered.promise;
  assert.ok(store.getSession("chat:a"));
  await assert.rejects(read(), /pending/);
  assert.equal(work.length, 0);
  const snapshot = await Catalog.open(client, "w", owner, null);
  assert.ok(snapshot.present);
  assert.equal(open().pin, null);
  release.resolve();
  await done;
  hub.cloudArchive = null;
  assert.equal(store.getSession("chat:a"), null);
  assert.ok(!existsSync(copy));
  assert.ok(!existsSync(thumb));
  await read();
  assert.deepEqual(open().pin, published.pin);
  assert.deepEqual(store.cloudDeleteQueueList().map(r => [r.targetScope, r.origin, r.archiveId, r.sessionCreatedAt]),
    [[deleteTargetScope(b), owner, "b", 11]]);
});

test("a delayed replay rechecks both the source and the session before closing it", async t => {
  const rig = new Rig();
  t.after(() => rig.close());
  const { store, hub } = rig;
  const jobs: (() => Promise<unknown>)[] = [];
  let s3 = [target];
  store.cloudDeleteRoutes = () => deleteRoutes({ ...backup(), s3 }, owner, [], "w");
  store.cloudReplay = sessionReplays(hub, { spawn(f) { jobs.push(f); } });
  insert(store, "a");
  await assert.rejects(replay(access(store), [remove("a")]), /pending/);
  const pending = () => store.cloudReplay?.pending?.("w", deleteTargetScope(target), owner, "a");
  assert.equal(pending()?.createdAt, 11);
  assert.equal(store.cloudReplay.pending?.("w", deleteTargetScope(moved), owner, "a"), undefined);
  assert.equal(store.cloudReplay.pending?.("w", deleteTargetScope(target), old, "a"), undefined);
  s3 = [moved];
  assert.equal(pending(), undefined);
  await jobs.shift()!();
  assert.ok(store.getSession("a"));
  s3 = [target];
  await assert.rejects(replay(access(store), [remove("a")]), /pending/);
  store.db.exec("UPDATE sessions SET created_at=22 WHERE key='a'");
  assert.equal(pending(), undefined);
  await jobs.shift()!();
  assert.equal(store.getSession("a")?.createdAt, 22);
  assert.equal(exportWatermark(store, "w"), 0);
});

test("a stalled request cannot delay hot handover past its deadline", async t => {
  const store = open(t);
  insert(store, "a");
  store.deleteSession("a");
  let deadline: (() => unknown) | undefined;
  const hold = Promise.withResolvers<number>();
  const worker = cloudDeletes({ after(ms, f) { assert.equal(ms, 1000); deadline = f; return () => {}; } },
    () => store.cloudDeleteQueueList()[0], () => hold.promise);
  worker.kick();
  await Promise.resolve();
  const closed = worker.close();
  deadline!();
  await closed;
  assert.equal(store.cloudDeleteQueueList().length, 1);
  hold.resolve(0);
});

test("a local attachment transfer survives an offline target and a restart", t => {
  const dir = mkdtempSync(join(tmpdir(), "transfers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "station.db");
  let store = Store.open(path);
  try {
    store.db.exec("ALTER TABLE cloud_delete_queue DROP COLUMN upload_transfers");
    store.db.exec("INSERT INTO cloud_delete_queue(target_id,ws,conversation_key,archive_id,manifest_key,created_at) VALUES('old','w','old','','',1)");
  } finally { store.close(); }
  store = Store.open(path);
  const transfer = { thread: 2, from: "/first/file", to: "/next/file", owner: "next" };
  try {
    const [old] = store.cloudDeleteQueueList();
    assert.deepEqual(old.transfers, []);
    store.cloudDeleteQueueDone(old.id);
    insert(store, "first");
    insert(store, "next", 12, "w", "first");
    const routes = deleteRoutes(backup(), owner, [], "w");
    store.db.exec("BEGIN IMMEDIATE");
    enqueueCloudDeletesOnDeleteInTx(store.db, "first", false, "next", 20, "first", routes, undefined, [transfer]);
    store.db.exec("COMMIT");
    const [item] = store.cloudDeleteQueueList();
    assert.deepEqual(item.transfers, [transfer]);
    assert.equal(store.db.prepare("SELECT upload_transfers FROM cloud_delete_queue").get()?.upload_transfers,
      '[[2,"/first/file","/next/file","next"]]');
    store.cloudDeleteQueueFail(item.id, "offline");
  } finally { store.close(); }
  store = Store.open(path);
  try {
    const [item] = store.cloudDeleteQueueList();
    assert.deepEqual(item.transfers, [transfer]);
    store.cloudDeleteQueueDone(item.id);
    assert.equal(store.cloudDeleteQueueList().length, 0);
  } finally { store.close(); }
});

test("manual cleanup waits only for earlier deletions in the same workspace and target", async t => {
  const store = open(t);
  const other = { ...target, bucket: "offline", id: "second" };
  const a = deleteTargetScope(target);
  const b = deleteTargetScope(other);
  store.cloudDeleteRoutes = () => deleteRoutes({ ...backup(), s3: [target, other] }, owner, [], "w");
  const jobs: (() => Promise<unknown>)[] = [];
  const run = async () => { while (jobs.length) await jobs.shift()!(); };
  const calls: string[] = [];
  const task = compactRequests({ spawn(f) { jobs.push(f); } }, store, () => 25, async (_, force, ws, scope) => {
    assert.equal(ws, "w");
    assert.ok(force);
    calls.push(scope);
  });
  for (const [key, ws] of [["a", "w"], ["elsewhere", "another"]] as const) {
    insert(store, key, 11, ws);
    store.deleteSession(key);
  }
  const mark = store.retireOldGensNeeded("w", target.id);
  const earlier = store.cloudDeleteQueueList().filter(r => r.ws === "w");
  assert.ok(task.request("w"));
  insert(store, "later");
  store.deleteSession("later");
  assert.ok(store.retireOldGensNeeded("w", target.id) > mark);
  store.clearRetireOldGens("w", target.id, mark);
  store.cloudDeleteQueueDone(earlier.find(r => r.targetScope === a)!.id);
  await run();
  assert.deepEqual(calls, [a]);
  store.clearRetireOldGens("w", other.id, mark);
  task.wake();
  await run();
  assert.deepEqual(calls, [a]);
  store.cloudDeleteQueueDone(earlier.find(r => r.targetScope === b)!.id);
  task.wake();
  await run();
  assert.deepEqual(calls, [a, b]);
  assert.equal(store.cloudDeleteQueueList().length, 4);
});

test("manual cleanup survives reopening SQLite and a newer request during a copy", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pending-cleanup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "stillfail.db");
  const jobs: (() => Promise<unknown>)[] = [];
  const fibers = { spawn(f: () => Promise<unknown>) { jobs.push(f); } };
  const before = Store.open(path);
  before.cloudDeleteRoutes = () => deleteRoutes(backup(), owner, [], "w");
  const first = compactRequests(fibers, before, () => 10, async () => { assert.fail("stopped"); });
  assert.ok(first.request("w"));
  first.close();
  before.close();
  const store = Store.open(path);
  t.after(() => store.close());
  store.cloudDeleteRoutes = () => deleteRoutes(backup(), owner, [], "w");
  const started = Promise.withResolvers<void>();
  const copy = Promise.withResolvers<void>();
  let calls = 0;
  const worker = compactRequests(fibers, store, () => 20, async () => {
    calls++;
    started.resolve();
    await copy.promise;
  });
  worker.wake();
  await jobs.shift()!();
  const pass = jobs.shift()!();
  await started.promise;
  insert(store, "new");
  store.deleteSession("new");
  assert.ok(worker.request("w"));
  copy.resolve();
  await pass;
  while (jobs.length) await jobs.shift()!();
  assert.equal(calls, 1);
  assert.equal(store.db.prepare("SELECT * FROM cloud_compactions").all().length, 1);
  store.cloudDeleteQueueDone(store.cloudDeleteQueueList()[0]!.id);
  store.clearRetireOldGens("w", target.id, store.retireOldGensNeeded("w", target.id));
  worker.wake();
  while (jobs.length) await jobs.shift()!();
  assert.equal(calls, 2);
  assert.equal(store.db.prepare("SELECT * FROM cloud_compactions").all().length, 0);
});

test("only a complete deletion history to the local pin can remove a session", async t => {
  const rig = new Rig();
  t.after(() => rig.close());
  const { store, hub } = rig;
  const work: (() => Promise<unknown>)[] = [];
  store.cloudDeleteRoutes = () => deleteRoutes(backup(), owner, [], "w");
  store.cloudReplay = sessionReplays(hub, { spawn(f) { work.push(f); } });
  insert(store, "chat:a");
  const copy = transcriptCopy(hub, "chat:a");
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, "copy");

  const bucket = new Bucket();
  const client = bucket.s3Client(target);
  const remote = new S3Fence(client, "w", owner);
  const objects = bucket.objectsFor(target.bucket);
  const head = remote.base + "/fence.enc";
  const claim = await remote.claim(owner);
  const first = objects.get(head)!;
  const base = await remote.commit(claim, owner, null, [remove("past")]);
  const read = (a = access(store)) => Catalog.open(client, "w", owner, a);
  await read();
  assert.deepEqual(access(store).pin, base.pin);
  const lower = await remote.commit(base, owner, null, [remove("absent")]);
  const upper = await remote.commit(lower, owner, null, [remove("chat:a")]);
  const valid = objects.get(head)!;
  const page = remote.base + "/" + lower.pin.ledger + "/tombstones.enc";
  const original = objects.get(page)!;
  const saved = access(store);
  const observer = catalogRead(store, target, "w", owner);
  await assert.rejects(Catalog.open(client, "w", owner, saved, observer), /Invalid backup catalog/);
  await Catalog.open(client, "w", owner, null, observer);
  assert.ok(!observer.allowed(["chat:a"]));
  assert.equal(work.length, 0);
  assert.deepEqual(access(store).pin, base.pin);
  await remote.claimFormerly(upper, old, owner);
  await assert.rejects(read(saved), /owner changed/);
  objects.set(head, valid);
  await assert.rejects(Catalog.open(bucket.s3Client(moved), "w", owner, saved), /source or pin changed/);
  assert.equal(work.length, 0);
  objects.delete(page);
  await assert.rejects(read(saved), /404/);
  objects.set(page, Buffer.from("broken"));
  await assert.rejects(read(saved), /Invalid S3/);
  objects.set(page, original);

  objects.set(head, first);
  const fork = await remote.commit(claim, owner, null, [remove("other-past")]);
  const other = await remote.commit(fork, owner, null, [remove("absent")]);
  await remote.commit(other, owner, null, [remove("chat:a")]);
  await assert.rejects(read(saved), /Invalid S3/);
  objects.set(head, valid);
  assert.deepEqual(access(store).pin, base.pin);
  assert.equal(work.length, 0);
  assert.ok(store.getSession("chat:a") && existsSync(copy));

  const get = client.getVersioned.bind(client);
  client.getVersioned = async (key, limit) => {
    if (key === page) await access(store).save(lower.pin, true);
    return get(key, limit);
  };
  await assert.rejects(read(saved), /pin changed/);
  assert.equal(work.length, 0);
  assert.ok(store.getSession("chat:a") && existsSync(copy));
  client.getVersioned = get;
  await assert.rejects(read(), /pending/);
  assert.equal(work.length, 1);
  await work.shift()!();
  assert.equal(store.getSession("chat:a"), null);
  assert.ok(!existsSync(copy));
  await read();
  assert.deepEqual(access(store).pin, upper.pin);
});

test("replay deduplicates two pages and resumes from the same pin after interruption", async t => {
  const rig = new Rig();
  t.after(() => rig.close());
  const { store, hub } = rig;
  const work: (() => Promise<unknown>)[] = [];
  store.cloudDeleteRoutes = () => deleteRoutes(backup(), owner, [], "w");
  const start = () => sessionReplays(hub, { spawn(f) { work.push(f); } });
  store.cloudReplay = start();
  const bucket = new Bucket();
  const client = bucket.s3Client(target);
  const remote = new S3Fence(client, "w", owner);
  const read = () => Catalog.open(client, "w", owner, access(store));
  const base = await remote.commit(await remote.claim(owner), owner, null, [remove("past")]);
  await read();
  const keys = Array.from({ length: 10 }, (_, n) => "s" + n);
  for (const key of keys) insert(store, key);
  const lower = await remote.commit(base, owner, null, keys.slice(4).map(k => remove(k)));
  const upper = await remote.commit(lower, owner, null, keys.slice(0, 6).map(k => remove(k)));
  const oldPage = remote.base + "/" + lower.pin.ledger + "/tombstones.enc";
  await assert.rejects(read(), /pending/);
  assert.equal(bucket.gets.get(oldPage), 1);
  assert.equal(work.length, 8);
  assert.deepEqual(access(store).pin, base.pin);
  work.length = 0;
  store.cloudReplay = start();
  for (const count of [8, 2]) {
    await assert.rejects(read(), /pending/);
    assert.deepEqual(access(store).pin, base.pin);
    assert.equal(work.length, count);
    for (const run of work.splice(0)) await run();
  }
  await read();
  assert.ok(keys.every(k => !store.getSession(k)));
  assert.deepEqual(access(store).pin, upper.pin);
  assert.equal(work.length, 0);
});

test("a blocked first batch leaves room for other conversations on retry", async t => {
  const rig = new Rig();
  t.after(() => rig.close());
  const { store, hub } = rig;
  const work: (() => Promise<unknown>)[] = [];
  store.cloudDeleteRoutes = () => deleteRoutes(backup(), owner, [], "w");
  store.cloudReplay = sessionReplays(hub, { spawn(f) { work.push(f); } });
  const blocked = Array.from({ length: 8 }, (_, n) => "b" + n);
  for (const key of [...blocked, "free"]) insert(store, key);
  insert(store, "sibling", 11, "w", "b0");
  const client = new Bucket().s3Client(target);
  const remote = new S3Fence(client, "w", owner);
  const read = () => Catalog.open(client, "w", owner, access(store));
  const lower = await remote.commit(await remote.claim(owner), owner, null, [remove("sibling"), remove("free")]);
  const upper = await remote.commit(lower, owner, null, blocked.map(k => remove(k)));
  store.db.exec("CREATE TRIGGER blocked BEFORE DELETE ON sessions WHEN OLD.key LIKE 'b%' BEGIN SELECT RAISE(ABORT,'blocked'); END");
  for (const first of [true, false]) {
    await assert.rejects(read(), /pending/);
    assert.equal(work.length, 8);
    assert.equal(store.cloudReplay.pending?.("w", deleteTargetScope(target), owner, "sibling"), undefined);
    for (const run of work.splice(0)) await run();
    assert.equal(!!store.getSession("free"), first);
    assert.ok(blocked.every(k => store.getSession(k)));
    assert.equal(access(store).pin, null);
  }
  store.db.exec("DROP TRIGGER blocked");
  for (const count of [8, 1]) {
    await assert.rejects(read(), /pending/);
    assert.equal(work.length, count);
    for (const run of work.splice(0)) await run();
  }
  await read();
  assert.deepEqual(access(store).pin, upper.pin);
});

test("legacy cleanup blocks losing a physical target but permits keeping it under another name", async t => {
  const store = open(t);
  const raw = { backup: { s3: [target] } };
  const scope = deleteTargetScope(target);
  store.db.prepare("INSERT INTO cloud_catalog_upkeep(target_scope,ws,origin,target_id,pending_legacy) VALUES(?,?,?,?,1)")
    .run(scope, "w", owner, "former-name");
  const list = routes({ copies: { configChanged() {}, backupView: () => ({ s3: [] }) } as any, retire: {} as any,
    starts: false, config: { raw: () => raw, updateSoon: async (apply: (config: unknown) => void) => apply(raw) } as any,
    pendingLegacy: s => pendingLegacy(store.db, s) });
  const path = "/copies/settings";
  const route = list.find(x => x.method === "PUT" && x.pattern.test(path))!;
  const update = (s3: typeof target[]) => route.handle({
    body: Buffer.from(JSON.stringify({ s3 })), viewer: { workspace: "w", role: "admin" },
  } as any, path.match(route.pattern)!);
  assert.equal(store.cloudDeletePending([target.id]), 0);
  assert.equal((await update([])).status, 409);
  assert.equal((await update([moved])).status, 409);
  assert.equal((await update([{ ...target, id: "alias" }])).status, 200);
  assert.equal((await update([])).status, 409);
});
