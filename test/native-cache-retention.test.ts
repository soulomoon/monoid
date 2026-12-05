import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the native cache removes cold versions, then those over budget, while retaining recently used and locked versions", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "native-cache-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), cache = join(tmp, "cache"), part = join(cache, "shell-apple");
  mkdirSync(bin, { recursive: true });
  mkdirSync(part, { recursive: true });
  const now = Date.parse("2026-01-02T12:00:00Z"), clock = join(tmp, "clock.mjs");
  // Keep timestamps written by native.ts on the same fixed clock as its eviction decision.
  writeFileSync(clock, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
Date.now = () => ${now};
const write = fs.writeFileSync;
fs.writeFileSync = (path, ...args) => {
  const result = write(path, ...args);
  if (typeof path === "string") fs.utimesSync(path, ${now / 1000}, ${now / 1000});
  return result;
};
syncBuiltinESMExports();\n`);
  // A fixed, empty git input makes the artifact's real key independent of this test's checkout.
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "git"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STILLFAIL_NATIVE_CACHE: cache,
    STILLFAIL_NATIVE: "offline", STILLFAIL_NATIVE_CACHE_MAX_BYTES: "1" };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", clock, join(root, "scripts/native.ts"), ...args], {
    cwd: root, encoding: "utf8", env,
  });
  const key = run("key", "shell-apple", "darwin-arm64");
  assert.equal(key.status, 0, key.stderr);
  const current = join(part, `darwin-arm64-${key.stdout.trim()}`);
  const old = join(part, `darwin-arm64-${"1".repeat(24)}`);
  const locked = join(part, `darwin-arm64-${"2".repeat(24)}`);
  const recent = join(part, `darwin-arm64-${"3".repeat(24)}`);
  const legacy = join(part, `darwin-arm64-${"4".repeat(24)}`);
  const unused = join(part, `darwin-arm64-${"5".repeat(24)}`);
  const overBudget = join(part, `darwin-arm64-${"6".repeat(24)}`);
  const protectedVersion = join(part, `darwin-arm64-${"7".repeat(24)}`);
  const longAgo = new Date("2020-01-01T00:00:00Z");
  const entry = (dir: string, used: "old" | "recent" | "legacy") => {
    mkdirSync(dir);
    writeFileSync(join(dir, "manifest.json"), "{}");
    writeFileSync(join(dir, "libstillfail_shell.a"), "archive");
    writeFileSync(join(dir, "libstillfail_shell.libs"), "libs");
    if (used !== "legacy") {
      const marker = join(cache, ".access", "shell-apple", basename(dir));
      mkdirSync(join(cache, ".access", "shell-apple"), { recursive: true });
      writeFileSync(marker, "");
      const lastUse = used === "old" ? longAgo : new Date(now);
      utimesSync(marker, lastUse, lastUse);
    }
    if (used === "legacy") utimesSync(dir, longAgo, longAgo);
  };
  for (const dir of [current, old, locked]) entry(dir, "old");
  entry(recent, "recent");
  entry(legacy, "legacy");
  entry(unused, "recent");
  entry(overBudget, "recent");
  entry(protectedVersion, "recent");
  const marker = (dir: string) => join(cache, ".access", "shell-apple", basename(dir));
  const sevenHoursAgo = new Date(now - 7 * 60 * 60 * 1000);
  const fiveHoursAgo = new Date(now - 5 * 60 * 60 * 1000);
  const tenMinutesAgo = new Date(now - 10 * 60 * 1000);
  utimesSync(marker(unused), sevenHoursAgo, sevenHoursAgo);
  utimesSync(marker(overBudget), fiveHoursAgo, fiveHoursAgo);
  utimesSync(marker(protectedVersion), tenMinutesAgo, tenMinutesAgo);
  mkdirSync(`${locked}.lock`);
  writeFileSync(join(`${locked}.lock`, "pid"), String(process.pid));

  const result = run("path", "shell-apple", "darwin-arm64");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), current);
  assert.equal(existsSync(old), false, "an unused old version should be removed");
  assert.equal(existsSync(unused), false, "versions unused for over six hours should be removed when over budget");
  assert.equal(existsSync(overBudget), false, "versions unused for a quarter of an hour go too while still over budget");
  assert.equal(existsSync(protectedVersion), true, "versions used within a quarter of an hour must remain usable");
  assert.equal(existsSync(current), true, "the requested version must remain usable");
  assert.equal(existsSync(recent), true, "a recently requested version may still be in use");
  assert.equal(existsSync(locked), true, "another process is working on this version");
  assert.equal(existsSync(legacy), true, "versions from before use tracking must first be observed");
});

// A burst of merges: every version used within six hours, together over the budget (Mini1's ENOSPC, 44253499545,
// 2026-11-18). The cold go first, then those unused for a quarter of an hour, oldest first, and the trim stops once the
// cache is within its budget; one used in the last quarter of an hour stays whatever the total.
test("the native cache trims a burst of versions to its budget, oldest first, never one used in the last quarter of an hour", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const cache = mkdtempSync(join(tmpdir(), "native-trim-test-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const MB = 1 << 20, MIN = 60 * 1000, now = Date.now();
  // a hex digit (its key that digit 24 times) and minutes since its last use; each version 1 MB
  const versions: [string, number][] = [["a", 8 * 60], ["b", 3 * 60], ["c", 2 * 60], ["d", 60], ["e", 30], ["f", 10], ["0", 5], ["1", 1]];
  const dirOf = (n: string) => join(cache, "iroh-wasm", `wasm32-${n.repeat(24)}`);
  const recordOf = (n: string) => join(cache, ".access", "iroh-wasm", `wasm32-${n.repeat(24)}`);
  mkdirSync(join(cache, ".access", "iroh-wasm"), { recursive: true });
  for (const [n, ago] of versions) {
    mkdirSync(dirOf(n), { recursive: true });
    writeFileSync(join(dirOf(n), "data"), Buffer.alloc(MB, 1));
    writeFileSync(recordOf(n), "");
    const at = new Date(now - ago * MIN);
    utimesSync(recordOf(n), at, at);
  }
  const trim = (budget: string) => {
    const r = spawnSync(process.execPath, [join(root, "scripts/native.ts"), "trim"], {
      cwd: root, encoding: "utf8", env: { ...process.env, STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE_CACHE_MAX_BYTES: budget },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stderr;
  };
  const left = () => versions.map(([n]) => n).filter((n) => existsSync(dirOf(n))).join("");

  trim("");
  assert.equal(left(), "abcdef01", "no budget, nothing goes");
  // 5.5 MB and a little: a (cold) goes, then b and c of those unused for a quarter of an hour; d and e stay.
  const said = trim(String(Math.round(5.5 * MB) + 64 * 1024));
  assert.equal(left(), "def01");
  assert.match(said, /removed cold cache iroh-wasm\/wasm32-a{24}/);
  assert.match(said, /removed over-budget cache iroh-wasm\/wasm32-b{24}/);
  // 1 byte: all unused for a quarter of an hour go; f, 0 and 1 (10, 5 and 1 minutes) stay over the budget.
  trim("1");
  assert.equal(left(), "f01");
  assert.equal(["a", "b", "c", "d", "e"].filter((n) => existsSync(recordOf(n))).join(""), "", "their access records go with them");
});

test("the native cache evicts superseded versions before a slot's sole copy, and publishable parts before local-only parts", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const cache = mkdtempSync(join(tmpdir(), "native-trim-slots-test-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const MB = 1 << 20, MIN = 60 * 1000, now = Date.now();
  const put = (part: string, target: string, hex: string, agoMin: number) => {
    const name = `${target}-${hex.repeat(24)}`;
    const dir = join(cache, part, name);
    const rec = join(cache, ".access", part, name);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(cache, ".access", part), { recursive: true });
    writeFileSync(join(dir, "data"), Buffer.alloc(MB, 1));
    writeFileSync(rec, "");
    const at = new Date(now - agoMin * MIN);
    utimesSync(rec, at, at);
    return dir;
  };
  // Local-only mesh-relay used 4 h ago (only version for its slot); station-pion has 2 superseded + 1 latest version.
  const relaySole = put("mesh-relay", "darwin-arm64", "a", 4 * 60);
  const pionOld1 = put("station-pion", "darwin-arm64", "1", 90);
  const pionOld2 = put("station-pion", "darwin-arm64", "2", 45);
  const pionLatest = put("station-pion", "darwin-arm64", "3", 20);
  const trim = (budget: number) => {
    const r = spawnSync(process.execPath, [join(root, "scripts/native.ts"), "trim"], {
      cwd: root, encoding: "utf8", env: { ...process.env, STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE_CACHE_MAX_BYTES: String(budget) },
    });
    assert.equal(r.status, 0, r.stderr);
  };

  // Budget fits 2 MB (+ metadata): both superseded station-pion versions go first; 4 h old sole mesh-relay stays.
  trim(Math.round(2.5 * MB));
  assert.equal(existsSync(pionOld1), false, "older superseded station-pion should be evicted first");
  assert.equal(existsSync(pionOld2), false, "newer superseded station-pion should be evicted before sole mesh-relay");
  assert.equal(existsSync(pionLatest), true, "latest station-pion should remain within budget");
  assert.equal(existsSync(relaySole), true, "sole mesh-relay version must not be evicted ahead of superseded versions");

  // Budget fits 1 MB (+ metadata): publishable latest station-pion is evicted before local-only mesh-relay.
  trim(Math.round(1.5 * MB));
  assert.equal(existsSync(pionLatest), false, "publishable latest part should be evicted before local-only mesh-relay");
  assert.equal(existsSync(relaySole), true, "local-only mesh-relay should survive while budget allows");

  // Extreme budget (1 byte): even sole local-only mesh-relay older than 15 min is evicted to respect the budget.
  trim(1);
  assert.equal(existsSync(relaySole), false, "sole local-only part must still be evicted when still over budget");
});
