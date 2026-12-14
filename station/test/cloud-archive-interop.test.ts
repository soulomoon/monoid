// Both fixtures contain v1 archives made by the stations before the catalog. Keep the
// original object bytes and the rows that remained after eviction.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { zstdCompressSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { archiveBase, ArchiveRead } from "../src/replica/archive-read.ts";
import { catalogAccess, deleteRoutes, deleteTargetScope } from "../src/replica/catalog-access.ts";
import { deleteChain } from "../src/replica/archive-gc.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { parseEncryptionKey, sfb1Seal } from "../src/replica/crypto.ts";
import { catalogUpkeep, pendingLegacy } from "../src/store/cloud-archive.ts";
import { CloudArchive, DAY_MS } from "../src/replica/cloud-archive.ts";
import { routes } from "../src/api/routes/copies.ts";
import { Store } from "../src/store/store.ts";
import { Bucket, ORIGIN, SUCCESSOR, targetConfig } from "./cloud-archive-fakes.ts";

/// The digest of the objects in `fixtures/cloud-archive-node.json` (`CLOUD_NODE_GOLDEN` in the Pion test).
const NODE_GOLDEN = "e37b1676ea55df1b080def0d137f912856024043062362d71742569656a5fda4";

type Fixture = {
  digest: string;
  key: string;
  prefix?: string;
  receipt?: Record<string, unknown>;
  tables?: Record<string, Record<string, unknown>[]>;
  transcript: { path: string; sha256: string; size: number };
  upload: string;
  objects: Record<string, string>;
};

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")) as Fixture;

/// The sorted keys of a bucket with each object's SHA-256, hashed (the Pion test's `ci_digest`).
const digestOf = (objects: Map<string, Buffer>) => createHash("sha256")
  .update([...objects.keys()].sort().map((k) => `${k}\n${createHash("sha256").update(objects.get(k)!).digest("hex")}\n`).join(""))
  .digest("hex");

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function station(f: Fixture, origin: () => string = () => SUCCESSOR) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-interop-"));
  const store = Store.open(join(dir, "stillfail.db"));
  const workspace = join(dir, "sessions", "thread", "s1", "workspace");
  mkdirSync(workspace, { recursive: true });
  const bucket = new Bucket();
  for (const [k, v] of Object.entries(f.objects)) bucket.objects.set(k, Buffer.from(v, "base64"));
  const cloud = new CloudArchive({
    store,
    config: () => ({ dataDir: dir, profiles: [] }),
    backup: () => readBackupConfig({ backup: { s3: [{ id: "r2", name: "R2", endpoint: "http://127.0.0.1:9000", bucket: "kept", prefix: f.prefix ?? "p", accessKeyId: "ak", secretAccessKey: "sk", encryptionKey: f.key, includeTranscripts: true }] } }),
    home: () => "ws",
    // (another station reads it: what binds its objects is the receipt's origin, the station that sealed it)
    origin,
    now: () => 2_000_000_000,
    client: (target) => bucket.client(target),
  });
  return { dir, store, cloud, bucket, workspace };
}

/// Rows as a station left them, each in its own table (the session's working directory is this station's).
function insert(store: Store, table: string, rows: Record<string, unknown>[], workspace: string) {
  for (const row of rows) {
    const r = table === "sessions" ? { ...row, workspace } : row;
    const cols = Object.keys(r);
    store.db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c] as string | number | null));
  }
}

