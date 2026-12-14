// Run the release layout away from the source tree so a missing Wasm file cannot use the checkout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, stop } from "esbuild";
import * as rules from "../../shared/rules-runtime.ts";
import { handover, world } from "./lock-moved-world.ts";
import { walk, walkOf } from "./rules-walk.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../..", import.meta.url));
// (esbuild's service is a process of its own, ended with the file's tests)
after(() => stop());

const w = world();
handover(w);
const W = walkOf(w);

/// A release's station/ in a directory of its own: main.js as build:node bundles it (its banner and flags), and
/// pion-rules/ as build:node writes it, unless `pion` is false.
async function release(pion: boolean) {
  // (its real path: what main.js finds itself at, macOS's /tmp being /private/tmp)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rules-bundle-")));
  const station = join(dir, "stillfail", "station");
  mkdirSync(station, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const banner = /--banner:js="(.*?)"/.exec(pkg.scripts["build:node"])![1]!;
  await build({
    absWorkingDir: ROOT, entryPoints: ["test/rules-bundle-entry.ts"], bundle: true, minify: true, keepNames: true, platform: "node", format: "esm",
    target: "node24", outfile: join(station, "main.js"), external: ["*.node"], banner: { js: banner }, logLevel: "silent",
  });
  writeFileSync(join(station, "package.json"), '{"type":"module"}\n');
  if (pion) {
    mkdirSync(join(station, "pion-rules"));
    copyFileSync(join(REPO, "pion/rules/js/rules.wasm"), join(station, "pion-rules/rules.wasm"));
  }
  writeFileSync(join(dir, "walk.json"), JSON.stringify(W));
  const result = spawnSync(process.execPath, [join(station, "main.js"), join(dir, "walk.json")], { cwd: dir, encoding: "utf8" });
  return { dir, station, ...result };
}

test("a bundled station walks a moved workspace with just pion-rules/rules.wasm", async () => {
  const r = await release(true);
  try {
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout);
    assert.equal(got.before, false);
    assert.equal(got.after, true);
    assert.deepEqual(got.walk, JSON.parse(JSON.stringify(walk(rules, W))));
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("a station with no rules.wasm fails at startup and reports each path in search order", async () => {
  const r = await release(false);
  try {
    assert.equal(r.status, 1, r.stderr);
    const paths = ["rules.wasm", "pion-rules/rules.wasm", "../pion/rules/js/rules.wasm"].map((name) => join(r.station, name));
    assert.equal(r.stderr.split(/\r?\n/, 1)[0], `Cannot find the Pion rules Wasm module. Tried ${paths.join(", ")}`);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});
