// Run with node test/browser/opfs-recovery.mjs. Set CHROMIUM_PATH to use a local Chromium executable.
// Interrupt the web host's SQLite on its OPFS pool (opfs-sahpool) at a chosen write, in a profile kept on disk (where
// flushes are real) and in an incognito context: a worker stopped mid-commit in TRUNCATE, mid-commit in WAL and
// mid-checkpoint in WAL. A new worker must find every committed row, none of the cut transaction, and an intact file;
// a WAL file a build of TRUNCATE alone opens (an older release) must read the same and go back to TRUNCATE.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { WASM_PRAGMAS } from "../../web/src/core/wasm-sql.ts";

async function worker() {
  const { default: init } = await import("/index.mjs");
  const sqlite = await init();
  const { scenario, phase, pragmas } = JSON.parse(self.name);
  const readPragmas = scenario === "downgrade" ? pragmas.truncate : pragmas[scenario === "truncate" ? "truncate" : "wal"];
  // The next worker can take this lock only after the writer has stopped.
  await navigator.locks.request("recovery", async () => {
    const pool = await sqlite.installOpfsSAHPoolVfs({ directory: "/recovery-" + scenario });
    const proto = FileSystemSyncAccessHandle.prototype;
    const read = proto.read, write = proto.write;
    // A pool file's name, as the pool keeps it in the handle's first bytes.
    const names = new WeakMap();
    const nameOf = (sah) => {
      if (!names.has(sah)) {
        const head = new Uint8Array(512);
        read.call(sah, head, { at: 0 });
        names.set(sah, new TextDecoder().decode(head.subarray(0, Math.max(0, head.indexOf(0)))));
      }
      return names.get(sah);
    };
    // Only the new first page claims more pages than the file holds. Check again after the writer stops.
    function hotJournal() {
      const bytes = pool.exportFile("/test.db");
      const header = new DataView(bytes.buffer);
      const pageSize = header.getUint16(16);
      if (header.getUint32(28) * pageSize <= bytes.length) return;
      const journal = pool.exportFile("/test.db-journal");
      if (journal.length <= 512 || new DataView(journal.buffer).getBigUint64(0) !== 0xd9d505f920a163d7n) {
        throw new Error("expected a hot rollback journal");
      }
      return pageSize;
    }
    // The log's frames (a 24-byte head and a page each) past its 32-byte header, whole or begun (none: no log).
    function frames() {
      if (!pool.getFileNames().includes("/test.db-wal")) return 0;
      const log = pool.exportFile("/test.db-wal");
      return log.length < 32 ? 0 : Math.ceil((log.length - 32) / (24 + new DataView(log.buffer).getUint32(8)));
    }
    if (phase === "read") {
      const left = { frames: frames(), files: pool.getFileNames().sort() };
      if (scenario === "truncate" && !hotJournal()) throw new Error("expected a partial commit before recovery");
      if (scenario !== "truncate" && !(left.frames >= 3)) throw new Error("expected committed frames in the log: " + JSON.stringify(left));
      const db = new pool.OpfsSAHPoolDb("/test.db");
      db.exec(readPragmas);
      const rows = db.selectValues("SELECT value FROM keep ORDER BY rowid");
      const tables = db.selectValues("SELECT name FROM sqlite_schema WHERE type='table'");
      const integrity = db.selectValues("PRAGMA integrity_check");
      const journal = db.selectValue("PRAGMA journal_mode");
      db.close();
      self.postMessage({ rows, tables, integrity, journal, frames: left.frames, after: pool.getFileNames().sort() });
      return;
    }

    const db = new pool.OpfsSAHPoolDb("/test.db");
    db.exec(scenario === "truncate" ? pragmas.truncate : pragmas.wal);
    db.exec("BEGIN IMMEDIATE; CREATE TABLE keep(value); INSERT INTO keep VALUES ('committed'); COMMIT");
    if (scenario !== "truncate") {
      for (const value of ["second", "third"]) db.exec(`INSERT INTO keep VALUES ('${value}')`);
      if (db.selectValue("PRAGMA journal_mode") !== "wal" || frames() < 3) throw new Error("expected the commits in the log");
    }
    const stop = new Int32Array(new SharedArrayBuffer(4));
    // Hold SQLite inside the chosen write until the page terminates this worker.
    const cut = (message) => {
      self.postMessage(message);
      Atomics.wait(stop, 0, 0, 15000);
      throw new Error("writer was not terminated");
    };
    if (scenario === "downgrade") cut({ frames: frames() });
    let seen = 0;
    const before = frames();
    proto.write = function (data, options) {
      const written = write.call(this, data, options);
      const name = nameOf(this);
      if (scenario === "truncate") {
        const pageSize = hotJournal();
        if (pageSize) cut({ written, pageSize });
      } else if (scenario === "wal-commit" && name === "/test.db-wal" && ++seen === 3) {
        // (the cut transaction's frames are on their way, its last, which marks the commit, not yet)
        cut({ written, before, frames: frames() });
      } else if (scenario === "wal-checkpoint" && name === "/test.db" && ++seen === 1) {
        // (the first page a checkpoint copies back into the database, the log still whole)
        cut({ written, frames: frames() });
      }
      return written;
    };
    if (scenario === "wal-checkpoint") db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    else db.exec("BEGIN IMMEDIATE; UPDATE keep SET value='dirty'; CREATE TABLE incoming(data); INSERT INTO incoming VALUES (zeroblob(32768)); COMMIT");
    throw new Error("the write to cut never came");
  });
}

