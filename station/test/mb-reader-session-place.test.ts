// A file a session's message names, read by the reader (stillfail-pion; read/pool.ts MOVED)
// as the worker reads it (read/sessions.ts `sessionPlace`), on the same directories: absolute, under the working
// directory, `~/`, found by the end of its path in a repository there (`...` and `…` for any directories, a directory
// of one, the shortest of several) or in the station's clones (the one last fetched), through links (into the session's
// directories and out of them), in the agents' home, outside every root, in a folder macOS protects, not there, a
// session not there, and what is no path; in both languages.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { Store } from "../src/store/store.ts";
import { REFERENCE, readersOf } from "./reference.ts";

const binary = pionBinary();
const put = (path: string, text = "x") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const repo = (dir: string, files: string[]) => {
  for (const f of files) put(join(dir, f), f);
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
};

test("the reader finds a file a session names as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-session-place-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ agentHome: "agents-home" }));
  const w = join(data, "w");
  const cwd = join(w, "sub");
  repo(join(w, "cue"), ["apps/x/lib/ifc/a.ex", "apps/y/lib/ifc/a.ex", "apps/x/lib/b.md", "docs/pic.PNG", "data.json", "lib/ifc/a.ex"]);
  repo(join(w, "two", "deep"), ["deep/only.txt"]);
  put(join(cwd, "here.txt"));
  put(join(w, "notes.md"), "# notes");
  mkdirSync(join(w, "node_modules", "pkg"), { recursive: true });
  repo(join(w, "node_modules", "pkg"), ["hidden.ts"]);
  // the station's clones: two with the same file, the one fetched later named longer
  repo(join(data, "repos", "a"), ["src/main.ts"]);
  repo(join(data, "repos", "new"), ["src/main.ts"]);
  // (when each was last touched is the newest of its FETCH_HEAD, HEAD and index, reference/sessions.ts `touched`: all
  // three set, so the order is these and not the clock's at `git init` and `git add`, which can tick the same between
  // the two repositories, the shorter path then taken)
  for (const [name, at] of [["a", 1000], ["new", 2000]] as const) {
    put(join(data, "repos", name, ".git", "FETCH_HEAD"), "");
    for (const f of ["FETCH_HEAD", "HEAD", "index"]) utimesSync(join(data, "repos", name, ".git", f), at, at);
  }
  put(join(data, "agents-home", "MEMORY.md"), "memory");
  const away = mkdtempSync(join(tmpdir(), "mb-reader-place-away-"));
  put(join(away, "secret.txt"));
  symlinkSync(join(away, "secret.txt"), join(w, "out-link"));
  symlinkSync(join(w, "notes.md"), join(cwd, "in-link.md"));
  symlinkSync("../notes.md", join(cwd, "rel-link.md"));
  store.insertSession({ key: "s", connect: "ember", runtime: "claude", profile: "own", workspace: w, cwd, token: "s", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  store.insertSession({ key: "plain", connect: "ember", runtime: "claude", profile: "own", workspace: w, token: "p", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  const paths: unknown[] = [
    join(w, "notes.md"), "here.txt", "  here.txt  ", "../notes.md", "ifc/a.ex", "lib/ifc/a.ex", "apps/.../a.ex", "apps/…/b.md", "x/lib",
    "deep/only.txt", "only.txt", "hidden.ts", "src/main.ts", "main.ts", "nothing/at/all.ts", "docs/pic.PNG", "data.json", w, cwd,
    join(cwd, "in-link.md"), "rel-link.md", join(w, "out-link"), join(away, "secret.txt"), join(data, "agents-home", "MEMORY.md"),
    "~/surely-not-here-mb", "~", "", "   ", "a\0b", join(homedir(), "Documents", "none.txt"), "/Volumes/none/x", "/", "..", ".",
    join(w, "cue", "apps", "x", "lib"), 7, null, undefined,
  ];
  const worker = new Readers(data, 1, REFERENCE);
  const program = readersOf(data, binary);
  const read = (r: Readers, args: unknown, lang: "zh" | "en") => r.read("sessionPlace", args, lang).then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const all = async (r: Readers) => {
    const out: unknown[] = [];
    for (const lang of ["zh", "en", undefined] as const)
      for (const key of ["s", "plain"]) for (const path of paths) out.push(await read(r, { key, path, lang }, lang ?? "zh"));
    out.push(await read(r, { key: "missing", path: "here.txt", lang: "en" }, "en"));
    return out;
  };
  try {
    const first = await all(program);
    assert.deepEqual(first, await all(worker));
    // again: from the listings each keeps
    assert.deepEqual(await all(program), await all(worker));
    const said = JSON.stringify(first);
    for (const sign of ["apps/x/lib/ifc/a.ex", "repos/new/src/main.ts", "\"dir\":true", "image/png", "text/markdown", "\"status\":403", "\"status\":404", "unknown session missing", "MEMORY.md"])
      assert.ok(said.includes(sign), sign);
    // Untracked new files created AFTER the repository listing cache was populated (direct, nested suffix, ellipsis)
    // and inside a git worktree (`.git` is a file) must be found immediately by both the Pion reader and reference.
    put(join(w, "cue", "src", "brand_new.ts"), "export const v = 1;\n");
    put(join(w, "cue", "apps", "x", "lib", "ifc", "after_cache.ex"), "defmodule Fresh do\nend\n");
    // A git worktree whose `.git` is a file pointing to a repo's worktrees dir.
    execFileSync("git", ["-C", join(w, "cue"), "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
    execFileSync("git", ["-C", join(w, "cue"), "worktree", "add", "-q", "--detach", join(w, "wt-fresh")]);
    put(join(w, "wt-fresh", "wt_untracked.ts"), "export const wt = true;\n");
    const freshPaths = ["src/brand_new.ts", "ifc/after_cache.ex", "apps/.../after_cache.ex", "wt_untracked.ts"];
    for (const p of freshPaths) {
      const gotProg = await read(program, { key: "plain", path: p, lang: "en" }, "en");
      const gotWork = await read(worker, { key: "plain", path: p, lang: "en" }, "en");
      assert.deepEqual(gotProg, gotWork, p);
      assert.equal(gotProg.status, undefined, `expected ${p} to resolve, got ${JSON.stringify(gotProg)}`);
      assert.ok(String(gotProg.path).endsWith(p.split("/").at(-1)!), `path for ${p}: ${gotProg.path}`);
    }
    // Workspace direct fallback when cwd != workspace, and repo-basename prefix stripping.
    for (const p of ["notes.md", "cue/src/brand_new.ts"]) {
      const gotProg = await read(program, { key: "s", path: p, lang: "en" }, "en");
      const gotWork = await read(worker, { key: "s", path: p, lang: "en" }, "en");
      assert.deepEqual(gotProg, gotWork, p);
      assert.equal(gotProg.status, undefined, `expected ${p} to resolve, got ${JSON.stringify(gotProg)}`);
    }

    // Shared repository caches under <data>/repos:
    // 1) non-bare clone whose working tree HEAD is frozen behind fetched origin/main;
    // 2) bare clone with origin/main and a stray stale sub-worktree inside it.
    const git = (dir: string, ...args: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
    const commitAt = (dir: string, msg: string, epochSec: number) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", msg], {
        stdio: "pipe",
        env: { ...process.env, GIT_AUTHOR_DATE: `${epochSec} +0000`, GIT_COMMITTER_DATE: `${epochSec} +0000` },
      });

    const upstream = join(away, "upstream.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", upstream]);
    const work = join(away, "upstream-work");
    execFileSync("git", ["clone", "-q", upstream, work]);
    put(join(work, "src", "shared_doc.ts"), "old v1\n");
    git(work, "add", "-A");
    commitAt(work, "v1", 1700000100);
    git(work, "push", "-q", "origin", "HEAD:main");

    // Non-bare clone in <data>/repos/stale stays checked out at v1.
    const staleRepo = join(data, "repos", "stale");
    execFileSync("git", ["clone", "-q", upstream, staleRepo]);
    // Bare clone in <data>/repos/bare-proj configured with origin/* tracking refs + a stray stale sub-worktree.
    const bareRepo = join(data, "repos", "bare-proj");
    execFileSync("git", ["clone", "-q", "--bare", upstream, bareRepo]);
    git(bareRepo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git(bareRepo, "fetch", "-q", "origin");
    repo(join(bareRepo, "stray-wt"), ["src/shared_doc.ts"]);

    // Advance upstream to v2 with updated shared_doc.ts and brand-new files, then only `git fetch` in both shared clones.
    put(join(work, "src", "shared_doc.ts"), "updated v2 content from origin/main\n");
    put(join(work, "src", "only_on_origin_main.ts"), "export const fresh = 2;\n");
    put(join(work, "docs", "guide", "intro.md"), "# guide\n");
    git(work, "add", "-A");
    commitAt(work, "v2", 1700000200);
    git(work, "push", "-q", "origin", "HEAD:main");
    git(staleRepo, "fetch", "-q", "origin");
    git(bareRepo, "fetch", "-q", "origin");

    // Session with an empty workspace (no local repo checkout) falls back to <data>/repos.
    const emptyWs = join(data, "empty-ws");
    mkdirSync(emptyWs, { recursive: true });
    store.insertSession({ key: "empty", connect: "ember", runtime: "claude", profile: "own", workspace: emptyWs, token: "e", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);

    for (const p of [
      "src/shared_doc.ts",
      "src/only_on_origin_main.ts",
      "stale/src/only_on_origin_main.ts",
      "bare-proj/src/only_on_origin_main.ts",
      "docs/guide",
      join(staleRepo, "src", "shared_doc.ts"),
      join(staleRepo, "src", "only_on_origin_main.ts"),
      join(bareRepo, "src", "only_on_origin_main.ts"),
    ]) {
      const gotProg = await read(program, { key: "empty", path: p, lang: "en" }, "en");
      const gotWork = await read(worker, { key: "empty", path: p, lang: "en" }, "en");
      assert.deepEqual(gotProg, gotWork, p);
      assert.equal(gotProg.status, undefined, `expected ${p} to resolve, got ${JSON.stringify(gotProg)}`);
      assert.ok(gotProg.git && typeof gotProg.git.ref === "string", `expected git object place for ${p}, got ${JSON.stringify(gotProg)}`);
      assert.equal(gotProg.mtime, 1700000200 * 1000, `expected v2 commit mtime for ${p}`);
      if (p === "src/shared_doc.ts" || p === join(staleRepo, "src", "shared_doc.ts")) {
        assert.equal(gotProg.size, Buffer.byteLength("updated v2 content from origin/main\n"), `expected v2 size for ${p}`);
      }
      if (p === "docs/guide") assert.equal(gotProg.dir, true);
    }

    // Advance upstream to v3 and fetch: tree listing and ref-fingerprint caches must invalidate immediately.
    put(join(work, "src", "added_in_v3.ts"), "export const v = 3;\n");
    git(work, "add", "-A");
    commitAt(work, "v3", 1700000300);
    git(work, "push", "-q", "origin", "HEAD:main");
    git(staleRepo, "fetch", "-q", "origin");
    const v3Prog = await read(program, { key: "empty", path: "stale/src/added_in_v3.ts", lang: "en" }, "en");
    const v3Work = await read(worker, { key: "empty", path: "stale/src/added_in_v3.ts", lang: "en" }, "en");
    assert.deepEqual(v3Prog, v3Work);
    assert.equal(v3Prog.status, undefined);
    assert.equal(v3Prog.mtime, 1700000300 * 1000);

    // Pack all refs into packed-refs, then advance upstream to v4 and fetch both stale and bare clones:
    // packed-refs + loose ref fingerprint must still invalidate immediately.
    git(staleRepo, "pack-refs", "--all");
    git(bareRepo, "pack-refs", "--all");
    put(join(work, "src", "added_in_v4.ts"), "export const v = 4;\n");
    git(work, "add", "-A");
    commitAt(work, "v4", 1700000400);
    git(work, "push", "-q", "origin", "HEAD:main");
    git(staleRepo, "fetch", "-q", "origin");
    git(bareRepo, "fetch", "-q", "origin");
    for (const p of ["stale/src/added_in_v4.ts", "bare-proj/src/added_in_v4.ts"]) {
      const v4Prog = await read(program, { key: "empty", path: p, lang: "en" }, "en");
      const v4Work = await read(worker, { key: "empty", path: p, lang: "en" }, "en");
      assert.deepEqual(v4Prog, v4Work, p);
      assert.equal(v4Prog.status, undefined, `expected ${p} after pack-refs + fetch`);
      assert.equal(v4Prog.mtime, 1700000400 * 1000);
    }

    // Shared <data>/repos repo without origin refs (`listed` path): staging a new file must invalidate the index
    // fingerprint immediately even for a bare filename that bypasses direct-path lookup.
    put(join(data, "repos", "new", "src", "staged_later.ts"), "export const staged = true;\n");
    git(join(data, "repos", "new"), "add", "src/staged_later.ts");
    const stagedProg = await read(program, { key: "empty", path: "staged_later.ts", lang: "en" }, "en");
    const stagedWork = await read(worker, { key: "empty", path: "staged_later.ts", lang: "en" }, "en");
    assert.deepEqual(stagedProg, stagedWork);
    assert.equal(stagedProg.status, undefined);
    assert.ok(String(stagedProg.path).endsWith("src/staged_later.ts"));

    // Session whose cwd is inside a repo subdirectory resolves repo-relative paths inside cwd,
    // while still refusing sibling files outside cwd with 403 outside.
    const parentRepo = join(away, "sub-parent");
    repo(parentRepo, ["packages/app/index.ts", "packages/other/secret.ts"]);
    const subCwd = join(parentRepo, "packages", "app");
    store.insertSession({ key: "subcwd", connect: "ember", runtime: "claude", profile: "own", workspace: emptyWs, cwd: subCwd, token: "sc", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
    const inSubProg = await read(program, { key: "subcwd", path: "packages/app/index.ts", lang: "en" }, "en");
    const inSubWork = await read(worker, { key: "subcwd", path: "packages/app/index.ts", lang: "en" }, "en");
    assert.deepEqual(inSubProg, inSubWork);
    assert.equal(inSubProg.status, undefined);
    assert.ok(String(inSubProg.path).endsWith("packages/app/index.ts"));
    const outSubProg = await read(program, { key: "subcwd", path: "packages/other/secret.ts", lang: "en" }, "en");
    const outSubWork = await read(worker, { key: "subcwd", path: "packages/other/secret.ts", lang: "en" }, "en");
    assert.deepEqual(outSubProg, outSubWork);
    assert.equal(outSubProg.status, 403);
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
    rmSync(away, { recursive: true, force: true });
  }
});

test("sessionPlace resolves uncommitted files in external git repos touched by the session while preserving outside isolation", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-session-place-ext-"));
  const away = mkdtempSync(join(tmpdir(), "mb-reader-place-ext-away-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  writeFileSync(join(data, "config.json"), JSON.stringify({
    agentHome: "agents-home",
    profiles: [{ id: "own", home: "homes/own" }],
  }));
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });

  // Stale shared cache under <data>/repos/engine with only old content.
  const staleCache = join(data, "repos", "engine");
  repo(staleCache, ["src/device.cpp"]);
  put(join(staleCache, "src", "device.cpp"), "old stale cached version\n");
  git(staleCache, "add", "-A");
  git(staleCache, "commit", "-q", "-m", "stale");

  // External git repo 1 (edited directly outside workspace) with uncommitted changes + brand-new untracked file + escaping symlink.
  const extRepo1 = join(away, "ext-engine");
  repo(extRepo1, ["src/device.cpp", "src/common.ts"]);
  git(extRepo1, "commit", "-q", "-m", "init");
  const liveDeviceText = "live uncommitted edited device implementation\n";
  const newLoaderText = "export function loadDriver() { return true; }\n";
  put(join(extRepo1, "src", "device.cpp"), liveDeviceText);
  put(join(extRepo1, "src", "loader.cpp"), newLoaderText);
  put(join(away, "secret.txt"), "top secret\n");
  symlinkSync(join(away, "secret.txt"), join(extRepo1, "src", "escape-link.txt"));

  // External git repo 2 (touched more recently via shell git -C) sharing an ambiguous filename `src/common.ts`.
  const extRepo2 = join(away, "ext-newer");
  repo(extRepo2, ["src/common.ts", "src/only_two.ts"]);
  const newerCommonText = "from newer external repo\n";
  put(join(extRepo2, "src", "common.ts"), newerCommonText);

  // External git repo 3 (touched later after initial cache population to verify refresh-on-miss).
  const extRepo3 = join(away, "ext-late");
  repo(extRepo3, ["src/late_added.ts"]);
  put(join(extRepo3, "src", "late_untracked.ts"), "late untracked\n");

  // Non-git external dir, another session's repo inside <data>/sessions, and an untouched external git repo.
  const nonGitDir = join(away, "plain-non-git");
  put(join(nonGitDir, "private.txt"), "not a git repo\n");
  const otherSessRepo = join(data, "sessions", "chat", "other", "workspace", "other-repo");
  repo(otherSessRepo, ["src/other_secret.ts"]);
  const untouchedRepo = join(away, "untouched-repo");
  repo(untouchedRepo, ["src/untouched.ts"]);

  const ws = join(data, "sessions", "chat", "ext-s", "workspace");
  mkdirSync(ws, { recursive: true });
  store.insertSession({ key: "ext-s", connect: "chat", runtime: "agy", profile: "own", workspace: ws, token: "ext-s", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  store.setRuntimeSessionId("ext-s", "agy-1");
  store.ranIn("ext-s", "agy-1", "own");
  const agyTranscript = join(data, "homes", "own", "agy", "sessions", "agy-1.jsonl");
  const agyLines = [
    // User prose and tool_result mentioning untouchedRepo must NOT promote untouchedRepo.
    JSON.stringify({ type: "user", text: `Please check ${join(untouchedRepo, "src", "untouched.ts")}` }),
    // Tool calls touching non-git dir and another session's dir inside <data>/sessions must NOT expose them.
    JSON.stringify({ type: "tool", id: "t0", name: "read_file", args: { Path: join(nonGitDir, "private.txt") }, result: join(untouchedRepo, "src", "untouched.ts") }),
    JSON.stringify({ type: "tool", id: "t1", name: "read_file", args: { Path: join(otherSessRepo, "src", "other_secret.ts") }, result: "ok" }),
    // Tool call editing extRepo1 (older).
    JSON.stringify({ type: "tool", id: "t2", name: "write_file", args: { Path: join(extRepo1, "src", "loader.cpp") }, result: "ok" }),
    // Tool call running shell git -C in extRepo2 (newer -> takes precedence on ambiguous `src/common.ts`).
    JSON.stringify({ type: "tool", id: "t3", name: "run_command", args: { CommandLine: `git -C "${extRepo2}" status -s` }, result: "ok" }),
  ];
  put(agyTranscript, `${agyLines.join("\n")}\n`);

  // Separate session whose external repo is referenced only via a background job's cwd.
  const jobWs = join(data, "sessions", "chat", "job-s", "workspace");
  mkdirSync(jobWs, { recursive: true });
  const extJobRepo = join(away, "ext-job-repo");
  repo(extJobRepo, ["src/job_file.ts"]);
  put(join(extJobRepo, "src", "job_untracked.ts"), "from job repo\n");
  store.insertSession({ key: "job-s", connect: "chat", runtime: "claude", profile: "own", workspace: jobWs, token: "job-s", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  store.db.prepare(
    "INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, started_at, log) VALUES (?, ?, ?, ?, ?, NULL, ?, 'exited', 10, ?)",
  ).run("j-ext-1", "job-s", "build", "echo ok", extJobRepo, "tok", join(data, "j-ext-1.log"));

  // Session with cwd inside a repo subdirectory whose transcript ONLY touches files inside cwd:
  // sibling files outside cwd must remain 403 outside.
  const parentRepo = join(away, "sub-parent-tx");
  repo(parentRepo, ["packages/app/index.ts", "packages/other/secret.ts"]);
  const subCwd = join(parentRepo, "packages", "app");
  const subWs = join(data, "sessions", "chat", "sub-tx", "workspace");
  mkdirSync(subWs, { recursive: true });
  store.insertSession({ key: "sub-tx", connect: "chat", runtime: "agy", profile: "own", workspace: subWs, cwd: subCwd, token: "sub-tx", createdAt: 1, lastActiveAt: 1, ws: null } as Parameters<Store["insertSession"]>[0]);
  store.setRuntimeSessionId("sub-tx", "agy-sub");
  store.ranIn("sub-tx", "agy-sub", "own");
  const subTranscript = join(data, "homes", "own", "agy", "sessions", "agy-sub.jsonl");
  put(subTranscript, `${JSON.stringify({ type: "tool", id: "s1", name: "edit_file", args: { Path: join(subCwd, "index.ts") }, result: "ok" })}\n`);

  const worker = new Readers(data, 1, REFERENCE);
  const program = readersOf(data, binary);
  const read = (r: Readers, args: unknown) => r.read("sessionPlace", args, "en").then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));

  try {
    // 1. Live uncommitted modification beats stale <data>/repos cache.
    const devProg = await read(program, { key: "ext-s", path: "src/device.cpp", lang: "en" });
    const devWork = await read(worker, { key: "ext-s", path: "src/device.cpp", lang: "en" });
    assert.deepEqual(devProg, devWork);
    assert.equal(devProg.status, undefined);
    assert.equal(devProg.git, undefined);
    assert.equal(devProg.size, Buffer.byteLength(liveDeviceText));
    assert.ok(String(devProg.path).includes("ext-engine"));

    // 2. Brand-new untracked file resolves via repo-relative path, short filename, and absolute path.
    for (const p of ["src/loader.cpp", "loader.cpp", join(extRepo1, "src", "loader.cpp")]) {
      const gp = await read(program, { key: "ext-s", path: p, lang: "en" });
      const gw = await read(worker, { key: "ext-s", path: p, lang: "en" });
      assert.deepEqual(gp, gw, p);
      assert.equal(gp.status, undefined, `expected ${p} to resolve, got ${JSON.stringify(gp)}`);
      assert.equal(gp.size, Buffer.byteLength(newLoaderText));
    }

    // 3. Most recently touched external repo wins on ambiguous relative path.
    const comProg = await read(program, { key: "ext-s", path: "src/common.ts", lang: "en" });
    const comWork = await read(worker, { key: "ext-s", path: "src/common.ts", lang: "en" });
    assert.deepEqual(comProg, comWork);
    assert.equal(comProg.size, Buffer.byteLength(newerCommonText));
    assert.ok(String(comProg.path).includes("ext-newer"));

    // 4. Refresh-on-miss picks up a newly touched external repo immediately without waiting for cache TTL.
    writeFileSync(
      agyTranscript,
      `${[...agyLines, JSON.stringify({ type: "tool", id: "t4", name: "edit_file", args: { Path: join(extRepo3, "src", "late_untracked.ts") }, result: "ok" })].join("\n")}\n`,
    );
    for (const p of ["src/late_untracked.ts", join(extRepo3, "src", "late_untracked.ts")]) {
      const gp = await read(program, { key: "ext-s", path: p, lang: "en" });
      const gw = await read(worker, { key: "ext-s", path: p, lang: "en" });
      assert.deepEqual(gp, gw, p);
      assert.equal(gp.status, undefined, `expected ${p} after cache refresh, got ${JSON.stringify(gp)}`);
    }

    // 5. Background job cwd repo resolves relative and absolute untracked files,
    // and inserting a new job after a miss immediately invalidates the input-sig cache.
    for (const p of ["src/job_untracked.ts", join(extJobRepo, "src", "job_untracked.ts")]) {
      const gp = await read(program, { key: "job-s", path: p, lang: "en" });
      const gw = await read(worker, { key: "job-s", path: p, lang: "en" });
      assert.deepEqual(gp, gw, p);
      assert.equal(gp.status, undefined, `expected job repo ${p}, got ${JSON.stringify(gp)}`);
    }
    const missProg = await read(program, { key: "job-s", path: "src/no_such_job_file.ts", lang: "en" });
    const missWork = await read(worker, { key: "job-s", path: "src/no_such_job_file.ts", lang: "en" });
    assert.deepEqual(missProg, missWork);
    assert.equal(missProg.status, 404);
    const extJobRepo2 = join(away, "ext-job-repo-2");
    repo(extJobRepo2, ["src/job2_file.ts"]);
    put(join(extJobRepo2, "src", "job2_untracked.ts"), "from job repo 2\n");
    store.db.prepare(
      "INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, started_at, log) VALUES (?, ?, ?, ?, ?, NULL, ?, 'exited', 20, ?)",
    ).run("j-ext-2", "job-s", "build2", "echo ok", extJobRepo2, "tok2", join(data, "j-ext-2.log"));
    for (const p of ["src/job2_untracked.ts", join(extJobRepo2, "src", "job2_untracked.ts")]) {
      const gp = await read(program, { key: "job-s", path: p, lang: "en" });
      const gw = await read(worker, { key: "job-s", path: p, lang: "en" });
      assert.deepEqual(gp, gw, p);
      assert.equal(gp.status, undefined, `expected new job repo ${p} after cache invalidation, got ${JSON.stringify(gp)}`);
    }

    // 6. Security isolation checks: escaping symlink, non-git dir, other session's repo, untouched repo, and sub-cwd sibling all stay 403 outside.
    for (const [k, p] of [
      ["ext-s", "src/escape-link.txt"],
      ["ext-s", join(extRepo1, "src", "escape-link.txt")],
      ["ext-s", join(nonGitDir, "private.txt")],
      ["ext-s", join(otherSessRepo, "src", "other_secret.ts")],
      ["ext-s", join(untouchedRepo, "src", "untouched.ts")],
      ["sub-tx", "packages/other/secret.ts"],
      ["sub-tx", join(parentRepo, "packages", "other", "secret.ts")],
    ] as const) {
      const gp = await read(program, { key: k, path: p, lang: "en" });
      const gw = await read(worker, { key: k, path: p, lang: "en" });
      assert.deepEqual(gp, gw, `${k}:${p}`);
      assert.equal(gp.status, 403, `expected 403 for ${k}:${p}, got ${JSON.stringify(gp)}`);
      assert.equal(gp.error, "station.files.outside");
    }
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
    rmSync(away, { recursive: true, force: true });
  }
});
