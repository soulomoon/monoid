// The scale gate's corpus is kept by what it is made of (pion-scale-corpus.mjs `MADE_OF`, CI's cache key): every file
// the corpus script reads as code, as far as its imports go, is in it, so that a change to any of them makes the key
// another and the corpus is made again, never one of before replayed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CORPUS, MADE_OF, corpusKey, madeOf } from "./pion-scale-corpus.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const rel = (f) => path.relative(repoRoot, f);

/// Each file of the repository `from` imports, as far as their imports go (static and dynamic, relative specifiers and
/// `new URL(…, import.meta.url)`; packages are the lockfile's).
function imported(from) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|new URL\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const to = path.resolve(path.dirname(file), m[1]);
      if (!to.includes(`${path.sep}node_modules${path.sep}`) && fs.existsSync(to) && fs.statSync(to).isFile() && /\.(m?js|ts|json)$/.test(to)) walk(to);
    }
  };
  walk(from);
  return [...seen].map(rel).sort();
}

const covered = (f) => MADE_OF.files.includes(f) || MADE_OF.dirs.some((d) => f.startsWith(`${d}/`));

test("every file the corpus script imports, as far as its imports go, is in what the corpus is made of", () => {
  const files = imported(fileURLToPath(CORPUS));
  assert.ok(files.includes("client/core-ts/test/real-size.ts"), files.join(", "));
  assert.deepEqual(files.filter((f) => !covered(f)), []);
  for (const f of MADE_OF.files) assert.ok(fs.existsSync(path.join(repoRoot, f)), `${f}: in MADE_OF, not in the repository`);
});

test("a change to any file the corpus is made of makes its key another", () => {
  const files = madeOf();
  const before = corpusKey({}, files);
  assert.notEqual(corpusKey({ stations: 3 }, files), before, "each size its own key");
  for (const f of ["client/core-ts/test/real-size.ts", "client/core-ts/src/store.ts", "pion/client-core/scripts/real-size-corpus.mjs", "pion/app/TOOLCHAIN", "client/core-ts/pnpm-lock.yaml"]) {
    const at = files.findIndex(([g]) => g === f);
    assert.ok(at >= 0, `${f}: not read for the key`);
    const changed = files.map(([g, d], i) => [g, i === at ? `${d}0` : d]);
    assert.notEqual(corpusKey({}, changed), before, `${f}: changed, the key the same`);
  }
});

test("main makes the corpus again as any file it is made of changes, and for no other", () => {
  // (scale-corpus.yml's push paths: the set the key is of, and the workflow itself)
  const yml = fs.readFileSync(path.join(repoRoot, ".github/workflows/scale-corpus.yml"), "utf8");
  const paths = [...yml.slice(yml.indexOf("    paths:"), yml.indexOf("  workflow_dispatch:")).matchAll(/^\s+- "([^"]+)"$/gm)].map((m) => m[1]).sort();
  const want = [...MADE_OF.dirs.map((d) => `${d}/**`), ...MADE_OF.files, ".github/workflows/scale-corpus.yml"].sort();
  assert.deepEqual(paths, want);
});

test("the corpus script takes the TypeScript core's names through real-size-corpus-names.ts alone, which its typecheck reads", () => {
  const src = fs.readFileSync(fileURLToPath(CORPUS), "utf8");
  const from = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).filter((s) => s.includes("client/core-ts/"));
  assert.deepEqual(from, ["../../../client/core-ts/test/real-size-corpus-names.ts"]);
});
