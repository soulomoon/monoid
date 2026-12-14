// Run with node test/browser/opfs-journal.mjs. Set CHROMIUM_PATH to use a local Chromium executable and
// ESBUILD_BINARY_PATH to esbuild's own binary (not node_modules/.bin/esbuild, a script that runs whatever it names).
// The web host's own loadSqlite and openWasmDb (web/src/core/sqlite.ts, wasm-sql.ts) in Chromium: a profile kept on disk
// opens its databases in WAL, an incognito context (OPFS in memory) in TRUNCATE, either as asked when asked, and the
// choice is measured once an origin. Each mode's database takes the pool slots it needs and leaves no log once closed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const root = join(import.meta.dirname, "../..");
const sqliteJs = execFileSync(process.env.ESBUILD_BINARY_PATH ?? "esbuild", [
  "--bundle", "--format=esm", "--sourcefile=entry.ts",
  "--alias:@sqlite.org/sqlite-wasm=/index.mjs", "--external:/index.mjs",
], { cwd: root, input: 'export * from "./web/src/core/sqlite.ts"; export * from "./web/src/core/wasm-sql.ts";', maxBuffer: 16 * 1024 * 1024 });

async function worker() {
  const { loadSqlite, setSqliteJournal, openWasmDb, openWasmDbSync } = await import("/sqlite.js");
  const [asked, keep] = JSON.parse(self.name);
  if (asked !== "auto") setSqliteJournal(asked);
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("stillfail-core", { create: true });
  if (keep) {
    // (what an earlier start measured, kept: 1 WAL, 2 TRUNCATE)
    const sah = await (await dir.getFileHandle("journal", { create: true })).createSyncAccessHandle();
    sah.truncate(0);
    sah.write(new Uint8Array([keep]), { at: 0 });
    sah.close();
  }
  return navigator.locks.request("stillfail-core", async () => {
    const sqlite = await loadSqlite(true);
    const kept = await dir.getFileHandle("journal").then(async h => [...new Uint8Array(await (await h.getFile()).arrayBuffer())], () => null);
    const free = sqlite.freeCapacity();
    const db = free >= sqlite.slots ? openWasmDbSync(sqlite, "account-probe") : await openWasmDb(sqlite, "account-probe");
    const pragma = (k) => db.all("PRAGMA " + k)[0][0];
    const settings = ["locking_mode", "journal_mode", "synchronous", "cache_size", "journal_size_limit", "wal_autocheckpoint"].map(pragma);
    db.exec("CREATE TABLE IF NOT EXISTS t(n); INSERT INTO t VALUES (1)");
    const rows = db.all("SELECT count(*) FROM t")[0][0];
    db.close();
    const left = [];
    for (const suffix of ["", "-journal", "-wal"]) if (sqlite.unlink("/account-probe.sqlite3" + suffix)) left.push(suffix);
    sqlite.pause();
    return { journal: sqlite.journal, slots: sqlite.slots, free, kept, settings, rows, left };
  });
}

function run(name) {
  return new Promise((resolve, reject) => {
    const w = new Worker("/worker.mjs", { type: "module", name });
    w.onmessage = ({ data }) => { w.terminate(); data.error ? reject(new Error(data.error)) : resolve(data) };
    w.onerror = (event) => { w.terminate(); reject(new Error(event.message)) };
  });
}

const wasm = import.meta.resolve("@sqlite.org/sqlite-wasm/sqlite3.wasm");
const files = new Map([
  ["/", ["text/html", "<!doctype html>"]],
  ["/worker.mjs", ["text/javascript", `(${worker})().then(postMessage, e => postMessage({ error: String(e && e.stack || e) }))`]],
  ["/sqlite.js", ["text/javascript", sqliteJs]],
  ["/index.mjs", ["text/javascript", readFileSync(new URL("index.mjs", wasm))]],
  ["/sqlite3.wasm", ["application/wasm", readFileSync(new URL(wasm))]],
]);
const server = createServer((req, res) => {
  const file = files.get(req.url);
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": file[0], "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }).end(file[1]);
});
const WAL = ["exclusive", "wal", 1, -16384, 4194304, 1000];
const TRUNCATE = ["exclusive", "truncate", 1, -16384, 4194304, 1000];
const profile = mkdtempSync(join(tmpdir(), "opfs-journal-"));
const persistent = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROMIUM_PATH });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/`;
  const open = async (context) => { const page = await context.newPage(); await page.goto(url); return (asked, keep = 0) => page.evaluate(run, JSON.stringify([asked, keep])) };

  const disk = await open(persistent);
  const first = await disk("auto");
  assert.equal(first.journal, "wal", JSON.stringify(first));
  assert.deepEqual(first.settings, WAL);
  assert.deepEqual(first.kept, [1]);
  assert.equal(first.slots, 3);
  assert.ok(first.free >= 9, JSON.stringify(first));
  // Closed, a database in WAL leaves no log: the pool held only its file and its (empty) journal slot was never made.
  assert.deepEqual(first.left, [""]);
  // What was measured is kept and read, never measured again (a start kept to say TRUNCATE stays in it).
  const again = await disk("auto", 2);
  assert.deepEqual([again.journal, again.kept], ["truncate", [2]], JSON.stringify(again));
  const back = await disk("auto", 1);
  assert.deepEqual([back.journal, back.settings], ["wal", WAL]);
  const held = await disk("truncate");
  assert.deepEqual([held.journal, held.slots, held.settings, held.kept], ["truncate", 2, TRUNCATE, [1]]);
  assert.deepEqual(held.left, ["", "-journal"]);

  const memory = await open(await browser.newContext());
  const incognito = await memory("auto");
  assert.deepEqual([incognito.journal, incognito.slots, incognito.settings, incognito.kept], ["truncate", 2, TRUNCATE, [2]], JSON.stringify(incognito));
  const forced = await memory("wal");
  assert.deepEqual([forced.journal, forced.settings, forced.left], ["wal", WAL, [""]]);
} finally {
  await persistent.close();
  await browser.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log("opfs-journal: WAL on a profile on disk, TRUNCATE incognito, each as asked");
