// Use the scheduler and the real store. Count index requests along with the payload.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildBackupView, readBackupConfig, s3ConfigVersion } from "../src/replica/backup-config.ts";
import { removalToken, routes } from "../src/api/routes/copies.ts";
import { compactRequests } from "../src/replica/cloud-deletes.ts";
import { catalogAccess, deleteRoutes, deleteTargetScope } from "../src/replica/catalog-access.ts";
import { CloudArchive, DAY_MS } from "../src/replica/cloud-archive.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { withPreparedUploads } from "../src/sessions/shared-uploads.ts";
import * as upkeep from "../src/store/cloud-archive.ts";
import { Store } from "../src/store/store.ts";
import { Bucket, ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";

function scheduler(t: TestContext, wakeCleanup?: () => void, beforeRead?: (id: string) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), "batch-archive-"));
  const store = Store.open(join(dataDir, "stillfail.db"));
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const bucket = new Bucket();
  const backup = readBackupConfig(targetConfig({ prefix: "b:team A/中文" }));
  const target = backup.s3[0]!;
  let now = 3 * DAY_MS;
  let clients = 0;
  const reads: string[] = [];
  const hooks: { object?: (path: string) => Promise<void>; stream?: () => Promise<void> } = {};
  const copies = (key: string) => join(dataDir, key + ".jsonl");
  const cloud = new CloudArchive({
    store, wakeCleanup, config: () => ({ dataDir, profiles: [] }), backup: () => backup, home: () => "ws",
    now: () => now, origin: () => ORIGIN, transcriptCopy: copies,
    client: (t) => {
      clients++;
      const c = bucket.client(t);
      return { ...c,
        async getObject(key, most) { reads.push(key); await hooks.object?.(key); return c.getObject(key, most); },
        async getObjectStream(key) {
          const body = await c.getObjectStream(key);
          if (!hooks.stream || !key.includes("/objects/cas/")) return body;
          return (async function* () {
            for await (const piece of body) {
              yield piece;
              await hooks.stream?.();
            }
          })();
        },
        async getVersioned(key, most) { await beforeRead?.(t.id); reads.push(key); return c.getVersioned(key, most); },
      };
    },
  });
  function add(i: number) {
    const key = "s" + i;
    const workspace = join(dataDir, "sessions", "thread", key, "workspace");
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    store.db.prepare("INSERT INTO sessions (key,connect,scope,runtime,profile,token,workspace,created_at,last_active_at,archived_at,ws) VALUES (?,'stillfail','thread','claude','p1',?,?,1,2,3,'ws')")
      .run(key, "token-" + key, workspace);
    store.db.prepare("INSERT INTO threads (id,surface,channel,thread_ts,created_at) VALUES (?,'stillfail','CHAT',?,1)").run(i, key);
    store.db.prepare("INSERT INTO thread_sessions (thread,session,connect,joined_at) VALUES (?,?,'stillfail',1)").run(i, key);
    const entry = store.db.prepare("INSERT INTO entries (thread,n,kind,ts,author_kind,author,text,at) VALUES (?,?,'message',?,'person','lin@example.com',?,2)");
    for (const n of [1, 2]) entry.run(i, n, key + "-" + n, key + " body " + n);
    const history = JSON.stringify({ message: key, text: "a small history".repeat(60) }) + "\n";
    writeFileSync(copies(key), history);
    const file = join(workspace, "uploads", "shared.txt");
    writeFileSync(file, "shared");
    return { key, history, file };
  }
  return { store, bucket, cloud, reads, hooks, target, backup, add, copies, clients: () => clients, now: () => now, advance: (ms: number) => { now += ms; } };
}

test("one upkeep publishes twelve conversations together and restores one with bounded range reads", async (t) => {
  const s = scheduler(t);
  const sessions = Array.from({ length: 12 }, (_, i) => s.add(i + 1));
  assert.deepEqual(await s.cloud.upkeep(s.now()), { sealed: sessions.length, evicted: 0 });
  const keys = [...s.bucket.objects.keys()];
  const bundles = keys.filter(k => k.includes("/objects/bundle/"));
  assert.equal(bundles.length, 1);
  assert.equal(keys.filter(k => k.includes("/idx/")).length, 2);
  assert.ok(s.bucket.puts < sessions.length, String(s.bucket.puts));
  assert.equal(s.clients(), 1);
  const { key, file, history } = sessions[3]!;
  assert.ok(await s.cloud.evictNow(key));
  assert.ok(!existsSync(file) && !existsSync(s.copies(key)));
  s.bucket.requireRangeKey = bundles[0]!;
  s.reads.length = 0;
  s.bucket.ranges.length = 0;
  await s.cloud.bringBack(key);
  assert.equal(readFileSync(file, "utf8"), "shared");
  assert.equal(readFileSync(s.copies(key), "utf8"), history);
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM entries WHERE thread=4").get()!.n, 2);
  assert.equal(s.bucket.ranges.length, 3, "directory, solid frame and stored attachment");
  assert.equal(s.reads.length, 3, "fence, root and shard");
  assert.equal(s.clients(), 1);
});