test("the Pion station's v1 archive is read byte for byte after a truncated chat is refused", async () => {
  const f = fixture("cloud-archive-pion.json");
  const { dir, store, cloud, bucket, workspace } = station(f);
  try {
    assert.equal(digestOf(bucket.objects), f.digest);
    for (const [table, rows] of Object.entries(f.tables!)) insert(store, table, rows, workspace);
    assert.equal(cloud.evicted("s1"), true);
    const chat = [...bucket.objects.keys()].find((key) => key.endsWith("/chat.jsonl.zst.enc"));
    assert.ok(chat);
    const original = bucket.objects.get(chat)!;
    bucket.objects.set(chat, original.subarray(0, original.length - 20));
    await assert.rejects(cloud.chats([1]));
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = 1").get()!.c, 1, "only the kept entry remains");
    assert.equal(cloud.evicted("s1"), true, "the archive is still needed");
    bucket.objects.set(chat, original);
    await cloud.bringBack("s1");
    const back = readFileSync(join(dir, f.transcript.path));
    assert.equal(back.length, f.transcript.size);
    assert.equal(sha(back), f.transcript.sha256, "its transcript, byte for byte");
    assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), f.upload);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = 1").get()!.c, 2, "every entry back");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM turns WHERE session_key = 's1'").get()!.c, 2, "both turns back");
    assert.equal(cloud.evicted("s1"), false, "wholly back");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Node station still reads its v1 archive with a transcript in two pieces", async () => {
  const f = fixture("cloud-archive-node.json");
  const { dir, store, cloud, bucket, workspace } = station(f);
  try {
    assert.equal(digestOf(bucket.objects), NODE_GOLDEN, "the objects cloud_archive_interop_test.pion reads back");
    insert(store, "sessions", [{ key: "s1", connect: "stillfail", scope: "thread", runtime: "claude", profile: "p1", token: "tok-s1", created_at: 1, last_active_at: 1, archived_at: 1000000, cloud_evicted_at: 1383400000 }], workspace);
    insert(store, "threads", [{ id: 1, surface: "stillfail", channel: "CHAT", thread_ts: "t1", created_at: 1, cloud_evicted_at: 1383400000 }], workspace);
    insert(store, "thread_sessions", [{ thread: 1, session: "s1", connect: "stillfail", joined_at: 1 }], workspace);
    insert(store, "entries", [{ thread: 1, n: 3, kind: "message", ts: "s1-m3", author_kind: "person", author: "lin@example.com", text: "said 3", at: 3 }], workspace);
    insert(store, "letters", [{ thread: 1, n: 1, ts: "s1-l1", author_kind: "agent", author: "s1", text: "a letter", at: 1, letter: "l1" }], workspace);
    insert(store, "turns", [{ id: "s1-t2", session_key: "s1", kind: "prompt", started_at: 3, ended_at: 4, outcome: "completed" }], workspace);
    insert(store, "cloud_archives", [f.receipt!], workspace);
    await cloud.bringBack("s1");
    const back = readFileSync(join(dir, f.transcript.path));
    assert.equal(back.length, f.transcript.size);
    assert.equal(sha(back), f.transcript.sha256, "its two pieces, byte for byte");
    assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), f.upload);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = 1").get()!.c, 3);
    assert.equal(cloud.evicted("s1"), false, "wholly back");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a v1 receipt without its origin reads only from the original station and manifest key", async () => {
  const f = fixture("cloud-archive-pion.json");
  const receipt = f.tables!.cloud_archives![0]!;
  const sealer = String(receipt.origin);
  const manifestKey = String(receipt.manifest_key);
  let origin = SUCCESSOR;
  const { dir, store, cloud, bucket, workspace } = station(f, () => origin);
  try {
    assert.equal(digestOf(bucket.objects), f.digest);
    for (const [table, rows] of Object.entries(f.tables!)) insert(store, table, rows, workspace);
    store.db.prepare("UPDATE cloud_archives SET origin='' WHERE conversation_key='s1'").run();
    const untouched = () => {
      assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread=1").get()!.c, 1);
      assert.equal(cloud.evicted("s1"), true);
      assert.equal(existsSync(join(dir, f.transcript.path)), false);
      assert.equal(existsSync(join(workspace, "uploads", "shot.png")), false);
    };
    await assert.rejects(cloud.bringBack("s1"));
    untouched();

    origin = sealer;
    const moved = manifestKey + ".moved";
    bucket.objects.set(moved, bucket.objects.get(manifestKey)!);
    store.db.prepare("UPDATE cloud_archives SET manifest_key=? WHERE conversation_key='s1'").run(moved);
    await assert.rejects(cloud.bringBack("s1"));
    untouched();

    store.db.prepare("UPDATE cloud_archives SET manifest_key=? WHERE conversation_key='s1'").run(manifestKey);
    await cloud.bringBack("s1");
    assert.equal(cloud.evicted("s1"), false);
    assert.equal(sha(readFileSync(join(dir, f.transcript.path))), f.transcript.sha256);
    assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), f.upload);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


function legacyBucket(t: TestContext, recover?: number) {
  const dir = mkdtempSync(join(tmpdir(), "legacy-gc-"));
  const db = join(dir, "stillfail.db");
  const bucket = new Bucket();
  const backup = () => readBackupConfig(targetConfig());
  const target = backup().s3[0]!;
  const scope = deleteTargetScope(target);
  const key = parseEncryptionKey(target.encryptionKey);
  const ws = "ws", origin = ORIGIN;
  const base = archiveBase(target.prefix, key, ws, origin);
  let store = Store.open(db);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const start = () => {
    store.cloudDeleteRoutes = () => deleteRoutes(backup(), origin, [], ws);
    return new CloudArchive({ store, most: { recover }, config: () => ({ dataDir: dir, profiles: [] }), backup,
      home: () => ws, origin: () => origin, now: () => DAY_MS, client: t => bucket.client(t) });
  };
  const catalog = (write = false) => Catalog.open(bucket.s3Client(target), ws, origin,
    write ? catalogAccess(store, target, ws, origin, origin, [], backup) : null);
  const put = (n: number, members: string[], uploads: string[] = [], created = members.map((_, i) => i + 1), sealedAt = 10) => {
    const id = n.toString(16).padStart(32, "0");
    const path = base + "/conv/" + id + "/";
    const seal = (part: string, body: Buffer) => sfb1Seal(key, { ws, origin, logicalPath: "archive/conv/" + id + "/" + part }, body);
    const raw = Buffer.from(members.map((key, i) => JSON.stringify({ t: "sessions", r: { key, created_at: created[i] } }) + "\n").join(""));
    const compressed = zstdCompressSync(raw);
    const chat = path + "chat.jsonl.zst.enc";
    bucket.objects.set(chat, seal("chat", compressed));
    const attachments = uploads.map(name => {
      const bytes = Buffer.from(name), sha256 = sha(bytes);
      const k = base + "/blobs/" + createHmac("sha256", key).update("archive-blob:" + sha256).digest("hex") + ".enc";
      if (!bucket.objects.has(k)) bucket.objects.set(k, sfb1Seal(key, { ws, origin, logicalPath: "archive/blobs/" + sha256 }, bytes));
      return { key: k, sha256, size: bytes.length, name, session: members[0] };
    });
    const text = JSON.stringify({ v: 1, archiveId: id, conversationKey: members[0], members, origin, ws, sealedAt,
      maxArchivedAt: 1, maxEntryNByThread: {}, threads: [], transcriptsComplete: true, transcripts: [], attachments,
      chatBlob: { key: chat, sha256: sha(raw), rawSize: raw.length, compSize: compressed.length, rows: members.length } });
    const manifest = path + "manifest.json.enc";
    const body = seal("manifest", Buffer.from(text));
    bucket.objects.set(manifest, body);
    const enqueue = (member = 0, survivor = "") => {
      store.cloudDeleteQueueEnqueueOne({ targetId: target.id, origin, ws, archiveId: id, conversationKey: members[member]!,
        manifestKey: manifest, manifestSha256: sha(Buffer.from(text)) }, scope);
      store.db.prepare("UPDATE cloud_delete_queue SET session_key=?,session_created_at=?,survivor=? WHERE id=last_insert_rowid()")
        .run(members[member]!, created[member]!, survivor);
    };
    return { id, text, manifest, body, chat, blobs: attachments.map(a => a.key), enqueue };
  };
  return { bucket, catalog, put, cloud: start(), restart() { store.close(); store = Store.open(db); return start(); },
    get store() { return store; }, dir, scope, state: () => catalogUpkeep(store.db, scope, ws, origin) };
}

