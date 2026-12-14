// Run with node test/browser/opfs-wal-bench.mjs. Set CHROMIUM_PATH to use a local Chromium executable.
// Commit cost on the web host's OPFS pool (opfs-sahpool) in TRUNCATE and EXCLUSIVE+WAL, in a persistent profile and in
// an incognito context, with SQLite's own handles timed (write, flush) so the flushes each mode pays are counted.
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const COMMITS = Number(process.env.COMMITS ?? 200);
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const AUTOCKPT = Number(process.env.AUTOCKPT ?? 1000);
const MODES = (process.env.MODES ?? "truncate,wal").split(",");
const CONTEXTS = (process.env.CONTEXTS ?? "persistent,incognito").split(",");

async function worker() {
  const { default: init } = await import("/index.mjs");
  const sqlite = await init();
  const [mode, commits, rows, autockpt] = JSON.parse(self.name);
  const proto = FileSystemSyncAccessHandle.prototype;
  const flush = proto.flush, write = proto.write;
  const stats = { flushes: 0, flushMs: 0, writes: 0, bytes: 0 };
  proto.flush = function () {
    const t = performance.now();
    try { return flush.call(this) } finally { stats.flushes++; stats.flushMs += performance.now() - t }
  };
  proto.write = function (data, options) {
    stats.writes++;
    stats.bytes += data.byteLength;
    return write.call(this, data, options);
  };
  // What one flush of a fresh page costs here (the signal the web host decides its journal mode on).
  const root = await navigator.storage.getDirectory();
  const probeFile = await root.getFileHandle("probe", { create: true });
  const probe = await probeFile.createSyncAccessHandle();
  const page = new Uint8Array(4096);
  const probeMs = [];
  for (let i = 0; i < 5; i++) {
    page[0] = i;
    probe.write(page, { at: i * 4096 });
    const t = performance.now();
    flush.call(probe);
    probeMs.push(performance.now() - t);
  }
  probe.close();
  await root.removeEntry("probe");
  const pool = await sqlite.installOpfsSAHPoolVfs({ directory: "/bench-" + mode, clearOnInit: true, initialCapacity: 6 });
  const db = new pool.OpfsSAHPoolDb("/bench.sqlite3");
  const pragmas = mode === "wal"
    ? `PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16384; PRAGMA wal_autocheckpoint = ${autockpt}; PRAGMA journal_size_limit = 4194304;`
    : "PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16384; PRAGMA journal_size_limit = 4194304;";
  db.exec(pragmas);
  const journal = db.selectValue("PRAGMA journal_mode");
  db.exec("BEGIN; CREATE TABLE t(id INTEGER PRIMARY KEY, b BLOB);");
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ${rows}) INSERT INTO t SELECT i, randomblob(3000) FROM n; COMMIT`);
  if (mode === "wal") db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const update = db.prepare("UPDATE t SET b = randomblob(3000) WHERE id = ?");
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % rows + 1;
  const times = [];
  const before = { ...stats };
  for (let c = 0; c < commits; c++) {
    const t = performance.now();
    db.exec("BEGIN IMMEDIATE");
    for (let k = 0; k < 60; k++) update.bind([rand()]).stepReset();
    db.exec("COMMIT");
    times.push(performance.now() - t);
  }
  update.finalize();
  const during = Object.fromEntries(Object.keys(stats).map(k => [k, stats[k] - before[k]]));
  const t = performance.now();
  if (mode === "wal") db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const checkpointMs = performance.now() - t;
  const integrity = db.selectValue("PRAGMA integrity_check");
  const files = pool.getFileNames();
  db.close();
  const after = pool.getFileNames();
  await pool.removeVfs();
  times.sort((a, b) => a - b);
  const q = p => times[Math.min(times.length - 1, Math.floor(p * times.length))];
  self.postMessage({ mode, journal, integrity, files, after, probeMs, checkpointMs,
    p50: q(0.5), p95: q(0.95), max: times.at(-1), mean: times.reduce((a, b) => a + b, 0) / times.length, ...during });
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
  ["/worker.mjs", ["text/javascript", `(${worker})().catch(e => postMessage({ error: String(e && e.stack || e) }))`]],
  ["/index.mjs", ["text/javascript", readFileSync(new URL("index.mjs", wasm))]],
  ["/sqlite3.wasm", ["application/wasm", readFileSync(new URL(wasm))]],
]);
const server = createServer((req, res) => {
  const file = files.get(req.url);
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": file[0], "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }).end(file[1]);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}/`;
const profile = mkdtempSync(join(process.env.BENCH_PROFILE_DIR ?? tmpdir(), "opfs-wal-bench-"));
const results = [];
const persistent = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROMIUM_PATH });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const incognito = await browser.newContext();
  for (const [context, ctx] of [["persistent", persistent], ["incognito", incognito]].filter(([c]) => CONTEXTS.includes(c))) {
    const page = await ctx.newPage();
    await page.goto(url);
    for (let r = 0; r < ROUNDS; r++) {
      for (const mode of MODES) {
        results.push({ context, round: r, ...await page.evaluate(run, JSON.stringify([mode, COMMITS, 3000, AUTOCKPT])) });
      }
    }
  }
} finally {
  await persistent.close();
  await browser.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
const f = n => n.toFixed(2);
console.log("context     mode      journal   p50    p95    max     mean   flushes flushMs  writes  MB    ckptMs probeMs(min/med)");
for (const r of results) {
  const pm = [...r.probeMs].sort((a, b) => a - b);
  console.log([r.context.padEnd(11), r.mode.padEnd(9), r.journal.padEnd(9), f(r.p50), f(r.p95), f(r.max), f(r.mean), String(r.flushes).padStart(6),
    f(r.flushMs).padStart(8), String(r.writes).padStart(7), (r.bytes / 1048576).toFixed(1).padStart(5), f(r.checkpointMs), `${f(pm[0])}/${f(pm[2])}`, r.integrity].join(" "));
}
if (process.env.BENCH_JSON) console.log(JSON.stringify(results));