test("restoring a resealed thread does not bring back a deleted session's preview from another workspace", async t => {
  const { store, cloud, target, add, copies } = scheduler(t);
  const { db } = store;
  const b = add(1);
  const initial = await cloud.seal(b.key, target.id);
  const a = add(2);
  db.prepare("UPDATE sessions SET ws='elsewhere' WHERE key=?").run(a.key);
  db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(1,?,'stillfail',5)").run(a.key);
  const inlinePreview = "<p>备忘</p>";
  const file = { path: join(dirname(a.file), "memo.html"), name: "memo.html", size: Buffer.byteLength(inlinePreview), inlinePreview };
  writeFileSync(file.path, inlinePreview);
  db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at,attachments) VALUES(1,3,'message','added','agent',?,'note',6,?)")
    .run(a.key, JSON.stringify([file]));
  // Eviction leaves the last entry on disk. Make the attachment come back from the archive.
  db.exec("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(1,4,'message','tail','person','lin@example.com','tail',7)");
  const entry = () => db.prepare("SELECT attachments FROM entries WHERE thread=1 AND n=3").get();
  assert.deepEqual(JSON.parse(String(entry()!.attachments)), [file]);

  for (const reason of ["shared thread", "several workspaces"]) {
    if (reason === "several workspaces") db.prepare("UPDATE sessions SET conv=? WHERE key=?").run(b.key, a.key);
    assert.equal(store.cloudConversation(b.key).blocked, reason);
    assert.equal(await cloud.evictNow(b.key), false);
    await assert.rejects(cloud.seal(b.key, target.id), /changed during seal/);
  }
  db.prepare("UPDATE sessions SET conv=NULL WHERE key=?").run(a.key);
  await withPreparedUploads(store, dirname(copies(b.key)), a.key, "ws", (transfers, apply) => {
    assert.deepEqual(transfers, []);
    store.deleteSession(a.key, true, undefined, undefined, transfers, apply);
  });
  const detached = [{ path: "", name: file.name, size: file.size }];
  assert.deepEqual(JSON.parse(String(entry()!.attachments)), detached);
  assert.equal(upkeep.receiptFresh(initial, store.cloudConversation(b.key)), false);
  assert.equal(await cloud.evictNow(b.key), false);
  await cloud.seal(b.key, target.id);
  assert.equal(await cloud.evictNow(b.key), true);
  assert.equal(entry(), undefined);
  await cloud.bringBack(b.key);
  assert.deepEqual(JSON.parse(String(entry()!.attachments)), detached);
  assert.equal(store.getSession(a.key), null);
});

test("without a receipt only upload transfers wait for each other", t => {
  const s = scheduler(t);
  const insert = s.store.db.prepare(`INSERT INTO cloud_delete_queue
    (target_id,ws,origin,conversation_key,archive_id,manifest_key,created_at,upload_transfers,attempts)
    VALUES ('r2','ws',?,?,'','',1,?,?)`);
  insert.run(ORIGIN, "first", "[]", 1);
  insert.run(ORIGIN, "a", JSON.stringify([[1, "/a", "/b", "b"]]), 1);
  insert.run(ORIGIN, "b", JSON.stringify([[1, "/b", "/c", "c"]]), 0);
  insert.run(ORIGIN, "second", "[]", 0);
  assert.deepEqual(s.store.cloudDeleteQueueList(4, true).map(i => i.conversationKey), ["second", "first", "a", "b"]);
});