test("legacy cleanup verifies instances, rewrites a shared chat and never reads unrelated manifests for private files", async t => {
  const { put, bucket, cloud, catalog, store } = legacyBucket(t);
  const old = put(1, ["gone", "stay"]);
  const other = put(2, ["other"]);
  bucket.objects.delete(other.manifest);
  old.enqueue(0, "stay");
  bucket.objects.delete(old.manifest);
  assert.equal(await cloud.drainDeleteQueue(), 0);
  assert.equal((await catalog()).ledger, null);
  bucket.objects.set(old.manifest, old.body);
  store.db.exec("UPDATE cloud_delete_queue SET session_created_at=33");
  assert.equal(await cloud.drainDeleteQueue(), 0);
  assert.equal((await catalog()).ledger, null);
  store.db.exec("UPDATE cloud_delete_queue SET session_created_at=1");
  assert.equal(await cloud.drainDeleteQueue(), 1);
  const cat = await catalog();
  assert.equal(await cat.get("m:" + old.id), cat.fence.sessionTag("stay", 2));
  assert.equal(await cat.get("x:" + old.id), sha(Buffer.from(old.text)));
  assert.equal(bucket.objects.has(old.manifest) || bucket.objects.has(old.chat), false);
  const m = JSON.parse((await cat.get("a:" + old.id))!);
  assert.deepEqual(m.members, ["stay"]);
  const rows: Buffer[] = [];
  for await (const chunk of new ArchiveRead(cat, m).chat()) rows.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(rows).toString()).r, { key: "stay", created_at: 2, conv: "stay" });
  old.enqueue(1);
  assert.equal(await cloud.drainDeleteQueue(), 1);
  assert.equal(await (await catalog()).get("a:" + old.id), null);
  assert.equal(bucket.gets.has(other.manifest), false);
});

for (const adopted of [false, true]) for (const members of [["a", "b"], ["a", "b", "c"]]) {
  test(`legacy cleanup follows consecutive deletions (adopted=${adopted}, members=${members.length})`, async t => {
    const f = legacyBucket(t);
    const old = f.put(1, members);
    if (adopted) {
      const cat = await f.catalog(true);
      await cat.set("a:" + old.id, old.text);
      await cat.set("x:" + old.id, sha(Buffer.from(old.text)));
      await cat.commit([]);
      assert.equal(await cat.get("m:" + old.id), null);
    }
    old.enqueue(0, "b");
    assert.equal(await f.cloud.drainDeleteQueue(), 1);
    assert.equal(f.bucket.gets.get(old.chat), 1);
    old.enqueue(1, members[2] ?? "");
    assert.equal(await f.cloud.drainDeleteQueue(), 1);
    const cat = await f.catalog();
    const body = await cat.get("a:" + old.id);
    if (!members[2]) {
      assert.equal(body, null);
    } else {
      const m = JSON.parse(body!);
      assert.deepEqual(m.members, ["c"]);
      assert.equal(m.conversationKey, "c");
      const rows = await buffer(new ArchiveRead(cat, m).chat());
      assert.deepEqual(JSON.parse(rows.toString()).r, { key: "c", created_at: 3, conv: "c" });
      old.enqueue(2);
      assert.equal(await f.cloud.drainDeleteQueue(), 1);
      assert.equal(await (await f.catalog()).get("a:" + old.id), null);
    }
  });
}

