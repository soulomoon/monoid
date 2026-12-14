import assert from "node:assert/strict";
import { zstdCompressSync } from "node:zlib";
import { sfb1Seal } from "../src/replica/crypto.ts";
import { createHash, createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants, copyFileSync, readdirSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { idOf as thumbIdOf } from "../src/drive/thumbs.ts";
import { hash as remoteHash } from "../src/jobs/remote.ts";
import { Readers } from "../src/read/pool.ts";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { CloudArchive } from "../src/replica/cloud-archive.ts";
import { ArchiveRead } from "../src/replica/archive-read.ts";
import { archiveCatalog, published } from "./cloud-archive-catalog.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { sessionReplays } from "../src/replica/cloud-deletes.ts";
import { Store } from "../src/store/store.ts";
import { catalogAccess, deleteRoutes, deleteTargetScope, receiptTargetScope } from "../src/replica/catalog-access.ts";
import { packWorkspaceIf, restoreWorkspace, withLock, workspaceArchive } from "../src/sessions/archive.ts";
import { chatPost } from "../src/sessions/conversations.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { deleteSession } from "../src/sessions/lifecycle.ts";
import { needsSharedRestore, withPreparedUploads } from "../src/sessions/shared-uploads.ts";
import { sessionUploadsDir } from "../src/sessions/uploads-dir.ts";
import { Bucket, ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig, message, settle } from "./hub-fakes.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const sha = createHash("sha256").update(png).digest("hex");
for (const version of [1, 2]) for (const scenario of ["retry", "in flight", "restart"]) {
  test(`cold v${version} picture follows two deletions in order (${scenario})`, async t => {
    const r = new Rig();
    t.after(() => r.close());
    const { store, hub } = r;
    const bucket = new Bucket();
    const backup = () => readBackupConfig(targetConfig());
    const target = backup().s3[0]!;
    const ws = "ws", origin = ORIGIN;
    const client = bucket.s3Client(target);
    const start = (db: Store) => {
      db.cloudDeleteRoutes = () => deleteRoutes(backup(), origin, [], ws);
      const cloud = new CloudArchive({ store: db, config: () => r.config, backup, home: () => ws,
        origin: () => origin, now: () => 100, restoring: () => false, client: () => client });
      cloud.kick = () => {};
      return cloud;
    };
    const cloud = start(store);
    hub.cloudArchive = cloud;
    const a = "cl:C1:100.1", b = "gpt:C1:100.1", c = "third:C1:100.1";
    const thread = store.openThread(hub.surface("cl"), "C1", "100.1", null, null).id;
    const uploads = (key: string) => join(r.dir, "sessions", key.split(":")[0]!, "room", "workspace", "uploads");
    for (const [i, key] of [a, b, c].entries()) {
      const connect = key.split(":")[0]!;
      mkdirSync(uploads(key), { recursive: true });
      store.insertSession({ key, connect, workspace: dirname(uploads(key)), runtime: "claude", profile: "cc",
        token: key, createdAt: i + 1, lastActiveAt: 4 });
      store.joinThread(thread, key, connect);
    }
    store.db.prepare("UPDATE threads SET home=? WHERE id=?").run(a, thread);
    const path = join(uploads(a), "picture.png");
    writeFileSync(path, png);
    const photo = { thread, text: "picture", authorKind: "agent" as const, author: a,
      attachments: [{ path, name: "picture.png", size: png.length }] };
    store.insertMessage({ ...photo, ts: "200.2" });
    store.insertLetter({ ...photo, ts: "200.3", letter: { way: "out", title: "Picture", link: null } });
    store.db.prepare("UPDATE sessions SET conv=?, archived_at=5").run(a);
    assert.equal(store.cloudConversation(a).blocked, null);
    const rec = await cloud.seal(a, target.id);
    assert.ok(await cloud.evictNow(a));
    if (version === 1) {
      // Keep the same cold rows and write the chat and image as separate v1 objects.
      const { catalog, manifest: m } = await published(bucket, rec);
      const raw = await buffer(new ArchiveRead(catalog, m).chat());
      const compressed = zstdCompressSync(raw);
      const { key, base } = catalog;
      const conv = "/conv/" + m.archiveId + "/";
      const seal = (part: string, bytes: Buffer) => sfb1Seal(key, { ws, origin, logicalPath: "archive" + part }, bytes);
      const blob = base + "/blobs/" + createHmac("sha256", key).update("archive-blob:" + sha).digest("hex") + ".enc";
      const manifest = base + conv + "manifest.json.enc";
      m.attachments = [{ name: basename(path), session: a, size: png.length, sha256: sha, key: blob }];
      m.chatBlob = { ...m.chatBlob, key: base + conv + "chat.jsonl.zst.enc", compSize: compressed.length };
      const text = Buffer.from(JSON.stringify(m));
      bucket.objects.clear();
      bucket.objects.set(blob, seal("/blobs/" + sha, png));
      bucket.objects.set(m.chatBlob.key, seal(conv + "chat", compressed));
      bucket.objects.set(manifest, seal(conv + "manifest", text));
      store.db.exec("DELETE FROM cloud_fence_pins");
      store.db.prepare("UPDATE cloud_archives SET manifest_key=?,manifest_sha256=?")
        .run(manifest, createHash("sha256").update(text).digest("hex"));
    }
    await deleteSession(hub, a);
    const first = store.cloudDeleteQueueList()[0]!;
    assert.equal(first.transfers[0]!.owner, b);
    if (scenario === "in flight") {
      const gate = Promise.withResolvers<void>();
      const get = client.getVersioned.bind(client);
      client.getVersioned = async (...args) => { await gate.promise; return get(...args); };
      const active = cloud.drainDeleteQueue(1);
      try {
        await deleteSession(hub, b);
        client.getVersioned = get;
        assert.equal(await cloud.drainDeleteQueue(), 0);
        assert.deepEqual(store.cloudDeleteQueueList().map(i => [i.sessionKey, i.attempts]), [[a, 0], [b, 0]]);
      } finally { gate.resolve(); }
      assert.equal(await active, 1);
    } else {
      bucket.failGets = true;
      assert.equal(await cloud.drainDeleteQueue(), 0);
      bucket.failGets = false;
      await deleteSession(hub, b);
      assert.deepEqual(store.cloudDeleteQueueList().map(i => [i.sessionKey, i.attempts]), [[a, 1], [b, 0]]);
    }
    let db = store;
    let worker = cloud;
    if (scenario === "restart") {
      const snapshot = join(r.dir, "queue.db");
      store.db.prepare("VACUUM INTO ?").run(snapshot);
      db = Store.open(snapshot);
      t.after(() => db.close());
      worker = start(db);
    }
    if (scenario === "retry") {
      for (let i = 0; i < 63; i++) db.cloudDeleteQueueEnqueueOne({ targetId: target.id, ws, origin,
        conversationKey: "other" + i, archiveId: "", manifestKey: "", manifestSha256: "" }, deleteTargetScope(target));
      assert.equal(db.cloudDeleteQueueList(64, true).at(-1)!.sessionKey, a);
      assert.equal(await worker.drainDeleteQueue(), 64);
      assert.deepEqual(db.cloudDeleteQueueList().map(i => i.sessionKey), [b]);
    }
    assert.equal(await worker.drainDeleteQueue(), scenario === "restart" ? 2 : 1);
    assert.deepEqual(db.cloudDeleteQueueList(), []);
    const cat = await archiveCatalog(bucket, rec);
    const m = JSON.parse((await cat.get("a:" + rec.archiveId))!);
    assert.deepEqual(m.members, [c]);
    assert.equal(m.attachments[0].session, c);
    const image = join(uploads(c), m.attachments[0].name);
    const rows = (await buffer(new ArchiveRead(cat, m).chat())).toString().trim().split("\n").map(line => JSON.parse(line));
    for (const table of ["entries", "letters"]) {
      assert.equal(JSON.parse(rows.find(row => row.t === table).r.attachments)[0].path, image);
    }
    rmSync(image);
    assert.ok(db.cloudEvict({ ...db.cloudConversation(c), members: [c], targets: [target.id] }));
    await worker.bringBack(c);
    assert.deepEqual(readFileSync(image), png);
  });
}

for (const [external, cold, packed] of [
  [false, false, false], [false, true, false], [true, false, false], [true, true, false], [false, false, true],
] as const) {
  test("the shared picture survives deleting its author " + JSON.stringify({ external, cold, packed }), async () => {
    const r = new Rig();
    const readers = new Readers(r.dir, 1);
    readers.processes = () => r.hub.processes();
    const admin = new Admin(readers, { store: r.store, agents: { hub: r.hub } as any });
    const viewer = { sub: "u", email: "lin@example.com", name: "Lin", role: "member", workspace: "ws", device: "d" };
    const ask = (path: string, query: [string, string][] = []) =>
      admin.handle({ method: "GET", path, query, headers: {}, body: Buffer.alloc(0), viewer, lang: "en" });
    const root = mkdtempSync(join(tmpdir(), "shared-picture-"));
    const a = "cl:C1:100.1", b = "gpt:C1:100.1";
    const wa = external ? root : join(r.dir, "sessions", "cl", "a", "workspace");
    const wb = join(r.dir, "sessions", "gpt", "b", "workspace");
    const bucket = new Bucket();
    const origin = ORIGIN;
    const { store, hub } = r;
    store.cloudDeleteRoutes = () => deleteRoutes(readBackupConfig(targetConfig()), origin, [], "ws");
    const cloud = new CloudArchive({ store, config: () => r.config, backup: () => readBackupConfig(targetConfig()),
      home: () => "ws", origin: () => origin, now: () => 100, restoring: () => false, client: (target) => bucket.client(target) });
    // Drive upkeep explicitly after the final deletion.
    cloud.kick = () => {};
    hub.cloudArchive = cloud;
    const seal = async (key: string) => {
      const rec = await cloud.seal(key, "r2");
      const { manifest: m } = await published(bucket, rec);
      return m.attachments.filter((f) => f.sha256 === sha).map((f) => f.session);
    };
    try {
      if (external) execFileSync("git", ["init", "-q"], { cwd: root });
      const thread = store.openThread(hub.surface("cl"), "C1", "100.1", null, null).id;
      for (const [key, connect, workspace] of [[a, "cl", wa], [b, "gpt", wb]] as const) {
        mkdirSync(workspace, { recursive: true });
        store.insertSession({ key, connect, workspace, runtime: "claude", profile: "cc", token: key, createdAt: 1, lastActiveAt: 1 });
        if (key === a) store.joinThread(thread, key, connect);
      }
      store.db.prepare("UPDATE sessions SET conv = ?").run(a);
      store.db.prepare("UPDATE threads SET home = ? WHERE id = ?").run(a, thread);
      const src = join(wa, "image.png");
      writeFileSync(src, png);
      const to = "C1/100.1";
      assert.match(await chatPost(hub, a, { to, text: "picture", files: [src] }), /Posted/);
      // The second bot joins after the post. Joining a running bot earlier would deliver the post and start its runtime.
      store.joinThread(thread, b, "gpt");
      const metadata = () => {
        const record = store.db.prepare("SELECT text,author,attachments FROM entries WHERE thread = ? AND text LIKE 'picture%'").get(thread)!;
        assert.equal(record.author, a);
        const [f] = JSON.parse(String(record.attachments));
        assert.equal(f.name, "image.png");
        assert.equal(f.size, png.length);
        return f.path as string;
      };
      const orig = metadata();
      assert.equal(dirname(orig), sessionUploadsDir(r.dir, a, wa));
      assert.deepEqual(readFileSync(orig), png);
      const get = async (key: string, path: string) => {
        const res = await ask("/sessions/" + encodeURIComponent(key) + "/files", [["name", basename(path)]]);
        if (res.status === 200) assert.deepEqual(Buffer.isBuffer(res.body) ? res.body : await buffer(res.body as AsyncIterable<Buffer>), png);
        return res.status;
      };
      assert.equal(await get(a, orig), 200);
      assert.equal(existsSync(join(wb, "uploads", basename(orig))), false);
      const attachments = [{ path: orig, name: "image.png", size: png.length }];
      store.insertMessage({ thread, ts: "200.2", text: "tail", authorKind: "agent", author: a, attachments });
      store.insertLetter({ thread, ts: "200.3", text: "letter", authorKind: "agent", author: a, attachments,
        letter: { way: "out", title: "Picture", link: null } });

      store.db.prepare("UPDATE sessions SET archived_at = 2").run();
      let checks = 0;
      await assert.rejects(deleteSession(hub, a, () => ++checks === 1), /session has changed/);
      assert.ok(store.getSession(a));
      assert.equal(await get(a, orig), 200);
      assert.deepEqual(readdirSync(join(wb, "uploads")), []);
      assert.deepEqual(await seal(a), [a]);
      const original = store.cloudReceipts(a)[0]!;
      if (cold) {
        assert.ok(await cloud.evictNow(a));
        assert.equal(existsSync(orig), false);
        bucket.failGets = true;
        await assert.rejects(deleteSession(hub, a));
        assert.ok(store.getSession(a));
        assert.ok(cloud.evicted(a));
        bucket.failGets = false;
      }
      if (packed) {
        await packWorkspaceIf(dirname(wa), () => true);
        await packWorkspaceIf(dirname(wb), () => true);
        assert.ok(!existsSync(orig) && existsSync(workspaceArchive(dirname(wb))));
      }
      const snapshot = join(r.dir, "before.db");
      if (cold) store.db.prepare("VACUUM INTO ?").run(snapshot);
      await deleteSession(hub, a);
      assert.equal(store.getSession(a), null);
      assert.deepEqual(store.threadSessions(thread).map((s) => s.session), [b]);
      const after = metadata();
      const entries = await ask("/threads/" + thread + "/entries");
      assert.equal(entries.status, 200);
      const posted = JSON.parse(String(entries.body)).entries.find((e: any) => e.text.startsWith("picture"));
      const read = await get(b, posted.attachments[0].path);
      await cloud.drainDeleteQueue();
      await cloud.compact(100, true, "ws");
      const cat = await archiveCatalog(bucket, original);
      const body = await cat.get(original.manifestKey);
      if (!cold) {
        assert.equal(body, null);
        assert.deepEqual(store.cloudReceipts(b), []);
      } else {
        // A new seal would hide a missing transfer in the old archive.
        const old = JSON.parse(body!);
        assert.deepEqual(old.members, [b]);
        assert.equal(old.conversationKey, b);
        assert.equal(old.attachments.length, 1);
        const [image] = old.attachments;
        assert.equal(image.session, b);
        assert.equal(image.name, basename(after));
        assert.equal(image.sha256, sha);
        const source = new ArchiveRead(cat, old);
        assert.deepEqual(await buffer(source.blob(image)), png);
        const rows = (await buffer(source.chat())).toString().trim().split("\n").map(line => JSON.parse(line));
        assert.equal(rows.find(x => x.t === "threads" && x.r.id === thread).r.home, b);
        const entry = rows.find(x => x.t === "entries" && x.r.text.startsWith("picture")).r;
        assert.equal(entry.author, a);
        assert.equal(JSON.parse(entry.attachments)[0].path, after);
        // Reopen the cold database from before the deletion. Only the rewritten bucket survives.
        rmSync(after);
        const stale = Store.open(snapshot);
        const retained = (table: string, ts: string) => {
          const row = stale.db.prepare("SELECT author,attachments FROM " + table + " WHERE thread=? AND ts=?").get(thread, ts);
          assert.equal(row?.author, a);
          return JSON.parse(String(row?.attachments))[0].path;
        };
        assert.equal(retained("entries", "200.2"), orig);
        assert.equal(retained("letters", "200.3"), orig);
        r.store = stale;
        const oldHub = r.newHub({ chats: () => undefined });
        r.store = store;
        const jobs: (() => Promise<unknown>)[] = [];
        const backup = () => readBackupConfig(targetConfig());
        const target = backup().s3[0]!;
        stale.cloudDeleteRoutes = store.cloudDeleteRoutes;
        stale.cloudReplay = sessionReplays(oldHub, { spawn(f) { jobs.push(f); } });
        const restored = new CloudArchive({ store: stale, config: () => r.config, backup, home: () => "ws",
          origin: () => origin, now: () => 101, restoring: () => false, client: (t) => bucket.client(t) });
        restored.kick = () => {};
        oldHub.cloudArchive = restored;
        const reopen = () => Catalog.open(bucket.s3Client(target), "ws", origin,
          catalogAccess(stale, target, "ws", origin, origin, [], backup));
        try {
          assert.ok(stale.getSession(a) && stale.getSession(b) && restored.evicted(a));
          const runReplay = async () => {
            await assert.rejects(reopen(), /pending/);
            assert.equal(jobs.length, 1);
            await assert.rejects(restored.bringBack(a), "a normal read cannot use the pending deletion");
            await jobs.shift()!();
          };
          const rejectChanged = async (sql: string, value: string | number, original: string | number) => {
            const update = stale.db.prepare(sql);
            update.run(value);
            await runReplay();
            assert.ok(stale.getSession(a) && restored.evicted(a));
            assert.equal(retained("entries", "200.2"), orig);
            assert.equal(retained("letters", "200.3"), orig);
            assert.equal(existsSync(after), false);
            update.run(original);
          };
          await rejectChanged("UPDATE sessions SET created_at=? WHERE key='gpt:C1:100.1'", 2, 1);
          await rejectChanged("UPDATE cloud_archives SET manifest_sha256=?", "b".repeat(64), original.manifestSha256);
          await rejectChanged("UPDATE cloud_archives SET target_scope=?", "wrong", receiptTargetScope(stale, original));
          await runReplay();
          assert.equal(retained("entries", "200.2"), after);
          assert.equal(retained("letters", "200.3"), after);
          await reopen();
          assert.equal(stale.getSession(a), null);
          assert.ok(stale.getSession(b));
          assert.deepEqual(readFileSync(after), png);
          assert.deepEqual(readdirSync(dirname(after)), [basename(after)]);
        } finally { stale.close(); }
      }
      if (packed) {
        assert.equal(await get(b, after), 200);
        await restoreWorkspace(dirname(wb));
        assert.equal(await get(b, after), 200);
      }
      const backup = await seal(b);
      assert.equal(posted.author, a);
      assert.equal(posted.attachments[0].path, after);
      assert.equal(dirname(after), sessionUploadsDir(r.dir, b, wb));
      assert.equal(existsSync(orig), false);
      await deleteSession(hub, b);
      await cloud.drainDeleteQueue();
      await cloud.compact(101, true, "ws");
      assert.equal(store.db.prepare("SELECT 1 FROM entries WHERE thread=?").get(thread), undefined);
      assert.equal(store.db.prepare("SELECT 1 FROM threads WHERE id=?").get(thread), undefined);
      assert.equal(store.db.prepare("SELECT 1 FROM evicted_attachments WHERE thread=?").get(thread), undefined);
      assert.equal(existsSync(src), external);
      assert.equal(existsSync(orig) || existsSync(after), false);
      assert.ok([...bucket.objects.keys()].every((k) => !k.includes("/objects/")));
      assert.deepEqual([read, backup], [200, [b]]);
    } finally {
      await readers.close();
      await r.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a competing deletion or a changed reference rolls back only the losing copies", async (t) => {
  const r = new Rig();
  const { hub, store } = r;
  t.after(() => r.close());
  const keys = ["chat:a", "chat:b"];
  const thread = store.openThread("ember", "CHAT", "shared", null, null).id;
  const dir = (key: string) => join(r.dir, "sessions", "chat", key, "workspace");
  for (const key of keys) {
    const workspace = dir(key);
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    store.insertSession({ key, connect: "chat", workspace, runtime: "claude", profile: "cc", token: key, createdAt: 1, lastActiveAt: 1 });
    store.joinThread(thread, key, "chat");
  }
  const from = join(dir("chat:a"), "uploads", "pic.png");
  const dest = join(dir("chat:b"), "uploads");
  writeFileSync(from, png);
  writeFileSync(join(dest, "pic.png"), "unrelated");
  store.insertMessage({ thread, ts: "1", text: "original", authorKind: "agent", author: "chat:a",
    attachments: [{ path: from, name: "pic.png", size: png.length }] });
  let checked = false;
  await assert.rejects(deleteSession(hub, "chat:a", () => {
    if (checked) store.db.prepare("UPDATE entries SET attachments='[]' WHERE thread=?").run(thread);
    checked = true;
    return true;
  }), /shared attachments changed/);
  assert.deepEqual(readdirSync(dest), ["pic.png"]);
  const path = join(dest, "winner.png");
  copyFileSync(from, path, constants.COPYFILE_EXCL);
  const winner = [{ thread, from, to: path, owner: "chat:b" }];
  const remove = store.deleteSession.bind(store);
  const removeBoth = t.mock.method(store, "deleteSession", (...args: Parameters<typeof remove>) => {
    // A second writer commits the same request after the first has copied its file.
    remove("chat:a", true, undefined, undefined, winner, () => {
      const attachments = [{ path, name: "pic.png", size: png.length }];
      store.db.prepare("UPDATE entries SET attachments=? WHERE thread=? AND ts='1'").run(JSON.stringify(attachments), thread);
    });
    return remove(...args);
  });
  await assert.rejects(deleteSession(hub, "chat:a"), /session has changed/);
  removeBoth.mock.restore();
  assert.deepEqual(readFileSync(path), png);
  assert.equal(readFileSync(join(dest, "pic.png"), "utf8"), "unrelated");
  assert.deepEqual(readdirSync(dest).sort(), ["pic.png", basename(path)].sort());
});

function pairedRooms(r: Rig, authorWs: string | null, survivorWs: string | null) {
  const { store } = r;
  const a = "chat:z", b = "chat:b";
  const thread = store.openThread("ember", "CHAT", "shared", null, null).id;
  const roomA = join(r.dir, "sessions", "chat", "z"), roomB = join(r.dir, "sessions", "chat", "b");
  for (const [key, room, ws] of [[a, roomA, authorWs], [b, roomB, survivorWs]] as const) {
    const workspace = join(room, "workspace");
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    store.insertSession({ key, connect: "chat", workspace, runtime: "claude", profile: "cc", token: key, createdAt: 1, lastActiveAt: 1, ws });
    store.joinThread(thread, key, "chat");
  }
  const from = join(roomA, "workspace", "uploads", "pic.png");
  writeFileSync(from, png);
  store.insertMessage({ thread, ts: "1", text: "original", authorKind: "agent", author: a,
    attachments: [{ path: from, name: "pic.png", size: png.length }] });
  const path = () => {
    const row = store.db.prepare("SELECT attachments FROM entries WHERE thread=? AND ts='1'").get(thread);
    return JSON.parse(String(row?.attachments))[0].path as string;
  };
  return { a, b, from, path, roomA, roomB, thread };
}

test("shared upload revisions follow the transfer transaction at the original message numbers", async t => {
  const r = new Rig();
  t.after(() => r.close());
  const { a, from, path, thread } = pairedRooms(r, null, null);
  const { db } = r.store;
  db.prepare(`INSERT INTO letters(thread,n,ts,author_kind,author,text,at,letter,attachments)
    SELECT thread,7,ts,author_kind,author,text,at,'{}',attachments FROM entries WHERE thread=? AND ts='1'`).run(thread);
  const revisions = () => db.prepare("SELECT letter,n,rev FROM attachment_changes WHERE thread=? ORDER BY rev")
    .all(thread).map(row => [row.letter, row.n, row.rev]);
  const letter = () => db.prepare("SELECT json_extract(attachments,'$[0].path') AS path FROM letters WHERE thread=? AND n=7").get(thread)?.path;
  await withPreparedUploads(r.store, r.dir, a, null, (transfers, apply) => {
    const to = transfers[0]!.to;
    assert.notEqual(to, from);
    db.exec("BEGIN IMMEDIATE");
    try {
      apply();
      assert.deepEqual([path(), letter()], [to, to]);
      assert.deepEqual(revisions(), [[0, 1, 1], [1, 7, 2]]);
    } finally {
      db.exec("ROLLBACK");
    }
    assert.deepEqual([path(), letter()], [from, from]);
    assert.deepEqual(revisions(), []);
    r.store.deleteSession(a, true, undefined, undefined, transfers, apply);
    assert.deepEqual([path(), letter()], [to, to]);
    assert.deepEqual(revisions(), [[0, 1, 1], [1, 7, 2]]);
  });
});

for (const [authorWs, survivorWs] of [["home", null], [null, "home"]] as const) {
  test(`the shared picture follows a survivor in the home workspace (${authorWs ?? "implicit"} author)`, async t => {
    const r = new Rig({ workspaces: ["home", "other"] });
    t.after(() => r.close());
    const { a, b, from, path, roomB, thread } = pairedRooms(r, authorWs, survivorWs);
    const raw = [{ path: from, name: "pic.png", size: png.length, inlinePreview: "keep" }];
    r.store.db.prepare("UPDATE entries SET attachments=? WHERE thread=? AND ts='1'").run(JSON.stringify(raw), thread);
    await deleteSession(r.hub, a);
    assert.equal(r.store.getSession(a), null);
    assert.ok(r.store.getSession(b));
    assert.equal(dirname(path()), join(roomB, "workspace", "uploads"));
    const row = r.store.db.prepare("SELECT attachments FROM entries WHERE thread=? AND ts='1'").get(thread)!;
    assert.deepEqual(JSON.parse(String(row.attachments)), [{ ...raw[0], path: path() }]);
    assert.deepEqual(readFileSync(path()), png);
    assert.equal(existsSync(from), false);
  });
}

for (const rollback of [false, true]) {
  test(`both room locks hold through shared upload ${rollback ? "rollback" : "commit"}`, async t => {
    const r = new Rig();
    t.after(() => r.close());
    const { a, from, path, roomA, roomB } = pairedRooms(r, null, null);
    let pack: Promise<void[]> | undefined;
    const entered: string[] = [];
    let to = "";
    const attempt = withPreparedUploads(r.store, r.dir, a, null, async (transfers, apply) => {
      assert.equal(transfers.length, 1);
      to = transfers[0]!.to;
      assert.deepEqual(readFileSync(to), png);
      pack = Promise.all([roomA, roomB].map(room => withLock(room, async () => {
        entered.push(room);
        if (room === roomB) assert.equal(existsSync(to), !rollback);
        await packWorkspaceIf(room, () => true);
      })));
      await settle();
      assert.deepEqual(entered, []);
      if (rollback) throw new Error("reject the prepared transfer");
      r.store.deleteSession(a, true, undefined, undefined, transfers, apply);
    });
    try {
      if (rollback) await assert.rejects(attempt, /reject the prepared transfer/);
      else await attempt;
    } finally {
      await pack;
    }
    assert.deepEqual([...entered].sort(), [roomA, roomB].sort());
    for (const room of [roomA, roomB]) await withLock(room, () => restoreWorkspace(room));
    assert.equal(path(), rollback ? from : to);
    assert.deepEqual(readFileSync(path()), png);
    assert.equal(existsSync(to), !rollback);
  });
}

test("a change of effective workspace rejects a prepared shared upload transfer", async t => {
  const r = new Rig({ workspaces: ["home", "other"] });
  t.after(() => r.close());
  const { a, b, from, path, roomB } = pairedRooms(r, null, "home");
  let checked = false;
  await assert.rejects(deleteSession(r.hub, a, () => {
    if (checked) r.store.db.prepare("UPDATE sessions SET ws='other' WHERE key=?").run(b);
    checked = true;
    return true;
  }), /shared attachments changed/);
  assert.ok(r.store.getSession(a));
  assert.equal(r.store.getSession(b)?.ws, "home");
  assert.equal(path(), from);
  assert.deepEqual(readdirSync(join(roomB, "workspace", "uploads")), []);
});

for (const external of [false, true]) {
  test(`a shared Slack attachment loses its local path across workspaces (external: ${external})`, async t => {
    const r = new Rig({ workspaces: ["home", "other"] });
    const { hub, store } = r;
    const repo = external ? mkdtempSync(join(tmpdir(), "external-shared-upload-")) : null;
    t.after(async () => {
      await r.close();
      if (repo !== null) rmSync(repo, { recursive: true, force: true });
    });
    r.edit(raw => {
      raw.connects.find((c: { id: string }) => c.id === "cl").workspace = "home";
      raw.connects.find((c: { id: string }) => c.id === "gpt").workspace = "other";
    });
    store.cloudDeleteRoutes = () => deleteRoutes(readBackupConfig(targetConfig()), ORIGIN, [], "home");
    const channel = "C1", threadTs = "1700000000.000100";
    const a = sessionKey("cl", channel, threadTs), b = sessionKey("gpt", channel, threadTs);
    await r.accept(message({ channel, ts: threadTs, threadTs, addressed: true }), "cl");
    await settle();
    assert.equal(hub.surface("cl"), hub.surface("gpt"));
    assert.equal(r.session(a).ws, "home");
    if (repo !== null) store.db.prepare("UPDATE sessions SET workspace=? WHERE key=?").run(repo, a);
    const input = join(r.session(a).workspace, "pic.png");
    writeFileSync(input, png);
    assert.match(await chatPost(hub, a, { to: channel + "/" + threadTs, text: "shared photo", files: [input] }), /Posted/);
    await r.accept(message({ channel, ts: "1700000000.000200", threadTs, addressed: true }), "gpt");
    await settle();
    assert.equal(r.session(b).ws, "other");
    const thread = store.sessionThreads(a)[0]!.thread.id;
    assert.equal(store.sessionThreads(b)[0]!.thread.id, thread);
    const posted = store.db.prepare("SELECT n,attachments FROM entries WHERE thread=? AND text LIKE 'shared photo%'").get(thread)!;
    const [photo] = JSON.parse(String(posted.attachments));
    const from = String(photo.path);
    assert.equal(dirname(from), sessionUploadsDir(r.dir, a, r.session(a).workspace));
    assert.deepEqual(readFileSync(from), png);
    const survivorDir = sessionUploadsDir(r.dir, b, r.session(b).workspace);
    mkdirSync(survivorDir, { recursive: true });
    const other = { path: join(survivorDir, "other.png"), name: "other.png", size: png.length };
    writeFileSync(other.path, png);
    const keep = [other, { path: join(dirname(from), "subdir", "nested.png"), name: "nested.png", size: 1 }];
    if (repo !== null) {
      const legacy = join(repo, "uploads", "2026-12-12T00-00-00-abcdef-legacy.png");
      mkdirSync(dirname(legacy), { recursive: true });
      writeFileSync(legacy, png);
      keep.push({ path: legacy, name: "legacy.png", size: png.length });
    }
    const unchanged = [{ ...other, inlinePreview: "keep" }, ...keep.slice(1), { path: [from], name: "malformed.png", size: 1 }];
    const owned = { ...photo, note: { caption: "keep this metadata" } };
    const original = [{ ...owned, inlinePreview: "drop" }, ...unchanged];
    const attachmentJson = JSON.stringify(original);
    const letterTs = "1700000000.000300";
    store.db.prepare("UPDATE entries SET attachments=? WHERE thread=? AND n=?").run(attachmentJson, thread, Number(posted.n));
    store.insertLetter({ thread, ts: letterTs, author: a, authorKind: "agent", text: "keep this letter",
      attachments: [photo, ...keep], letter: { way: "out", title: "Photo", link: null } });
    assert.equal(store.db.prepare("UPDATE letters SET attachments=? WHERE thread=? AND ts=?")
      .run(attachmentJson, thread, letterTs).changes, 1);
    const keptRows = () => (["entries", "letters"] as const).map((table, i) => {
      const found = store.db.prepare(`SELECT text,author,attachments FROM ${table} WHERE thread=? AND ${i === 0 ? "n" : "ts"}=?`)
        .get(thread, i === 0 ? Number(posted.n) : letterTs)!;
      return { text: found.text, author: found.author, attachments: JSON.parse(String(found.attachments)) };
    });
    const before = keptRows();
    const after = before.map(row => ({ ...row, attachments: [{ ...owned, path: "" }, ...unchanged] }));
    const thumbs = join(r.dir, "thumbs"), served = join(r.dir, "remote", "served");
    mkdirSync(thumbs, { recursive: true });
    mkdirSync(served, { recursive: true });
    const derivatives = [join(thumbs, thumbIdOf(from) + ".png"), join(served, remoteHash([from]))];
    for (const path of derivatives) writeFileSync(path, "cache");

    const remove = store.deleteSession.bind(store);
    const failed = t.mock.method(store, "deleteSession", (...args: Parameters<typeof remove>) => {
      const apply = args[5]!;
      assert.deepEqual(args[4], []);
      args[5] = () => {
        apply();
        assert.deepEqual(keptRows(), after);
        throw new Error("reject the deletion transaction");
      };
      return remove(...args);
    });
    await assert.rejects(deleteSession(hub, a), /reject the deletion transaction/);
    failed.mock.restore();
    assert.deepEqual(keptRows(), before);
    assert.ok(store.getSession(a) && existsSync(from) && derivatives.every(existsSync));
    assert.deepEqual(store.cloudDeleteQueueList(), []);

    await deleteSession(hub, a);
    assert.equal(store.getSession(a), null);
    assert.ok(store.getSession(b));
    assert.deepEqual(keptRows(), after);
    assert.equal(existsSync(from), false);
    assert.ok(derivatives.every(path => !existsSync(path)));
    assert.deepEqual(readdirSync(survivorDir), ["other.png"]);
    assert.deepEqual(readFileSync(other.path), png);
    if (repo !== null) assert.ok(existsSync(keep[2]!.path));
    const queue = store.cloudDeleteQueueList();
    assert.ok(queue.some(item => item.sessionKey === a));
    assert.ok(queue.every(item => item.transfers.length === 0));
  });
}

test("a same-workspace survivor takes precedence in a mixed-workspace thread", async t => {
  const r = new Rig({ workspaces: ["home", "other"] });
  t.after(() => r.close());
  const { a, path, roomB } = pairedRooms(r, null, "home");
  const workspace = join(r.dir, "sessions", "chat", "other", "workspace");
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  r.store.insertSession({ key: "chat:other", connect: "chat", workspace, ws: "other", runtime: "claude",
    profile: "cc", token: "other", createdAt: 0, lastActiveAt: 1 });
  r.store.joinThread(r.store.sessionThreads(a)[0]!.thread.id, "chat:other", "chat");
  await deleteSession(r.hub, a);
  assert.equal(dirname(path()), join(roomB, "workspace", "uploads"));
  assert.deepEqual(readFileSync(path()), png);
  assert.deepEqual(readdirSync(join(workspace, "uploads")), []);
});

test("an empty workspace string does not take a home workspace attachment", async t => {
  const r = new Rig({ workspaces: ["home"] });
  t.after(() => r.close());
  const { a, b, path, roomB } = pairedRooms(r, null, "");
  assert.equal(r.store.getSession(b)?.ws, "");
  await deleteSession(r.hub, a);
  assert.equal(path(), "");
  assert.deepEqual(readdirSync(join(roomB, "workspace", "uploads")), []);
});

test("a left cross-workspace survivor keeps its thread when the station has no home", async t => {
  const r = new Rig();
  t.after(() => r.close());
  const { store, hub } = r;
  const { a, b, from, path, roomB, thread } = pairedRooms(r, null, "other");
  store.db.prepare("UPDATE thread_sessions SET left_at=2 WHERE thread=? AND session=?").run(thread, b);
  const setSessionCold = store.db.prepare("UPDATE sessions SET cloud_evicted_at=? WHERE key=?");
  const setThreadCold = store.db.prepare("UPDATE threads SET cloud_evicted_at=? WHERE id=?");
  store.db.prepare("UPDATE sessions SET archived_at=2 WHERE key=?").run(b);
  setSessionCold.run(2, b);
  const needsRestore = () => needsSharedRestore(store, r.dir, a, hub.homeWorkspace());
  assert.equal(hub.homeWorkspace(), null);
  assert.equal(needsRestore(), false);
  setThreadCold.run(2, thread);
  assert.equal(needsRestore(), true);
  setThreadCold.run(null, thread);
  setSessionCold.run(2, a);
  assert.equal(needsRestore(), true);
  setSessionCold.run(null, a);
  assert.equal(needsRestore(), false);

  store.insertMessage({ thread, ts: "2", author: a, authorKind: "agent", text: "entry" });
  store.insertLetter({ thread, ts: "3", author: a, authorKind: "agent", text: "letter",
    letter: { way: "out", title: "Letter", link: null } });
  const malformed = [["entries", "2", "{"], ["letters", "3", "{}"]] as const;
  for (const [table, ts, raw] of malformed) {
    assert.equal(store.db.prepare(`UPDATE ${table} SET attachments=? WHERE thread=? AND ts=?`).run(raw, thread, ts).changes, 1);
  }
  await deleteSession(hub, a);
  assert.equal(store.getSession(a), null);
  assert.ok(store.getSession(b));
  assert.equal(path(), "");
  for (const [table, ts, raw] of malformed) {
    assert.equal(store.db.prepare(`SELECT attachments FROM ${table} WHERE thread=? AND ts=?`).get(thread, ts)?.attachments, raw);
  }
  assert.equal(existsSync(from), false);
  assert.deepEqual(readdirSync(join(roomB, "workspace", "uploads")), []);
});

for (const ws of ["handed:other", "coming:other", "retired:other", "other"]) {
  const reason = ws === "other" ? "handed_over" : ws;
  test(`a cross-workspace session marked ${reason} does not cause attachment path cleanup`, async t => {
    const r = new Rig({ workspaces: ["home", "other"] });
    t.after(() => r.close());
    const { a, b, from, path } = pairedRooms(r, "home", ws);
    if (ws === "other") {
      r.store.db.prepare("INSERT INTO handed_over (session, station, ws, at) VALUES (?, ?, ?, ?)").run(b, "elsewhere", ws, 2);
    }
    await deleteSession(r.hub, a);
    assert.equal(r.store.getSession(a), null);
    assert.equal(path(), from);
  });
}