test("a delete wave over 512 entries advances without rescanning live manifests per item", async (t) => {
  const s = scheduler(t);
  for (let i = 1; i <= 8; i++) s.add(i);
  assert.equal((await s.cloud.upkeep(s.now())).sealed, 8);
  const insert = s.store.db.prepare("INSERT INTO cloud_delete_queue(target_id,ws,origin,conversation_key,archive_id,manifest_key,created_at,target_scope,session_key,session_created_at) VALUES (?,'ws',?,?,'','',?,?,?,1)");
  const binding = deleteTargetScope(s.target);
  for (let i = 0; i < 513; i++) insert.run("before-rename", ORIGIN, "gone"+i, s.now(), binding, "gone"+i);
  s.reads.length = 0;
  const before = s.bucket.puts;
  assert.equal(await s.cloud.drainDeleteQueue(513), 512);
  assert.equal(s.store.cloudDeleteQueueList().length, 1);
  assert.equal(await s.cloud.drainDeleteQueue(513), 1);
  assert.equal(s.store.cloudDeleteQueueList().length, 0);
  assert.ok(s.reads.length <= 16, String(s.reads.length));
  assert.ok(s.bucket.puts - before <= 8, String(s.bucket.puts - before));
});

test("a reader paused before compaction can resume only a surviving attachment", async t => {
  const s = scheduler(t);
  const [a, b] = [s.add(1), s.add(2)];
  assert.equal((await s.cloud.upkeep(s.now())).sealed, 2);
  assert.ok(await s.cloud.evictNow(a.key));
  assert.ok(await s.cloud.evictNow(b.key));
  const gone = await s.cloud.attachment(a.key, "shared.txt");
  const kept = await s.cloud.attachment(b.key, "shared.txt");
  assert.ok(gone && kept);
  const packs = [...s.bucket.objects.keys()].filter(k => k.includes("/objects/bundle/"));
  assert.equal(packs.length, 1);
  s.store.deleteSession(a.key);
  assert.equal(await s.cloud.drainDeleteQueue(), 1);
  await s.cloud.compact(s.now(), true, "ws");
  assert.ok(!s.bucket.objects.has(packs[0]!));
  const consume = async (stream: AsyncIterable<Buffer>) => {
    const body: Buffer[] = [];
    for await (const part of stream) body.push(part);
    return Buffer.concat(body).toString();
  };
  s.reads.length = 0;
  assert.equal(await consume(kept.body), "shared");
  assert.equal(s.reads.filter(k => k.endsWith("/fence.enc")).length, 1);
  await assert.rejects(consume(gone.body));
  assert.equal(s.reads.filter(k => k.endsWith("/fence.enc")).length, 2);
});

for (const page of [1, 2]) {
  test(`a replaced ${page === 1 ? "root" : "leaf"} lets a reader reopen the same archive once`, async t => {
    const s = scheduler(t);
    const [a, b] = [s.add(1), s.add(2)];
    assert.equal((await s.cloud.upkeep(s.now())).sealed, 2);
    assert.ok(await s.cloud.evictNow(b.key));
    let n = 0;
    let replaced = false;
    s.hooks.object = async path => {
      if (!path.includes("/idx/") || ++n !== page) return;
      delete s.hooks.object;
      s.store.deleteSession(a.key);
      assert.equal(await s.cloud.drainDeleteQueue(), 1);
      await s.cloud.compact(s.now(), true, "ws");
      assert.ok(!s.bucket.objects.has(path));
      replaced = true;
      s.reads.length = 0;
    };
    const file = await s.cloud.attachment(b.key, "shared.txt");
    assert.ok(replaced && file);
    const parts: Buffer[] = [];
    for await (const piece of file.body) parts.push(piece);
    assert.equal(Buffer.concat(parts).toString(), "shared");
    assert.equal(s.reads.filter(k => k.endsWith("/fence.enc")).length, 1);
  });
}

test("a pin change during a stream leaves no partial upload and permits a fresh restore", async t => {
  const s = scheduler(t);
  const [a, b] = [s.add(1), s.add(2)];
  const bytes = Buffer.alloc(600 << 10, 42);
  writeFileSync(b.file, bytes);
  assert.equal((await s.cloud.upkeep(s.now())).sealed, 2);
  assert.ok(await s.cloud.evictNow(b.key));
  s.hooks.stream = async () => {
    delete s.hooks.stream;
    s.store.deleteSession(a.key);
    assert.equal(await s.cloud.drainDeleteQueue(), 1);
    await s.cloud.compact(s.now(), true, "ws");
  };
  await assert.rejects(s.cloud.bringBack(b.key), /pin changed/);
  assert.equal(s.hooks.stream, undefined);
  assert.ok(s.store.cloudEvictedSession(b.key));
  assert.deepEqual(readdirSync(dirname(b.file)), []);
  await s.cloud.bringBack(b.key);
  assert.deepEqual(readFileSync(b.file), bytes);
});