test("legacy cleanup reads a matching adopted chat once without a local receipt", async t => {
  const f = legacyBucket(t);
  const earlier = f.put(1, ["a", "b"]);
  const matching = f.put(2, ["b"], [], [22]);
  const unrelated = f.put(3, ["other"]);
  const adopted = await f.catalog(true);
  for (const old of [earlier, matching, unrelated]) {
    await adopted.set("a:" + old.id, old.text);
    await adopted.set("x:" + old.id, sha(Buffer.from(old.text)));
  }
  await adopted.commit([]);
  f.store.insertSession({ key: "b", connect: "chat", workspace: f.dir, runtime: "claude",
    profile: "cc", token: "b", createdAt: 22, lastActiveAt: 22 });
  f.store.deleteSession("b");
  const [queued] = f.store.cloudDeleteQueueList();
  assert.equal(queued?.archiveId, "");
  assert.equal(queued?.sessionCreatedAt, 22);
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  const cat = await f.catalog();
  assert.equal(await cat.get("a:" + earlier.id), earlier.text);
  assert.equal(await cat.get("m:" + earlier.id), [cat.fence.sessionTag("a", 1), cat.fence.sessionTag("b", 2)].join(" "));
  assert.equal(await cat.get("a:" + matching.id), null);
  assert.equal(await cat.get("a:" + unrelated.id), unrelated.text);
  assert.equal(await cat.get("m:" + unrelated.id), null);
  assert.deepEqual([earlier, matching, unrelated].map(old => f.bucket.gets.get(old.chat) ?? 0), [1, 1, 0]);
});

test("legacy cleanup keeps C when its predecessor was deleted out of order", async t => {
  const f = legacyBucket(t);
  const old = f.put(1, ["a", "b", "c"]);
  old.enqueue(1, "c");
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  old.enqueue(0, "b");
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  const cat = await f.catalog();
  const m = JSON.parse((await cat.get("a:" + old.id))!);
  assert.equal(m.conversationKey, "c");
  assert.deepEqual(m.members, ["c"]);
  const rows = await buffer(new ArchiveRead(cat, m).chat());
  assert.deepEqual(JSON.parse(rows.toString()).r, { key: "c", created_at: 3, conv: "c" });
});

test("legacy cleanup withdraws the original receipt when its only chat object is missing", async t => {
  const f = legacyBucket(t);
  const old = f.put(1, ["a"]);
  f.bucket.objects.delete(old.chat);
  old.enqueue();
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  const cat = await f.catalog();
  assert.equal(await cat.get("x:" + old.id), sha(Buffer.from(old.text)));
  assert.equal(await cat.get("a:" + old.id), null);
  assert.equal(await cat.get("m:" + old.id), null);
  assert.equal(f.bucket.gets.get(old.chat) ?? 0, 0);
  const tags: string[] = [];
  await cat.fence.read(null, async batch => { for (const e of batch) tags.push(e.sessionTag); });
  assert.deepEqual(tags, [cat.fence.sessionTag("a", 1)]);
});

test("legacy cleanup retires only exclusive blobs and defers unproven keys across a restart", async t => {
  const f = legacyBucket(t);
  const a = f.put(1, ["a"], ["shared", "only-a"]);
  const b = f.put(2, ["b"], ["shared"]);
  a.enqueue();
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  assert.equal(f.bucket.objects.has(a.blobs[0]!), true);
  assert.equal(f.bucket.objects.has(a.blobs[1]!), false);
  assert.equal(f.state().pending, false);
  const bad = f.put(3, ["bad"]);
  f.bucket.objects.delete(bad.manifest);
  b.enqueue();
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  assert.equal(f.bucket.objects.has(b.chat) || f.bucket.objects.has(b.manifest), false);
  assert.equal(f.bucket.objects.has(b.blobs[0]!), true);
  assert.equal(await (await f.catalog()).get("w:" + b.blobs[0]), "1");
  assert.ok(pendingLegacy(f.store.db, f.scope));
  assert.equal(f.store.cloudDeletePending(["r2"]), 0);
  const cloud = f.restart();
  await cloud.compact(DAY_MS, true, "ws");
  assert.equal(f.state().pending, true);
  f.bucket.objects.set(bad.manifest, bad.body);
  await cloud.compact(DAY_MS, true, "ws");
  const cat = await f.catalog();
  assert.equal(await cat.get("v:pending"), null);
  assert.deepEqual(await cat.entries("w:"), []);
  assert.equal(f.state().pending, false);
  assert.equal(f.bucket.objects.has(b.blobs[0]!), false);
  assert.equal(await cat.get("a:" + bad.id), bad.text);
  assert.equal(await cat.get("m:" + bad.id), null);
  assert.deepEqual(f.bucket.objects.get(bad.manifest), bad.body);
});

test("legacy cleanup adopts at most 128 manifests per pass and can delete an adopted original", async t => {
  const f = legacyBucket(t);
  const first = f.put(1, ["gone"], ["only"]);
  const rest = Array.from({ length: 129 }, (_, i) => f.put(i + 2, ["member" + i]));
  first.enqueue();
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  assert.ok(rest.every(m => !f.bucket.gets.has(m.manifest)));
  await f.cloud.compact(DAY_MS, false);
  assert.equal((await (await f.catalog()).entries("a:")).length, 128);
  assert.equal(f.state().pending, true);
  const cloud = f.restart();
  await cloud.compact(DAY_MS + 1, false);
  const cat = await f.catalog();
  assert.equal((await cat.entries("a:")).length, 129);
  assert.equal(f.bucket.objects.has(first.blobs[0]!), false);
  assert.equal(f.state().pending, false);
  const old = rest[0]!;
  assert.equal(await cat.get("a:" + old.id), old.text);
  assert.equal(await cat.get("x:" + old.id), sha(Buffer.from(old.text)));
  const read = new ArchiveRead(cat, JSON.parse(old.text));
  const rows: Buffer[] = [];
  for await (const chunk of read.chat()) rows.push(chunk);
  assert.equal(JSON.parse(Buffer.concat(rows).toString()).r.key, "member0");
  old.enqueue();
  assert.equal(await cloud.drainDeleteQueue(), 1);
  assert.equal(f.bucket.objects.has(old.manifest) || f.bucket.objects.has(old.chat), false);
  assert.equal(await (await f.catalog()).get("a:" + old.id), null);
});

