// Tests for PR B: daily local branch cleanup in shared clones (with 14d stale unpushed branch bundling,
// 30d bundle expiry, and process-file classification) and relaxed `relieveRepos` (3d idle, process-file
// untracked tolerance, and pre-reclaim branch cleanup).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, lutimesSync, realpathSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { DISK_LOW_BYTES } from "../src/ops/disk.ts";
import { hearLines, type Line } from "../src/ops/log.ts";
import {
  BRANCH_MIN_AGE_MS,
  REPACK_MEMORY_ARGS,
  REPO_BRANCHES_EVERY_MS,
  REPO_BUNDLE_MS,
  STALE_BRANCH_MS,
  Upkeep,
  SHARED_REPO_CLONE_CONFIG_ARGS,
  isProcessFile,
  keepAllSharedClonePacks,
  keepSharedClonePacks,
  listSharedClones,
  pruneAllRepoBranches,
  pruneExpiredRepoBundles,
  pruneRepoWorktrees,
  pruneStaleTempPacksIn,
  repoBundleKey,
  runRepoGit,
  storageEntry,
} from "../src/ops/storage.ts";
import { type RepoGcFailure, rollUpPacks } from "../src/ops/repo-branches.ts";
import { REPO_IDLE_MS, relieveRepos } from "../src/sessions/lifecycle.ts";
import { Rig, testClock } from "./hub-fakes.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, args: string[], extraEnv: Record<string, string> = {}, input?: string | Buffer): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
      ...extraEnv,
    },
  }).trim();
}

function isoSec(ms: number): string {
  return `${Math.floor(ms / 1000)} +0000`;
}

function setMtime(path: string, ms: number): void {
  const sec = ms / 1000;
  utimesSync(path, sec, sec);
}

function setRepoMtime(repo: string, ms: number): void {
  for (const rel of [".git/HEAD", ".git/FETCH_HEAD", ".git/index", ".git/logs/HEAD"]) {
    const p = join(repo, rel);
    if (existsSync(p)) setMtime(p, ms);
  }
}

/// Backdates a branch's ref age by removing its reflog and setting the loose ref file's mtime.
function ageBranchRef(repo: string, branch: string, ms: number): void {
  rmSync(join(repo, ".git", "logs", "refs", "heads", branch), { force: true });
  const refFile = join(repo, ".git", "refs", "heads", branch);
  if (existsSync(refFile)) setMtime(refFile, ms);
}

