// Each test file keeps its own Node process. Strip the types from common modules once per CI slice.
// Keep only source text. Each process still compiles its own code.
import { hash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

const sha = (source) => hash("sha256", source);
const root = resolve(import.meta.dirname, "..");

export function testPreload(suite) {
  const env = process.env;
  if (env.GITHUB_ACTIONS !== "true" || env.STILLFAIL_CHECK_PART !== suite + "-tests" ||
      !isMainThread || env.NODE_TEST_CONTEXT) return [];

  function fallback() {
    console.error("[timing] strip native fallback");
    return [];
  }
  const core = suite === "core";
  const slice = core ? env.CORE_SLICE : env.STATION_SLICE;
  const parts = /^(\d+)\/(\d+)$/.exec(slice);
  if (process.platform !== "linux" || !process.versions.node.startsWith("24.") ||
      process.features.typescript !== "strip" || env.NODE_OPTIONS || env.NODE_V8_COVERAGE || env.NODE_COMPILE_CACHE ||
      process.execArgv.length || Module.getCompileCacheDir() || process.argv.length < 4 ||
      slice !== (core ? env.STILLFAIL_CORE_SHARD : env.STILLFAIL_STATION_SHARD) ||
      !parts || BigInt(parts[1]) >= BigInt(parts[2]) ||
      !process.argv.slice(2).every(file => /^test\/[\w.-]+\.test\.ts$/.test(file))) return fallback();

  try {
    const start = performance.now();
    const cwd = join(root, core ? "client/core-ts" : "station");
    if (cwd !== process.cwd()) return fallback();
    const dir = mkdtempSync(join(tmpdir(), "strip-"));
    process.once("exit", () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* Keep the test result. */ }
    });
    const index = Object.create(null);
    function scan(base) {
      for (const item of readdirSync(base, { withFileTypes: true })) {
        if (item.name === "node_modules" || item.name.startsWith(".") || item.isSymbolicLink()) continue;
        const path = join(base, item.name);
        if (item.isDirectory()) scan(path);
        if (!item.isFile() || !path.endsWith(".ts") || /\.(test|d)\.ts$/.test(path)) continue;
        const url = pathToFileURL(path).href;
        const raw = readFileSync(path);
        let js;
        try {
          js = Module.stripTypeScriptTypes(raw.toString("utf8"), { mode: "strip", sourceUrl: url });
        } catch {
          continue; // Let Node report syntax errors if a test imports this module.
        }
        const digest = sha(js);
        writeFileSync(join(dir, digest), js, { mode: 0o400, flag: "wx" });
        index[url] = [sha(raw), digest];
      }
    }
    for (const base of [join(cwd, "src"), join(cwd, "test"), join(root, "shared"), join(root, "client/i18n")]) {
      if (realpathSync(base) === base) scan(base);
    }
    const modules = Object.keys(index).length;
    if (!modules) return fallback();
    const manifest = JSON.stringify(index);
    writeFileSync(join(dir, "index.json"), manifest, { mode: 0o400, flag: "wx" });
    const preload = new URL(import.meta.url);
    preload.search = new URLSearchParams({ dir, parent: String(process.pid), digest: sha(manifest) });
    console.error("[timing] strip modules=%d prepare_ms=%s", modules, (performance.now() - start).toFixed(1));
    return ["--import", preload.href];
  } catch {
    return fallback();
  }
}

function verified(path, digest) {
  try {
    const bytes = readFileSync(path);
    if (sha(bytes) === digest) return bytes;
  } catch { /* The file may be gone. */ }
}

function install() {
  const params = new URL(import.meta.url).searchParams;
  if (!isMainThread || process.env.NODE_TEST_CONTEXT !== "child-v8" || process.features.typescript !== "strip" ||
      params.get("parent") !== String(process.ppid)) return;
  const dir = params.get("dir");
  const manifest = verified(join(dir, "index.json"), params.get("digest"));
  if (!manifest) return;
  const index = JSON.parse(manifest);
  Module.registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      const entry = index[url];
      if (!entry || loaded.format !== "module-typescript" || (loaded.responseURL && loaded.responseURL !== url)) return loaded;
      try {
        const [original, digest] = entry;
        if (sha(loaded.source) !== original) return loaded;
        const source = verified(join(dir, digest), digest);
        if (source) return { ...loaded, format: "module", source };
      } catch { /* Use the source Node just read. */ }
      return loaded;
    },
  });
}

try { install(); } catch { /* Keep the native loader if setup fails. */ }