test("legacy cleanup persists only successful sweeps and checks again after a clock rollback", async t => {
  const f = legacyBucket(t);
  await f.catalog(true);
  f.bucket.failListPage = 0;
  await assert.rejects(f.cloud.compact(DAY_MS, false));
  assert.equal(f.state().swept, null);
  f.bucket.failListPage = -1;
  await f.cloud.compact(DAY_MS, false);
  assert.equal(f.state().swept, DAY_MS);
  const cloud = f.restart();
  const lists = f.bucket.lists;
  await cloud.compact(DAY_MS + 1, false);
  assert.equal(f.bucket.lists, lists);
  await cloud.compact(DAY_MS - 1, false);
  assert.ok(f.bucket.lists > lists);
  assert.equal(f.state().swept, DAY_MS - 1);
});

test("an active archive cannot fill the next page with its own transfers", t => {
  const f = legacyBucket(t);
  const busy = f.put(1, ["a", "b"]);
  for (let i = 0; i < 65; i++) busy.enqueue(0, "b");
  const free = f.put(2, ["free"]);
  free.enqueue();
  const [first] = f.store.cloudDeleteQueueList(1, true);
  assert.equal(first!.archiveId, busy.id);
  assert.deepEqual(f.store.cloudDeleteQueueList(1, true, [deleteChain(first!)]).map(i => i.archiveId), [free.id]);
});

test("a blocked deletion holds its successors but lets another archive proceed", async t => {
  const f = legacyBucket(t);
  const x = f.put(1, ["a", "b", "c"]);
  const y = f.put(2, ["y"]);
  x.enqueue(0, "b");
  x.enqueue(1, "c");
  y.enqueue();
  f.store.db.prepare("UPDATE cloud_delete_queue SET origin='' WHERE archive_id=?").run(x.id);
  const [head] = f.store.cloudDeleteQueueList();
  f.store.cloudDeleteQueueFail(head!.id, "unknown origin");
  assert.deepEqual(f.store.cloudDeleteQueueList(64, true).map(i => i.archiveId), [y.id]);
  assert.equal(await f.cloud.drainDeleteQueue(1), 1);
  assert.deepEqual(f.store.cloudDeleteQueueList(64, true), []);
  assert.deepEqual(f.store.cloudDeleteQueueList().map(i => i.sessionKey), ["a", "b"]);
  assert.ok(!f.bucket.objects.has(y.chat));
});

test("a failed legacy check stops later transfers before publication", async t => {
  const f = legacyBucket(t);
  const lost = f.put(1, ["gone", "stay"]);
  lost.enqueue(0, "stay");
  const insert = f.store.db.prepare(`INSERT INTO cloud_delete_queue
    (target_id,ws,origin,target_scope,conversation_key,archive_id,manifest_key,created_at,session_key,session_created_at,upload_transfers)
    VALUES ('r2','ws',?,?,?,'','',1,?,1,?)`);
  insert.run(ORIGIN, f.scope, "first", "first", JSON.stringify([[1, "/a", "/b", "stay"]]));
  insert.run(ORIGIN, f.scope, "second", "second", JSON.stringify([[2, "/x", "/y", "other"]]));
  insert.run(ORIGIN, f.scope, "free", "free", "[]");
  f.bucket.objects.delete(lost.manifest);
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  const cat = await f.catalog();
  const tags: string[] = [];
  await cat.fence.read(null, async batch => { for (const e of batch) tags.push(e.sessionTag); });
  assert.deepEqual(tags, [cat.fence.sessionTag("free", 1)]);
  assert.deepEqual(f.store.cloudDeleteQueueList().map(i => [i.sessionKey, i.attempts]),
    [["gone", 1], ["first", 1], ["second", 1]]);
  f.bucket.objects.set(lost.manifest, lost.body);
  assert.equal(await f.cloud.drainDeleteQueue(), 3);
  assert.deepEqual(f.store.cloudDeleteQueueList(), []);
});

test("legacy cleanup isolates missing manifests without publishing related tombstones", async t => {
  const f = legacyBucket(t);
  const lost = f.put(1, ["s", "stay"]);
  const sibling = f.put(2, ["s"]);
  const moved = f.put(3, ["moved"]);
  const free = f.put(4, ["free"]);
  lost.enqueue(0, "stay");
  sibling.enqueue();
  moved.enqueue();
  free.enqueue();
  f.store.db.prepare("UPDATE cloud_delete_queue SET upload_transfers=? WHERE archive_id=?")
    .run(JSON.stringify([[4, "/a", "/b", "stay"]]), moved.id);
  f.bucket.objects.delete(lost.manifest);
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  const left = f.store.cloudDeleteQueueList();
  assert.deepEqual(left.map(i => i.archiveId), [lost.id, sibling.id, moved.id]);
  assert.ok(left.every(i => i.attempts === 1 && i.lastError === left[0]!.lastError));
  assert.equal(f.bucket.objects.has(free.chat), false);
  for (const a of [lost, sibling, moved]) assert.ok(f.bucket.objects.has(a.chat));
  const cat = await f.catalog();
  const tags: string[] = [];
  await cat.fence.read(null, async batch => { for (const e of batch) tags.push(e.sessionTag); });
  assert.deepEqual(tags, [cat.fence.sessionTag("free", 1)]);
  f.bucket.objects.set(lost.manifest, lost.body);
  assert.equal(await f.cloud.drainDeleteQueue(), 3);
  assert.equal(f.store.cloudDeleteQueueList().length, 0);
});