test("manual cleanup after deletion survives a blocked bucket, a restart and incomplete recovery", async t => {
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let blocked = false;
  let wake = () => {};
  const s = scheduler(t, () => wake(), async () => {
    if (blocked) { pending.resolve(); await release.promise; }
  });
  const { store, cloud, bucket, target } = s;
  const cfg = readBackupConfig(targetConfig());
  cfg.s3 = [target];
  store.cloudDeleteRoutes = () => deleteRoutes(cfg, ORIGIN, [], "ws");
  const [a, b] = [s.add(1), s.add(2)];
  assert.equal((await cloud.upkeep(s.now())).sealed, 2);
  assert.ok(await cloud.evictNow(b.key));
  const packs = [...bucket.objects.keys()].filter(k => k.includes("/objects/bundle/"));
  assert.equal(packs.length, 1);
  const jobs: (() => Promise<unknown>)[] = [];
  const run = async () => { while (jobs.length) await jobs.shift()!(); };
  const start = () => compactRequests({ spawn(f) { jobs.push(f); } }, store, s.now, cloud.compact.bind(cloud));
  const first = start();
  wake = first.wake;
  const path = "/copies/compact";
  const route = routes({ copies: { backupView: () => cfg } as any, retire: {} as any, starts: false, compact: first.request })
    .find(x => x.method === "POST" && x.pattern.test(path))!;
  const post = async () => route.handle({ body: Buffer.from("{}"), viewer: { workspace: "ws", role: "admin" } } as any, path.match(route.pattern)!);
  const count = () => store.db.prepare("SELECT * FROM cloud_compactions").all().length;
  store.deleteSession(a.key);
  assert.equal((await post()).status, 202);
  blocked = true;
  const drain = cloud.drainDeleteQueue();
  await pending.promise;
  assert.equal((await post()).status, 202);
  await run();
  assert.equal(count(), 1);
  assert.ok(bucket.objects.has(packs[0]!));
  blocked = false;
  release.resolve();
  assert.equal(await drain, 1);
  await run();
  assert.equal(count(), 1, "the Live retirement is outstanding");
  first.close();
  store.db.prepare("DELETE FROM cloud_archives WHERE conversation_key=?").run(b.key);
  const wm = store.retireOldGensNeeded("ws", target.id);
  assert.ok(wm > 0);
  store.clearRetireOldGens("ws", target.id, wm);
  bucket.failListPage = 0;
  const next = start();
  wake = next.wake;
  wake();
  await run();
  assert.equal(count(), 1);
  assert.ok(bucket.objects.has(packs[0]!));
  bucket.failListPage = null;
  wake();
  await run();
  assert.equal(count(), 0);
  assert.ok(!bucket.objects.has(packs[0]!));
  assert.equal(store.cloudReceipts(b.key).length, 1);
  await cloud.bringBack(b.key);
  assert.equal(readFileSync(b.file, "utf8"), "shared");
  next.close();
});

test("automatic cleanup at twenty hours still reaches a second bucket when the first is down", async t => {
  let offline = false;
  const s = scheduler(t, undefined, async id => {
    if (offline && id === "r2") throw new Error("first bucket offline");
  });
  s.backup.s3.push({ ...s.target, id: "other", bucket: "other" });
  s.store.cloudDeleteRoutes = () => deleteRoutes(s.backup, ORIGIN, [], "ws");
  const sessions = Array.from({ length: 6 }, (_, i) => s.add(i + 1));
  assert.equal((await s.cloud.upkeep(s.now())).sealed, 6);
  const buckets = [s.bucket.objects, s.bucket.objectsFor("other")];
  const originals = buckets.map(b => [...b.keys()].filter(k => k.includes("/objects/bundle/")));
  assert.deepEqual(originals.map(p => p.length), [1, 1]);
  const held = () => buckets.map((b,i) => b.has(originals[i]![0]!));
  s.store.deleteSession(sessions[0]!.key);
  s.store.db.prepare("UPDATE cloud_delete_queue SET created_at=?").run(s.now());
  assert.equal(await s.cloud.drainDeleteQueue(), 2);
  s.advance(20 * 3600_000 - 1);
  await s.cloud.upkeep(s.now());
  assert.deepEqual(held(), [true, true]);
  offline = true;
  s.advance(1);
  await s.cloud.upkeep(s.now());
  assert.deepEqual(held(), [true, false]);
  offline = false;
  await s.cloud.upkeep(s.now());
  assert.deepEqual(held(), [false, false]);
  const b = sessions[1]!;
  assert.ok(await s.cloud.evictNow(b.key));
  await s.cloud.bringBack(b.key);
  assert.equal(readFileSync(b.file, "utf8"), "shared");
  assert.equal(readFileSync(s.copies(b.key), "utf8"), b.history);
});

