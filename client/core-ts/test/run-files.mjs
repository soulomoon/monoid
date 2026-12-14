// Node's --test CLI sorts positional files; run() keeps the slice's longest-first order.
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { testPreload } from "../../../scripts/share-stripped-tests.mjs";

const preload = testPreload("core");

for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_CA_CERTIFICATE"]) delete process.env[key];
if (!process.env.STILLFAIL_TEST_TMP) {
  const own = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "sft-") : "/tmp/sft-");
  process.env.STILLFAIL_TEST_TMP = own;
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = own;
  process.on("exit", () => rmSync(own, { recursive: true, force: true, maxRetries: 3 }));
}

const concurrency = process.env.STILLFAIL_NODE_TEST_JOBS
  ? Number(process.env.STILLFAIL_NODE_TEST_JOBS)
  : true;
const fileDurations = new Map();
const recordFile = (event) => {
  if (event.nesting !== 0 || typeof event.file !== "string") return;
  const ms = event.details?.duration_ms;
  if (typeof ms !== "number" || !Number.isFinite(ms)) return;
  const rel = relative(process.cwd(), event.file).replaceAll("\\", "/");
  fileDurations.set(rel, (fileDurations.get(rel) ?? 0) + ms);
};
const stream = run({
  files: process.argv.slice(2),
  concurrency,
  // No forceExit: in Node 24 (< fix in nodejs/node#66171 / #67596), process.exit() joins V8 platform workers without
  // disposing the isolate and can deadlock against a concurrent Sparkplug/Maglev GC barrier after allocation-heavy tests.
  timeout: 600000,
  execArgv: [...preload, "--import", "./test/setup-env.mjs"],
});
stream.on("test:pass", recordFile);
stream.on("test:fail", (event) => {
  recordFile(event);
  process.exitCode = 1;
});
stream.on("error", (error) => { console.error(error); process.exitCode = 1; });
const out = stream.compose(spec);
out.on("end", () => {
  if (process.env.GITHUB_ACTIONS !== "true" && process.env.STILLFAIL_TEST_TIMING !== "1") return;
  const minMs = Number(process.env.STILLFAIL_TEST_TIMING_MIN_MS ?? "3000");
  const rows = [...fileDurations.entries()]
    .filter(([, ms]) => ms >= minMs)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const totalSec = Math.round([...fileDurations.values()].reduce((a, b) => a + b, 0) / 1000);
  const slice = process.env.CORE_SLICE || process.env.STILLFAIL_CORE_SHARD || "all";
  process.stdout.write(`[timing] core-ts ${slice}: ${fileDurations.size} files, sum=${totalSec}s, >=${Math.round(minMs / 1000)}s (${rows.length}):\n`);
  for (let i = 0; i < rows.length; i += 8) {
    const chunk = rows.slice(i, i + 8).map(([f, ms]) => `${f}:${Math.max(1, Math.round(ms / 1000))}`).join(" ");
    process.stdout.write(`[timing]   ${chunk}\n`);
  }
});
out.pipe(process.stdout);
