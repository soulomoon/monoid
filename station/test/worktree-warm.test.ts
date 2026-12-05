// Tests for Direction 3B (`stillfail worktree warm` & `.worktreeinclude` CoW derivation).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { cloneFileOnly, cloneTreeStrict, clonesAt } from "../src/ops/clone.ts";
import { runWorktreeCow } from "../src/sessions/worktree-cow.ts";
import {
  applyWarmSnapshot,
  evalPathWithAncestors,
  isDescendantIncluded,
  isRelPathIncluded,
  parseWorktreeInclude,
  runWorktreeWarm,
} from "../src/sessions/worktree-warm.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function initWarmRepo(parentDir: string): Promise<string> {
  const repo = join(parentDir, "repo");
  await mkdir(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "lin@example.com"]);
  git(repo, ["config", "user.name", "Lin"]);
  await writeFile(join(repo, ".gitignore"), "target/\ndist/\n.env\nsecret.txt\n");
  await writeFile(join(repo, ".worktreeinclude"), "target/\n!target/private/\n!target/**/*.secret\ndist/\n");
  await writeFile(join(repo, "Cargo.lock"), "version = 1\n");
  await writeFile(join(repo, "README.md"), "hello\n");
  git(repo, ["add", ".gitignore", ".worktreeinclude", "Cargo.lock", "README.md"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

describe("worktree-warm", () => {
  it("parses .worktreeinclude with nested ! exclusions accurately", () => {
    const rules = parseWorktreeInclude("# comment\ntarget/\n!target/private/\n!target/**/*.secret\ndist/\ncache/**/item\n");
    assert.equal(isRelPathIncluded(rules, "target", true), true);
    assert.equal(isRelPathIncluded(rules, "target", false), false);
    assert.equal(isRelPathIncluded(rules, "dist", true), true);
    assert.equal(isRelPathIncluded(rules, ".env", false), false);
    assert.equal(isDescendantIncluded(rules, "target/debug/app.o", false), true);
    assert.equal(isDescendantIncluded(rules, "target/private", true), false);
    assert.equal(isDescendantIncluded(rules, "target/debug/token.secret", false), false);
    // Shared `**/` positive & negative vectors (parity with Rust `worktree_warm::tests`)
    assert.equal(isRelPathIncluded(rules, "cache/item", false), true);
    assert.equal(isRelPathIncluded(rules, "cache/a/item", false), true);
    assert.equal(isRelPathIncluded(rules, "cache/a/b/item", false), true);
    assert.equal(isRelPathIncluded(rules, "cache/myitem", false), false);
    assert.equal(isRelPathIncluded(rules, "cache/a/myitem", false), false);
    assert.equal(isRelPathIncluded(rules, "cache/item2", false), false);

    // Astra R4 P1-1: `?` matches exactly one Unicode scalar value (ASCII, CJK, supplementary plane)
    const uniRules = parseWorktreeInclude("target/\n!target/?.bin\n");
    assert.equal(evalPathWithAncestors(uniRules, "target/a.bin", false), "excluded");
    assert.equal(evalPathWithAncestors(uniRules, "target/图.bin", false), "excluded");
    assert.equal(evalPathWithAncestors(uniRules, "target/🚀.bin", false), "excluded");
    assert.equal(isDescendantIncluded(uniRules, "target/a.bin", false), false);
    assert.equal(isDescendantIncluded(uniRules, "target/图.bin", false), false);
    assert.equal(isDescendantIncluded(uniRules, "target/🚀.bin", false), false);
    assert.equal(evalPathWithAncestors(uniRules, "target/ab.bin", false), "included");
    assert.equal(evalPathWithAncestors(uniRules, "target/图图.bin", false), "included");
    assert.equal(evalPathWithAncestors(uniRules, "target/🚀a.bin", false), "included");
    assert.equal(isDescendantIncluded(uniRules, "target/ab.bin", false), true);
    assert.equal(isDescendantIncluded(uniRules, "target/图图.bin", false), true);
    assert.equal(isDescendantIncluded(uniRules, "target/🚀a.bin", false), true);
    assert.equal(isDescendantIncluded(uniRules, "target/a/b.bin", false), true);
  });

  it("cloneFileOnly & cloneTreeStrict fail closed on clone errors without publishing plain copies", async () => {
    const cowBase = process.env.STILLFAIL_TEST_COW_DIR || process.cwd();
    const base = await mkdtemp(join(cowBase, ".sf-strict-clone-"));
    try {
      // 1. Cross-volume / non-regular source -> cloneFileOnly rejects and creates nothing
      const dstCross = join(base, "cross.bin");
      await assert.rejects(() => cloneFileOnly("/dev/null", dstCross, { excl: true }));
      assert.equal(await lstat(dstCross).then(() => true, () => false), false, "failed cloneFileOnly must not publish file");

      // 2. Cross-volume source dir -> cloneTreeStrict rejects and creates nothing
      const dstTreeCross = join(base, "tree-cross");
      await assert.rejects(() => cloneTreeStrict("/dev", dstTreeCross));
      assert.equal(await lstat(dstTreeCross).then(() => true, () => false), false, "failed cloneTreeStrict must not publish dir");

      // 3. On CoW volume: cloneFileOnly & cloneTreeStrict succeed on regular file/dir,
      //    and cloneTreeStrict fails closed on macOS when destination already exists (`EEXIST`) without replacing it.
      if (await clonesAt(base)) {
        const srcFile = join(base, "src.bin");
        const dstFile = join(base, "dst.bin");
        await writeFile(srcFile, "strict-cow-file");
        await cloneFileOnly(srcFile, dstFile, { excl: true });
        assert.equal(await readFile(dstFile, "utf8"), "strict-cow-file");
        // Second excl clone must reject with EEXIST and preserve existing file
        await assert.rejects(() => cloneFileOnly(srcFile, dstFile, { excl: true }));

        const srcDir = join(base, "src-dir");
        const dstDir = join(base, "dst-dir");
        await mkdir(srcDir, { recursive: true });
        await writeFile(join(srcDir, "a.txt"), "strict-cow-dir");
        await cloneTreeStrict(srcDir, dstDir);
        assert.equal(await readFile(join(dstDir, "a.txt"), "utf8"), "strict-cow-dir");

        if (process.platform === "darwin") {
          // On macOS, direct `clonefile(2)` fails with EEXIST if target dir already exists (never falls back to cp)
          const existingDir = join(base, "existing-dir");
          await mkdir(existingDir, { recursive: true });
          await assert.rejects(() => cloneTreeStrict(srcDir, existingDir), /EEXIST/);
          assert.equal(await lstat(join(existingDir, "a.txt")).then(() => true, () => false), false);
        }
      }

      // 4. On non-CoW tmpfs (e.g. Linux /dev/shm), BOTH cloneFileOnly & cloneTreeStrict reject and publish nothing
      const nonCowRoot = process.platform === "linux" ? "/dev/shm" : null;
      if (nonCowRoot && !(await clonesAt(nonCowRoot))) {
        const tmpNc = await mkdtemp(join(nonCowRoot, "sf-strict-nc-"));
        try {
          await writeFile(join(tmpNc, "f.bin"), "no-cow");
          await assert.rejects(() => cloneFileOnly(join(tmpNc, "f.bin"), join(tmpNc, "f2.bin"), { excl: true }));
          assert.equal(await lstat(join(tmpNc, "f2.bin")).then(() => true, () => false), false);

          await mkdir(join(tmpNc, "d1"), { recursive: true });
          await writeFile(join(tmpNc, "d1/a.txt"), "no-cow-dir");
          await assert.rejects(() => cloneTreeStrict(join(tmpNc, "d1"), join(tmpNc, "d2")));
          assert.equal(await lstat(join(tmpNc, "d2/a.txt")).then(() => true, () => false), false);
        } finally {
          await rm(tmpNc, { recursive: true, force: true });
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("fails closed on non-CoW volume (tmpfs / non-reflink) and never falls back to byte copy", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "sf-warm-nocow-"));
    try {
      const canCow = await clonesAt(tmp);
      if (canCow) return; // Only assert fail-closed on non-CoW volumes (e.g. tmpfs).
      const repo = await initWarmRepo(tmp);
      await mkdir(join(repo, "target/debug"), { recursive: true });
      await writeFile(join(repo, "target/debug/out.bin"), Buffer.alloc(64 * 1024, 0xab));
      const res = await runWorktreeWarm(repo, [], tmp);
      assert.notEqual(res.code, 0, "warm must fail closed on non-CoW filesystem");
      assert.match(res.stderr, /copy-on-write/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces explicit donor intersection, nested ! exclusions, lockfile invalidation, and concurrent --clear barrier on CoW FS", async () => {
    const cowBase = process.env.STILLFAIL_TEST_COW_DIR || process.cwd();
    if (!(await clonesAt(cowBase))) {
      return; // Runs on Btrfs / APFS / XFS reflink volumes.
    }
    const base = await mkdtemp(join(cowBase, ".sf-warm-test-"));
    try {
      const repo = await initWarmRepo(base);
      // Create ignored artifacts + excluded nested secret + .env (NOT in donor .worktreeinclude) + valid internal symlink
      await mkdir(join(repo, "target/debug"), { recursive: true });
      await mkdir(join(repo, "target/private"), { recursive: true });
      await mkdir(join(repo, "dist"), { recursive: true });
      const bigBuf = Buffer.alloc(256 * 1024, 0x5a);
      await writeFile(join(repo, "target/debug/app.bin"), bigBuf);
      await writeFile(join(repo, "target/debug/leaked.secret"), "do-not-copy");
      await writeFile(join(repo, "target/private/priv.txt"), "do-not-copy");
      await writeFile(join(repo, "dist/bundle.js"), "console.log(1);\n");
      await writeFile(join(repo, ".env"), "SECRET_KEY=topsecret\n");
      await symlink("app.bin", join(repo, "target/debug/app-link.bin"));

      // 1. Before `warm`, `worktree add` MUST NOT implicitly copy ignored files from donor repo!
      const wtCold = join(base, "wt-cold");
      const coldRes = await runWorktreeCow(["-C", repo, "worktree", "add", "--detach", wtCold, "HEAD"], base);
      assert.equal(coldRes.code, 0);
      assert.equal(await lstat(join(wtCold, "target")).then(() => true, () => false), false, "no implicit fallback without warm");
      assert.equal(await lstat(join(wtCold, ".env")).then(() => true, () => false), false);

      // 2. Run explicit `worktree warm`
      const warmRes = await runWorktreeWarm(repo, [], base);
      assert.equal(warmRes.code, 0, warmRes.stderr);
      assert.ok(warmRes.gen);
      assert.deepEqual(warmRes.entries.sort(), ["dist", "target"]);

      // 3. `worktree add` on matching commit derives ONLY `warm.entries ∩ target(.worktreeinclude)` with nested `!` excluded!
      const wtWarm = join(base, "wt-warm");
      const addRes = await runWorktreeCow(["-C", repo, "worktree", "add", "--detach", wtWarm, "HEAD"], base);
      assert.equal(addRes.code, 0);
      assert.deepEqual(await readFile(join(wtWarm, "target/debug/app.bin")), bigBuf);
      assert.equal(await readFile(join(wtWarm, "dist/bundle.js"), "utf8"), "console.log(1);\n");
      assert.equal(await lstat(join(wtWarm, "target/private")).then(() => true, () => false), false, "nested !dir excluded");
      assert.equal(await lstat(join(wtWarm, "target/debug/leaked.secret")).then(() => true, () => false), false, "nested !glob excluded");
      assert.equal(await lstat(join(wtWarm, ".env")).then(() => true, () => false), false, ".env never cloned");

      // 4. Malicious target branch adding `.env` to `.worktreeinclude` CANNOT steal `.env` (not in `warm.entries`!)
      git(repo, ["checkout", "-q", "-b", "branch-steal-env"]);
      await writeFile(join(repo, ".worktreeinclude"), "target/\n.env\n");
      git(repo, ["add", ".worktreeinclude"]);
      git(repo, ["commit", "-q", "-m", "try steal env"]);
      const wtSteal = join(base, "wt-steal");
      const stealRes = await runWorktreeCow(["-C", repo, "worktree", "add", "--detach", wtSteal, "branch-steal-env"], base);
      assert.equal(stealRes.code, 0);
      assert.equal(await lstat(join(wtSteal, ".env")).then(() => true, () => false), false, "explicit intersection blocks .env");
      assert.equal(await lstat(join(wtSteal, "dist")).then(() => true, () => false), false, "dist removed from target .worktreeinclude");
      assert.equal(await lstat(join(wtSteal, "target/debug/app.bin")).then(() => true, () => false), true, "target still in intersection");

      // 4b. Target branch narrowing `.worktreeinclude` to `target/debug/` derives ONLY `target/debug/` (not `target/release/`)
      await mkdir(join(repo, "target/release"), { recursive: true });
      await writeFile(join(repo, "target/release/rel.bin"), "release-only");
      // Re-warm on main with both debug and release present
      git(repo, ["checkout", "-q", "main"]);
      const warmRes2 = await runWorktreeWarm(repo, [], base);
      assert.equal(warmRes2.code, 0, warmRes2.stderr);
      git(repo, ["checkout", "-q", "-b", "branch-narrow-debug"]);
      await writeFile(join(repo, ".worktreeinclude"), "target/debug/\n!target/**/*.secret\n");
      git(repo, ["add", ".worktreeinclude"]);
      git(repo, ["commit", "-q", "-m", "narrow to debug"]);
      const wtNarrow = join(base, "wt-narrow");
      const narrowRes = await runWorktreeCow(["-C", repo, "worktree", "add", "--detach", wtNarrow, "branch-narrow-debug"], base);
      assert.equal(narrowRes.code, 0);
      assert.deepEqual(await readFile(join(wtNarrow, "target/debug/app.bin")), bigBuf);
      assert.equal(await lstat(join(wtNarrow, "target/release")).then(() => true, () => false), false, "release excluded when narrowed");
      assert.equal(await lstat(join(wtNarrow, "target/debug/leaked.secret")).then(() => true, () => false), false);

      // 4c. Atomic no-replace publish: concurrent creation of regular file OR empty dir MUST NOT be overwritten!
      git(repo, ["checkout", "-q", "main"]);
      await writeFile(join(repo, ".gitignore"), "target/\ndist/\n.env\nsecret.txt\ncache.bin\n");
      await writeFile(join(repo, ".worktreeinclude"), "target/\n!target/private/\n!target/**/*.secret\ndist/\ncache.bin\n");
      await writeFile(join(repo, "cache.bin"), "warm-cache-bytes");
      git(repo, ["add", ".gitignore", ".worktreeinclude"]);
      git(repo, ["commit", "-q", "-m", "add cache.bin file entry"]);
      const warmRes3 = await runWorktreeWarm(repo, [], base);
      assert.equal(warmRes3.code, 0, warmRes3.stderr);
      const commonDirRace = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      const wtRace = join(base, "wt-race");
      git(repo, ["worktree", "add", "-q", "--detach", wtRace, "main"]);
      const raceApply = await applyWarmSnapshot(commonDirRace, wtRace, {
        beforeEntryClone: async (_gen, rel) => {
          if (rel === "dist") {
            await mkdir(join(wtRace, "dist")); // concurrent empty dir
          } else if (rel === "cache.bin") {
            await writeFile(join(wtRace, "cache.bin"), "concurrent-fresh-file"); // concurrent file
          }
        },
      });
      assert.deepEqual(raceApply.applied, ["target"], "existing empty dist dir and existing cache.bin file must NOT be overwritten");
      assert.equal(await lstat(join(wtRace, "dist/bundle.js")).then(() => true, () => false), false);
      assert.equal(await readFile(join(wtRace, "cache.bin"), "utf8"), "concurrent-fresh-file");

      // 4d. Astra R2 P1-3: narrowed glob `target/**/item` + `!target/private/` MUST prune `!target/private/`!
      await mkdir(join(repo, "target/ok"), { recursive: true });
      await writeFile(join(repo, "target/ok/item"), "allowed-item");
      await writeFile(join(repo, "target/private/item"), "excluded-private-item");
      git(repo, ["checkout", "-q", "main"]);
      const warmRes4 = await runWorktreeWarm(repo, [], base);
      assert.equal(warmRes4.code, 0, warmRes4.stderr);
      git(repo, ["checkout", "-q", "-b", "branch-narrow-prune"]);
      await writeFile(join(repo, ".worktreeinclude"), "target/**/item\n!target/private/\n");
      git(repo, ["add", ".worktreeinclude"]);
      git(repo, ["commit", "-q", "-m", "narrow glob with excluded dir"]);
      const wtPrune = join(base, "wt-prune");
      const pruneRes = await runWorktreeCow(["-C", repo, "worktree", "add", "--detach", wtPrune, "branch-narrow-prune"], base);
      assert.equal(pruneRes.code, 0);
      assert.equal(await readFile(join(wtPrune, "target/ok/item"), "utf8"), "allowed-item");
      assert.equal(await lstat(join(wtPrune, "target/private/item")).then(() => true, () => false), false, "excluded dir must NOT be descended into");

      // 5. Lockfile change invalidates warm snapshot!
      git(repo, ["checkout", "-q", "-b", "branch-lockfile"]);
      await writeFile(join(repo, "Cargo.lock"), "version = 2\n");
      git(repo, ["add", "Cargo.lock"]);
      git(repo, ["commit", "-q", "-m", "bump lockfile"]);
      const wtLock = join(base, "wt-lock");
      const lockRes = await runWorktreeCow(["-C", repo, "worktree", "add", "--detach", wtLock, "branch-lockfile"], base);
      assert.equal(lockRes.code, 0);
      assert.equal(await lstat(join(wtLock, "target")).then(() => true, () => false), false, "lockfile change skips warm snapshot");

      // 6. Concurrent `warm --clear` barrier while reader holds `LOCK_SH` (Astra v3 P2):
      // Cleaner MUST NOT rename/delete generation while reader holds LOCK_SH; reader publishes full dir cleanly!
      git(repo, ["checkout", "-q", "main"]);
      const commonDir = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      const wtBarrier = join(base, "wt-barrier");
      git(repo, ["worktree", "add", "-q", "--detach", wtBarrier, "main"]);
      let clearDuringReadStdout = "";
      const barrierApply = await applyWarmSnapshot(commonDir, wtBarrier, {
        beforeEntryClone: async (_gen, rel) => {
          if (rel === "dist") {
            const clr = await runWorktreeWarm(repo, ["--clear"], base);
            clearDuringReadStdout = clr.stdout;
          }
        },
      });
      assert.match(clearDuringReadStdout, /busy, deferred/, "concurrent --clear must see LOCK_SH busy and defer eviction");
      assert.deepEqual(barrierApply.applied.sort(), ["cache.bin", "dist", "target"], "in-flight reader completes full derivation");
      assert.equal(await readFile(join(wtBarrier, "cache.bin"), "utf8"), "warm-cache-bytes");
      assert.deepEqual(await readFile(join(wtBarrier, "target/debug/app.bin")), bigBuf);

      // 7. After reader releases LOCK_SH, subsequent `warm --clear` succeeds and removes all generations.
      const clearAfter = await runWorktreeWarm(repo, ["--clear"], base);
      assert.equal(clearAfter.code, 0);
      assert.match(clearAfter.stdout, /cleared \d+ warm generation/);

      // 8. Astra R3 P1: donor warms nested file entry `target/private/item` directly ->
      //    ancestor exclusion (`!target/private/`) blocks it AND ancestor inclusion (`target/`) inherits it!
      const repoNested = join(base, "repo-nested");
      await mkdir(join(repoNested, "target/private"), { recursive: true });
      git(repoNested, ["init", "-q", "-b", "main"]);
      git(repoNested, ["config", "user.email", "lin@example.com"]);
      git(repoNested, ["config", "user.name", "Lin"]);
      await writeFile(join(repoNested, ".gitignore"), "target/\n");
      await writeFile(join(repoNested, ".worktreeinclude"), "target/private/item\n");
      git(repoNested, ["add", ".gitignore", ".worktreeinclude"]);
      git(repoNested, ["commit", "-q", "-m", "init nested donor"]);
      await writeFile(join(repoNested, "target/private/item"), "nested-node-payload");
      const warmNested = await runWorktreeWarm(repoNested, [], base);
      assert.equal(warmNested.code, 0, warmNested.stderr);
      assert.deepEqual(warmNested.entries, ["target/private/item"]);

      // Case A: target `target/**/item` + `!target/private/` -> ancestor excluded, MUST NOT derive
      git(repoNested, ["checkout", "-q", "-b", "nested-excl"]);
      await writeFile(join(repoNested, ".worktreeinclude"), "target/**/item\n!target/private/\n");
      git(repoNested, ["add", ".worktreeinclude"]);
      git(repoNested, ["commit", "-q", "-m", "excl ancestor"]);
      const wtNestedExcl = join(base, "wt-nested-excl");
      const rExcl = await runWorktreeCow(["-C", repoNested, "worktree", "add", "--detach", wtNestedExcl, "nested-excl"], base);
      assert.equal(rExcl.code, 0);
      assert.equal(await lstat(join(wtNestedExcl, "target/private/item")).then(() => true, () => false), false);

      // Case B: target `target/` -> ancestor included, MUST inherit and derive `target/private/item`
      git(repoNested, ["checkout", "-q", "-b", "nested-incl", "main"]);
      await writeFile(join(repoNested, ".worktreeinclude"), "target/\n");
      git(repoNested, ["add", ".worktreeinclude"]);
      git(repoNested, ["commit", "-q", "-m", "incl ancestor"]);
      const wtNestedIncl = join(base, "wt-nested-incl");
      const rIncl = await runWorktreeCow(["-C", repoNested, "worktree", "add", "--detach", wtNestedIncl, "nested-incl"], base);
      assert.equal(rIncl.code, 0);
      assert.equal(await readFile(join(wtNestedIncl, "target/private/item"), "utf8"), "nested-node-payload");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