function backupView(config: ReturnType<typeof readBackupConfig>) {
  return buildBackupView(config, [], () => ({ to: 0, at: null, error: null, reason: null }));
}

function removal(t: TestContext) {
  const s = scheduler(t);
  const { store, target } = s;
  const raw = { backup: s.backup };
  const backup = () => readBackupConfig(raw);
  const view = () => backupView(backup());
  store.cloudDeleteRoutes = () => deleteRoutes(backup(), ORIGIN, [], "ws");
  const path = "/copies/settings";
  let concurrent: (() => void) | undefined;
  const beforeWrite = (edit: () => void) => { concurrent = edit; };
  const route = routes({
    copies: { configChanged() {}, backupView: view } as any, retire: {} as any, starts: false,
    config: { raw: () => raw, updateSoon: async (apply: (r: typeof raw) => void) => {
      concurrent?.();
      concurrent = undefined;
      apply(raw);
    } } as any,
    cloudStranded: change => store.cloudStranded(change),
    cloudDeletePending: ids => store.cloudDeletePending(ids),
    cloudDeleteUnverified: ids => store.cloudDeleteUnverified(ids),
    pendingLegacy: scope => upkeep.pendingLegacy(store.db, scope),
    pendingCompaction: scope => upkeep.pendingCompaction(store.db, scope),
  }).find(r => r.method === "PUT" && r.pattern.test(path))!;
  async function request(s3: typeof target[], forceRemovePending?: unknown, forceRemoveToken?: unknown) {
    return put({ s3, forceRemovePending, forceRemoveToken });
  }
  async function put(body: unknown) {
    const response = await route.handle({
      body: Buffer.from(JSON.stringify(body)), viewer: { workspace: "ws", role: "owner" },
    } as any, path.match(route.pattern)!);
    assert.ok(!("expectedS3Version" in raw.backup));
    assert.ok(!("forceRemovePending" in raw.backup));
    assert.ok(!("forceRemoveToken" in raw.backup));
    return { status: response.status, ...JSON.parse(response.body.toString()) };
  }
  async function save(...args: Parameters<typeof request>) {
    const { status, errorCode } = await request(...args);
    return { status, code: errorCode };
  }
  function enqueue(t: typeof target) {
    store.cloudDeleteQueueEnqueueOne({ targetId: t.id, ws: "ws", origin: ORIGIN, conversationKey: "old",
      archiveId: "", manifestKey: "", manifestSha256: "" }, deleteTargetScope(t));
  }
  const scope = deleteTargetScope(target);
  const catalog = (write = false) => Catalog.open(s.bucket.s3Client(target), "ws", ORIGIN,
    write ? catalogAccess(store, target, "ws", ORIGIN, ORIGIN, [], backup) : null);
  return { ...s, raw, view, beforeWrite, put, save, request, enqueue, current: backup, scope, catalog };
}

const pending = (deletes: number, legacy: number, compaction: number) => ({
  status: 409, code: { key: "station.refused.copies.cleanupPending", args: { deletes, legacy, compaction } },
});

test("force removal agrees with the Pion token", t => {
  const token = removalToken([["a", "bucket-a"]], [["a", "bucket-a"]]);
  assert.equal(token, "1ac1151041799c0ba00d2a0f35f22192e2b1d2cf1d26c9d3e890dbaea2c904a0");
  t.diagnostic("forceToken a bucket-a " + token);
});

const stale = { status: 409, error: "Backup settings changed before confirmation. Reload and try again." };
const outdated = { status: 409, error: "Backup settings changed. Reload and try again." };