test("legacy cleanup keeps 512 deletions in one domain scan and one publication", async t => {
  const f = legacyBucket(t);
  const initial = await f.catalog(true);
  for (let i = 0; i < 512; i++) f.put(i, ["s" + i]).enqueue();
  const scan = Catalog.prototype.scan;
  let marks = 0;
  t.mock.method(Catalog.prototype, "scan", function(this: Catalog, prefix: string) {
    if (prefix === "a:") marks++;
    return scan.call(this, prefix);
  });
  const commit = t.mock.method(Catalog.prototype, "commit");
  assert.equal(await f.cloud.drainDeleteQueue(512), 512);
  assert.equal(marks, 1);
  assert.equal(commit.mock.callCount(), 1);
  const cat = await f.catalog();
  assert.equal(cat.revision, initial.revision + 1);
  let events = 0;
  await cat.fence.read(null, async batch => { events += batch.length; });
  assert.equal(events, 512);
});

test("legacy cleanup recovers the guard from the writable root and rejects stale progress", async t => {
  const f = legacyBucket(t);
  const old = f.put(1, ["gone"], ["only"]);
  const bad = f.put(2, ["bad"]);
  f.bucket.objects.delete(bad.manifest);
  old.enqueue();
  await f.catalog(true);
  const stale = await f.catalog(true);
  f.bucket.rejectFenceUpdate = true;
  assert.equal(await f.cloud.drainDeleteQueue(), 0);
  assert.ok(f.bucket.objects.has(old.manifest) && f.bucket.objects.has(old.blobs[0]!));
  f.bucket.rejectFenceUpdate = false;
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  assert.equal(f.state().pending, true);
  await assert.rejects(stale.commit([]));
  assert.equal(f.state().pending, true);
  f.store.db.exec("DELETE FROM cloud_catalog_upkeep");
  const cat = await f.catalog();
  assert.equal(await cat.get("v:pending"), "1");
  assert.equal(f.state().pending, false);
  const write = await f.catalog(true);
  assert.equal(f.state().pending, true);
  await assert.rejects(write.set("w:" + bad.chat, "1"));
  await assert.rejects(write.set("w:" + old.blobs[0], "0"));
  await assert.rejects(write.set("w:other/" + old.blobs[0], "1"));
  await assert.rejects(write.set("v:pending", "0"));
});

test("legacy cleanup moves past 128 unreadable manifests without treating partial progress as proof", async t => {
  const f = legacyBucket(t);
  const gone = f.put(1, ["gone"], ["only"]);
  const bad = Array.from({ length: 128 }, (_, i) => f.put(i + 2, ["bad" + i]));
  for (const item of bad) f.bucket.objects.delete(item.manifest);
  const last = f.put(130, ["last"]);
  gone.enqueue();
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  await f.cloud.compact(DAY_MS, true, "ws");
  assert.equal(f.bucket.gets.has(last.manifest), false);
  await f.cloud.compact(DAY_MS, true, "ws");
  const cat = await f.catalog();
  assert.equal(await cat.get("a:" + last.id), last.text);
  assert.equal(await cat.get("v:pending"), "1");
  assert.equal(await cat.get("w:" + gone.blobs[0]), "1");
  assert.ok(f.bucket.objects.has(gone.blobs[0]!));
  for (const item of bad) f.bucket.objects.set(item.manifest, item.body);
  await f.cloud.compact(DAY_MS, true, "ws");
  assert.equal(f.state().pending, false);
  assert.equal(f.bucket.objects.has(gone.blobs[0]!), false);
});