function branchExists(repo: string, branch: string): boolean {
  try {
    git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function initCloneWithRemote(
  cloneDir: string,
  bareDir: string,
  baseTimeMs: number,
  remoteUrl = "https://github.com/example/demo.git",
): string {
  mkdirSync(bareDir, { recursive: true });
  git(bareDir, ["init", "--bare", "-b", "main"]);
  mkdirSync(cloneDir, { recursive: true });
  git(cloneDir, ["init", "-b", "main"]);
  writeFileSync(join(cloneDir, "README.md"), "hello\n");
  git(cloneDir, ["add", "README.md"]);
  git(cloneDir, ["commit", "-m", "init"], {
    GIT_AUTHOR_DATE: isoSec(baseTimeMs - 30 * DAY),
    GIT_COMMITTER_DATE: isoSec(baseTimeMs - 30 * DAY),
  });
  git(cloneDir, ["remote", "add", "origin", bareDir]);
  git(cloneDir, ["push", "-u", "origin", "main"]);
  git(cloneDir, ["remote", "set-head", "origin", "main"]);
  if (remoteUrl !== bareDir) {
    // Keep bareDir pushable during setup; callers that need https URL set it after setup.
  }
  return cloneDir;
}

describe("shared clone packs", () => {
  test("turns off git's automatic maintenance in every worktree and compacts the packs itself", async () => {
    const now = Date.UTC(2026, 10, 26, 12, 0, 0);
    const data = makeTemp("sf-repo-packs-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), now);
    // Past gc.autoPackLimit (50): every fetch leaves a pack like this one.
    for (let i = 0; i < 55; i++) {
      writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
      git(repo, ["add", `f${i}.txt`]);
      git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `c${i}`]);
      git(repo, ["repack", "-q"]);
    }
    const packs = () => readdirSync(join(repo, ".git", "objects", "pack")).filter((f) => f.endsWith(".pack")).length;
    assert.ok(packs() > 50, `set up past the pack limit: ${packs()}`);
    const wt = join(data, "sessions", "chat", "c-1", "workspace", "wt");
    mkdirSync(dirname(wt), { recursive: true });
    git(repo, ["worktree", "add", "-q", "-b", "wt-branch", wt]);

    await keepAllSharedClonePacks(data);

    assert.equal(git(wt, ["config", "maintenance.auto"]), "false", "a worktree's commit starts no background maintenance");
    assert.equal(git(wt, ["config", "gc.auto"]), "0", "nor a background gc");
    assert.ok(packs() <= 2, `the station's gc compacted the packs: ${packs()}`);
  });

  test("a clone whose gc failed or was stopped is tried again only on the daily round", async () => {
    const data = makeTemp("sf-repo-packs-failed-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    // (past the pack limit as git counts it: names alone)
    for (let i = 0; i < 51; i++) writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "");
    let gcs = 0;
    let gcOk = false;
    const repoGit: typeof runRepoGit = async (dir, args, timeoutMs, background) => {
      if (!(args.includes("gc") && args.includes("--auto"))) return runRepoGit(dir, args, timeoutMs, background);
      gcs++;
      return { ok: gcOk, stdout: "" };
    };
    const failures = new Map<string, RepoGcFailure>();
    await keepAllSharedClonePacks(data, { failures, git: repoGit });
    assert.equal(gcs, 1, "past the pack limit: gc");
    await keepAllSharedClonePacks(data, { failures, git: repoGit });
    assert.equal(gcs, 1, "it failed: not again every round");
    gcOk = true;
    await keepAllSharedClonePacks(data, { daily: true, failures, git: repoGit });
    assert.equal(gcs, 2, "the daily round tries it again");
    assert.equal(failures.size, 0, "succeeded: no longer failing");
    await keepAllSharedClonePacks(data, { failures, git: repoGit });
    assert.equal(gcs, 3, "once it succeeded, every round past the pack limit again");
  });

  test("an Upkeep round runs the gc past the pack limit or once a day, and not again for what a gc leaves", async () => {
    const data = makeTemp("sf-repo-packs-upkeep-");
    const baseNow = 1_800_000_000_000;
    const { clock, adjust } = testClock();
    await adjust(baseNow);
    initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), baseNow);
    let gcs = 0;
    const repoGit: typeof runRepoGit = (dir, args, timeoutMs, background) => {
      if (args.includes("gc") && args.includes("--auto")) gcs++;
      return runRepoGit(dir, args, timeoutMs, background);
    };
    const upkeep = new Upkeep({ data, clock, repoGit });
    try {
      await upkeep.run();
      assert.equal(gcs, 1, "the first round is the day's: git's thresholds checked");
      await adjust(HOUR);
      await upkeep.run();
      assert.equal(gcs, 1, "a round within the day, below the pack limit, runs no gc (unreachable loose objects a gc keeps would have it run every round)");
      await adjust(REPO_BRANCHES_EVERY_MS);
      await upkeep.run();
      assert.equal(gcs, 2, "the next day's round runs it again");
    } finally {
      await upkeep.close();
    }
  });

  test("a clone given SHARED_REPO_CLONE_CONFIG_ARGS keeps them in its own config", () => {
    const dir = makeTemp("sf-repo-packs-clone-");
    const bare = join(dir, "r.git");
    git(dir, ["init", "-q", "--bare", "-b", "main", bare]);
    git(dir, ["clone", "-q", ...SHARED_REPO_CLONE_CONFIG_ARGS, "--", bare, join(dir, "r")]);
    assert.deepEqual(noAutoOf(join(dir, "r")), NO_AUTO);
  });

  test("keepSharedClonePacks makes a key set more than once one value, then writes nothing", async () => {
    const dir = makeTemp("sf-repo-packs-multi-");
    const repo = join(dir, "r");
    mkdirSync(repo);
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "--local", "--add", "gc.autoDetach", "true"]);
    git(repo, ["config", "--local", "--add", "gc.autoDetach", "false"]);
    git(repo, ["config", "--local", "--add", "gc.auto", "0"]);
    git(repo, ["config", "--local", "--add", "gc.auto", "0"]);
    const noGc = (writes: string[][]): typeof runRepoGit => async (d, args, t, b) => {
      if (args.includes("--replace-all")) writes.push(args);
      return args.includes("gc") && args.includes("--auto") ? { ok: true, stdout: "" } : runRepoGit(d, args, t, b);
    };
    const first: string[][] = [];
    assert.equal(await keepSharedClonePacks("r", repo, false, noGc(first)), true);
    assert.equal(git(repo, ["config", "--local", "--get-all", "gc.autodetach"]), "false");
    assert.equal(git(repo, ["config", "--local", "--get-all", "gc.auto"]), "0");
    assert.deepEqual(noAutoOf(repo), NO_AUTO);
    assert.equal(first.length, 4, "maintenance.auto and repack.writeBitmaps set, the two keys set twice made one");
    const again: string[][] = [];
    await keepSharedClonePacks("r", repo, false, noGc(again));
    assert.deepEqual(again, [], "a clone already set takes no config lock");
  });

  test("temporary packs a killed repack left never count toward the pack limit", async () => {
    const data = makeTemp("sf-repo-packs-tmp-count-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    for (let i = 0; i < 60; i++) writeFileSync(join(repo, ".git", "objects", "pack", `.tmp-${1000 + i}-pack-${i}.pack`), "");
    let gcs = 0;
    const repoGit: typeof runRepoGit = async (dir, args, timeoutMs, background) => {
      if (args.includes("gc") && args.includes("--auto")) gcs++;
      return runRepoGit(dir, args, timeoutMs, background);
    };
    await keepAllSharedClonePacks(data, { git: repoGit });
    assert.equal(gcs, 0, "a round within the day runs no gc for them");
  });

  test("pruneStaleTempPacksIn removes temporary packs untouched for a day, never fresh ones, real packs, links or what lies outside the clone", async () => {
    const dir = makeTemp("sf-temp-packs-");
    const now = Date.now();
    const pack = join(dir, "r", ".git", "objects", "pack");
    mkdirSync(pack, { recursive: true });
    const files: Record<string, number> = {
      ".tmp-12345-pack-abc.pack": now - 25 * HOUR,
      ".tmp-12345-pack-abc.idx": now - 25 * HOUR,
      "tmp_pack_xyz": now - 2 * DAY,
      "tmp_idx_q1": now - 2 * DAY,
      ".tmp-999-pack-live.pack": now - HOUR,
      "tmp_pack_live": now - 23 * HOUR,
      "pack-0123.pack": now - 30 * DAY,
      "pack-0123.idx": now - 30 * DAY,
    };
    for (const [name, ms] of Object.entries(files)) {
      writeFileSync(join(pack, name), "x");
      setMtime(join(pack, name), ms);
    }
    const target = join(dir, "target");
    writeFileSync(target, "kept");
    setMtime(target, now - 30 * DAY);
    symlinkSync(target, join(pack, ".tmp-1-pack-link.pack"));
    lutimesSync(join(pack, ".tmp-1-pack-link.pack"), (now - 30 * DAY) / 1000, (now - 30 * DAY) / 1000);

    assert.deepEqual(await pruneStaleTempPacksIn(join(dir, "r"), now), [".tmp-12345-pack-abc.idx", ".tmp-12345-pack-abc.pack", "tmp_idx_q1", "tmp_pack_xyz"]);
    assert.deepEqual(readdirSync(pack).sort(), [".tmp-1-pack-link.pack", ".tmp-999-pack-live.pack", "pack-0123.idx", "pack-0123.pack", "tmp_pack_live"]);
    assert.ok(existsSync(target), "a link's target is never removed");
    assert.deepEqual(await pruneStaleTempPacksIn(join(dir, "none"), now), []);

    // `.git/objects` linked to another directory: nothing there is removed.
    const elsewhere = join(dir, "elsewhere", "objects");
    mkdirSync(join(elsewhere, "pack"), { recursive: true });
    writeFileSync(join(elsewhere, "pack", "tmp_pack_other"), "x");
    setMtime(join(elsewhere, "pack", "tmp_pack_other"), now - 30 * DAY);
    mkdirSync(join(dir, "linked", ".git"), { recursive: true });
    symlinkSync(elsewhere, join(dir, "linked", ".git", "objects"));
    assert.deepEqual(await pruneStaleTempPacksIn(join(dir, "linked"), now), []);
    assert.ok(existsSync(join(elsewhere, "pack", "tmp_pack_other")));
  });

  test("the daily round removes day-old temporary packs, a round within the day leaves them", async () => {
    const data = makeTemp("sf-repo-packs-tmp-daily-");
    const now = Date.now();
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), now);
    const stale = join(repo, ".git", "objects", "pack", ".tmp-4242-pack-left.pack");
    writeFileSync(stale, "x");
    setMtime(stale, now - 2 * DAY);
    await keepAllSharedClonePacks(data, { now });
    assert.ok(existsSync(stale), "not on a round within the day");
    await keepAllSharedClonePacks(data, { daily: true, now });
    assert.ok(!existsSync(stale), "removed on the daily round");
  });

  test("D120: partial clone with core.bare=true and linked worktree commits compacts packs cleanly without bitmap failure or leaked temp packs", async () => {
    const data = makeTemp("sf-repo-packs-d120-");
    const upstreamBare = join(data, "upstream.git");
    const seed = join(data, "seed");
    mkdirSync(upstreamBare, { recursive: true });
    git(upstreamBare, ["init", "--bare", "-b", "main"]);
    git(upstreamBare, ["config", "uploadpack.allowFilter", "true"]);
    mkdirSync(seed, { recursive: true });
    git(seed, ["init", "-b", "main"]);
    writeFileSync(join(seed, "README.md"), "base\n");
    git(seed, ["add", "README.md"]);
    git(seed, ["commit", "-q", "-m", "init"]);
    git(seed, ["remote", "add", "origin", upstreamBare]);
    git(seed, ["push", "-q", "-u", "origin", "main"]);

    // Shared clone as partial clone (--filter=blob:none --no-checkout) with core.bare=true.
    const repo = join(data, "repos", "demo");
    mkdirSync(join(data, "repos"), { recursive: true });
    git(data, ["clone", "-q", "--filter=blob:none", "--no-checkout", `file://${upstreamBare}`, repo]);
    git(repo, ["config", "core.bare", "true"]);

    // Linked worktree with a local commit on top of the promisor commit.
    const wt = join(data, "sessions", "chat", "c-d120", "workspace", "wt");
    mkdirSync(dirname(wt), { recursive: true });
    git(repo, ["worktree", "add", "-q", "-b", "local-work", wt]);
    writeFileSync(join(wt, "local.txt"), "local worktree commit\n");
    git(wt, ["add", "local.txt"]);
    git(wt, ["commit", "-q", "-m", "local commit"]);

    // Create >50 promisor packs in the partial clone via upstream commits + fetches (with un-fetched blobs).
    for (let i = 0; i < 52; i++) {
      writeFileSync(join(seed, `u${i}.txt`), `upstream-${i}\n`);
      git(seed, ["add", `u${i}.txt`]);
      git(seed, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `u${i}`]);
      git(seed, ["push", "-q", "origin", "main"]);
      git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "-q", "origin", "main"]);
    }

    const packDir = join(repo, ".git", "objects", "pack");
    const countPacks = () => readdirSync(packDir).filter((f) => f.startsWith("pack-") && f.endsWith(".pack")).length;
    const tempPacks = () => readdirSync(packDir).filter((f) => /^(\.tmp-\d+-pack|tmp_)/.test(f));
    assert.ok(countPacks() > 50, `expected >50 packs before gc, got ${countPacks()}`);

    const ok = await keepSharedClonePacks("demo", repo, false);
    assert.equal(ok, true, "keepSharedClonePacks must succeed on bare partial clone with linked worktree commits");
    assert.equal(git(repo, ["config", "--local", "--get", "repack.writeBitmaps"]), "false");
    assert.ok(countPacks() <= 3, `expected packs compacted, got ${countPacks()}`);
    assert.deepEqual(tempPacks(), [], `expected zero leaked temp pack files, got ${tempPacks().join(", ")}`);
  });

  test("D120: gc failure warning includes sanitized error summary without leaking local paths", async () => {
    const data = makeTemp("sf-repo-packs-log-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    const lines: Line[] = [];
    hearLines((l) => lines.push(l));
    try {
      const seenGcArgs: string[][] = [];
      const fakeGit: typeof runRepoGit = async (dir, args, timeoutMs, background) => {
        if (args.includes("gc") && args.includes("--auto")) {
          seenGcArgs.push(args);
          return {
            ok: false,
            stdout: "",
            stderr:
              "warning: Failed to write bitmap index. Packfile doesn't have full closure\n" +
              "fatal: unable to create '/Users/secretuser/repos/demo/.git/gc.pid.lock': File exists\n" +
              "fatal: failed to run repack at C:\\Users\\secretuser\\repos\\demo\\.git\\objects\\pack\\tmp_idx_abc\n",
          };
        }
        return runRepoGit(dir, args, timeoutMs, background);
      };
      await keepAllSharedClonePacks(data, { daily: true, git: fakeGit });
      assert.equal(seenGcArgs.length, 1);
      assert.ok(seenGcArgs[0]!.includes("repack.writeBitmaps=false"), `expected -c repack.writeBitmaps=false in ${seenGcArgs[0]!.join(" ")}`);
      const warn = lines.find((l) => l.level === "WARN" && l.message === "git gc --auto failed in shared clone");
      assert.ok(warn, "expected WARN log on gc failure");
      const errText = String(warn.fields.error ?? "");
      assert.ok(errText.includes("fatal:"), `expected fatal summary in warn.fields.error, got: ${errText}`);
      assert.ok(!errText.includes("secretuser"), `must not leak local user/path: ${errText}`);
      assert.ok(!errText.includes("/Users/"), `must not leak unix path: ${errText}`);
      assert.ok(!errText.includes("C:\\Users\\"), `must not leak windows path: ${errText}`);
      assert.ok(errText.includes("<path>"), `expected redacted <path> placeholder: ${errText}`);
    } finally {
      hearLines(null);
    }
  });

  test("a partial clone missing a tree its own commit names is rolled up without a gc: packs bounded, no object lost, promisor objects still in promisor packs, no loose left", async () => {
    const { repo, noLazy } = partialCloneFixture(makeTemp("sf-repo-packs-missing-"), { promisorPacks: 30, localPacks: 25 });
    const before = objectsByPack(repo);
    assert.ok(packNames(repo).length > 50, `set up past the pack limit: ${packNames(repo).length}`);
    assert.throws(() => git(repo, ["-c", "repack.writeBitmaps=false", "gc", "--quiet"], noLazy), /bad tree object|unable to read|missing/, "git's own gc fails on it");

    const failures = new Map<string, RepoGcFailure>();
    await keepAllSharedClonePacks(join(repo, "..", ".."), { daily: true, failures });

    assert.ok(packNames(repo).length <= 50, `packs bounded: ${packNames(repo).length}`);
    const after = objectsByPack(repo);
    assert.deepEqual([...before.all].filter((o) => !after.all.has(o)), [], "no object lost");
    assert.deepEqual([...before.promisor].filter((o) => !after.promisor.has(o)), [], "every promisor object still in a promisor pack");
    assert.equal(looseOf(repo).length, 0, "loose objects packed");
    assert.equal(failures.size, 0, "nothing failed");
  });

  test("a roll-up whose new pack cannot be marked a promisor pack removes none of the old ones", async () => {
    const { repo } = partialCloneFixture(makeTemp("sf-repo-packs-promisor-"), { promisorPacks: 3, localPacks: 0 });
    const before = objectsByPack(repo);
    const promisorPacks = packNames(repo).filter((b) => existsSync(join(packDirOf(repo), `${b}.promisor`)));
    assert.ok(promisorPacks.length >= 2, `promisor packs: ${promisorPacks.length}`);
    // The new pack's name is its contents': made once in a copy, its .promisor is then blocked here.
    const copy = makeTemp("sf-repo-packs-promisor-copy-");
    cpSync(join(repo, ".git"), join(copy, ".git"), { recursive: true, preserveTimestamps: true });
    const name = git(copy, [...REPACK_MEMORY_ARGS, "pack-objects", "--stdin-packs", "--local", "--delta-base-offset", "--non-empty", "-q", join(packDirOf(copy), "probe")], { GIT_NO_LAZY_FETCH: "1" }, promisorPacks.map((b) => `${b}.pack\n`).join(""));
    mkdirSync(join(packDirOf(repo), `pack-${name}.promisor`, "in-the-way"), { recursive: true });

    const done = await rollUpPacks(repo, runRepoGit, 60_000);

    assert.equal(done.ok, false, "failed");
    for (const b of promisorPacks) assert.ok(existsSync(join(packDirOf(repo), `${b}.pack`)) && existsSync(join(packDirOf(repo), `${b}.promisor`)), `${b} kept`);
    const after = objectsByPack(repo);
    assert.deepEqual([...before.promisor].filter((o) => !after.promisor.has(o)), [], "every promisor object still in a promisor pack");
  });

  test("a roll-up whose new pack bears an old one's name keeps it", async () => {
    const data = makeTemp("sf-repo-packs-samename-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    git(repo, ["repack", "-q", "-a", "-d"]);
    const [whole] = packNames(repo);
    // An empty pack beside it: the two rolled up are the first again, byte for byte, under its name.
    const empty = git(repo, ["pack-objects", "-q", join(packDirOf(repo), "pack")], {}, "");
    assert.ok(packNames(repo).includes(`pack-${empty}`) && packNames(repo).length === 2, packNames(repo).join(" "));
    const before = objectsByPack(repo);

    const done = await rollUpPacks(repo, runRepoGit, 60_000);

    assert.equal(done.ok, true, done.stderr);
    assert.deepEqual(packNames(repo), [whole!], "the new pack is the old one, kept; the empty one gone");
    const after = objectsByPack(repo);
    assert.deepEqual([...before.all].filter((o) => !after.all.has(o)), [], "no object lost");
  });

  test("a roll-up takes only whole packs with no .keep and not cruft, removes a multi-pack-index with what it removes, and leaves a pack it could not remove", async () => {
    const data = makeTemp("sf-repo-packs-taken-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    const packOne = (i: number) => {
      writeFileSync(join(repo, `t${i}.txt`), `${i}\n`);
      git(repo, ["add", "."]);
      git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `t${i}`]);
      packLoose(repo);
      return packNames(repo).find((b) => !taken.has(b))!;
    };
    const taken = new Set<string>(packNames(repo));
    const pd = packDirOf(repo);
    const kept = packOne(1); taken.add(kept);
    writeFileSync(join(pd, `${kept}.keep`), "");
    const cruft = packOne(2); taken.add(cruft);
    writeFileSync(join(pd, `${cruft}.mtimes`), "");
    const busy = packOne(3); taken.add(busy);
    for (let i = 4; i < 8; i++) taken.add(packOne(i));
    git(repo, ["multi-pack-index", "write"]);
    assert.ok(existsSync(join(pd, "multi-pack-index")), "a multi-pack-index");
    const before = objectsByPack(repo);
    const removed: string[] = [];
    const remove = async (path: string) => {
      removed.push(path);
      return rmSync(path, { force: true }) === undefined;
    };
    const renameFile = async (from: string, to: string) => {
      if (from.endsWith(`${busy}.idx`)) return false; // in use (Windows)
      try {
        renameSync(from, to);
        return true;
      } catch {
        return false;
      }
    };

    const done = await rollUpPacks(repo, runRepoGit, 60_000, remove, undefined, renameFile);

    assert.equal(done.ok, true, `a pack left in use within the limit is no failure: ${done.stderr}`);
    assert.ok(existsSync(join(pd, `${kept}.pack`)) && existsSync(join(pd, `${cruft}.pack`)), "a kept pack and a cruft one untouched");
    assert.ok(!removed.some((p) => p.includes(kept) || p.includes(cruft)), "nothing of them removed");
    assert.ok(existsSync(join(pd, `${busy}.pack`)) && existsSync(join(pd, `${busy}.idx`)), "the pack in use left whole");
    assert.ok(!existsSync(join(pd, "multi-pack-index")), "the multi-pack-index naming removed packs went with them");
    const after = objectsByPack(repo);
    assert.deepEqual([...before.all].filter((o) => !after.all.has(o)), [], "no object lost");
    git(repo, ["fsck", "--connectivity-only", "--no-progress"]);
  });

  test("a roll-up past the pack limit still, its packs in use, is a failure", async () => {
    const data = makeTemp("sf-repo-packs-stuck-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    for (let i = 0; i < 52; i++) {
      writeFileSync(join(repo, `s${i}.txt`), `${i}\n`);
      git(repo, ["add", "."]);
      git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `s${i}`]);
      packLoose(repo);
    }
    const done = await rollUpPacks(repo, runRepoGit, 60_000, async () => false, undefined, async () => false);
    assert.equal(done.ok, false);
    assert.match(done.stderr ?? "", /still \d+ packs/);
  });

  test("a git whose pack-objects takes no --stdin-packs removes nothing and says the git needed", async () => {
    const data = makeTemp("sf-repo-packs-oldgit-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    for (let i = 0; i < 3; i++) {
      writeFileSync(join(repo, `o${i}.txt`), `${i}\n`);
      git(repo, ["add", "."]);
      git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `o${i}`]);
      packLoose(repo);
    }
    const packs = packNames(repo);
    const oldGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) =>
      args.includes("--stdin-packs") ? { ok: false, stdout: "", stderr: "error: unknown option `stdin-packs'\nusage: git pack-objects [<options>] <base-name>" } : runRepoGit(dir, args, timeoutMs, background, input);
    const done = await rollUpPacks(repo, oldGit, 60_000);
    assert.equal(done.ok, false);
    assert.match(done.stderr ?? "", /git 2\.32 or newer/);
    assert.deepEqual(packNames(repo), packs, "nothing removed");
  });

  test("P0: rollUpPacks preserves all output volumes when pack.packSizeLimit splits into multiple packs and marks every promisor volume", async () => {
    const makeRepoWith3Volumes = (prefix: string, asPromisor: boolean) => {
      const data = makeTemp(prefix);
      const repo = join(data, "repos", "demo");
      mkdirSync(repo, { recursive: true });
      git(repo, ["init", "-q", "-b", "main"]);
      git(repo, ["config", "pack.packSizeLimit", "1m"]);
      const oids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const oid = git(repo, ["hash-object", "-w", "--stdin"], {}, randomBytes(650_000));
        git(repo, ["update-ref", `refs/blobs/b${i}`, oid]);
        packLoose(repo);
        oids.push(oid);
      }
      if (asPromisor) {
        const pd = packDirOf(repo);
        for (const base of packNames(repo)) writeFileSync(join(pd, `${base}.promisor`), "");
      }
      assert.equal(packNames(repo).length, 3, "3 separate source packs before roll-up");
      return { repo, oids };
    };

    for (const asPromisor of [false, true]) {
      const { repo, oids } = makeRepoWith3Volumes(asPromisor ? "sf-p0-multivol-prom-" : "sf-p0-multivol-", asPromisor);
      const done = await rollUpPacks(repo, runRepoGit, 60_000);
      assert.equal(done.ok, true, `rollUpPacks failed (promisor=${asPromisor}): ${done.stderr}`);
      const afterPacks = packNames(repo);
      assert.ok(afterPacks.length >= 2, `expected multi-volume output under packSizeLimit=1m, got ${afterPacks.length}`);
      if (asPromisor) {
        for (const base of afterPacks) {
          assert.ok(existsSync(join(packDirOf(repo), `${base}.promisor`)), `every volume must have .promisor: ${base}`);
        }
      }
      for (let i = 0; i < oids.length; i++) {
        git(repo, ["cat-file", "-e", oids[i]!], { GIT_NO_LAZY_FETCH: "1" });
      }
    }
  });

  test("P1: partial clone detection recognizes promisor=yes, partialclonefilter-only, and fails closed on config errors", async () => {
    // 1. remote.origin.promisor=yes (real git boolean semantics) -> roll-up only, never plain git gc
    {
      const data = makeTemp("sf-p1-promisor-yes-");
      const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
      git(repo, ["config", "remote.origin.promisor", "yes"]);
      for (let i = 0; i < 51; i++) {
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "x");
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "x");
      }
      const verbs: string[] = [];
      const spyGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
        if (args.includes("gc")) { verbs.push("gc"); return { ok: true, stdout: "" }; }
        if (args.includes("pack-objects")) { verbs.push("pack-objects"); return { ok: false, stdout: "", stderr: "stop" }; }
        return runRepoGit(dir, args, timeoutMs, background, input);
      };
      await keepAllSharedClonePacks(data, { daily: true, git: spyGit, failures: new Map() });
      assert.deepEqual(verbs, ["pack-objects"], "promisor=yes must not invoke plain git gc");
    }

    // 2. only remote.origin.partialclonefilter=blob:none -> roll-up only, never plain git gc
    {
      const data = makeTemp("sf-p1-filter-only-");
      const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
      git(repo, ["config", "remote.origin.partialclonefilter", "blob:none"]);
      for (let i = 0; i < 51; i++) {
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "x");
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "x");
      }
      const verbs: string[] = [];
      const spyGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
        if (args.includes("gc")) { verbs.push("gc"); return { ok: true, stdout: "" }; }
        if (args.includes("pack-objects")) { verbs.push("pack-objects"); return { ok: false, stdout: "", stderr: "stop" }; }
        return runRepoGit(dir, args, timeoutMs, background, input);
      };
      await keepAllSharedClonePacks(data, { daily: true, git: spyGit, failures: new Map() });
      assert.deepEqual(verbs, ["pack-objects"], "partialclonefilter-only must not invoke plain git gc");
    }

    // 3. empty remote.origin.partialclonefilter="" (legal in git) -> roll-up only, never plain git gc
    {
      const data = makeTemp("sf-p1-filter-empty-");
      const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
      git(repo, ["config", "remote.origin.partialclonefilter", ""]);
      for (let i = 0; i < 51; i++) {
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "x");
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "x");
      }
      const verbs: string[] = [];
      const spyGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
        if (args.includes("gc")) { verbs.push("gc"); return { ok: true, stdout: "" }; }
        if (args.includes("pack-objects")) { verbs.push("pack-objects"); return { ok: false, stdout: "", stderr: "stop" }; }
        return runRepoGit(dir, args, timeoutMs, background, input);
      };
      await keepAllSharedClonePacks(data, { daily: true, git: spyGit, failures: new Map() });
      assert.deepEqual(verbs, ["pack-objects"], "empty partialclonefilter must still be treated as partial clone");
    }

    // 4. config probe error (e.g. bad boolean or exit code 128/stderr) -> fail-closed as partial clone, never plain git gc
    {
      const data = makeTemp("sf-p1-fail-closed-");
      const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
      git(repo, ["config", "remote.origin.promisor", "not-a-bool"]);
      for (let i = 0; i < 51; i++) {
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "x");
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "x");
      }
      const verbs: string[] = [];
      const spyGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
        if (args.includes("gc")) { verbs.push("gc"); return { ok: true, stdout: "" }; }
        if (args.includes("pack-objects")) { verbs.push("pack-objects"); return { ok: false, stdout: "", stderr: "stop" }; }
        return runRepoGit(dir, args, timeoutMs, background, input);
      };
      await keepAllSharedClonePacks(data, { daily: true, git: spyGit, failures: new Map() });
      assert.deepEqual(verbs, ["pack-objects"], "config error must fail closed and never invoke plain git gc");
    }

    // 5. stdoutTruncated on any config lookup -> fail-closed as partial clone, never plain git gc
    for (const pattern of ["^remote\\..*\\.promisor$", "^extensions\\.partialclone$", "^remote\\..*\\.partialclonefilter$"]) {
      const data = makeTemp("sf-p1-trunc-");
      const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
      for (let i = 0; i < 51; i++) {
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "x");
        writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "x");
      }
      const verbs: string[] = [];
      const spyGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
        if (args.includes("--get-regexp") && args.includes(pattern)) {
          return { ok: true, stdout: "remote.noop.promisor false\n", stdoutTruncated: true };
        }
        if (args.includes("gc")) { verbs.push("gc"); return { ok: true, stdout: "" }; }
        if (args.includes("pack-objects")) { verbs.push("pack-objects"); return { ok: false, stdout: "", stderr: "stop" }; }
        return runRepoGit(dir, args, timeoutMs, background, input);
      };
      await keepAllSharedClonePacks(data, { daily: true, git: spyGit, failures: new Map() });
      assert.deepEqual(verbs, ["pack-objects"], `stdoutTruncated on ${pattern} must fail closed and never invoke plain git gc`);
    }
  });

  test("P2: single-round deadline budget is shared across gc and roll-up subcommands without reuse", async () => {
    const data = makeTemp("sf-p2-budget-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    for (let i = 0; i < 51; i++) {
      writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "x");
      writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "x");
    }
    let fakeNow = 10_000;
    const seen: { verb: string; timeoutMs: number | undefined }[] = [];
    const spyGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
      if (args.includes("gc")) {
        seen.push({ verb: "gc", timeoutMs });
        fakeNow += 1_000; // exhaust entire 1_000ms budget
        return { ok: false, stdout: "", stderr: "fatal: timed out" };
      }
      if (args.includes("pack-objects") || args.includes("prune-packed")) {
        seen.push({ verb: args.includes("pack-objects") ? "pack-objects" : "prune-packed", timeoutMs });
        return { ok: true, stdout: "" };
      }
      return runRepoGit(dir, args, timeoutMs, background, input);
    };
    await keepAllSharedClonePacks(data, {
      daily: false,
      git: spyGit,
      failures: new Map(),
      roundBudgetMs: 1_000,
      elapsedMs: () => fakeNow,
    });
    assert.deepEqual(seen, [{ verb: "gc", timeoutMs: 1_000 }], "exhausted budget must not start fallback pack-objects");

    // Also verify rollUpPacks itself checks remaining budget between pack-objects and prune-packed
    const repo2 = makeTemp("sf-p2-budget-rollup-");
    mkdirSync(repo2, { recursive: true });
    git(repo2, ["init", "-q", "-b", "main"]);
    for (let i = 0; i < 2; i++) {
      writeFileSync(join(repo2, `b${i}.txt`), `b${i}\n`);
      git(repo2, ["add", "."]);
      git(repo2, ["commit", "-q", "-m", `b${i}`]);
      packLoose(repo2);
    }
    let clk = 500;
    const subVerbs: string[] = [];
    const timedGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
      if (args.includes("pack-objects")) {
        subVerbs.push("pack-objects");
        const res = await runRepoGit(dir, args, timeoutMs, background, input);
        clk += 200; // exhaust 200ms budget before prune-packed
        return res;
      }
      if (args.includes("prune-packed")) {
        subVerbs.push("prune-packed");
        return runRepoGit(dir, args, timeoutMs, background, input);
      }
      return runRepoGit(dir, args, timeoutMs, background, input);
    };
    const res = await rollUpPacks(repo2, timedGit, 200, undefined, () => clk);
    assert.equal(res.ok, false, "must fail when deadline expires before prune-packed");
    assert.match(res.stderr ?? "", /timed out/);
    assert.deepEqual(subVerbs, ["pack-objects"], "prune-packed must not run once deadline is exhausted");
  });

  test("P2 (R4): removePack rolls back .idx when .pack rename fails, keeping the old pack whole for retry (and reports partial if rollback fails)", async () => {
    // 1. `.pack` rename fails, `.idx` rollback succeeds -> old pack stays whole (`.idx` + `.pack`), zero `.sf-stale-pack-*` left
    {
      const data = makeTemp("sf-r4-rollback-");
      const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
      for (let i = 0; i < 3; i++) {
        writeFileSync(join(repo, `rb${i}.txt`), `rb${i}\n`);
        git(repo, ["add", "."]);
        git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `rb${i}`]);
        packLoose(repo);
      }
      const pd = packDirOf(repo);
      const victim = packNames(repo)[0]!;
      const renames: [string, string][] = [];
      const renameFile = async (from: string, to: string) => {
        renames.push([from, to]);
        if (from.endsWith(`${victim}.pack`)) return false;
        try {
          renameSync(from, to);
          return true;
        } catch {
          return false;
        }
      };
      const done = await rollUpPacks(repo, runRepoGit, 60_000, undefined, undefined, renameFile);
      assert.equal(done.ok, true, `kept pack within pack limit is left for retry: ${done.stderr}`);
      assert.ok(existsSync(join(pd, `${victim}.idx`)), "victim .idx rolled back");
      assert.ok(existsSync(join(pd, `${victim}.pack`)), "victim .pack kept intact");
      assert.ok(!existsSync(join(pd, `.sf-stale-pack-${victim}.idx`)), "no quarantined .idx left after rollback");
      assert.ok(!existsSync(join(pd, `.sf-stale-pack-${victim}.pack`)), "no quarantined .pack left");
      assert.ok(
        renames.some(([from, to]) => from.endsWith(`.sf-stale-pack-${victim}.idx`) && to.endsWith(`${victim}.idx`)),
        "expected explicit rollback rename from .sf-stale-pack-<base>.idx back to <base>.idx",
      );
    }

    // 2. `.pack` rename fails AND `.idx` rollback fails -> reports partial failure
    {
      const data = makeTemp("sf-r4-rollback-fail-");
      const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
      for (let i = 0; i < 3; i++) {
        writeFileSync(join(repo, `rbf${i}.txt`), `rbf${i}\n`);
        git(repo, ["add", "."]);
        git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `rbf${i}`]);
        packLoose(repo);
      }
      const pd = packDirOf(repo);
      const victim = packNames(repo)[0]!;
      const renameFile = async (from: string, to: string) => {
        if (from.endsWith(`${victim}.pack`) || from.endsWith(`.sf-stale-pack-${victim}.idx`)) return false;
        try {
          renameSync(from, to);
          return true;
        } catch {
          return false;
        }
      };
      const done = await rollUpPacks(repo, runRepoGit, 60_000, undefined, undefined, renameFile);
      assert.equal(done.ok, false, "must fail when both .pack rename and .idx rollback fail");
      assert.equal(done.stderr, "fatal: could not remove an old pack");
      assert.ok(existsSync(join(pd, `.sf-stale-pack-${victim}.idx`)), "quarantined .idx left for daily sweep");
      assert.ok(existsSync(join(pd, `${victim}.pack`)), "unmoved .pack stays untouched");
    }
  });

  test("P2 (R4): quarantined .sf-stale-pack-* files survive unlink failure, daily sweep reclaims only .sf-stale-pack-* and never touches same-named public pack-*.*", async () => {
    const data = makeTemp("sf-p2-orphan-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    for (let i = 0; i < 3; i++) {
      writeFileSync(join(repo, `p${i}.txt`), `p${i}\n`);
      git(repo, ["add", "."]);
      git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `p${i}`]);
      packLoose(repo);
    }
    const pd = packDirOf(repo);
    const victim = packNames(repo)[0]!;
    if (!existsSync(join(pd, `${victim}.rev`))) writeFileSync(join(pd, `${victim}.rev`), "rev");
    const qIdx = `.sf-stale-pack-${victim}.idx`;
    const qPack = `.sf-stale-pack-${victim}.pack`;
    const qRev = `.sf-stale-pack-${victim}.rev`;
    const remove = async (path: string) => {
      if (path.endsWith(qIdx) || path.endsWith(qPack) || path.endsWith(qRev)) return false;
      rmSync(path, { force: true });
      return true;
    };
    const done = await rollUpPacks(repo, runRepoGit, 60_000, remove);
    assert.equal(done.ok, false, "must report failure when quarantined file unlink fails");
    assert.equal(done.stderr, "fatal: could not remove an old pack");
    assert.ok(!existsSync(join(pd, `${victim}.idx`)), "victim .idx moved out of public namespace");
    assert.ok(!existsSync(join(pd, `${victim}.pack`)), "victim .pack moved out of public namespace");
    assert.ok(!existsSync(join(pd, `${victim}.rev`)), "victim .rev moved out of public namespace");
    assert.ok(existsSync(join(pd, qIdx)), "quarantined .idx kept on disk");
    assert.ok(existsSync(join(pd, qPack)), "quarantined .pack kept on disk");
    assert.ok(existsSync(join(pd, qRev)), "quarantined .rev kept on disk");

    // Simulate concurrent republication (e.g. git index-pack) of the exact same `pack-<hash>.*` in public namespace,
    // plus a fresh (<1d) quarantined file: next-day sweep deletes ONLY day-old `.sf-stale-pack-*` and never touches
    // any `pack-*.*` in Git's public namespace.
    const now = Date.now();
    setMtime(join(pd, qIdx), now - 2 * DAY);
    setMtime(join(pd, qPack), now - 2 * DAY);
    setMtime(join(pd, qRev), now - 2 * DAY);
    writeFileSync(join(pd, `${victim}.idx`), "reborn-idx");
    writeFileSync(join(pd, `${victim}.pack`), "reborn-pack");
    writeFileSync(join(pd, `${victim}.rev`), "reborn-rev");
    setMtime(join(pd, `${victim}.idx`), now - 2 * DAY);
    setMtime(join(pd, `${victim}.pack`), now - 2 * DAY);
    setMtime(join(pd, `${victim}.rev`), now - 2 * DAY);

    const freshBase = "pack-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const freshQIdx = `.sf-stale-pack-${freshBase}.idx`;
    const freshQPack = `.sf-stale-pack-${freshBase}.pack`;
    writeFileSync(join(pd, freshQIdx), "fresh");
    writeFileSync(join(pd, freshQPack), "fresh-pack");
    setMtime(join(pd, freshQIdx), now - HOUR);
    setMtime(join(pd, freshQPack), now - HOUR);

    const gone = await pruneStaleTempPacksIn(repo, now);
    assert.deepEqual(gone, [qIdx, qPack, qRev], `only day-old quarantined files swept: ${gone.join(", ")}`);
    assert.ok(!existsSync(join(pd, qIdx)) && !existsSync(join(pd, qPack)) && !existsSync(join(pd, qRev)), "quarantined files removed");
    assert.ok(
      existsSync(join(pd, `${victim}.idx`)) && existsSync(join(pd, `${victim}.pack`)) && existsSync(join(pd, `${victim}.rev`)),
      "same-named public pack-*.* never touched by sweep",
    );
    assert.ok(existsSync(join(pd, freshQIdx)) && existsSync(join(pd, freshQPack)), "fresh quarantined files (<1d) preserved");
  });

  test("P1 (R2): rollUpPacks fails without deleting any old pack when pack-objects stdout is truncated", async () => {
    const data = makeTemp("sf-r2-p1-trunc-");
    const repo = join(data, "repos", "demo");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    for (let i = 0; i < 3; i++) {
      writeFileSync(join(repo, `t${i}.txt`), `t${i}\n`);
      git(repo, ["add", "."]);
      git(repo, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "commit", "-q", "-m", `t${i}`]);
      packLoose(repo);
    }
    const beforePacks = packNames(repo);
    assert.equal(beforePacks.length, 3);
    const truncGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
      if (args.includes("pack-objects")) {
        const res = await runRepoGit(dir, args, timeoutMs, background, input);
        return { ...res, stdoutTruncated: true };
      }
      return runRepoGit(dir, args, timeoutMs, background, input);
    };
    const done = await rollUpPacks(repo, truncGit, 60_000);
    assert.equal(done.ok, false, "must fail when pack-objects stdout was truncated");
    assert.equal(done.stderr, "fatal: pack-objects output exceeded capture limit");
    for (const base of beforePacks) {
      assert.ok(existsSync(join(packDirOf(repo), `${base}.pack`)), `old pack preserved: ${base}`);
      assert.ok(existsSync(join(packDirOf(repo), `${base}.idx`)), `old idx preserved: ${base}`);
    }
  });

  test("P0 (R2): daily sweep never deletes an ordinary pack-*.pack missing .idx so unique objects stay recoverable via git index-pack", async () => {
    const data = makeTemp("sf-r2-p0-keep-noidx-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    const oid = git(repo, ["hash-object", "-w", "--stdin"], {}, Buffer.from("unique-recoverable-payload\n"));
    git(repo, ["update-ref", "refs/blobs/unique", oid]);
    packLoose(repo);
    const pd = packDirOf(repo);
    const base = packNames(repo).find((b) => git(repo, ["show-index"], {}, readFileSync(join(pd, `${b}.idx`))).includes(oid))!;
    assert.ok(base, "found pack containing unique object");
    writeFileSync(join(pd, `${base}.promisor`), "");
    if (!existsSync(join(pd, `${base}.rev`))) writeFileSync(join(pd, `${base}.rev`), "rev-data");
    rmSync(join(pd, `${base}.idx`));
    const now = Date.now();
    setMtime(join(pd, `${base}.pack`), now - 2 * DAY);
    setMtime(join(pd, `${base}.promisor`), now - 2 * DAY);
    setMtime(join(pd, `${base}.rev`), now - 2 * DAY);

    const gone = await pruneStaleTempPacksIn(repo, now);
    assert.equal(gone.includes(`${base}.pack`), false, "ordinary pack without .idx must never be deleted");
    assert.equal(gone.includes(`${base}.promisor`), false, "ordinary pack .promisor must never be deleted");
    assert.equal(gone.includes(`${base}.rev`), false, "ordinary pack .rev must never be deleted");
    assert.ok(existsSync(join(pd, `${base}.pack`)), ".pack preserved");
    assert.ok(existsSync(join(pd, `${base}.promisor`)), ".promisor preserved");
    assert.ok(existsSync(join(pd, `${base}.rev`)), ".rev preserved");

    git(repo, ["index-pack", join(pd, `${base}.pack`)]);
    const size = git(repo, ["cat-file", "-s", oid], { GIT_NO_LAZY_FETCH: "1" });
    assert.equal(size, String(Buffer.byteLength("unique-recoverable-payload\n")));
  });

  test("P1 (R2): rollUpPacks keeps promisor marking when group 1 output matches an existing non-promisor pack name", async () => {
    const data = makeTemp("sf-r2-p1-crossgroup-");
    const repo = join(data, "repos", "demo");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    const createdPacks: string[] = [];
    for (let i = 0; i < 3; i++) {
      const before = new Set(packNames(repo));
      const oid = git(repo, ["hash-object", "-w", "--stdin"], {}, Buffer.from(`cross-group-blob-${i}\n`));
      git(repo, ["update-ref", `refs/blobs/g${i}`, oid]);
      packLoose(repo);
      const added = packNames(repo).find((b) => !before.has(b))!;
      assert.ok(added, `pack ${i} created`);
      createdPacks.push(added);
    }
    const [packA, packB, packC] = createdPacks as [string, string, string];
    const pd = packDirOf(repo);
    writeFileSync(join(pd, `${packA}.promisor`), "");
    writeFileSync(join(pd, `${packB}.promisor`), "");
    const sortedProm = [packA, packB].sort();
    const abHex = git(
      repo,
      ["pack-objects", "--stdin-packs", "--local", "--delta-base-offset", "--non-empty", "--quiet", join(pd, "pack")],
      { GIT_NO_LAZY_FETCH: "1" },
      Buffer.from(`${sortedProm[0]}.pack\n${sortedProm[1]}.pack\n`),
    ).trim();
    const packAB = `pack-${abHex}`;
    assert.ok(existsSync(join(pd, `${packAB}.pack`)) && existsSync(join(pd, `${packAB}.idx`)), "non-promisor AB pack created");
    assert.ok(!existsSync(join(pd, `${packAB}.promisor`)), "AB starts without .promisor");
    assert.ok(existsSync(join(pd, `${packC}.pack`)), "non-promisor C pack exists");

    const before = objectsByPack(repo);
    assert.ok(before.promisor.size >= 2, "promisor objects before roll-up");

    const done = await rollUpPacks(repo, runRepoGit, 60_000);
    assert.equal(done.ok, true, `rollUpPacks failed: ${done.stderr}`);
    const promisorPacksAfter = packNames(repo).filter((b) => existsSync(join(pd, `${b}.promisor`)));
    assert.ok(promisorPacksAfter.length >= 1, `expected >= 1 promisor pack after roll-up, got ${promisorPacksAfter.length}`);
    const after = objectsByPack(repo);
    assert.deepEqual([...before.promisor].filter((o) => !after.promisor.has(o)), [], "all original promisor objects must stay in a promisor pack");
  });

  test("P2: SHA-256 62-hex loose objects in objects/17 are counted by looseEstimated", async () => {
    const data = makeTemp("sf-p2-sha256-loose-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    mkdirSync(join(repo, ".git", "objects", "17"), { recursive: true });
    for (let i = 0; i < 27; i++) {
      writeFileSync(join(repo, ".git", "objects", "17", i.toString(16).padStart(62, "0")), "");
    }
    let gcs = 0;
    const repoGit: typeof runRepoGit = async (dir, args, timeoutMs, background) => {
      if (args.includes("gc") && args.includes("--auto")) {
        gcs++;
        return { ok: true, stdout: "" };
      }
      return runRepoGit(dir, args, timeoutMs, background);
    };
    await keepAllSharedClonePacks(data, { daily: false, git: repoGit });
    assert.equal(gcs, 1, "27 SHA-256 loose objects in objects/17 (~6912 > 6700) must trigger maintenance");
  });

  test("a whole clone whose gc fails is rolled up, under the memory limits", async () => {
    const data = makeTemp("sf-repo-packs-fallback-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    for (let i = 0; i < 51; i++) {
      writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "");
      writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "");
    }
    const calls: string[][] = [];
    const repoGit: typeof runRepoGit = async (dir, args, timeoutMs, background, input) => {
      if (args.includes("gc") || args.includes("pack-objects") || args.includes("prune-packed")) {
        calls.push(args);
        return { ok: !args.includes("gc"), stdout: "", stderr: "fatal: bad tree object 0123" };
      }
      return runRepoGit(dir, args, timeoutMs, background, input);
    };
    // (whole packs to roll up: an index beside each)
    for (let i = 0; i < 51; i++) writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "");
    await keepAllSharedClonePacks(data, { git: repoGit, failures: new Map() });
    const verbs = calls.map((a) => a.find((x) => x === "gc" || x === "pack-objects" || x === "prune-packed"));
    assert.deepEqual(verbs, ["gc", "pack-objects"], "gc, then the roll-up");
    const rollUp = calls[1]!;
    assert.ok(rollUp.includes("--stdin-packs") && !rollUp.includes("--all") && !rollUp.includes("--revs"), rollUp.join(" "));
    for (const v of ["pack.threads=1", "pack.windowMemory=64m", "core.packedGitWindowSize=16m", "core.packedGitLimit=256m", "core.deltaBaseCacheLimit=32m", "repack.writeBitmaps=false"]) {
      assert.ok(rollUp.includes(v), `${v} in ${rollUp.join(" ")}`);
    }
    assert.ok(REPACK_MEMORY_ARGS.every((a) => rollUp.includes(a)), "REPACK_MEMORY_ARGS given");
  });

  test("loose objects past git's limit start the maintenance on a round within the day", async () => {
    const data = makeTemp("sf-repo-packs-loose-");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), Date.UTC(2026, 10, 26));
    // git's own estimate: objects/17 times 256 (27 of them: past 6700).
    mkdirSync(join(repo, ".git", "objects", "17"), { recursive: true });
    for (let i = 0; i < 27; i++) writeFileSync(join(repo, ".git", "objects", "17", i.toString(16).padStart(38, "0")), "");
    let gcs = 0;
    const repoGit: typeof runRepoGit = async (dir, args, timeoutMs, background) => {
      if (args.includes("gc") && args.includes("--auto")) {
        gcs++;
        return { ok: true, stdout: "" };
      }
      return runRepoGit(dir, args, timeoutMs, background);
    };
    await keepAllSharedClonePacks(data, { git: repoGit });
    assert.equal(gcs, 1, "loose objects past the limit: gc within the day");
  });

  test("a failing clone is kept failing across restarts, told as an error on its third failure and then once a day", async () => {
    const data = makeTemp("sf-repo-packs-persist-");
    const baseNow = 1_800_000_000_000;
    const { clock, adjust } = testClock();
    await adjust(baseNow);
    const repo = initCloneWithRemote(join(data, "repos", "demo"), join(data, "remote.git"), baseNow);
    for (let i = 0; i < 51; i++) {
      writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.pack`), "");
      writeFileSync(join(repo, ".git", "objects", "pack", `pack-${String(i).padStart(40, "0")}.idx`), "");
    }
    let gcs = 0;
    const repoGit: typeof runRepoGit = async (dir, args, timeoutMs, background) => {
      if (args.includes("gc") && args.includes("--auto")) {
        gcs++;
        return { ok: false, stdout: "", stderr: "fatal: bad tree object 0123" };
      }
      if (args.includes("pack-objects") || args.includes("prune-packed")) return { ok: true, stdout: "" };
      return runRepoGit(dir, args, timeoutMs, background);
    };
    const lines: Line[] = [];
    hearLines((l) => lines.push(l));
    const told = () => lines.filter((l) => l.at === "upkeep" && (l.level === "ERROR" || l.message === "git gc --auto failed in shared clone")).map((l) => l.level);
    try {
      const first = new Upkeep({ data, clock, repoGit });
      try {
        await first.run();
      } finally {
        await first.close();
      }
      assert.equal(gcs, 1, "the first round fails");
      // (the station restarts)
      await adjust(HOUR);
      const second = new Upkeep({ data, clock, repoGit });
      try {
        await second.run();
        assert.equal(gcs, 1, "a restart does not run again what failed");
        await adjust(REPO_BRANCHES_EVERY_MS);
        await second.run();
        assert.equal(gcs, 2, "the next day's round tries it again");
      } finally {
        await second.close();
      }
      // Four tries within one day (daily rounds asked of it): the third told as an error, the fourth not.
      const failures = new Map<string, RepoGcFailure>([[realpathSync(repo), { count: 2, firstAt: baseNow, error: "", errorAt: null }]]);
      lines.length = 0;
      const at = baseNow + 3 * DAY;
      await keepAllSharedClonePacks(data, { daily: true, failures, git: repoGit, now: at });
      await keepAllSharedClonePacks(data, { daily: true, failures, git: repoGit, now: at + HOUR });
      assert.deepEqual(told(), ["ERROR"], "third failure: one error, the fourth within the day nothing");
      const error = lines.find((l) => l.level === "ERROR")!;
      assert.equal(error.fields.repo, "demo");
      assert.ok(Number(error.fields.packs) > 50 && error.fields.loose !== undefined && String(error.fields.error).includes("bad tree") && error.fields.since !== undefined, JSON.stringify(error.fields));
      await keepAllSharedClonePacks(data, { daily: true, failures, git: repoGit, now: at + DAY });
      assert.deepEqual(told(), ["ERROR", "ERROR"], "a day later: told again");
      const saved = JSON.parse(readFileSync(join(data, "upkeep-state.json"), "utf8"));
      assert.equal(Object.values(saved.repoGcFailures as Record<string, { count: number }>)[0]!.count, 2, "kept in upkeep-state.json");
    } finally {
      hearLines(null);
    }
  });
});

/// A partial clone of a remote (`promisorPacks` fetches kept as promisor packs) with `localPacks` packs of its own
/// commits, a commit of its own whose new tree is gone (as one git's gc dropped), and a few loose objects.
function partialCloneFixture(dir: string, o: { promisorPacks: number; localPacks: number }) {
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  mkdirSync(seed);
  git(seed, ["init", "-q", "-b", "main"]);
  writeFileSync(join(seed, "a.txt"), "a\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-q", "-m", "base"]);
  git(dir, ["clone", "-q", "--bare", seed, remote]);
  git(remote, ["config", "uploadpack.allowFilter", "true"]);
  const repo = join(dir, "repos", "demo");
  // (git 2.54's auto maintenance repacks geometrically in the background: packs would change under the test)
  const noAuto = ["-c", "gc.auto=0", "-c", "maintenance.auto=false"];
  git(dir, [...noAuto, "clone", "-q", "--filter=blob:none", "--no-local", `file://${remote}`, repo]);
  for (let i = 0; i < o.promisorPacks; i++) {
    writeFileSync(join(seed, `r${i}.txt`), `${i}\n`);
    git(seed, ["add", "."]);
    git(seed, ["commit", "-q", "-m", `r${i}`]);
    git(seed, ["push", "-q", remote, "main"]);
    git(repo, [...noAuto, "-c", "fetch.unpackLimit=1", "fetch", "-q", "origin"]);
  }
  for (let i = 0; i < o.localPacks; i++) {
    writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
    git(repo, ["add", `f${i}.txt`]);
    git(repo, [...noAuto, "commit", "-q", "-m", `c${i}`]);
    packLoose(repo);
  }
  mkdirSync(join(repo, "lost"));
  writeFileSync(join(repo, "lost", "x.txt"), "x\n");
  git(repo, ["add", "lost"]);
  git(repo, [...noAuto, "commit", "-q", "-m", "lost"]);
  const tree = git(repo, ["rev-parse", "HEAD:lost"]);
  rmSync(join(repo, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
  return { repo, noLazy: { GIT_NO_LAZY_FETCH: "1" } };
}

const packDirOf = (repo: string) => join(repo, ".git", "objects", "pack");
/// The loose objects of `repo` into a pack of their own (`git repack` of a recent git may roll packs up itself).
function packLoose(repo: string): void {
  git(repo, ["pack-objects", "-q", join(packDirOf(repo), "pack")], {}, looseOf(repo).join("\n") + "\n");
  git(repo, ["prune-packed"]);
}
const packNames = (repo: string) => readdirSync(packDirOf(repo)).filter((f) => /^pack-[0-9a-f]+\.pack$/.test(f)).map((f) => f.slice(0, -5)).sort();
const looseOf = (repo: string) =>
  readdirSync(join(repo, ".git", "objects")).filter((d) => /^[0-9a-f]{2}$/.test(d)).flatMap((d) => readdirSync(join(repo, ".git", "objects", d)).map((n) => d + n));

/// Every object of the clone, and those in a promisor pack.
function objectsByPack(repo: string): { all: Set<string>; promisor: Set<string> } {
  const noLazy = { GIT_NO_LAZY_FETCH: "1" };
  const all = new Set(git(repo, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], noLazy).split("\n").filter((l) => l !== ""));
  const promisor = new Set<string>();
  for (const b of packNames(repo)) {
    if (!existsSync(join(packDirOf(repo), `${b}.promisor`))) continue;
    for (const line of git(repo, ["show-index"], noLazy, readFileSync(join(packDirOf(repo), `${b}.idx`))).split("\n")) {
      const oid = line.split(" ")[1];
      if (oid) promisor.add(oid);
    }
  }
  return { all, promisor };
}

/// The four settings that keep git from starting gc/maintenance or writing bitmaps by itself in a shared clone, as `git config` reads them.
function noAutoOf(repo: string): Record<string, string> {
  const of = (key: string) => {
    try {
      return git(repo, ["config", "--local", "--get", key]);
    } catch {
      return "";
    }
  };
  return { "gc.auto": of("gc.auto"), "gc.autodetach": of("gc.autodetach"), "maintenance.auto": of("maintenance.auto"), "repack.writebitmaps": of("repack.writebitmaps") };
}
const NO_AUTO = { "gc.auto": "0", "gc.autodetach": "false", "maintenance.auto": "false", "repack.writebitmaps": "false" };

describe("PR B: shared clone local branch cleanup & repo-bundles", () => {
  test("a clone whose .git is broken never reaches the repository the data directory lies in", async () => {
    const outer = makeTemp("repo-outer-");
    git(outer, ["init", "-q", "-b", "main"]);
    git(outer, ["commit", "-q", "--allow-empty", "-m", "outer"]);
    git(outer, ["branch", "outer-side"]);
    ageBranchRef(outer, "outer-side", Date.now() - 30 * DAY);
    const data = join(outer, "data");
    mkdirSync(join(data, "repos", "broken", ".git"), { recursive: true });
    // (git asked of it plainly reads the outer repository: the hazard this guards)
    assert.equal(git(join(data, "repos", "broken"), ["branch", "--list", "outer-side"]).replace("*", "").trim(), "outer-side");
    const refused = await runRepoGit(join(data, "repos", "broken"), ["for-each-ref", "refs/heads"]);
    assert.equal(refused.ok, false, "git looks no higher than the clone");
    assert.equal((await runRepoGit(join(data, "repos", "broken") + "/", ["for-each-ref", "refs/heads"])).ok, false, "named with a trailing slash too");
    await pruneAllRepoBranches(data, Date.now() + 30 * DAY);
    assert.equal(branchExists(outer, "outer-side"), true, "the outer repository's branches are untouched");
    assert.equal(existsSync(join(data, "repo-bundles")), false, "nothing of it bundled");
  });

  test("STORAGE_MANIFEST registers repo-bundles (30d bounded-ephemeral) and isProcessFile matches expected paths", () => {
    const entry = storageEntry("repo-bundles");
    assert.ok(entry);
    assert.equal(entry.class, "bounded-ephemeral");
    assert.equal(entry.maxAgeMs, REPO_BUNDLE_MS);
    assert.equal(REPO_IDLE_MS, 3 * DAY);

    for (const p of [
      ".agent/notes.md",
      "scratch/x.md",
      "sub/scratchpad/foo.ts",
      "tmp/a.txt",
      ".tmp/b.json",
      "HANDOFF.md",
      "handoff-2026.txt",
      "NOTES_1.json",
      "REPORT.log",
      "debug/server.log",
      "worklog_final.md",
    ]) {
      assert.equal(isProcessFile(p), true, `expected process file: ${p}`);
    }
    for (const p of [".claude/CLAUDE.md", ".codex/config.toml", "docs/design.md", "src/a.ts", "README.md"]) {
      assert.equal(isProcessFile(p), false, `expected non-process file: ${p}`);
    }
  });

  test("pruneAllRepoBranches deletes a/b/c/d & 15d stale-bundled branches and preserves all protected/recent/diverged branches", async () => {
    const data = makeTemp("sf-branch-clean-data-");
    const remotes = makeTemp("sf-branch-clean-rem-");
    const outside = makeTemp("sf-branch-clean-out-");
    const now = Date.now();

    const bare = join(remotes, "demo.git");
    const repo = initCloneWithRemote(join(data, "repos", "demo"), bare, now);

    // Symlinked external repo in <data>/repos -> MUST NOT be touched
    const extBare = join(remotes, "ext.git");
    const extRepo = initCloneWithRemote(join(outside, "ext-repo"), extBare, now);
    git(extRepo, ["branch", "ext-on-remote", "main"]);
    ageBranchRef(extRepo, "ext-on-remote", now - 2 * DAY);
    symlinkSync(extRepo, join(data, "repos", "linked-ext"));

    // --- Branches that MUST BE DELETED ---

    // (a) Tip already on remote
    git(repo, ["checkout", "-b", "a-on-remote", "main"]);
    writeFileSync(join(repo, "a.txt"), "on remote\n");
    git(repo, ["add", "a.txt"]);
    git(repo, ["commit", "-m", "a"], { GIT_AUTHOR_DATE: isoSec(now - 5 * DAY), GIT_COMMITTER_DATE: isoSec(now - 5 * DAY) });
    git(repo, ["push", "origin", "a-on-remote"]);
    git(repo, ["checkout", "main"]);
    ageBranchRef(repo, "a-on-remote", now - 2 * DAY);

    // (b) Cherry-picked onto origin/main (`git cherry` has no '+')
    git(repo, ["checkout", "-b", "b-cherry", "main"]);
    writeFileSync(join(repo, "cherry.txt"), "cherry content\n");
    git(repo, ["add", "cherry.txt"]);
    git(repo, ["commit", "-m", "cherry patch"], { GIT_AUTHOR_DATE: isoSec(now - 5 * DAY), GIT_COMMITTER_DATE: isoSec(now - 5 * DAY) });
    const cherrySha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", cherrySha]);
    git(repo, ["push", "origin", "main"]);
    ageBranchRef(repo, "b-cherry", now - 2 * DAY);

    // (c) Squash-merged onto origin/main (`merge-tree` equals origin/main^{tree})
    git(repo, ["checkout", "-b", "c-squash", "main"]);
    writeFileSync(join(repo, "sq1.txt"), "part 1\n");
    git(repo, ["add", "sq1.txt"]);
    git(repo, ["commit", "-m", "sq1"], { GIT_AUTHOR_DATE: isoSec(now - 5 * DAY), GIT_COMMITTER_DATE: isoSec(now - 5 * DAY) });
    writeFileSync(join(repo, "sq2.txt"), "part 2\n");
    git(repo, ["add", "sq2.txt"]);
    git(repo, ["commit", "-m", "sq2"], { GIT_AUTHOR_DATE: isoSec(now - 5 * DAY), GIT_COMMITTER_DATE: isoSec(now - 5 * DAY) });
    git(repo, ["checkout", "main"]);
    git(repo, ["merge", "--squash", "c-squash"]);
    git(repo, ["commit", "-m", "squash c"], { GIT_AUTHOR_DATE: isoSec(now - 4 * DAY), GIT_COMMITTER_DATE: isoSec(now - 4 * DAY) });
    git(repo, ["push", "origin", "main"]);
    ageBranchRef(repo, "c-squash", now - 2 * DAY);

    // (d1) Process-files-only branch (scratch/x.md + HANDOFF.md)
    git(repo, ["checkout", "-b", "d-process-only", "main"]);
    mkdirSync(join(repo, "scratch"), { recursive: true });
    writeFileSync(join(repo, "scratch", "x.md"), "scratch\n");
    writeFileSync(join(repo, "HANDOFF.md"), "handoff\n");
    git(repo, ["add", "scratch/x.md", "HANDOFF.md"]);
    git(repo, ["commit", "-m", "process only"], { GIT_AUTHOR_DATE: isoSec(now - 3 * DAY), GIT_COMMITTER_DATE: isoSec(now - 3 * DAY) });
    git(repo, ["checkout", "main"]);
    ageBranchRef(repo, "d-process-only", now - 2 * DAY);

    // (d2) Empty commit branch
    git(repo, ["checkout", "-b", "d-empty", "main"]);
    git(repo, ["commit", "--allow-empty", "-m", "empty"], { GIT_AUTHOR_DATE: isoSec(now - 3 * DAY), GIT_COMMITTER_DATE: isoSec(now - 3 * DAY) });
    git(repo, ["checkout", "main"]);
    ageBranchRef(repo, "d-empty", now - 2 * DAY);

    // (7) 15-day-old unpushed branch without same-named remote -> bundle + verify + delete
    git(repo, ["checkout", "-b", "stale-15d", "main"]);
    writeFileSync(join(repo, "stale.ts"), "export const stale = 15;\n");
    git(repo, ["add", "stale.ts"]);
    git(repo, ["commit", "-m", "stale work"], { GIT_AUTHOR_DATE: isoSec(now - 15 * DAY), GIT_COMMITTER_DATE: isoSec(now - 15 * DAY) });
    const stale15Sha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "main"]);
    ageBranchRef(repo, "stale-15d", now - 15 * DAY);

    // --- Branches that MUST BE PRESERVED ---

    // Live worktree branch
    const liveWt = join(data, "sessions", "cl", "live", "workspace", "wt-live");
    mkdirSync(dirname(liveWt), { recursive: true });
    git(repo, ["worktree", "add", "-b", "keep-wt-live", liveWt, "main"]);
    ageBranchRef(repo, "keep-wt-live", now - 10 * DAY);

    // Locked worktree whose target dir is already gone
    const lockedWt = join(data, "sessions", "cl", "locked", "workspace", "wt-locked");
    mkdirSync(dirname(lockedWt), { recursive: true });
    git(repo, ["worktree", "add", "-b", "keep-wt-locked", lockedWt, "main"]);
    rmSync(lockedWt, { recursive: true, force: true });
    writeFileSync(join(repo, ".git", "worktrees", "wt-locked", "locked"), "archived\n");
    ageBranchRef(repo, "keep-wt-locked", now - 10 * DAY);

    // Too fresh (<24h) class-a branch (keeps its real fresh reflog at `now`)
    git(repo, ["branch", "keep-fresh-a", "main"]);

    // 13-day-old unpushed branch (< 14d)
    git(repo, ["checkout", "-b", "keep-unpushed-13d", "main"]);
    writeFileSync(join(repo, "recent13.ts"), "export const recent = 13;\n");
    git(repo, ["add", "recent13.ts"]);
    git(repo, ["commit", "-m", "13d work"], { GIT_AUTHOR_DATE: isoSec(now - 13 * DAY), GIT_COMMITTER_DATE: isoSec(now - 13 * DAY) });
    git(repo, ["checkout", "main"]);
    ageBranchRef(repo, "keep-unpushed-13d", now - 13 * DAY);

    // 15-day-old branch where remote has same-named branch with DIFFERENT content
    git(repo, ["checkout", "-b", "keep-diverged-15d", "main"]);
    writeFileSync(join(repo, "div.ts"), "remote version\n");
    git(repo, ["add", "div.ts"]);
    git(repo, ["commit", "-m", "remote div"], { GIT_AUTHOR_DATE: isoSec(now - 16 * DAY), GIT_COMMITTER_DATE: isoSec(now - 16 * DAY) });
    git(repo, ["push", "origin", "keep-diverged-15d"]);
    writeFileSync(join(repo, "div.ts"), "local diverged version\n");
    git(repo, ["add", "div.ts"]);
    git(repo, ["commit", "-m", "local div"], { GIT_AUTHOR_DATE: isoSec(now - 15 * DAY), GIT_COMMITTER_DATE: isoSec(now - 15 * DAY) });
    git(repo, ["checkout", "main"]);
    ageBranchRef(repo, "keep-diverged-15d", now - 15 * DAY);

    // Unpushed branch modifying src/a.ts + HANDOFF.md
    git(repo, ["checkout", "-b", "keep-mixed-src", "main"]);
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(repo, "HANDOFF.md"), "handoff\n");
    git(repo, ["add", "src/a.ts", "HANDOFF.md"]);
    git(repo, ["commit", "-m", "mixed"], { GIT_AUTHOR_DATE: isoSec(now - 3 * DAY), GIT_COMMITTER_DATE: isoSec(now - 3 * DAY) });
    git(repo, ["checkout", "main"]);
    ageBranchRef(repo, "keep-mixed-src", now - 2 * DAY);

    // Active clone in progress skips entire pass
    const skipped = await pruneAllRepoBranches(data, now, { clonesActive: () => true });
    assert.deepEqual(skipped, []);
    assert.equal(branchExists(repo, "a-on-remote"), true, "active clone skipped entire pass");

    // Track `git gc --auto` invocations
    let gcCalls = 0;
    const summaries = await pruneAllRepoBranches(data, now, {
      git: (dir, args, timeoutMs) => {
        if (args.includes("gc") && args.includes("--auto")) gcCalls++;
        return runRepoGit(dir, args, timeoutMs);
      },
    });
    assert.equal(summaries.length, 1);
    assert.equal(gcCalls, 0, "branch cleanup runs no gc: the upkeep round's keepAllSharedClonePacks does");
    const s = summaries[0]!;
    // Deleted branches are gone
    for (const gone of ["a-on-remote", "b-cherry", "c-squash", "d-process-only", "d-empty", "stale-15d"]) {
      assert.equal(branchExists(repo, gone), false, `expected deleted: ${gone}`);
    }

    // Protected / preserved branches remain (including main HEAD and symlinked external repo)
    for (const kept of ["main", "keep-wt-live", "keep-wt-locked", "keep-fresh-a", "keep-unpushed-13d", "keep-diverged-15d", "keep-mixed-src"]) {
      assert.equal(branchExists(repo, kept), true, `expected preserved: ${kept}`);
    }
    assert.equal(branchExists(extRepo, "ext-on-remote"), true, "symlinked external repo untouched");

    assert.equal(s.deletedRemote, 1);
    assert.equal(s.deletedCherry, 1);
    assert.equal(s.deletedMerged, 2); // c-squash + d-empty (merge-tree == default tree)
    assert.equal(s.deletedProcessOnly, 1);
    assert.equal(s.deletedStaleBundled, 1);
    assert.ok(s.bundlePath && existsSync(s.bundlePath), "bundle created");

    // Verify bundle, manifest .txt, and round-trip restore of stale-15d SHA
    git(repo, ["bundle", "verify", s.bundlePath!]);
    const txtPath = s.bundlePath!.replace(/\.bundle$/, ".txt");
    assert.ok(existsSync(txtPath), "bundle manifest .txt exists");
    const manifest = readFileSync(txtPath, "utf8");
    assert.ok(manifest.includes(`stale-15d ${stale15Sha}`), `manifest lists branch + sha: ${manifest}`);
    assert.ok(manifest.includes("git fetch "), "manifest includes restore command");
    git(repo, ["fetch", s.bundlePath!, "refs/heads/*:refs/heads/*"]);
    assert.equal(git(repo, ["rev-parse", "refs/heads/stale-15d"]), stale15Sha, "restored exact SHA from bundle");
    // Clean up restored branch for a 2nd pass
    git(repo, ["branch", "-D", "stale-15d"]);
    gcCalls = 0;
    await pruneAllRepoBranches(data, now, {
      git: (dir, args, timeoutMs) => {
        if (args.includes("gc") && args.includes("--auto")) gcCalls++;
        return runRepoGit(dir, args, timeoutMs);
      },
    });
    assert.equal(gcCalls, 0, "branch cleanup runs no gc");
  });

  test("bundle create failure preserves entire stale batch and leaves no partial bundle", async () => {
    const data = makeTemp("sf-bundle-fail-data-");
    const remotes = makeTemp("sf-bundle-fail-rem-");
    const now = 1_800_000_000_000;
    const repo = initCloneWithRemote(join(data, "repos", "bf"), join(remotes, "bf.git"), now);

    git(repo, ["checkout", "-b", "stale-fail", "main"]);
    writeFileSync(join(repo, "f.ts"), "export const f = 1;\n");
    git(repo, ["add", "f.ts"]);
    git(repo, ["commit", "-m", "stale fail"], { GIT_AUTHOR_DATE: isoSec(now - 20 * DAY), GIT_COMMITTER_DATE: isoSec(now - 20 * DAY) });
    git(repo, ["checkout", "main"]);
    ageBranchRef(repo, "stale-fail", now - 20 * DAY);

    const summaries = await pruneAllRepoBranches(data, now, {
      git: async (dir, args, timeoutMs) => {
        if (args[0] === "bundle" && args[1] === "create") {
          writeFileSync(args[2]!, "partial");
          return { ok: false, stdout: "" };
        }
        return runRepoGit(dir, args, timeoutMs);
      },
    });
    assert.equal(summaries[0]!.deletedStaleBundled, 0);
    assert.equal(branchExists(repo, "stale-fail"), true, "stale branch preserved on bundle create failure");
    const bundleDir = join(data, "repo-bundles", "bf");
    const left = existsSync(bundleDir) ? readdirSync(bundleDir) : [];
    assert.deepEqual(left, [], "partial bundle file removed");
  });

  test("Upkeep expires 31d repo-bundles, preserves 29d bundles, and runs repo branch cleanup at most once per day", async () => {
    const data = makeTemp("sf-upkeep-bundles-");
    const remotes = makeTemp("sf-upkeep-bundles-rem-");
    const baseNow = 1_800_000_000_000;
    const { clock, adjust } = testClock();
    await adjust(baseNow);

    const repo = initCloneWithRemote(join(data, "repos", "daily"), join(remotes, "daily.git"), baseNow);
    git(repo, ["branch", "old-a", "main"]);
    ageBranchRef(repo, "old-a", baseNow - 2 * DAY);

    const bDirOld = join(data, "repo-bundles", "gone-clone");
    const bDirFresh = join(data, "repo-bundles", "keep-clone");
    mkdirSync(bDirOld, { recursive: true });
    mkdirSync(bDirFresh, { recursive: true });
    const oldBundle = join(bDirOld, "2026-10-01T00-00-00Z.bundle");
    const oldTxt = join(bDirOld, "2026-10-01T00-00-00Z.txt");
    const freshBundle = join(bDirFresh, "2026-11-01T00-00-00Z.bundle");
    const freshTxt = join(bDirFresh, "2026-11-01T00-00-00Z.txt");
    writeFileSync(oldBundle, "old");
    writeFileSync(oldTxt, "old");
    writeFileSync(freshBundle, "fresh");
    writeFileSync(freshTxt, "fresh");
    setMtime(oldBundle, baseNow - 31 * DAY);
    setMtime(oldTxt, baseNow - 31 * DAY);
    setMtime(freshBundle, baseNow - 29 * DAY);
    setMtime(freshTxt, baseNow - 29 * DAY);

    const upkeep = new Upkeep({ data, clock });
    try {
      await upkeep.run();
      assert.equal(branchExists(repo, "old-a"), false, "1st round pruned old-a");
      assert.ok(!existsSync(oldBundle), "31d bundle deleted");
      assert.ok(!existsSync(oldTxt), "31d manifest deleted");
      assert.ok(!existsSync(bDirOld), "empty bundle subdir removed");
      assert.ok(existsSync(freshBundle), "29d bundle preserved");
      assert.ok(existsSync(freshTxt), "29d manifest preserved");

      // Create another eligible branch and run again 1 hour later -> skipped due to REPO_BRANCHES_EVERY_MS (24h)
      await adjust(HOUR);
      git(repo, ["branch", "second-a", "main"]);
      ageBranchRef(repo, "second-a", baseNow - 2 * DAY);
      await upkeep.run();
      assert.equal(branchExists(repo, "second-a"), true, "2nd round within 24h does not re-run branch cleanup");

      // Advance past 24h -> runs again and deletes second-a
      await adjust(REPO_BRANCHES_EVERY_MS);
      await upkeep.run();
      assert.equal(branchExists(repo, "second-a"), false, "round after 24h prunes second-a");
    } finally {
      await upkeep.close();
    }
  });
});