test("force removal covers only the targets in the warning", async t => {
  const s = removal(t);
  s.enqueue(s.target);
  const first = await s.request([]);
  assert.deepEqual({ status: first.status, code: first.errorCode }, pending(1, 0, 0));
  assert.equal(first.forceToken, "ad9e5bec6fa98d0621d37979486a23a20302f53c3fd513865ae07debeb508884");
  assert.deepEqual(Object.keys(first).sort(), ["error", "errorCode", "forceToken", "status"]);
  for (const bad of [1, null, false, {}]) assert.equal((await s.request([], true, bad)).status, 400);
  for (const token of [undefined, ""]) assert.deepEqual(await s.save([], true, token), pending(1, 0, 0));
  assert.deepEqual(await s.request([], true, "wrong"), stale);
  assert.deepEqual(await s.save([], false, first.forceToken), pending(1, 0, 0));
  const c = { ...s.target, id: "c", bucket: "another" };
  assert.equal((await s.save([s.target, c])).status, 200);
  assert.deepEqual(await s.request([], true, first.forceToken), stale);
  assert.deepEqual(s.current().s3, [s.target, c]);
  s.store.cloudDeleteQueueDone(s.store.cloudDeleteQueueList()[0]!.id);
  for (const token of [first.forceToken, undefined, ""]) {
    assert.deepEqual(await s.request([], true, token), stale);
    assert.deepEqual(s.current().s3, [s.target, c]);
  }
  s.enqueue(c);
  assert.deepEqual(await s.request([], true, first.forceToken), stale);
  const second = await s.request([]);
  assert.notEqual(second.forceToken, first.forceToken);
  assert.equal((await s.save([c, s.target])).status, 200);
  assert.equal((await s.request([])).forceToken, second.forceToken);
});

test("a new prefix rejects the old confirmation", async t => {
  const s = removal(t);
  s.enqueue(s.target);
  const { forceToken } = await s.request([]);
  const changed = { ...s.target, prefix: "other" };
  assert.equal((await s.save([changed], true, forceToken)).status, 200);
  for (const queued of [false, true]) {
    if (queued) s.enqueue(changed);
    assert.deepEqual(await s.request([], true, forceToken), stale);
    assert.deepEqual(s.current().s3, [changed]);
  }
});

test("the backup view uses the same S3 versions as Pion", t => {
  const target = {
    id: "r2", name: "R2", endpoint: "https://r2.example", region: "auto", bucket: "bkt", prefix: "pfx",
    forcePathStyle: true, includeTranscripts: true, accessKeyId: "AK", secretAccessKey: "SK", encryptionKey: "1".repeat(64),
  };
  for (const [s3, version] of [
    [[], "bf04031818c9d8a9161a8d7d9e3db79c20cbb2ada4abae260f95fd9c5783d725"],
    [[target], "10811477dddd073247a974faad72961bb6c83bd539a337c48a06545addf82c58"],
    [[{ ...target, encryptionKey: "2".repeat(64) }], "03872e4c501908809cfccf4fa66cb9c74177d85143af77a9b69dc7eb0cdc77e7"],
  ] as const) {
    assert.equal(s3ConfigVersion(s3), version);
    const view = backupView(readBackupConfig({ backup: { s3 } }));
    assert.equal(view.s3Version, version);
    for (const item of view.s3) {
      for (const field of ["accessKeyId", "secretAccessKey", "encryptionKey"]) assert.ok(!(field in item));
    }
    t.diagnostic("s3Version " + version);
  }
  const other = { ...target, id: "second" };
  assert.notEqual(s3ConfigVersion([target, other]), s3ConfigVersion([other, target]));
  for (const change of [{ name: "new" }, { region: "west" }, { accessKeyId: "other" }, { secretAccessKey: "other" },
    { forcePathStyle: false }, { includeTranscripts: false }, { endpoint: "https://other.example" }, { bucket: "new" }, { prefix: "" }]) {
    assert.notEqual(s3ConfigVersion([target]), s3ConfigVersion([{ ...target, ...change }]));
  }
});

for (const queued of [false, true]) {
  test(`a concurrent addition prevents edits, additions and removal from an old list (pending=${queued})`, async t => {
    const s = removal(t);
    const a = s.target;
    const c = { ...a, id: "c", bucket: "another", secretAccessKey: "other-secret", encryptionKey: "ab".repeat(32) };
    const d = { ...a, id: "d", bucket: "third" };
    const edited = { ...a, name: "edited" };
    const expectedS3Version = s.view().s3Version;
    s.beforeWrite(() => {
      s.raw.backup.s3.push(c);
      if (queued) s.enqueue(c);
    });
    for (const s3 of [[edited], [a, d], [], null]) {
      assert.deepEqual(await s.put({ expectedS3Version, s3, uploadMbps: 37 }), outdated);
      assert.deepEqual(s.current().s3, [a, c]);
      assert.notEqual(s.current().uploadMbps, 37);
    }
    const fresh = s.view().s3Version;
    assert.notEqual(fresh, expectedS3Version);
    const saved = await s.put({ expectedS3Version: fresh, s3: [edited, c], uploadMbps: 37 });
    assert.equal(saved.status, 200);
    assert.equal(saved.s3Version, s3ConfigVersion([edited, c]));
    assert.deepEqual(s.current().s3, [edited, c]);
    assert.equal(s.current().uploadMbps, 37);
    assert.equal((await s.put({ expectedS3Version: saved.s3Version, s3: [c] })).status, 200);
    assert.deepEqual(s.current().s3, [c]);
  });
}

