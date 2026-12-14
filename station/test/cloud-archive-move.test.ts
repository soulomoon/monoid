// A chat let go to its cloud archive (src/replica/cloud-archive.ts) handed over to another station
// (src/replica/handover.ts): brought back whole first, since the other station has neither the archive's receipts
// nor its key; where it cannot be brought back, the hand-over is refused and the chat stays here as it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { deleteRoutes } from "../src/replica/catalog-access.ts";
import { CloudArchive } from "../src/replica/cloud-archive.ts";
import { Bucket, targetConfig } from "./cloud-archive-fakes.ts";
import { WS, A, B, world, stillfailChat } from "./move-world.ts";

const evictedOf = (db: { prepare(sql: string): { get(...a: unknown[]): unknown } }, thread: number) =>
  (db.prepare("SELECT cloud_evicted_at AS at FROM threads WHERE id = ?").get(thread) as { at: number | null } | undefined)?.at ?? null;
const entriesOf = (db: { prepare(sql: string): { all(...a: unknown[]): unknown[] } }, thread: number) =>
  (db.prepare("SELECT n, text FROM entries WHERE thread = ? ORDER BY n").all(thread) as { n: number; text: string | null }[]);

for (const reachable of [true, false]) {
  test(reachable ? "a chat in its cloud archive handed over: brought back whole first, all of it there" : "a chat in a cloud archive not reached: the hand-over is refused, the chat stays here as it was", async () => {
    const w = world();
    const a = w.get(A);
    const b = w.get(B);
    const { key, thread } = await stillfailChat(a);
    const bucket = new Bucket();
    const backup = () => readBackupConfig(targetConfig());
    a.rig.store.cloudDeleteRoutes = () => deleteRoutes(backup(), A, [], WS);
    const cloud = new CloudArchive({
      store: a.rig.store, config: () => a.rig.config, backup, home: () => WS, origin: () => A,
      now: () => 1, client: (target) => bucket.client(target),
    });
    a.rig.hub.cloudArchive = cloud;
    a.rig.store.setArchived(key, true, "p@x");
    const before = entriesOf(a.rig.store.db, thread);
    assert.ok(before.length >= 1);
    const anchor = a.rig.store.conversationOf(key);
    await cloud.seal(anchor, "r2");
    assert.equal(await cloud.evictNow(anchor), true);
    assert.notEqual(evictedOf(a.rig.store.db, thread), null);
    bucket.failGets = !reachable;
    const out = await a.moves.scheduler.move(WS, B, { module: "chats", item: key });
    await w.quiet();
    if (reachable) {
      assert.equal(out.failed, null, JSON.stringify(out));
      const there = b.rig.store.sessionThreads(key)[0]!.thread.id;
      assert.deepEqual(entriesOf(b.rig.store.db, there), before, "every message there");
      assert.equal(evictedOf(b.rig.store.db, there), null, "none of it said to be in an archive it cannot read");
    } else {
      assert.notEqual(out.failed, null, "refused");
      assert.equal(b.rig.store.getSession(key), null, "nothing of it there");
      assert.notEqual(evictedOf(a.rig.store.db, thread), null, "here as it was, still in its archive");
      assert.equal(a.rig.store.cloudReceipts(anchor).length, 1);
    }
  });
}
