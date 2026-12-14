import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { type FSWatcher, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Request } from "../src/api/request.ts";
import { routes } from "../src/api/routes/drive.ts";
import { Drive } from "../src/drive/drive.ts";
import { FolderWatches } from "../src/drive/watch.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { testClock } from "./hub-fakes.ts";

test("a watch without SSE checks the folder first and never opens a watcher", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "watch-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const drive = new Drive({ config: () => ({ drive: { roots: [root] } }), protect: () => [] });
  const table = routes({ drive, config: new ConfigFile(join(root, "config.json")) });
  const follow = t.mock.method(FolderWatches.prototype, "follow", () => null);
  const watch = table.find((x) => x.pattern.test("/drive/watch"))!;
  const request: Request = {
    method: "GET", path: "/drive/watch", query: [["root", root], ["path", ""], ["id", "legacy"]], headers: {}, body: Buffer.alloc(0),
    viewer: { sub: "u", email: "viewer@example.com", name: "Viewer", role: "viewer", workspace: "w", device: "d" }, lang: "en",
  };
  const legacy = await watch.handle(request, []);
  assert.equal(legacy.status, 400);
  assert.equal(JSON.parse((legacy.body as Buffer).toString()).code, "invalid_request");
  const unpinned = await watch.handle({ ...request, query: [["root", tmpdir()]] }, []);
  assert.equal(unpinned.status, 404);
  assert.equal(JSON.parse((unpinned.body as Buffer).toString()).code, "not_a_root");
  assert.equal(follow.mock.callCount(), 0);
  const unavailable = await watch.handle({ ...request, headers: { accept: "text/event-stream" } }, []);
  assert.equal(unavailable.status, 503);
  assert.equal(follow.mock.callCount(), 1);
});

test("256 active followers keep their slots until disconnected, then another can follow", () => {
  let opened = 0, closed = 0;
  const watches = new FolderWatches(undefined, () => {
    const watcher = new EventEmitter() as FSWatcher;
    opened++;
    watcher.close = () => void closed++;
    return watcher;
  });
  try {
    const follow = () => watches.follow("/folder", () => assert.fail("unexpected change"));
    const stops = Array.from({ length: 256 }, follow);
    assert.ok(stops.every((stop) => stop !== null));
    assert.equal(follow(), null);
    assert.equal(opened, 256);
    assert.equal(closed, 0);
    stops[0]!();
    stops[0]!();
    assert.equal(closed, 1);
    assert.ok(follow());
    assert.equal(opened, 257);
  } finally { watches.close(); }
  assert.equal(closed, 257);
});

test("a followed folder tells each burst of changes once, and once more when it goes, until it is let go", async () => {
  const time = testClock();
  const watcher = new EventEmitter() as FSWatcher;
  let closed = 0;
  watcher.close = () => void closed++;
  const watches = new FolderWatches(time.clock, () => watcher);
  try {
    let told = 0;
    const stop = watches.follow("/folder", () => void told++)!;
    assert.notEqual(stop, null);
    for (const n of [1, 2]) {
      watcher.emit("change", "rename", "a");
      watcher.emit("change", "change", "a");
      await time.begun(n);
      await time.adjust(249);
      assert.equal(told, n - 1);
      await time.adjust(1);
      assert.equal(told, n, "a burst is one change");
    }
    await time.adjust(60_000);
    assert.equal(told, 2);
    watcher.emit("change", "rename", "a");
    await time.begun(3);
    watcher.emit("error", new Error("gone"));
    assert.equal(told, 3, "gone is told immediately");
    watcher.emit("error", new Error("late"));
    stop();
    stop();
    watcher.emit("change", "rename", "b");
    await time.adjust(250);
    assert.equal(told, 3);
    assert.equal(closed, 1);
  } finally { watches.close(); }
});