test("a new key under the same target id prevents removal from an old list", async t => {
  const s = removal(t);
  const c = { ...s.target, id: "c", bucket: "another" };
  assert.equal((await s.save([s.target, c])).status, 200);
  const expectedS3Version = s.view().s3Version;
  const changed = { ...s.target, encryptionKey: "2".repeat(64) };
  s.beforeWrite(() => { s.raw.backup.s3[0] = changed; });
  assert.deepEqual(await s.put({ expectedS3Version, s3: [c] }), outdated);
  assert.deepEqual(s.current().s3, [changed, c]);
});

test("force removal checks the version even when the removal token still matches", async t => {
  const s = removal(t);
  s.enqueue(s.target);
  const expectedS3Version = s.view().s3Version;
  const first = await s.put({ expectedS3Version, s3: [] });
  assert.deepEqual({ status: first.status, code: first.errorCode }, pending(1, 0, 0));
  const confirmation = { expectedS3Version, s3: [], forceRemovePending: true, forceRemoveToken: first.forceToken };
  const changed = { ...s.target, secretAccessKey: "other-secret" };
  s.beforeWrite(() => { s.raw.backup.s3[0] = changed; });
  assert.deepEqual(await s.put(confirmation), outdated);
  assert.deepEqual(s.current().s3, [changed]);
  assert.equal((await s.request([])).forceToken, first.forceToken);
  const c = { ...s.target, id: "c", bucket: "another" };
  s.beforeWrite(() => s.raw.backup.s3.push(c));
  assert.deepEqual(await s.put({ ...confirmation, expectedS3Version: s.view().s3Version }), outdated);
  assert.deepEqual(s.current().s3, [changed, c]);
  const fresh = { s3: [c], expectedS3Version: s.view().s3Version };
  const { forceToken } = await s.put(fresh);
  assert.ok(forceToken);
  assert.equal((await s.put({ ...fresh, forceRemovePending: true, forceRemoveToken: forceToken })).status, 200);
  assert.deepEqual(s.current().s3, [c]);
});

test("an invalid version fails and older clients can still add, edit and remove targets", async t => {
  const s = removal(t);
  for (const expectedS3Version of [null, false, 1, [], {}]) {
    assert.deepEqual(await s.put({ expectedS3Version, s3: [] }), { status: 400, error: "Set expectedS3Version to a string." });
  }
  assert.deepEqual(await s.put({ expectedS3Version: "", s3: [] }), outdated);
  assert.deepEqual(s.current().s3, [s.target]);
  const c = { ...s.target, id: "c", bucket: "another" };
  const edited = { ...c, name: "edited" };
  for (const s3 of [[s.target, c], [s.target, edited], [edited]]) {
    assert.equal((await s.save(s3)).status, 200);
    assert.deepEqual(s.current().s3, s3);
  }
  s.enqueue(edited);
  const { forceToken } = await s.request([]);
  assert.equal((await s.request([], true, forceToken)).status, 200);
  assert.deepEqual(await s.request([], true, forceToken), stale);
});

