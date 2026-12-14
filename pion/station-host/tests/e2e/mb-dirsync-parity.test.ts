// Real-binary Pion parity suite for `station/test/mb-dirsync.test.ts`:
// - Content-hash and full listing parity against TS `dirsync-reference.ts` (mb-dirsync.test.ts:100-217)
// - Live two-station `syncDir` comparison across changed/removed/renamed/17MB chunking, non-git dedup,
//   legacy base64 NoBytes chunking, mid-sync file/symlink mutation abort, symlink replace & mirror escape
//   conflict refusal, submodule URL/checkout/update/unfetchable/removal, same-hash file vs symlink reuse,
//   multi-page UTF-8 `sync.commit` <= 192 KiB, `sync.have` same-room reuse & cross-room isolation, and
//   `sweep` idle dedup preemption (mb-dirsync.test.ts:219-791).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { Bulk } from "../../../../station/src/jobs/dirsync.ts";
import { Jobs } from "../../../../station/src/jobs/jobs.ts";
import { Remote } from "../../../../station/src/jobs/remote.ts";
import { type Json, Store } from "../../../../station/src/store/store.ts";
import { git, pair, tempdir, until } from "../../../../station/test/dirsync-pair.ts";
import { commitPages, listLocal, submoduleUrl, syncDir } from "../../../../station/test/dirsync-reference.ts";
import { killGroups } from "../../../../station/test/kill-groups.ts";

type Pair = Awaited<ReturnType<typeof pair>>;

function targetStation(t: TestContext) {
  const dir = tempdir();
  const store = Store.open(":memory:");
  const jobs = new Jobs({ store, data: dir, notify: () => {}, link: () => null });
  const remote = new Remote({ data: dir, store, jobs, diskFree: () => 500 * 1024 ** 3, notify: () => {} });
  t.after(async () => {
    await remote.close();
    await jobs.shutdown();
    await killGroups(store.listJobs(null).map((job) => job.pgid));
    store.close();
  });
  return { dir, store, jobs, remote };
}

const ordered = (l: Json) => ({ ...l, skipped: [...l.skipped].sort((a: Json, b: Json) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.why < b.why ? -1 : 1)) });
async function outcome(f: () => Promise<Json>): Promise<Json> {
  try { return { listed: ordered(await f()) }; } catch (e) { return { refused: (e as Error).message }; }
}

async function listedAlike(p: Pair, dir: string, message?: RegExp): Promise<Json> {
  const [mb, ts] = [await outcome(() => p.a.remote.listLocal(dir)), await outcome(() => listLocal(dir))];
  if ("refused" in ts) {
    assert.ok("refused" in mb, `Pion listed what TS refused (${ts.refused}): ${JSON.stringify(mb)}`);
    if (message) { assert.match(ts.refused, message); assert.match(mb.refused, message); }
    return mb;
  }
  assert.deepEqual(mb, ts);
  return mb.listed;
}

function requests(p: Pair): Json[] {
  return p.state.sent
    .filter(({ request }) => /^sync\.(begin|manifest|base|put|commit)$/.test(request.method))
    .map(({ request, bytes }) => {
      const { id: _, data, ...rest } = request;
      const packed = bytes ?? (typeof data === "string" ? Buffer.from(data, "base64") : null);
      return packed === null ? rest : { ...rest, raw: zstdDecompressSync(packed).toString("hex") };
    });
}

const synced = (s: Json) => {
  if (s === null) return null;
  const { ms: _, sent: { packed: __, ...sent }, ...rest } = s;
  return { ...rest, sent };
};

async function syncedAlike(p: Pair, q: Pair, key: string, dir: string): Promise<Json> {
  p.state.record = q.state.record = true;
  p.state.sent = [];
  q.state.sent = [];
  const ran = await p.run(key, dir, "true");
  await q.a.remote.ask(q.B, { workspace: "ws", session: "s1", key, method: "task.prepare", spec: { command: "true", dir } });
  q.state.sent = [];
  // (as a start's sync asks: marked `wake` (sessions_remote `work_host`), but its `sync.put`, whose bytes go by iroh
  // alone, through the bulk queue)
  const ask = (method: string, more: Json) => q.a.remote.ask(q.B, { workspace: "ws", session: "s1", key, method, ...more, ...(method === "sync.put" ? {} : { wake: true }) });
  const ts = await syncDir(ask, dir, () => 0, new Bulk());
  assert.deepEqual(requests(p), requests(q));
  assert.deepEqual(synced(ran.sync), synced(ts));
  return ran.sync;
}

