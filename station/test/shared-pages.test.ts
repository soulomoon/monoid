import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { CloudArchive } from "../src/replica/cloud-archive.ts";
import { archiveCatalog, published } from "./cloud-archive-catalog.ts";
import { Catalog } from "../src/replica/catalog.ts";
import { sessionReplays } from "../src/replica/cloud-deletes.ts";
import { Store } from "../src/store/store.ts";
import { catalogAccess, deleteRoutes } from "../src/replica/catalog-access.ts";
import { chatPost } from "../src/sessions/conversations.ts";
import { deleteSession } from "../src/sessions/lifecycle.ts";
import { sessionUploadsDir } from "../src/sessions/uploads-dir.ts";
import { Bucket, ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig } from "./hub-fakes.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const sha = createHash("sha256").update(png).digest("hex");
for (const all of [false, true]) {
  test("old cold snapshot across separate ledger pages " + (all ? "all gone" : "C survives"), async (t) => {
    const r = new Rig();
    t.after(() => r.close());
    const a = "cl:C1:100.1", b = "gpt:C1:100.1";
    const wa = join(r.dir, "sessions", "cl", "a", "workspace");
    const wb = join(r.dir, "sessions", "gpt", "b", "workspace");
    const c = "z:C1:100.1";
    const wc = join(r.dir, "sessions", "z", "c", "workspace");
    const bucket = new Bucket();
    const origin = ORIGIN;
    const { store, hub } = r;
    store.cloudDeleteRoutes = () => deleteRoutes(readBackupConfig(targetConfig()), origin, [], "ws");
    const cloud = new CloudArchive({ store, config: () => r.config, backup: () => readBackupConfig(targetConfig()),
      home: () => "ws", origin: () => origin, now: () => 100, restoring: () => false, client: (target) => bucket.client(target) });
    // Publish each deletion separately so that it occupies its own ledger page.
    cloud.kick = () => {};
    hub.cloudArchive = cloud;
    const thread = store.openThread(hub.surface("cl"), "C1", "100.1", null, null).id;
    for (const [key, connect, workspace] of [[a, "cl", wa], [b, "gpt", wb], [c, "z", wc]] as const) {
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
    // The other bots join after the post so the test does not start their runtimes.
    store.joinThread(thread, b, "gpt");
    store.joinThread(thread, c, "z");
    for (const [key, connect, workspace] of [[a, "cl", wa], [b, "gpt", wb]] as const) {
      const id = store.openThread("ember", "CHAT", key, null, null).id;
      store.joinThread(id, key, connect);
      const path = join(workspace, "uploads", "private.png");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "secret");
      store.insertMessage({ thread: id, ts: "1", text: "private", authorKind: "agent", author: key,
        attachments: [{ path, name: "private.png", size: 6 }] });
    }
    const metadata = () => {
      const record = store.db.prepare("SELECT text, author, attachments FROM entries WHERE thread = ? AND text LIKE 'picture%'").get(thread)!;
      assert.equal(record.author, a);
      const [f] = JSON.parse(String(record.attachments));
      assert.equal(f.name, "image.png");
      assert.equal(f.size, png.length);
      return f.path as string;
    };
    const orig = metadata();
    assert.equal(dirname(orig), sessionUploadsDir(r.dir, a, wa));
    assert.deepEqual(readFileSync(orig), png);
    assert.equal(existsSync(join(wb, "uploads", basename(orig))), false);
    const attachments = [{ path: orig, name: "image.png", size: png.length }];
    store.insertMessage({ thread, ts: "200.2", text: "tail", authorKind: "agent", author: a, attachments });
    store.insertLetter({ thread, ts: "200.3", text: "letter", authorKind: "agent", author: a, attachments,
      letter: { way: "out", title: "Picture", link: null } });

    store.db.prepare("UPDATE sessions SET archived_at = 2").run();
    const original = await cloud.seal(a, "r2");
    const { manifest } = await published(bucket, original);
    assert.deepEqual(manifest.attachments.filter(f => f.sha256 === sha).map(f => f.session), [a]);
    assert.ok(await cloud.evictNow(a));
    const snapshot = join(r.dir, "before.db");
    store.db.prepare("VACUUM INTO ?").run(snapshot);
    let after = "";
    let firstFence: Buffer | undefined;
    for (const key of all ? [a, b, c] : [a, b]) {
      await deleteSession(hub, key);
      await cloud.drainDeleteQueue();
      await cloud.compact(100, true, "ws");
      const cat = await archiveCatalog(bucket, original);
      const raw = await cat.get(original.manifestKey);
      const manifest = raw && JSON.parse(raw);
      if (key === a) firstFence = bucket.objects.get(cat.fence.base + "/fence.enc");
      if (key === c) {
        assert.equal(raw, null);
        assert.ok([...bucket.objects.keys()].every(k => !k.includes("/objects/")));
      } else {
        assert.deepEqual(manifest.members, key === a ? [b, c] : [c]);
        after = metadata();
        if (key === b) {
          assert.equal(manifest.attachments.length, 1);
          assert.equal(manifest.attachments[0].session, c);
          assert.equal(manifest.attachments[0].name, basename(after));
          assert.equal(manifest.attachments[0].sha256, sha);
          assert.equal(dirname(after), sessionUploadsDir(r.dir, c, wc));
          assert.deepEqual(readFileSync(after), png);
        }
      }
    }
    if (!all) rmSync(after);
    assert.ok(!existsSync(orig) && !existsSync(after));

    const stale = Store.open(snapshot);
    const retained = (table: string, ts: string) => {
      const row = stale.db.prepare("SELECT author, attachments FROM " + table + " WHERE thread=? AND ts=?").get(thread, ts);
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
      const pages: string[][] = [];
      const cat = await archiveCatalog(bucket, original);
      const keys = [a, b, c];
      const final = await cat.fence.read(catalogAccess(stale, target, "ws", origin, origin, [], backup).pin, async events => {
        pages.push(keys.filter(k => events.some(e => e.sessionTag === cat.fence.sessionTag(k, 1))));
      });
      assert.deepEqual(pages, all ? [[c], [b], [a]] : [[b], [a]]);
      assert.ok(final && firstFence);
      const head = cat.fence.base + "/fence.enc";
      const lastFence = bucket.objects.get(head)!;
      const live = () => keys.filter(k => !!stale.getSession(k));
      const drain = async () => {
        await assert.rejects(reopen(), /pending/);
        assert.ok(jobs.length > 0, "the pending replay scheduled no work");
        while (jobs.length) await Promise.all(jobs.splice(0).map(run => run()));
      };
      const rejected = async (reason: string) => {
        await drain();
        assert.deepEqual(live(), keys, reason);
        assert.ok(restored.evicted(a));
        assert.equal(retained("entries", "200.2"), orig);
        assert.equal(retained("letters", "200.3"), orig);
        assert.ok(!existsSync(after) && !existsSync(orig));
      };
      const removeC = { sessionTag: cat.fence.sessionTag(c, 1), deletedAt: 102, archiveId: original.archiveId };
      if (all) {
        // Publish the same empty catalog with records for A and C only.
        bucket.objects.set(head, firstFence);
        const first = await cat.fence.read(null, async () => {});
        assert.ok(first);
        await cat.fence.commit(first, origin, final.root, [removeC]);
        await rejected("missing B event");
        bucket.objects.set(head, lastFence);

        const born = stale.db.prepare("UPDATE sessions SET created_at=? WHERE key=?");
        born.run(2, b);
        await rejected("a new B with the same key");
        born.run(1, b);
        const cancel = restored.cancelConversation.bind(restored);
        const changed = t.mock.method(restored, "cancelConversation", async (anchor: string) => {
          await cancel(anchor);
          born.run(2, b);
        });
        await rejected("B changed between proof and commit");
        assert.equal(stale.getSession(b)?.createdAt, 2);
        changed.mock.restore();
        born.run(1, b);
      } else {
        // A deletion for C can arrive before the archive has been rewritten.
        // The list of events alone must not waive transfers while C is still in the manifest.
        await cat.fence.commit(final, origin, final.root, [removeC]);
        const unavailable = t.mock.method(restored, "bringBack", async () => { throw new Error("offline"); });
        await rejected("the manifest still names C");
        assert.ok(unavailable.mock.callCount() > 0);
        unavailable.mock.restore();
        bucket.objects.set(head, lastFence);
      }
      // The writer can read several pages at once. Each batch must make progress
      // in this same database without removing a survivor.
      const survivors = all ? [] : [c];
      let remaining = live();
      while (remaining.length > survivors.length) {
        await drain();
        const next = live();
        assert.ok(next.length < remaining.length && next.every(k => remaining.includes(k)));
        assert.ok(survivors.every(k => next.includes(k)));
        remaining = next;
        assert.equal(existsSync(after), !all);
        assert.ok(!existsSync(wa) && !existsSync(wb));
      }
      await reopen();
      await reopen();
      assert.equal(jobs.length, 0);
      assert.deepEqual(live(), survivors);
      assert.equal(stale.db.prepare("SELECT 1 FROM entries WHERE text='private'").get(), undefined);
      if (all) {
        for (const table of ["entries", "letters", "threads", "thread_sessions", "evicted_attachments", "cloud_archives"]) {
          assert.equal(stale.db.prepare("SELECT 1 FROM " + table).get(), undefined, table);
        }
        assert.ok(!existsSync(wc) && !existsSync(after));
      } else {
        assert.equal(retained("entries", "200.2"), after);
        assert.equal(retained("letters", "200.3"), after);
        assert.deepEqual(stale.threadSessions(thread).map(s => s.session), [c]);
        const post = stale.db.prepare("SELECT author, attachments FROM entries WHERE thread=? AND text LIKE 'picture%'").get(thread);
        assert.equal(post?.author, a);
        assert.equal(JSON.parse(String(post?.attachments))[0].path, after);
        assert.deepEqual(readFileSync(after), png);
        assert.deepEqual(readdirSync(dirname(after)), [basename(after)]);
      }
    } finally { stale.close(); }
  });
}