test("target removal waits for a mixed bundle after the deletion queue drains", async t => {
  const s = removal(t);
  const [a] = [s.add(1), s.add(2), s.add(3)];
  assert.equal((await s.cloud.upkeep(s.now())).sealed, 3);
  s.store.deleteSession(a.key);
  assert.equal(await s.cloud.drainDeleteQueue(), 1);
  assert.equal(s.store.cloudDeleteQueueList().length, 0);
  const dirty = await (await s.catalog()).entries("d:");
  assert.equal(dirty.length, 1);
  assert.equal(dirty[0]![1].split(" ")[1], "0");
  assert.deepEqual(await s.save([]), pending(0, 0, 1));
  assert.equal((await s.save([{ ...s.target, id: "alias" }])).status, 200);
  assert.deepEqual(await s.save([]), pending(0, 0, 1));
  assert.equal((await s.save([s.target])).status, 200);
  s.bucket.failGets = true;
  assert.equal((await s.save([], true, (await s.request([])).forceToken)).status, 200);
  assert.ok(upkeep.pendingCompaction(s.store.db, s.scope));
  assert.equal((await s.save([s.target])).status, 200);
  s.bucket.failGets = false;
  s.store.db.exec("DELETE FROM cloud_catalog_upkeep");
  await s.catalog();
  assert.ok(!upkeep.pendingCompaction(s.store.db, s.scope));
  await s.catalog(true);
  assert.deepEqual(await s.save([]), pending(0, 0, 1));
  s.bucket.rejectFenceUpdate = true;
  await assert.rejects(s.cloud.compact(s.now(), true, "ws"));
  assert.deepEqual(await s.save([]), pending(0, 0, 1));
  s.bucket.rejectFenceUpdate = false;
  await s.cloud.compact(s.now(), true, "ws");
  assert.deepEqual(await (await s.catalog()).entries("d:"), []);
  assert.equal((await s.save([])).status, 200);
});

test("target removal keeps legacy and queued work for a target that comes back", async t => {
  const s = removal(t);
  s.store.db.prepare("INSERT INTO cloud_catalog_upkeep(target_scope,ws,origin,target_id,pending_legacy) VALUES(?,?,?,?,1)")
    .run(s.scope, "ws", ORIGIN, s.target.id);
  s.store.cloudDeleteQueueEnqueueOne({ targetId: s.target.id, ws: "ws", origin: ORIGIN, conversationKey: "old",
    archiveId: "", manifestKey: "", manifestSha256: "" }, s.scope);
  s.bucket.failGets = true;
  assert.deepEqual(await s.save([], false), pending(1, 1, 0));
  assert.equal((await s.save([{ ...s.target, id: "alias" }])).status, 200);
  assert.deepEqual(await s.save([]), pending(1, 1, 0));
  assert.equal((await s.save([], true, (await s.request([])).forceToken)).status, 200);
  assert.equal(s.store.cloudDeleteQueueList().length, 1);
  assert.ok(upkeep.pendingLegacy(s.store.db, s.scope));
  assert.equal((await s.save([s.target])).status, 200);
  assert.deepEqual(await s.save([]), pending(1, 1, 0));
});

test("target removal requires a boolean and never strands a cold conversation", async t => {
  const s = removal(t);
  const a = s.add(1);
  await s.cloud.upkeep(s.now());
  s.enqueue(s.target);
  const { forceToken } = await s.request([]);
  assert.ok(forceToken);
  assert.ok(await s.cloud.evictNow(a.key));
  assert.deepEqual(await s.save([], true, forceToken), { status: 409, code: { key: "station.refused.copies.archiveHeld", args: { n: 1 } } });
  for (const token of [forceToken, "wrong"]) {
    const held = await s.put({ s3: [], expectedS3Version: s.view().s3Version, forceRemovePending: true, forceRemoveToken: token });
    assert.equal(held.status, 409);
    assert.equal(held.errorCode.key, "station.refused.copies.archiveHeld");
    assert.ok(!("forceToken" in held));
  }
  for (const bad of [null, 1, "true", {}]) assert.equal((await s.save([], bad)).status, 400);
});

test("target removal migrates an old upkeep table and preserves both guards across a restart", t => {
  const dir = mkdtempSync(join(tmpdir(), "upkeep-"));
  const path = join(dir, "station.db");
  let store = Store.open(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.db.exec(`ALTER TABLE cloud_catalog_upkeep DROP COLUMN pending_compaction;
    INSERT INTO cloud_catalog_upkeep(target_scope,ws,origin,target_id,pending_legacy,swept_at)
    VALUES('bucket','ws','old','id',1,123)`);
  store.close();
  store = Store.open(path);
  assert.deepEqual(upkeep.catalogUpkeep(store.db, "bucket", "ws", "old"), { pending: true, compaction: false, swept: 123 });
  store.db.exec("UPDATE cloud_catalog_upkeep SET pending_compaction=1");
  store.close();
  store = Store.open(path);
  assert.ok(upkeep.pendingLegacy(store.db, "bucket"));
  assert.ok(upkeep.pendingCompaction(store.db, "bucket"));
  assert.ok(!upkeep.pendingCompaction(store.db, "other"));
});