describe("PR B: relieveRepos relaxation (3d idle, process-file untracked, stale-branch bundling)", () => {
  test("relieveRepos reclaims clones with merged+15d stale branches (bundling first), process-only untracked, and >=3d idle", async () => {
    const baseNow = 1_800_000_000_000;
    const { clock, adjust } = testClock();
    await adjust(baseNow);
    const rig = new Rig({ clock });
    const remotesDir = makeTemp("sf-relieve-b-rem-");
    try {
      const reposDir = join(rig.dir, "repos");
      mkdirSync(reposDir, { recursive: true });
      const idle4d = baseNow - 4 * DAY;
      const idle2d = baseNow - 2 * DAY;

      // 1. Clone with a merged branch + a 15d stale unpushed branch (idle 4d) -> SHOULD BE RECLAIMED (stale bundled first!)
      const mergedAndStale = initCloneWithRemote(join(reposDir, "merged-and-stale"), join(remotesDir, "ms.git"), baseNow);
      git(mergedAndStale, ["checkout", "-b", "stale-15d", "main"]);
      writeFileSync(join(mergedAndStale, "s.ts"), "export const s = 1;\n");
      git(mergedAndStale, ["add", "s.ts"]);
      git(mergedAndStale, ["commit", "-m", "stale 15d"], { GIT_AUTHOR_DATE: isoSec(baseNow - 15 * DAY), GIT_COMMITTER_DATE: isoSec(baseNow - 15 * DAY) });
      const staleSha = git(mergedAndStale, ["rev-parse", "HEAD"]);
      git(mergedAndStale, ["checkout", "main"]);
      ageBranchRef(mergedAndStale, "stale-15d", baseNow - 15 * DAY);
      git(mergedAndStale, ["remote", "set-url", "origin", "https://github.com/example/ms.git"]);
      setRepoMtime(mergedAndStale, idle4d);

      // 2. Clone with a 13d unpushed branch (idle 4d) -> MUST NOT be reclaimed
      const unpushed13d = initCloneWithRemote(join(reposDir, "unpushed-13d"), join(remotesDir, "u13.git"), baseNow);
      git(unpushed13d, ["checkout", "-b", "wip-13d", "main"]);
      writeFileSync(join(unpushed13d, "w.ts"), "export const w = 13;\n");
      git(unpushed13d, ["add", "w.ts"]);
      git(unpushed13d, ["commit", "-m", "wip 13d"], { GIT_AUTHOR_DATE: isoSec(baseNow - 13 * DAY), GIT_COMMITTER_DATE: isoSec(baseNow - 13 * DAY) });
      git(unpushed13d, ["checkout", "main"]);
      ageBranchRef(unpushed13d, "wip-13d", baseNow - 13 * DAY);
      git(unpushed13d, ["remote", "set-url", "origin", "https://github.com/example/u13.git"]);
      setRepoMtime(unpushed13d, idle4d);

      // 3. Clone with untracked scratch/notes.md ONLY (idle 4d) -> SHOULD BE RECLAIMED
      const processUntracked = initCloneWithRemote(join(reposDir, "process-untracked"), join(remotesDir, "pu.git"), baseNow);
      mkdirSync(join(processUntracked, "scratch"), { recursive: true });
      writeFileSync(join(processUntracked, "scratch", "notes.md"), "temp notes\n");
      git(processUntracked, ["remote", "set-url", "origin", "https://github.com/example/pu.git"]);
      setRepoMtime(processUntracked, idle4d);

      // 4. Clone with untracked src/new.ts (idle 4d) -> MUST NOT be reclaimed
      const realUntracked = initCloneWithRemote(join(reposDir, "real-untracked"), join(remotesDir, "ru.git"), baseNow);
      mkdirSync(join(realUntracked, "src"), { recursive: true });
      writeFileSync(join(realUntracked, "src", "new.ts"), "export const n = 1;\n");
      git(realUntracked, ["remote", "set-url", "origin", "https://github.com/example/ru.git"]);
      setRepoMtime(realUntracked, idle4d);

      // 5. Clone idle 2 days (< 3d) -> MUST NOT be reclaimed
      const idle2 = initCloneWithRemote(join(reposDir, "idle-2d"), join(remotesDir, "i2.git"), baseNow);
      git(idle2, ["remote", "set-url", "origin", "https://github.com/example/i2.git"]);
      setRepoMtime(idle2, idle2d);

      // 6. Clone idle 4 days (>= 3d) -> SHOULD BE RECLAIMED
      const idle4 = initCloneWithRemote(join(reposDir, "idle-4d"), join(remotesDir, "i4.git"), baseNow);
      git(idle4, ["remote", "set-url", "origin", "https://github.com/example/i4.git"]);
      setRepoMtime(idle4, idle4d);

      // 7. Clone with an unpushed local tag pointing to a commit not on any remote (idle 4d) -> MUST NOT be reclaimed
      const unpushedTag = initCloneWithRemote(join(reposDir, "unpushed-tag"), join(remotesDir, "utag.git"), baseNow);
      git(unpushedTag, ["checkout", "--detach", "HEAD"]);
      writeFileSync(join(unpushedTag, "tag.ts"), "export const t = 1;\n");
      git(unpushedTag, ["add", "tag.ts"]);
      git(unpushedTag, ["commit", "-m", "tagged commit"], { GIT_AUTHOR_DATE: isoSec(baseNow - 20 * DAY), GIT_COMMITTER_DATE: isoSec(baseNow - 20 * DAY) });
      git(unpushedTag, ["tag", "v0.1-local"]);
      git(unpushedTag, ["checkout", "main"]);
      git(unpushedTag, ["remote", "set-url", "origin", "https://github.com/example/utag.git"]);
      setRepoMtime(unpushedTag, idle4d);

      const removed = await relieveRepos(rig.hub, () => DISK_LOW_BYTES - 1, DISK_LOW_BYTES, { full: true });
      assert.deepEqual(removed.sort(), ["idle-4d", "merged-and-stale", "process-untracked"]);

      assert.ok(!existsSync(mergedAndStale), "merged-and-stale reclaimed");
      assert.ok(!existsSync(processUntracked), "process-untracked reclaimed");
      assert.ok(!existsSync(idle4), "idle-4d reclaimed");
      assert.ok(existsSync(unpushed13d), "unpushed-13d preserved");
      assert.ok(existsSync(realUntracked), "real-untracked preserved");
      assert.ok(existsSync(idle2), "idle-2d preserved");
      assert.ok(existsSync(unpushedTag), "unpushed local tag clone preserved");

      // Stale branch from merged-and-stale was archived into <data>/repo-bundles/merged-and-stale/ before deletion!
      const bDir = join(rig.dir, "repo-bundles", "merged-and-stale");
      assert.ok(existsSync(bDir), "bundle dir created before clone deletion");
      const files = readdirSync(bDir);
      const bundle = files.find((f) => f.endsWith(".bundle"));
      const txt = files.find((f) => f.endsWith(".txt"));
      assert.ok(bundle && txt, `expected .bundle and .txt in ${bDir}, got ${files.join(", ")}`);
      assert.ok(readFileSync(join(bDir, txt!), "utf8").includes(`stale-15d ${staleSha}`));
    } finally {
      await rig.close();
    }
  });

  test("P0: multi-level <data>/repos discovery, single-segment %2F repo-bundles, and GC round budget cursor", async () => {
    const data = makeTemp("sf-nested-repos-");
    const remotes = makeTemp("sf-nested-rem-");
    const now = 1_800_000_000_000;

    // Depth 1 (`flat`), depth 2 (`AFK-surf/monoid`), depth 4 (`gh/org/team/deep4`), depth 5 (`a/b/c/d/too-deep` ignored)
    const flatRepo = initCloneWithRemote(join(data, "repos", "flat"), join(remotes, "flat.git"), now);
    const orgRepo = initCloneWithRemote(join(data, "repos", "AFK-surf", "monoid"), join(remotes, "monoid.git"), now);
    const deep4Repo = initCloneWithRemote(join(data, "repos", "gh", "org", "team", "deep4"), join(remotes, "deep4.git"), now);
    initCloneWithRemote(join(data, "repos", "a", "b", "c", "d", "too-deep"), join(remotes, "deep5.git"), now);

    // `.git` file (worktree) and bare repo (`HEAD` + `objects/`) under `repos/` must be skipped without descending
    const wtFileDir = join(data, "repos", "AFK-surf", "wt-link");
    mkdirSync(join(wtFileDir, "sub", ".git"), { recursive: true });
    writeFileSync(join(wtFileDir, ".git"), "gitdir: /tmp/nowhere\n");
    const bareDir = join(data, "repos", "AFK-surf", "bare.git");
    mkdirSync(bareDir, { recursive: true });
    git(bareDir, ["init", "--bare"]);
    mkdirSync(join(bareDir, "nested", ".git"), { recursive: true });

    const discovered = await listSharedClones(data);
    assert.deepEqual(
      discovered.map((c) => c.name),
      ["flat", "AFK-surf/monoid", "gh/org/team/deep4"],
      "discovers depth 1..4 clones deterministically while skipping depth 5, .git files, and bare repos",
    );

    // Stale worktree registration inside nested `AFK-surf/monoid` is pruned by `pruneRepoWorktrees`
    mkdirSync(join(data, "sessions"), { recursive: true });
    const goneWtAdmin = join(orgRepo, ".git", "worktrees", "wt-nested-gone");
    mkdirSync(goneWtAdmin, { recursive: true });
    writeFileSync(join(goneWtAdmin, "gitdir"), `${join(data, "sessions", "chat", "s1", "wt", ".git")}\n`);
    const prunedWts = await pruneRepoWorktrees(data);
    assert.deepEqual(prunedWts, ["AFK-surf/monoid/wt-nested-gone"]);

    // 15d stale unpushed branch in nested `AFK-surf/monoid` bundles into `<data>/repo-bundles/AFK-surf%2Fmonoid/`
    git(orgRepo, ["checkout", "-b", "nested-stale-15d", "main"]);
    writeFileSync(join(orgRepo, "nested.ts"), "export const nested = 1;\n");
    git(orgRepo, ["add", "nested.ts"]);
    git(orgRepo, ["commit", "-m", "nested stale"], {
      GIT_AUTHOR_DATE: isoSec(now - 15 * DAY),
      GIT_COMMITTER_DATE: isoSec(now - 15 * DAY),
    });
    const nestedStaleSha = git(orgRepo, ["rev-parse", "HEAD"]);
    git(orgRepo, ["checkout", "main"]);
    ageBranchRef(orgRepo, "nested-stale-15d", now - 15 * DAY);

    const summaries = await pruneAllRepoBranches(data, now);
    const orgSum = summaries.find((s) => s.repo === "AFK-surf/monoid");
    assert.ok(orgSum, "pruneAllRepoBranches visited nested AFK-surf/monoid");
    assert.equal(orgSum!.deletedStaleBundled, 1);
    const expectedBundleDir = join(data, "repo-bundles", repoBundleKey("AFK-surf/monoid"));
    assert.ok(repoBundleKey("AFK-surf/monoid").startsWith(".r-AFK-surf_monoid~"), "nested key uses .r- namespace");
    assert.equal(repoBundleKey("AFK-surf%2Fmonoid"), "AFK-surf%2Fmonoid", "legacy single-segment literal %2F unchanged");
    assert.notEqual(repoBundleKey("AFK-surf/monoid"), repoBundleKey("AFK-surf%2Fmonoid"), "zero collision with legacy %2F");
    assert.ok(existsSync(expectedBundleDir), "single-segment encoded bundle dir created");
    const txtPath = orgSum!.bundlePath!.replace(/\.bundle$/, ".txt");
    const manifest = readFileSync(txtPath, "utf8");
    assert.ok(manifest.startsWith("# Clone: AFK-surf/monoid\n"), `manifest records original clone path: ${manifest}`);
    git(orgRepo, ["fetch", orgSum!.bundlePath!, "refs/heads/*:refs/heads/*"]);
    assert.equal(git(orgRepo, ["rev-parse", "refs/heads/nested-stale-15d"]), nestedStaleSha);
    git(orgRepo, ["branch", "-D", "nested-stale-15d"]);

    // Expiry removes expired `.bundle`/`.txt` and removes empty `AFK-surf%2Fmonoid` via non-recursive `rmdir`
    setMtime(orgSum!.bundlePath!, now - 31 * DAY);
    setMtime(txtPath, now - 31 * DAY);
    const expired = await pruneExpiredRepoBundles(data, now);
    assert.equal(expired.length, 2);
    assert.equal(existsSync(expectedBundleDir), false, "empty encoded bundle dir removed");

    // `keepAllSharedClonePacks`: Pass 1 configures ALL 3 clones even when Pass 2 `roundBudgetMs` stops after 1 GC,
    // and `cursor` resumes at clone #2 on the next round!
    let fakeWall = 1000;
    const gcOrder: string[] = [];
    const cursor = { index: 0 };
    await keepAllSharedClonePacks(data, {
      daily: true,
      now,
      cursor,
      roundBudgetMs: 100,
      elapsedMs: () => fakeWall,
      git: async (dir, args, timeoutMs) => {
        if (args.includes("gc") && args.includes("--auto")) {
          gcOrder.push(dir);
          fakeWall += 150; // exceed 100ms roundBudgetMs after 1st GC!
          return { ok: true, stdout: "" };
        }
        return runRepoGit(dir, args, timeoutMs);
      },
    });
    assert.equal(gcOrder.length, 1, "Pass 2 respected roundBudgetMs after 1 GC");
    assert.equal(cursor.index, 1, "cursor advanced to next clone");
    // Yet ALL 3 clones received Pass 1 `gc.auto=0`!
    for (const r of [flatRepo, orgRepo, deep4Repo]) {
      assert.equal(git(r, ["config", "--local", "--get", "gc.auto"]), "0", `Pass 1 configured ${r}`);
    }

    // Round 2 resumes from `cursor.index === 1` (`AFK-surf/monoid`)!
    await keepAllSharedClonePacks(data, {
      daily: true,
      now,
      cursor,
      roundBudgetMs: 100,
      elapsedMs: () => fakeWall,
      git: async (dir, args, timeoutMs) => {
        if (args.includes("gc") && args.includes("--auto")) {
          gcOrder.push(dir);
          fakeWall += 150;
          return { ok: true, stdout: "" };
        }
        return runRepoGit(dir, args, timeoutMs);
      },
    });
    assert.equal(gcOrder.length, 2);
    assert.notEqual(gcOrder[0], gcOrder[1], "round-robin cursor advanced to second clone instead of starving behind first");
  });
});