function repository(at: string): string {
  const repo = join(at, "repo");
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n*.log\n");
  writeFileSync(join(repo, ".gitattributes"), "*.bat text eol=crlf\n");
  writeFileSync(join(repo, "src", "a.txt"), "alpha\n");
  writeFileSync(join(repo, "src", "deep", "b.txt"), "beta\n");
  writeFileSync(join(repo, "w.bat"), "@echo off\r\necho hi\r\n");
  writeFileSync(join(repo, "run.sh"), "#!/bin/sh\necho run\n");
  chmodSync(join(repo, "run.sh"), 0o755);
  writeFileSync(join(repo, "big.bin"), randomBytes(1536 * 1024 + 3));
  writeFileSync(join(repo, "empty"), "");
  for (const name of ["B", "a", "é", "😀", "～"]) writeFileSync(join(repo, name), `${name}\n`);
  symlinkSync("src/a.txt", join(repo, "inside"));
  symlinkSync("/etc/hosts", join(repo, "outside"));
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  mkdirSync(join(repo, "sub"));
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  git(repo, "commit", "-q", "-m", "first");
  writeFileSync(join(repo, "src", "a.txt"), "alpha changed\n");
  writeFileSync(join(repo, "notes.txt"), "untracked\n");
  writeFileSync(join(repo, "run.log"), "ignored\n");
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "ignored\n");
  mkdirSync(join(repo, "nested"));
  git(join(repo, "nested"), "init", "-q");
  writeFileSync(join(repo, "nested", "x"), "x\n");
  return repo;
}