for (const bound of [true, false]) test(`legacy cleanup protects the only queued receipt beyond the drain window (bound=${bound})`, async t => {
  const f = legacyBucket(t);
  const a = f.put(1, ["stay", "leave"], ["shared"]);
  const b = f.put(2, ["other"], ["shared"]);
  const chat = f.bucket.objects.get(a.chat)!;
  const shared = a.blobs[0]!;
  const bytes = f.bucket.objects.get(shared)!;
  f.bucket.objects.delete(a.chat);
  f.bucket.objects.delete(a.manifest);
  b.enqueue();
  const insert = f.store.db.prepare(`INSERT INTO cloud_delete_queue(target_id,ws,origin,conversation_key,archive_id,
    manifest_key,created_at,target_scope,session_key,session_created_at) VALUES ('r2','ws',?,?,'','',1,?,?,1)`);
  for (let i = 0; i < 511; i++) insert.run(ORIGIN, "other" + i, f.scope, "other" + i);
  a.enqueue(1, "stay");
  f.store.db.prepare("UPDATE cloud_delete_queue SET attempts=3,target_scope=? WHERE archive_id=?").run(bound ? f.scope : "", a.id);
  assert.equal(await f.cloud.drainDeleteQueue(512), 512);
  assert.equal(f.bucket.objects.has(b.manifest) || f.bucket.objects.has(b.chat), false);
  assert.deepEqual(f.store.cloudDeleteQueueList().map(i => [i.archiveId, i.attempts]), [[a.id, 3]]);
  const cloud = f.restart();
  await cloud.compact(DAY_MS, true, "ws");
  assert.equal(await (await f.catalog()).get("w:" + shared), "1");
  assert.equal(f.state().pending, true);
  assert.deepEqual(f.bucket.objects.get(shared), bytes);
  f.bucket.objects.set(a.manifest, a.body);
  f.bucket.objects.set(a.chat, chat);
  assert.equal(await cloud.drainDeleteQueue(), 1);
  await cloud.compact(DAY_MS, true, "ws");
  const cat = await f.catalog();
  assert.equal(await cat.get("w:" + shared), null);
  assert.equal(f.state().pending, false);
  assert.deepEqual(JSON.parse((await cat.get("a:" + a.id))!).members, ["stay"]);
  assert.deepEqual(f.bucket.objects.get(shared), bytes);
  a.enqueue();
  assert.equal(await cloud.drainDeleteQueue(), 1);
  assert.equal(f.bucket.objects.has(shared), false);
});

function coldSession(store: Store, key: string) {
  store.db.prepare(`INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,
    archived_at,cloud_evicted_at,conv,ws) VALUES(?1,'ember',?1,'claude','cc','/a',?1,1,1,1,1,?1,'ws')`).run(key);
}

for (const legacy of [false, true]) test(`cold archive settings keep a readable target after each change (legacy=${legacy})`, async t => {
  const f = legacyBucket(t);
  coldSession(f.store, "away");
  const old = f.put(1, ["away"]);
  const a = readBackupConfig(targetConfig()).s3[0]!;
  const b = { ...a, id: "b", bucket: "second" };
  const other = { ...a, id: "other", bucket: "other" };
  const raw = { backup: { s3: [a, b, other] } };
  for (const target of [a, b]) {
    assert.ok(f.store.putCloudReceiptIf({
      conversationKey: "away", targetId: target.id, ws: "ws", origin: ORIGIN, archiveId: old.id,
      manifestKey: old.manifest, manifestSha256: sha(Buffer.from(old.text)), maxArchivedAt: 1, maxN: {},
      hasChat: true, hasTranscripts: true, uploadedAt: 10, evictedAt: 11, touchedAt: null,
      bytesChat: 1, bytesUploads: 0, bytesTranscripts: 0,
    }, c => c.evicted, legacy ? "" : deleteTargetScope(target)));
  }
  const route = routes({
    copies: { configChanged() {}, backupView: () => raw.backup } as any, retire: {} as any, starts: false,
    config: { raw: () => raw, updateSoon: async (write: (r: typeof raw) => void) => write(raw) } as any,
    cloudStranded: change => f.store.cloudStranded(change),
  }).find(r => r.method === "PUT" && r.pattern.test("/copies/settings"))!;
  const save = async (...s3: typeof a[]) => (await route.handle({
    body: Buffer.from(JSON.stringify({ s3 })), viewer: { workspace: "ws", role: "owner" }, lang: "en",
  } as any, "/copies/settings".match(route.pattern)!)).status;
  const readOnly = { ...b, name: "Renamed", includeTranscripts: false };
  assert.equal(await save(a, b), 200);
  assert.equal(await save(readOnly), 200);
  assert.equal(await save(), 409);
  assert.equal(await save({ ...b, prefix: "elsewhere" }), 409);
  assert.equal(await save({ ...b, encryptionKey: "ab".repeat(32) }), 409);
  assert.equal(await save({ ...b, id: "alias" }), legacy ? 409 : 200);
  assert.equal(await save(), 409);
  assert.equal(f.store.cloudReceipts("away").length, 2);
});

async function indexOld(f: ReturnType<typeof legacyBucket>, archives: ReturnType<typeof f.put>[]) {
  const cat = await f.catalog(true);
  for (const old of archives) {
    await cat.set("a:" + old.id, old.text);
    await cat.set("x:" + old.id, sha(Buffer.from(old.text)));
  }
  await cat.commit([], DAY_MS);
}

test("cold archive recovery counts adopted manifests once at the exact limit", async t => {
  const f = legacyBucket(t, 3);
  const old = ["a", "b", "c"].map((k, i) => f.put(i + 1, [k]));
  await indexOld(f, old);
  coldSession(f.store, "missing");
  coldSession(f.store, "c");
  await f.cloud.compact(DAY_MS, true, "ws");
  assert.equal(f.store.cloudReceipts("c")[0]!.archiveId, old[2]!.id);
  assert.ok(old.every(o => !f.bucket.gets.has(o.manifest)));
});