function run(name) {
  return new Promise((resolve, reject) => {
    const w = new Worker("/worker.mjs", { type: "module", name });
    const timer = setTimeout(() => finish(new Error("worker timed out")), 10000);
    function finish(error, result) {
      clearTimeout(timer);
      w.terminate();
      if (error) reject(error);
      else resolve(result);
    }
    w.onmessage = ({ data }) => finish(data.error && new Error(data.error), data);
    w.onerror = (event) => finish(new Error(event.message));
  });
}

const wasm = import.meta.resolve("@sqlite.org/sqlite-wasm/sqlite3.wasm");
const files = new Map([
  ["/", ["text/html", "<!doctype html>"]],
  ["/worker.mjs", ["text/javascript", `(${worker})().catch(e => postMessage({ error: String(e) }))`]],
  ["/index.mjs", ["text/javascript", readFileSync(new URL("index.mjs", wasm))]],
  ["/sqlite3.wasm", ["application/wasm", readFileSync(new URL(wasm))]],
]);
const server = createServer((req, res) => {
  const file = files.get(req.url);
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, {
    "Content-Type": file[0],
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  }).end(file[1]);
});
const profile = mkdtempSync(join(tmpdir(), "opfs-recovery-"));
const persistent = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROMIUM_PATH });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  for (const context of [persistent, await browser.newContext()]) {
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const ask = (scenario, phase) => page.evaluate(run, JSON.stringify({ scenario, phase, pragmas: WASM_PRAGMAS }));

    const cut = await ask("truncate", "write");
    assert.ok(cut.pageSize > 0);
    assert.equal(cut.written, cut.pageSize);
    const rolled = await ask("truncate", "read");
    assert.deepEqual([rolled.rows, rolled.tables, rolled.integrity, rolled.journal], [["committed"], ["keep"], ["ok"], "truncate"]);

    // A commit cut short in the log: its frames are there, the one marking it committed is not.
    const appended = await ask("wal-commit", "write");
    assert.ok(appended.before >= 3 && appended.frames > appended.before, JSON.stringify(appended));
    const replayed = await ask("wal-commit", "read");
    assert.deepEqual(replayed.rows, ["committed", "second", "third"]);
    assert.deepEqual(replayed.tables, ["keep"]);
    assert.deepEqual(replayed.integrity, ["ok"]);
    assert.equal(replayed.journal, "wal");
    assert.equal(replayed.frames, appended.frames);
    // (closed: checkpointed and the log deleted, its slot back in the pool)
    assert.deepEqual(replayed.after, ["/test.db"]);

    // A checkpoint cut after its first page went back into the database: the log is still whole and replayed.
    const copied = await ask("wal-checkpoint", "write");
    assert.ok(copied.frames >= 3, JSON.stringify(copied));
    const checkpointed = await ask("wal-checkpoint", "read");
    assert.deepEqual(checkpointed.rows, ["committed", "second", "third"]);
    assert.deepEqual(checkpointed.integrity, ["ok"]);
    assert.equal(checkpointed.frames, copied.frames);
    assert.deepEqual(checkpointed.after, ["/test.db"]);

    // A worker stopped with commits in the log, opened by a build that knows TRUNCATE alone.
    const left = await ask("downgrade", "write");
    assert.ok(left.frames >= 3, JSON.stringify(left));
    const downgraded = await ask("downgrade", "read");
    assert.deepEqual(downgraded.rows, ["committed", "second", "third"]);
    assert.deepEqual(downgraded.integrity, ["ok"]);
    assert.equal(downgraded.journal, "truncate");
    assert.ok(!downgraded.after.includes("/test.db-wal"), JSON.stringify(downgraded));
  }
} finally {
  await persistent.close();
  await browser.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log("opfs-recovery: TRUNCATE, WAL commit, WAL checkpoint and downgrade recovered (persistent and incognito)");