const commitIn = (repo: string, text: string): string => {
  if (!existsSync(repo)) { mkdirSync(repo, { recursive: true }); git(repo, "init", "-q"); }
  writeFileSync(join(repo, "lib.txt"), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", text);
  return git(repo, "rev-parse", "HEAD").trim();
};

const linkIn = (repo: string, path: string, id: string, url: string) => {
  appendFileSync(join(repo, ".gitmodules"), `[submodule "${path}"]\n\tpath = ${path}\n\turl = ${url}\n`);
  git(repo, "add", ".gitmodules");
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${id},${path}`);
  git(repo, "commit", "-q", "-m", `link ${path}`);
};

describe("mb-dirsync parity: stillfail-pion --sessions vs TS dirsync-reference.ts", () => {
  test("mb-dirsync: git repo, merge conflict, non-git walk, and refusal listing parity against TS listLocal", async () => {
    const p = await pair();
    const repo = repository(tempdir());
    const listed = await listedAlike(p, repo);
    assert.equal(listed.git, true);
    assert.ok(listed.files.some((f: Json) => f.path === "w.bat" && f.indexed === true));
    assert.deepEqual(listed.skipped.map((s: Json) => [s.path, s.why]), [["nested", "nested repository"], ["outside", "symbolic link leading out of the directory"], ["sub", "submodule with no URL in .gitmodules"]]);
    assert.deepEqual(listed.submodules, []);
    rmSync(join(repo, "empty"));
    rmSync(join(repo, "B"));
    mkdirSync(join(repo, "B"));
    writeFileSync(join(repo, "B", "in"), "in\n");
    await listedAlike(p, repo);
    assert.equal((await listedAlike(p, join(repo, "src"))).prefix, "src/");
    mkdirSync(join(repo, "dist", "x"), { recursive: true });
    writeFileSync(join(repo, "dist", "x", "out.js"), "built\n");
    assert.equal((await listedAlike(p, join(repo, "dist"))).git, false);

    // Conflict file hashed from disk bytes
    const crepo = join(tempdir(), "conflict");
    mkdirSync(crepo);
    git(crepo, "init", "-q");
    writeFileSync(join(crepo, "f"), "base\n");
    git(crepo, "add", "-A");
    git(crepo, "commit", "-q", "-m", "base");
    git(crepo, "checkout", "-q", "-b", "other");
    writeFileSync(join(crepo, "f"), "other\n");
    git(crepo, "commit", "-q", "-am", "other");
    git(crepo, "checkout", "-q", "main");
    writeFileSync(join(crepo, "f"), "main\n");
    git(crepo, "commit", "-q", "-am", "main");
    try { git(crepo, "merge", "-q", "other"); } catch {}
    assert.equal((await listedAlike(p, crepo)).files.find((f: Json) => f.path === "f").indexed, undefined);

    // Non-git directory walk & FIFO
    const dir = join(tempdir(), "plain");
    mkdirSync(join(dir, "src", "node_modules", "x"), { recursive: true });
    mkdirSync(join(dir, "a", "target"), { recursive: true });
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "src", "main.c"), "int main;\n");
    writeFileSync(join(dir, "src", "node_modules", "x", "i.js"), "no\n");
    writeFileSync(join(dir, "a", "target", "app"), "no\n");
    writeFileSync(join(dir, "a", ".DS_Store"), "no\n");
    writeFileSync(join(dir, "real", "r"), "r\n");
    writeFileSync(join(dir, "empty"), "");
    symlinkSync("real", join(dir, "to-dir"));
    symlinkSync("../../etc", join(dir, "a", "up"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    const plain = await listedAlike(p, dir);
    assert.deepEqual(plain.files.map((f: Json) => f.path), ["empty", "real/r", "src/main.c", "to-dir"]);
    assert.deepEqual(plain.skipped.map((s: Json) => s.why), ["symbolic link leading out of the directory", "not a regular file"]);

    // Refusals: ENOENT, not a directory, depth > 64, unreadable dir
    const base = tempdir();
    await listedAlike(p, join(base, "none"), /ENOENT/);
    writeFileSync(join(base, "file"), "x");
    await listedAlike(p, join(base, "file"), /is not a directory/);
    let deep = join(base, "deep");
    for (let i = 0; i < 66; i++) deep = join(deep, "d");
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "f"), "f");
    await listedAlike(p, join(base, "deep"), /is deeper than 64 directories/);
    const closed = join(base, "closed");
    mkdirSync(join(closed, "in"), { recursive: true });
    writeFileSync(join(closed, "in", "f"), "f");
    chmodSync(join(closed, "in"), 0o000);
    try { await listedAlike(p, closed); } finally { chmodSync(join(closed, "in"), 0o755); }
  });

  test("mb-dirsync: two-station syncDir parity (git delta, 17MB chunking, non-git dedup, NoBytes base64, kind-reuse)", async () => {
    const [p, q] = [await pair(), await pair()];
    const repo = repository(tempdir());
    const first = await syncedAlike(p, q, "k1", repo);
    assert.ok(first.sent.requests >= 1);
    writeFileSync(join(repo, "src", "deep", "b.txt"), "beta again\n");
    rmSync(join(repo, "notes.txt"));
    renameSync(join(repo, "run.sh"), join(repo, "go.sh"));
    writeFileSync(join(repo, "huge.bin"), randomBytes(17 * 1024 * 1024));
    const second = await syncedAlike(p, q, "k2", repo);
    assert.ok(second.sent.requests >= 2);
    assert.equal(second.removed, 2);

    // Non-git content dedup on rename
    const [p2, q2] = [await pair(), await pair()];
    const plain = join(tempdir(), "plain");
    mkdirSync(join(plain, "src"), { recursive: true });
    writeFileSync(join(plain, "same-1"), "twins\n");
    writeFileSync(join(plain, "same-2"), "twins\n");
    writeFileSync(join(plain, "src", "big"), randomBytes(3 * 512 * 1024));
    await syncedAlike(p2, q2, "p1", plain);
    renameSync(join(plain, "same-2"), join(plain, "renamed"));
    assert.equal((await syncedAlike(p2, q2, "p2", plain)).sent.files, 0);

    // Legacy base64 NoBytes chunking <= 720 KiB
    const [p3, q3] = [await pair({ before: true }), await pair({ before: true })];
    const oldDir = join(tempdir(), "old");
    mkdirSync(oldDir);
    writeFileSync(join(oldDir, "big.bin"), randomBytes(3 * 1024 * 1024 + 17));
    for (let i = 0; i < 30; i++) writeFileSync(join(oldDir, `small-${i}`), randomBytes(40 * 1024));
    writeFileSync(join(oldDir, "text"), "a line\n".repeat(200_000));
    const s = await syncedAlike(p3, q3, "k1", oldDir);
    assert.ok(s.sent.requests >= 6);
    const puts = p3.state.sent.filter(({ request }) => request.method === "sync.put");
    assert.equal(puts.filter(({ bytes }) => bytes !== null).length, 1);
    assert.ok(puts.every(({ request, bytes }) => bytes !== null || request.data.length <= 720 * 1024));

    // Regular file vs symlink sharing same hash never cross-reuse
    const [p4, q4] = [await pair(), await pair()];
    const krDir = join(tempdir(), "kind-reuse-parity");
    mkdirSync(krDir);
    writeFileSync(join(krDir, "t.txt"), "hello\n");
    writeFileSync(join(krDir, "f"), "t.txt");
    await syncedAlike(p4, q4, "kr1", krDir);
    symlinkSync("t.txt", join(krDir, "l"));
    writeFileSync(join(krDir, "x"), "t.txt");
    chmodSync(join(krDir, "x"), 0o755);
    const kr2 = await syncedAlike(p4, q4, "kr2", krDir);
    assert.equal(kr2.sent.files, 1);
    assert.ok(lstatSync(join(p4.mirror("kind-reuse-parity"), "l")).isSymbolicLink());
    assert.equal(readlinkSync(join(p4.mirror("kind-reuse-parity"), "l")), "t.txt");
    assert.ok((lstatSync(join(p4.mirror("kind-reuse-parity"), "x")).mode & 0o100) !== 0);
  });

  test("mb-dirsync: mid-sync file/link mutation aborts and symlink lifecycle + mirror escape conflicts refuse", async () => {
    for (const [what, size, change, reference] of [
      ["its bytes", 3 * 512 * 1024 + 1, (path: string) => writeFileSync(path, Buffer.alloc(3 * 512 * 1024 + 1, 7)), true],
      ["its size", 3 * 512 * 1024 + 1, (path: string) => writeFileSync(path, Buffer.alloc(100, 7)), true],
      ["gone", 3 * 512 * 1024 + 1, (path: string) => rmSync(path), true],
      ["grown at its end", 3 * 512 * 1024 + 1, (path: string) => appendFileSync(path, "more"), false],
      ["empty, then written", 0, (path: string) => writeFileSync(path, "now"), false],
      ["made a link leading out", 3 * 512 * 1024 + 1, (path: string) => { rmSync(path); symlinkSync("/etc/hosts", path); }, false],
    ] as const) {
      const p = await pair();
      const dir = join(tempdir(), "changing");
      mkdirSync(dir);
      writeFileSync(join(dir, "a"), "a\n");
      writeFileSync(join(dir, "f.bin"), randomBytes(size));
      await p.use("station_task", { key: "k", action: "prepare", command: "true", dir });
      p.state.hold.add("sync.base");
      const started = p.use("station_task", { key: "k", action: "start" }).then(() => null, (e: Error) => e.message);
      await until(what, () => p.state.held.length === 1);
      change(join(dir, "f.bin"));
      p.release();
      assert.match((await started) ?? "", /f\.bin changed while syncing; start again/);
      assert.equal(p.b.store.listJobs(null).length, 0);
      if (reference) {
        const q = await pair();
        rmSync(join(dir, "f.bin"), { force: true });
        writeFileSync(join(dir, "f.bin"), randomBytes(size));
        await q.use("station_task", { key: "k", action: "prepare", command: "true", dir });
        let held = false;
        const ask = async (method: string, more: Json) => {
          if (method === "sync.base" && !held) { held = true; change(join(dir, "f.bin")); }
          return q.a.remote.ask(q.B, { workspace: "ws", session: "s1", key: "k", method, ...more });
        };
        await assert.rejects(syncDir(ask, dir, () => 0, new Bulk()), /f\.bin changed while syncing; start again/);
      }
    }

    // Link changed mid-sync
    const pl = await pair();
    const ldir = join(tempdir(), "linked");
    mkdirSync(ldir);
    writeFileSync(join(ldir, "a"), "a\n");
    symlinkSync("a", join(ldir, "l"));
    await pl.use("station_task", { key: "k", action: "prepare", command: "true", dir: ldir });
    pl.state.hold.add("sync.base");
    const lstart = pl.use("station_task", { key: "k", action: "start" }).then(() => null, (e: Error) => e.message);
    await until("linked listed", () => pl.state.held.length === 1);
    rmSync(join(ldir, "l"));
    symlinkSync("b", join(ldir, "l"));
    pl.release();
    assert.match((await lstart) ?? "", /l changed while syncing; start again/);

    // Link relinked, replaced by file, removed
    const pr = await pair();
    const rdir = join(tempdir(), "relinked");
    mkdirSync(rdir);
    writeFileSync(join(rdir, "a"), "a\n");
    writeFileSync(join(rdir, "b"), "b\n");
    symlinkSync("a", join(rdir, "l"));
    await pr.run("k1", rdir, "true");
    const rmirror = pr.mirror("relinked");
    assert.equal(readlinkSync(join(rmirror, "l")), "a");
    rmSync(join(rdir, "l"));
    symlinkSync("b", join(rdir, "l"));
    await pr.run("k2", rdir, "true");
    assert.equal(readlinkSync(join(rmirror, "l")), "b");
    assert.equal(readFileSync(join(rmirror, "a"), "utf8"), "a\n", "what the link named before is untouched");
    rmSync(join(rdir, "l"));
    writeFileSync(join(rdir, "l"), "now a file\n");
    symlinkSync("a", join(rdir, "l2"));
    await pr.run("k3", rdir, "true");
    assert.ok(!lstatSync(join(rmirror, "l")).isSymbolicLink());
    assert.equal(readFileSync(join(rmirror, "l"), "utf8"), "now a file\n");
    assert.equal(readFileSync(join(rmirror, "a"), "utf8"), "a\n");
    assert.equal(readlinkSync(join(rmirror, "l2")), "a");
    rmSync(join(rdir, "l2"));
    const rem = await pr.run("k4", rdir, "true");
    assert.equal(rem.sync.removed, 1);
    assert.ok(!existsSync(join(rmirror, "l2")) && lstatSync(join(rmirror, "l2"), { throwIfNoEntry: false }) === undefined);
    assert.equal(readFileSync(join(rmirror, "a"), "utf8"), "a\n");

    // Mirror symlink escape refused on add/change/remove
    const pe = await pair();
    const edir = join(tempdir(), "escaping");
    mkdirSync(join(edir, "escape"), { recursive: true });
    writeFileSync(join(edir, "escape", "pwn.txt"), "one\n");
    writeFileSync(join(edir, "fresh.txt"), "fresh\n");
    await pe.run("k1", edir, "true");
    const outside = tempdir();
    writeFileSync(join(outside, "pwn.txt"), "outside\n");
    const emirror = pe.mirror("escaping");
    rmSync(join(emirror, "escape"), { recursive: true });
    symlinkSync(outside, join(emirror, "escape"));
    writeFileSync(join(edir, "escape", "new.txt"), "new\n");
    await pe.use("station_task", { key: "k2", action: "prepare", command: "true", dir: edir });
    assert.match((await pe.use("station_task", { key: "k2", action: "start" }).then(() => null, (e: Error) => e.message)) ?? "", /sync conflict at escape\/new\.txt: an existing remote path would be overwritten/);
    assert.ok(!existsSync(join(outside, "new.txt")));
    rmSync(join(edir, "escape", "new.txt"));
    writeFileSync(join(edir, "escape", "pwn.txt"), "two\n");
    await pe.use("station_task", { key: "k3", action: "prepare", command: "true", dir: edir });
    assert.match((await pe.use("station_task", { key: "k3", action: "start" }).then(() => null, (e: Error) => e.message)) ?? "", /sync conflict at escape\/pwn\.txt/);
    assert.equal(readFileSync(join(outside, "pwn.txt"), "utf8"), "outside\n");
    rmSync(join(edir, "escape"), { recursive: true });
    await pe.use("station_task", { key: "k4", action: "prepare", command: "true", dir: edir });
    assert.match((await pe.use("station_task", { key: "k4", action: "start" }).then(() => null, (e: Error) => e.message)) ?? "", /sync conflict at escape\/pwn\.txt: the remote file changed before removal/);
    assert.equal(readFileSync(join(outside, "pwn.txt"), "utf8"), "outside\n");
  });

  test("mb-dirsync: submodules listing, checkout/update/unfetchable/removal, multi-page UTF-8 commit, sync.have reuse & isolation", async () => {
    for (const [url, base, want] of [
      ["https://h/o/x.git", "", "https://h/o/x.git"],
      ["../x.git", "https://github.com/o/super.git", "https://github.com/o/x.git"],
      ["./x", "https://h/o/super/", "https://h/o/super/x"],
      ["../../p/x", "git@h:o/super", "git@h:p/x"],
      ["../x", "git@h:super", "git@h:x"],
      ["../x", "", ""],
    ]) assert.equal(submoduleUrl(url!, base!), want);

    // Submodule listing + subfolder prefix
    const ps = await pair();
    const sbase = tempdir();
    const up0 = join(sbase, "up");
    const first = commitIn(up0, "one\n");
    const second = commitIn(up0, "two\n");
    const srepo = join(sbase, "super");
    mkdirSync(srepo);
    git(srepo, "init", "-q");
    writeFileSync(join(srepo, "a.txt"), "a\n");
    git(srepo, "add", "-A");
    git(srepo, "commit", "-q", "-m", "first");
    git(srepo, "remote", "add", "origin", "https://example.invalid/acme/super.git");
    linkIn(srepo, "libs/up", first, up0);
    linkIn(srepo, "libs/rel", first, "../rel.git");
    linkIn(srepo, "libs/none", first, "");
    git(sbase, "clone", "-q", up0, join(srepo, "libs", "up"));
    const slisted = await listedAlike(ps, srepo);
    assert.deepEqual(slisted.submodules, [
      { path: "libs/rel", id: first, url: "https://example.invalid/acme/rel.git" },
      { path: "libs/up", id: second, url: up0 },
    ]);
    assert.deepEqual(slisted.skipped, [{ path: "libs/none", why: "submodule with no URL in .gitmodules" }]);
    assert.ok(!slisted.files.some((f: Json) => f.path.startsWith("libs/")), "none of a submodule's files");
    mkdirSync(join(srepo, "libs", "x"));
    writeFileSync(join(srepo, "libs", "x", "f"), "f\n");
    git(srepo, "add", "libs/x");
    git(srepo, "commit", "-q", "-m", "x");
    assert.deepEqual((await listedAlike(ps, join(srepo, "libs"))).submodules.map((s: Json) => s.path), ["rel", "up"]);

    // Live submodule checkout, update, unfetchable, removal
    const [p, q] = [await pair(), await pair()];
    const base = tempdir();
    const up = join(base, "up");
    const v1 = commitIn(up, "lib one\n");
    const cached = join(p.b.dir, "repos", "acme", "cached");
    const c1 = commitIn(cached, "cached one\n");
    const repo = join(base, "super");
    mkdirSync(repo);
    git(repo, "init", "-q");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "first");
    linkIn(repo, "libs/up", v1, up);
    linkIn(repo, "libs/cached", c1, "https://example.invalid/acme/cached.git");
    const syn = await syncedAlike(p, q, "s0", repo);
    assert.equal(syn.submodules, 2);
    const commit = p.state.sent.filter(({ request }) => request.method === "sync.commit").at(-1)!.request;
    assert.deepEqual(commit.submodules, [["libs/cached", c1, "https://example.invalid/acme/cached.git"], ["libs/up", v1, up]]);
    const logOf = (job: Json) => readFileSync(p.b.store.getJob(job.id)!.log, "utf8");
    const resultOf = (key: string) => {
      const told = p.a.told.find(([, text]) => text.startsWith(`Remote task ${key} on `))![1];
      return JSON.parse(told.slice(told.indexOf("{")));
    };
    const one = await p.run("s1", repo, "cat libs/up/lib.txt libs/cached/lib.txt > seen.txt && echo built > libs/up/out && echo more >> a.txt");
    assert.equal(p.b.store.getJob(one.started.job.id)!.exitCode, 0, logOf(one.started.job));
    assert.doesNotMatch(logOf(one.started.job), /checked out/, "at its commit already: nothing done");
    assert.equal(readFileSync(join(p.mirror("super"), "seen.txt"), "utf8"), "lib one\ncached one\n");
    assert.deepEqual(resultOf("s1").back.changed.files, ["a.txt"]);
    const v2 = commitIn(up, "lib two\n");
    git(repo, "update-index", "--cacheinfo", `160000,${v2},libs/up`);
    git(repo, "commit", "-q", "-m", "up two");
    const two = await p.run("s2", repo, "cat libs/up/lib.txt > seen.txt");
    assert.match(logOf(two.started.job), new RegExp(`still\\.fail: submodule libs/up checked out at ${v2}`));
    assert.doesNotMatch(logOf(two.started.job), /libs\/cached/);
    assert.equal(readFileSync(join(p.mirror("super"), "seen.txt"), "utf8"), "lib two\n");
    assert.equal(readFileSync(join(p.mirror("super"), "libs", "up", "out"), "utf8"), "built\n");
    assert.deepEqual(resultOf("s2").back.changed.files, ["a.txt"]);
    const v3 = "3".repeat(40);
    git(repo, "update-index", "--cacheinfo", `160000,${v3},libs/up`);
    git(repo, "commit", "-q", "-m", "up gone");
    const three = await p.run("s3", repo, "echo ran");
    assert.equal(p.b.store.getJob(three.started.job.id)!.exitCode, 0);
    assert.match(logOf(three.started.job), new RegExp(`still\\.fail: submodule libs/up could not be fetched at ${v3}[^\\n]*\\n(.*\\n)*ran\\n`));
    git(repo, "rm", "-q", "--cached", "libs/up");
    writeFileSync(join(repo, ".gitmodules"), `[submodule "libs/cached"]\n\tpath = libs/cached\n\turl = https://example.invalid/acme/cached.git\n`);
    mkdirSync(join(repo, "libs", "up"), { recursive: true });
    writeFileSync(join(repo, "libs", "up", "lib.txt"), "vendored\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "vendored");
    const four = await p.run("s4", repo, "cat libs/up/lib.txt > seen.txt");
    assert.equal(p.b.store.getJob(four.started.job.id)!.exitCode, 0, logOf(four.started.job));
    assert.equal(readFileSync(join(p.mirror("super"), "seen.txt"), "utf8"), "vendored\n");
    assert.ok(!existsSync(join(p.mirror("super"), "libs", "up", ".git")));
    assert.ok(!existsSync(join(p.mirror("super"), "libs", "up", "out")));

    // Multi-page UTF-8 sync.commit <= 192 KiB + commitPages budget (final, submodules, giant single item)
    const h = "1".repeat(40);
    const pages = commitPages(
      "0123456789abcdef",
      [["目录/文件一😀.txt", h, "100644"], ['目录/"引号"\\转义😀.txt', h, "100755"], ["目录/文件三😀.txt", h, "120000"]],
      ["旧目录/删除一😀.txt", "旧目录/删除二😀.txt", "旧目录/删除三😀.txt", "旧目录/删除四😀.txt"],
      [{ path: "vendor/sub-a", id: h, url: "https://example.invalid/org/sub-a.git" }, { path: "vendor/sub-b", id: h, url: "https://example.invalid/org/sub-b.git" }],
      300,
    );
    assert.ok(pages.length >= 3);
    for (let i = 0; i < pages.length; i++) {
      assert.ok(Buffer.byteLength(JSON.stringify(pages[i])) <= 300, `page ${i} exceeds 300`);
      assert.equal(pages[i]!.final, i === pages.length - 1);
      if (i < pages.length - 1) assert.equal(pages[i]!.submodules, undefined);
      else assert.equal(pages[i]!.submodules?.length, 2);
    }
    const giant: [string, string, string][] = [[`超长路径_${"汉".repeat(80)}.txt`, h, "100644"], ["small.txt", h, "100644"]];
    const gpages = commitPages("0123456789abcdef", giant, [], [], 160);
    assert.equal(gpages.length, 2);
    assert.deepEqual(gpages[0]!.set, [giant[0]]);
    assert.deepEqual(gpages[1]!.set, [giant[1]]);
    assert.ok(Buffer.byteLength(JSON.stringify(gpages[1])) <= 160);
    const [pu, qu] = [await pair(), await pair()];
    const udir = join(tempdir(), "utf8-pages");
    mkdirSync(udir);
    const pad = "中文目录测试😀".repeat(10);
    for (let i = 0; i < 1100; i++) writeFileSync(join(udir, `${pad}-${i}.txt`), "x");
    await syncedAlike(pu, qu, "up1", udir);
    const c1s = pu.state.sent.filter(({ request }) => request.method === "sync.commit");
    assert.ok(c1s.length >= 2 && c1s.every(({ request: { workspace: _w, session: _s, key: _k, method: _m, ...pl } }) => Buffer.byteLength(JSON.stringify(pl)) <= 192 * 1024));
    for (let i = 0; i < 1100; i++) rmSync(join(udir, `${pad}-${i}.txt`));
    writeFileSync(join(udir, "keep.txt"), "k");
    await syncedAlike(pu, qu, "up2", udir);
    const c2s = pu.state.sent.filter(({ request }) => request.method === "sync.commit");
    assert.ok(c2s.length >= 2 && c2s.every(({ request: { workspace: _w, session: _s, key: _k, method: _m, ...pl } }) => Buffer.byteLength(JSON.stringify(pl)) <= 192 * 1024));

    // sync.have same-room blob reuse & strict cross-room isolation
    const ph = await pair();
    const hbase = tempdir();
    const [d1, d2, d3] = [join(hbase, "proj-a"), join(hbase, "proj-b"), join(hbase, "proj-c")];
    for (const d of [d1, d2, d3]) mkdirSync(join(d, "assets"), { recursive: true });
    const [sh1, sh2] = [randomBytes(128 * 1024), randomBytes(64 * 1024)];
    for (const d of [d1, d2, d3]) { writeFileSync(join(d, "assets/shared1.bin"), sh1); writeFileSync(join(d, "assets/shared2.bin"), sh2); }
    writeFileSync(join(d1, "only-a.txt"), "from-a\n");
    writeFileSync(join(d2, "only-b.txt"), "from-b\n");
    ph.state.record = true;
    ph.state.sent = [];
    const r1 = await ph.run("reuse-a", d1, "true");
    assert.equal(ph.state.sent.filter((s) => s.request.method === "sync.have").length, 0);
    assert.equal(r1.sync.sent.files, 3);
    ph.state.sent = [];
    const r2 = await ph.run("reuse-b", d2, "true");
    assert.ok(ph.state.sent.filter((s) => s.request.method === "sync.have").length >= 1);
    assert.equal(r2.sync.reused?.files, 2);
    assert.equal(r2.sync.reused?.bytes, sh1.length + sh2.length);
    assert.equal(r2.sync.sent.files, 1);
    const m2Root = ph.mirror("proj-b");
    assert.deepEqual(readFileSync(join(m2Root, "assets/shared1.bin")), sh1);
    assert.deepEqual(readFileSync(join(m2Root, "assets/shared2.bin")), sh2);
    assert.equal(readFileSync(join(m2Root, "only-b.txt"), "utf8"), "from-b\n");
    await ph.a.remote.ask(ph.B, { workspace: "ws", session: "s2", key: "reuse-c", method: "task.prepare", spec: { command: "true", dir: d3 } });
    const beginOther = await ph.a.remote.ask(ph.B, { workspace: "ws", session: "s2", key: "reuse-c", method: "sync.begin" });
    assert.equal(beginOther.blobReuseDonors, undefined);
    const gitBlobId = (buf: Buffer) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
    const haveOther = await ph.a.remote.ask(ph.B, { workspace: "ws", session: "s2", key: "reuse-c", method: "sync.have", id: beginOther.id, blobs: [[gitBlobId(sh1), sh1.length], [gitBlobId(sh2), sh2.length]] });
    assert.deepEqual(haveOther.have, []);
    assert.equal(haveOther.cow, 0);
    assert.equal(haveOther.copy, 0);
  });

  test("mb-dirsync: sweep idle dedup preemption by sync.begin during running_owners and post-collection cleanup", async (t) => {
    // Case 1: preempted during running_owners -> 0 dedup; unpreempted pass 2 -> >= 1 dedup
    const b1 = targetStation(t);
    const now = Date.now();
    const quietAt = now - 10 * 60 * 1000;
    const room1 = (b1.remote as any).room("ws", "peer1", "s1") as string;
    mkdirSync(join(room1, "mirrors"), { recursive: true });
    mkdirSync(join(room1, "work", "m1"), { recursive: true });
    mkdirSync(join(room1, "work", "m2"), { recursive: true });
    writeFileSync(join(room1, "session.json"), JSON.stringify({ workspace: "ws", station: "peer1", session: "s1", seen: quietAt }));
    writeFileSync(join(room1, "mirrors", "m1.json"), JSON.stringify({ files: {} }));
    writeFileSync(join(room1, "mirrors", "m2.json"), JSON.stringify({ files: {} }));
    writeFileSync(join(room1, "mirrors-used.json"), JSON.stringify({ m1: quietAt, m2: quietAt }));
    const dup1 = Buffer.alloc(64 * 1024, 0x5a);
    writeFileSync(join(room1, "work", "m1", "dup.bin"), dup1);
    writeFileSync(join(room1, "work", "m2", "dup.bin"), dup1);
    const logs1: string[] = [];
    const origTold1 = (b1.remote as any).told.bind(b1.remote);
    (b1.remote as any).told = (f: string, args: Json[]) => {
      if (f === "log" && typeof args[1] === "string" && args[1].startsWith("remote mirror dedup")) logs1.push(args[1]);
      return origTold1(f, args);
    };
    let sawDiskLow = false;
    let preemptFired = false;
    const origAsked1 = (b1.remote as any).asked.bind(b1.remote);
    (b1.remote as any).asked = async (f: string, args: Json[]) => {
      if (f === "node.diskLow") sawDiskLow = true;
      if (f === "store.jobsUp" && sawDiskLow && !preemptFired) {
        preemptFired = true;
        await (b1.remote as any).answer("ws", "peer1", { method: "sync.begin", session: "s1", key: "k1" }).catch(() => {});
        return [];
      }
      return await origAsked1(f, args);
    };
    await b1.remote.sweep(now);
    await until("preempt fired", () => preemptFired);
    await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(logs1, []);
    await b1.remote.sweep(now + 1000);
    await until("unpreempted dedup ran", () => logs1.length >= 1);

    // Case 2: preempted during post-collection tombstone cleanup -> 0 diskLow, 0 dedup
    const b2 = targetStation(t);
    const room2 = (b2.remote as any).room("ws", "peer1", "s1") as string;
    mkdirSync(join(room2, "mirrors"), { recursive: true });
    mkdirSync(join(room2, "work", "m1"), { recursive: true });
    mkdirSync(join(room2, "work", "m2"), { recursive: true });
    writeFileSync(join(room2, "session.json"), JSON.stringify({ workspace: "ws", station: "peer1", session: "s1", seen: quietAt }));
    writeFileSync(join(room2, "mirrors", "m1.json"), JSON.stringify({ name: "m1", dir: "/src/m1", files: {} }));
    writeFileSync(join(room2, "mirrors", "m2.json"), JSON.stringify({ name: "m2", dir: "/src/m2", files: {} }));
    writeFileSync(join(room2, "mirrors-used.json"), JSON.stringify({ m1: quietAt, m2: quietAt }));
    const dup2 = Buffer.alloc(64 * 1024, 0x6b);
    writeFileSync(join(room2, "work", "m1", "dup.bin"), dup2);
    writeFileSync(join(room2, "work", "m2", "dup.bin"), dup2);
    mkdirSync(join(b2.dir, "remote", "tombstones", "stale-tomb"), { recursive: true });
    const logs2: string[] = [];
    const origTold2 = (b2.remote as any).told.bind(b2.remote);
    (b2.remote as any).told = (f: string, args: Json[]) => {
      if (f === "log" && typeof args[1] === "string" && args[1].startsWith("remote mirror dedup")) logs2.push(args[1]);
      return origTold2(f, args);
    };
    let diskLowCalls = 0;
    let removeIntercepted = false;
    let validId = "";
    let validSyncDir = "";
    const origAsked2 = (b2.remote as any).asked.bind(b2.remote);
    (b2.remote as any).asked = async (f: string, args: Json[]) => {
      if (f === "node.diskLow") diskLowCalls++;
      if (f === "node.removeTask" && !removeIntercepted) {
        removeIntercepted = true;
        await (b2.remote as any).answer("ws", "peer1", { method: "task.prepare", session: "s1", key: "k1", spec: { command: "true", dir: "/src/m1" } });
        const begun = await (b2.remote as any).answer("ws", "peer1", { method: "sync.begin", session: "s1", key: "k1", dir: "/src/m1" });
        validId = typeof begun?.id === "string" ? begun.id : "";
        validSyncDir = typeof begun?.dir === "string" ? begun.dir : "";
      }
      return await origAsked2(f, args);
    };
    await b2.remote.sweep(now);
    assert.equal(removeIntercepted, true);
    assert.ok(validId.length > 0);
    assert.equal(validSyncDir, "m1", `expected sync.begin to target collected mirror m1, got ${JSON.stringify(validSyncDir)}`);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(diskLowCalls, 0);
    assert.deepEqual(logs2, []);
  });
});
