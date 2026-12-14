// How much of the Kiro CLI's package its own installer has downloaded (src/updates/kiro-download.ts): the directory it
// makes for it (one not there before), the file in it its manifest names and the size it gives, looked at as the
// updates' clock says.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { kiroPlaces, kiroStagingNow, watchKiroDownload } from "../src/updates/kiro-download.ts";

/// What the watcher tells (its next look set, a size said) wakes a wait: `f` looked at again only then.
function waits() {
  let wake = () => {};
  return {
    told: () => wake(),
    until: async (f: () => boolean) => {
      while (!f()) await new Promise<void>((r) => (wake = r));
    },
  };
}

/// A directory of its own for a test, removed after it.
function place(t: { after: (f: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "stillfail-kiro-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function manifestServer(t: { after: (f: () => void) => void }): Promise<string> {
  const server: Server = createServer((req, res) => {
    if (req.url !== "/manifest.json") return void res.writeHead(404).end();
    const packages = [
      { download: "3.10.2/kirocli-x86_64-linux.zip", size: 1000 },
      { download: "3.10.2/kirocli-x86_64-linux-musl.zip", size: 2000 },
    ];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "3.10.2", packages }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/manifest.json`;
}

test("where the installer makes its download directory", () => {
  assert.deepEqual(kiroPlaces({ TMPDIR: "/t", HOME: "/h" }), ["/t"]);
  assert.deepEqual(kiroPlaces({ HOME: "/h" }), ["/tmp", "/h"]);
  assert.deepEqual(kiroPlaces({}), ["/tmp"]);
});

test("how much of the package is in is said as its file grows in the installer's new directory, until it is whole", { timeout: 10_000 }, async (t) => {
  const manifest = await manifestServer(t);
  const home = place(t);
  // One a run before left: not this one's.
  const old = join(home, "kiro-cli-install-old");
  mkdirSync(old);
  writeFileSync(join(old, "kirocli-x86_64-linux.zip"), Buffer.alloc(900));
  const before = await kiroStagingNow([home]);
  assert.deepEqual([...before], [old]);

  const said: [string, number, number][] = [];
  let due: (() => void) | null = null;
  const w = waits();
  const stop = watchKiroDownload({
    manifest,
    places: [home],
    before,
    after: (ms, f) => {
      assert.equal(ms, 500);
      due = f;
      w.told();
      return () => (due = null);
    },
    said: (version, got, total) => (said.push([version, got, total]), w.told()),
  });
  t.after(stop);
  // Nothing of this run's yet.
  await w.until(() => due !== null);
  assert.deepEqual(said, []);

  // (in the home directory, the installer's name for it starts with a dot)
  const dir = join(home, ".kiro-cli-install-AbC123");
  mkdirSync(dir);
  writeFileSync(join(dir, "kirocli-x86_64-linux-musl.zip"), Buffer.alloc(500));
  let look = due!;
  due = null;
  look();
  await w.until(() => said.length === 1);
  assert.deepEqual(said[0], ["3.10.2", 500, 2000]);

  writeFileSync(join(dir, "kirocli-x86_64-linux-musl.zip"), Buffer.alloc(2000));
  await w.until(() => due !== null);
  look = due!;
  due = null;
  look();
  await w.until(() => said.length === 2);
  assert.deepEqual(said[1], ["3.10.2", 2000, 2000]);
  // Whole: looked at no more.
  assert.equal(due, null);
});

test("stopped, it looks no more", { timeout: 10_000 }, async (t) => {
  const manifest = await manifestServer(t);
  const home = place(t);
  let due: (() => void) | null = null;
  const w = waits();
  const stop = watchKiroDownload({
    manifest,
    places: [home],
    before: new Set(),
    after: (_ms, f) => {
      due = f;
      w.told();
      return () => (due = null);
    },
    said: () => assert.fail("nothing to say"),
  });
  await w.until(() => due !== null);
  stop();
  assert.equal(due, null);
});