test("cold archive recovery resumes across both phases and keeps the newest receipt", async t => {
  const f = legacyBucket(t, 3);
  f.bucket.pageSize = 2;
  const old = ["a", "b", "c", "d"].map((k, i) => f.put(i + 1, [k]));
  await indexOld(f, old);
  const rest = ["e", "f", "g", "a"].map((k, i) => f.put(i + 5, [k], [], undefined, 20));
  for (const key of "abcdefgh") coldSession(f.store, key);
  const step = () => f.cloud.compact(DAY_MS, true, "ws");
  await assert.rejects(step(), /recovery is incomplete/);
  assert.equal(f.store.cloudReceipts("a").length, 0);
  await assert.rejects(step(), /recovery is incomplete/);
  assert.equal(f.store.cloudReceipts("a").length, 0);
  await step();
  assert.equal(f.store.cloudReceipts("a")[0]!.archiveId, rest[3]!.id);
  for (const key of "bcdefg") assert.equal(f.store.cloudReceipts(key).length, 1);
  assert.ok(old.every(o => !f.bucket.gets.has(o.manifest)));
  assert.deepEqual(rest.map(o => f.bucket.gets.get(o.manifest)), [1, 1, 1, 1]);
  assert.equal(f.store.cloudDeleteQueueList().length, 0);
});

test("cold archive recovery permits private deletion but defers shared bytes until verification", async t => {
  const f = legacyBucket(t, 3);
  coldSession(f.store, "missing");
  const gone = f.put(1, ["gone"], ["only"]);
  for (let i = 2; i <= 4; i++) f.put(i, ["keep" + i]);
  gone.enqueue();
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  assert.ok(!f.bucket.objects.has(gone.chat) && !f.bucket.objects.has(gone.manifest));
  assert.ok(f.bucket.objects.has(gone.blobs[0]!));
  assert.equal(f.state().pending, true);
  await f.cloud.compact(DAY_MS, true, "ws");
  assert.ok(!f.bucket.objects.has(gone.blobs[0]!));
  assert.equal(f.state().pending, false);
});

test("cold archive recovery discards earlier candidates when an archive page changes", async t => {
  const f = legacyBucket(t, 3);
  const old = ["a", "b", "c", "d"].map((k, i) => f.put(i + 1, [k]));
  await indexOld(f, old);
  coldSession(f.store, "a");
  coldSession(f.store, "d");
  await assert.rejects(f.cloud.compact(DAY_MS, true, "ws"), /recovery is incomplete/);
  const cat = await f.catalog(true);
  await cat.set("a:" + old[0]!.id, null);
  await cat.commit([], DAY_MS);
  await f.cloud.compact(DAY_MS, true, "ws");
  assert.equal(f.store.cloudReceipts("a").length, 0);
  assert.equal(f.store.cloudReceipts("d")[0]!.archiveId, old[3]!.id);
});

test("cold archive recovery shares one budget across upkeep and stale conversations", async t => {
  const f = legacyBucket(t, 3);
  const archives = Array.from({ length: 7 }, (_, i) => f.put(i + 1, ["other" + i]));
  for (const key of ["missing1", "missing2"]) {
    coldSession(f.store, key);
    const thread = f.store.openThread("ember", "CHAT", key, null, null).id;
    f.store.joinThread(thread, key, "ember");
    assert.equal(f.store.cloudConversation(key).blocked, null);
  }
  for (const expected of [3, 6, 7]) {
    await f.cloud.upkeep(20 * DAY_MS);
    assert.equal(archives.reduce((sum, o) => sum + (f.bucket.gets.get(o.manifest) ?? 0), 0), expected);
  }
});

test("cold archive recovery skips invalid names in an ordered listing but defers shared cleanup", async t => {
  const f = legacyBucket(t, 1);
  f.bucket.pageSize = 16;
  coldSession(f.store, "away");
  const gone = f.put(1, ["gone"], ["only"]);
  const kept = f.put(2, ["away"]);
  const junk = kept.manifest.replace(kept.id, "junk");
  const first = kept.manifest.replace(kept.id, "!bad");
  for (const key of [first, junk]) f.bucket.objects.set(key, Buffer.from("invalid"));
  const step = () => f.cloud.compact(DAY_MS, true, "ws");
  await assert.rejects(step(), /recovery is incomplete/);
  assert.equal(f.store.cloudReceipts("away").length, 0);
  await assert.rejects(step(), /recovery is incomplete/);
  assert.equal(f.store.cloudReceipts("away")[0]?.archiveId, kept.id);
  assert.ok(!f.bucket.gets.has(first) && !f.bucket.gets.has(junk));
  gone.enqueue();
  assert.equal(await f.cloud.drainDeleteQueue(), 1);
  assert.ok(!f.bucket.objects.has(gone.manifest));
  assert.ok(f.bucket.objects.has(gone.blobs[0]!));
  assert.equal(f.state().pending, true);
  f.bucket.objects.delete(first);
  f.bucket.objects.delete(junk);
  await step();
  assert.ok(!f.bucket.objects.has(gone.blobs[0]!));
  assert.equal(f.state().pending, false);
});

test("cold archive recovery rejects a duplicate, reversed or foreign listing", async t => {
  const f = legacyBucket(t);
  coldSession(f.store, "away");
  const a = f.put(1, ["away"]).manifest;
  const b = f.put(2, ["other"]).manifest;
  const client = f.bucket.client.bind(f.bucket);
  for (const keys of [[a, a], [b, a], [a, "outside/manifest.json.enc"]]) {
    f.bucket.client = target => {
      const c = client(target);
      c.listPrefixPages = async (_, take) => { await take(keys); return true; };
      return c;
    };
    await assert.rejects(f.cloud.compact(DAY_MS, true, "ws"), /recovery is incomplete/);
    assert.equal(f.store.cloudReceipts("away").length, 0);
  }
});
