// The store's log (the WAL) written into the database by a reader, not by the main connection (store.ts, read/pool.ts
// `checkpointSoon`, read/worker.ts `checkpoint`).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import type { Ask, ReaderLike } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { Store } from "../src/store/store.ts";

class FakeReader extends EventEmitter implements ReaderLike {
  readonly onAsk: (reader: FakeReader, ask: Ask) => void;
  constructor(onAsk: (reader: FakeReader, ask: Ask) => void) {
    super();
    this.onAsk = onAsk;
  }
  postMessage(ask: Ask): void {
    this.onAsk(this, ask);
  }
  async terminate(): Promise<number> {
    return 0;
  }
  async getHeapStatistics(): Promise<{ used_heap_size: number }> {
    return { used_heap_size: 0 };
  }
}

test("checkpointSoon throttles passive checkpoints to at most once per 30 s and clears inFlightOpenJobs while armed or running", async () => {
  const [origNow, origAfter] = [wall.now, wall.after];
  let now = 0;
  type Timer = { at: number; f: () => void; cancelled: boolean };
  const timers: Timer[] = [];
  wall.now = () => now;
  wall.after = (ms, f) => {
    const t: Timer = { at: now + ms, f, cancelled: false };
    timers.push(t);
    return () => { t.cancelled = true; };
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const advance = async (ms: number) => {
    const target = now + ms;
    while (true) {
      let nextIdx = -1;
      for (let i = 0; i < timers.length; i++) {
        const t = timers[i]!;
        if (!t.cancelled && t.at <= target && (nextIdx === -1 || t.at < timers[nextIdx]!.at)) nextIdx = i;
      }
      if (nextIdx === -1) break;
      const [due] = timers.splice(nextIdx, 1);
      now = due!.at;
      due!.f();
      await flushMicrotasks();
    }
    now = target;
  };

  const pendingOpenJobs: { reader: FakeReader; id: number }[] = [];
  const checkpoints: { at: number; resolve: () => void }[] = [];
  let openJobsStarts = 0;
  const data = mkdtempSync(join(tmpdir(), "checkpoint-cadence-"));
  const readers = new Readers(data, 4, () => new FakeReader((reader, ask) => {
    if (ask.op === "checkpoint") {
      checkpoints.push({
        at: now,
        resolve: () => reader.emit("message", { id: ask.id, text: "{\"busy\":0,\"log\":1,\"checkpointed\":1}" }),
      });
      return;
    }
    if (ask.op === "openJobs") {
      openJobsStarts++;
      pendingOpenJobs.push({ reader, id: ask.id });
      return;
    }
    reader.emit("message", { id: ask.id, text: "{}" });
  }));
  const viewer = { workspace: "ws-a", home: true };
  const openJobsReads: Promise<string>[] = [];
  try {
    readers.checkpointSoon();
    openJobsReads.push(readers.read("openJobs", { viewer, chats: false }, "en"));
    assert.equal(openJobsStarts, 1);

    // While armed: another change clears inFlightOpenJobs synchronously without firing early.
    await advance(10_000);
    readers.checkpointSoon();
    openJobsReads.push(readers.read("openJobs", { viewer, chats: false }, "en"));
    assert.equal(openJobsStarts, 2, "armed checkpointSoon still clears inFlightOpenJobs synchronously");
    await advance(19_999);
    assert.equal(checkpoints.length, 0, "no checkpoint before 30 s");

    // At 30 s the first passive checkpoint starts.
    await advance(1);
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0]!.at, 30_000);

    // While running: another change still clears inFlightOpenJobs synchronously and queues one follow-up.
    await advance(5);
    readers.checkpointSoon();
    openJobsReads.push(readers.read("openJobs", { viewer, chats: false }, "en"));
    assert.equal(openJobsStarts, 3, "running checkpoint still lets checkpointSoon clear inFlightOpenJobs synchronously");

    // Follow-up waits a full 30 s after completion (30_010 -> 60_010), then stops when idle.
    await advance(5);
    checkpoints[0]!.resolve();
    await flushMicrotasks();
    await advance(29_999);
    assert.equal(checkpoints.length, 1);
    await advance(1);
    assert.equal(checkpoints.length, 2);
    assert.equal(checkpoints[1]!.at, 60_010);

    checkpoints[1]!.resolve();
    await flushMicrotasks();
    await advance(60_000);
    assert.equal(checkpoints.length, 2);

    for (const p of pendingOpenJobs.splice(0)) p.reader.emit("message", { id: p.id, text: "[]" });
    assert.deepEqual(await Promise.all(openJobsReads), ["[]", "[]", "[]"]);
  } finally {
    readers.close();
    [wall.now, wall.after] = [origNow, origAfter];
    rmSync(data, { recursive: true, force: true });
  }
});

test("the main connection leaves the log to the readers, and a reader writes it into the database", async () => {
  const data = mkdtempSync(join(tmpdir(), "checkpoint-"));
  const path = join(data, "stillfail.db");
  const store = Store.open(path, join(data, "archive"));
  const readers = new Readers(data, 1);
  try {
    const before = statSync(path).size;
    // Some 1,500 pages written, past the thousand at which SQLite writes the log into the database itself.
    store.db.exec("CREATE TABLE filler (a TEXT)");
    const insert = store.db.prepare("INSERT INTO filler (a) VALUES (?)");
    for (let i = 0; i < 1500; i++) insert.run("x".repeat(4000));
    assert.ok(statSync(path).size - before < 1000 * 4096, "the main connection wrote none of it into the database");
    const done = JSON.parse(await readers.read("checkpoint", {}, "en"));
    assert.equal(done.busy, 0);
    assert.ok(done.log >= 1500, JSON.stringify(done));
    assert.equal(done.checkpointed, done.log, "all of it");
    assert.ok(statSync(path).size - before >= 1500 * 4096, "now in the database");
    // Read by the main connection as before.
    assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM filler").get() as { n: number }).n, 1500);
  } finally {
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
