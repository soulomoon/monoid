// The real filesystem can deliver notifications late, so this belongs with the other external-timing tests.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FolderWatches } from "../src/drive/watch.ts";

test("one real folder watch reports successive changes", { timeout: 25_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "drive-watch-"));
  const files = new Set<string>();
  const watches = new FolderWatches(undefined, (path) => watch(path, (_, name) => {
    if (name) files.add(name);
  }));
  try {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let started = false;
    const stop = watches.follow(dir, () => {
      if (!started && files.size) {
        started = true;
        first.resolve();
      } else if (files.has("second")) second.resolve();
      files.clear();
    });
    assert.ok(stop);
    // FSEvents may miss a write during startup (side run 41635377489). Keep the original
    // bounded series of writes on macOS only, until the first notification.
    if (process.platform === "darwin") {
      for (let i = 0; !started && i < 40; i++) {
        writeFileSync(join(dir, `new-file-${i}`), "content");
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } else writeFileSync(join(dir, "first"), "one");
    await first.promise;
    // Late FSEvents from the startup writes cannot satisfy the second notification.
    writeFileSync(join(dir, "second"), "two");
    await second.promise;
    stop();
  } finally {
    watches.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
