// station_task's `dir` (stillfail-pion): a source session's directory mirrored
// on another station before each start, only what changed sent, over the real station transport (mesh/peer.ts, its
// 1 MiB messages) between endpoints connected in memory; then what a task brings back and the patch of what it changed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, test } from "node:test";
import { LOOK_MS } from "./reference/admit.ts";
import { STOP_LOOK_MS } from "../src/jobs/jobs.ts";
import { RAW, blobId } from "../src/jobs/dirsync.ts";
import { MIRROR_IDLE_MS, MIRROR_LOW_RECENT_MS, MIRROR_RECENT_MS, hash, readJson, written } from "../src/jobs/remote.ts";
import { writeJson } from "./remote-records.ts";
import { DISK_LOW_BYTES } from "../src/ops/disk.ts";
import { withBytes } from "../src/mesh/bus.ts";
import { oneBytes } from "../src/mesh/files.ts";
import type { Json } from "../src/store/store.ts";
import { FOREVER, cleaned, git, pair, rounds, stamp, tempdir, until } from "./dirsync-pair.ts";

describe("dirsync", { concurrency: true }, () => {
  test("a content's id is Git's blob id", () => {
    assert.equal(blobId(Buffer.from("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
    assert.equal(blobId(Buffer.alloc(0)), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  });

  test("a Git directory sends what Git names; the next start only what changed, leaving the rest of the mirror alone", async () => {
    const p = await pair();
    const repo = join(p.home, "app");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n");
    writeFileSync(join(repo, "src", "a.txt"), "alpha\n");
    writeFileSync(join(repo, "src", "b.txt"), "beta\n");
    writeFileSync(join(repo, "run.sh"), "#!/bin/sh\necho run\n");
    chmodSync(join(repo, "run.sh"), 0o755);
    // Not compressible: it goes as it is.
    const big = randomBytes(3 * 1024 * 1024 + 17);
    writeFileSync(join(repo, "big.bin"), big);
    // Checked out with CRLF, LF in the index: its bytes are not what the index names.
    writeFileSync(join(repo, ".gitattributes"), "*.bat text eol=crlf\n");
    writeFileSync(join(repo, "w.bat"), "@echo off\r\necho hi\r\n");
    symlinkSync("src/a.txt", join(repo, "inside"));
    symlinkSync("/etc/hosts", join(repo, "outside"));
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "first");
    writeFileSync(join(repo, "notes.txt"), "untracked\n");
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "ignored\n");
    mkdirSync(join(repo, "dist"));
    writeFileSync(join(repo, "dist", "out.js"), "ignored\n");

    // The command leaves build output of its own beside the synced files.
    const first = await p.run("k1", repo, "mkdir -p node_modules && echo warm > node_modules/keep.js && cat src/a.txt > made.txt");
    assert.equal(first.prepared.dir, "app");
    assert.equal(first.started.job.cwd, p.mirror("app"));
    assert.equal(p.b.store.getJob(first.started.job.id)!.exitCode, 0);
    const s1 = first.sync;
    assert.equal(s1.git, true);
    assert.equal(s1.files, 9, "tracked and untracked, not ignored, not the link leading out");
    assert.deepEqual(s1.skipped, [{ path: "outside", why: "symbolic link leading out of the directory" }]);
    assert.equal(s1.sent.files, 9);
    assert.equal(s1.written, 9);
    assert.equal(s1.sent.requests, 1, "all of it after one request");
    const m = p.mirror("app");
    assert.equal(readFileSync(join(m, "src", "a.txt"), "utf8"), "alpha\n");
    assert.equal(readFileSync(join(m, "notes.txt"), "utf8"), "untracked\n");
    assert.equal(readFileSync(join(m, "w.bat"), "utf8"), "@echo off\r\necho hi\r\n", "the bytes on disk");
    assert.ok(readFileSync(join(m, "big.bin")).equals(big));
    assert.ok(statSync(join(m, "run.sh")).mode & 0o100, "the exec bit");
    assert.equal(statSync(join(m, "src", "a.txt")).mode & 0o111, 0);
    assert.equal(readlinkSync(join(m, "inside")), "src/a.txt");
    for (const gone of ["outside", "dist", join("node_modules", "dep"), ".git"]) assert.ok(!existsSync(join(m, gone)), gone);
    assert.equal(readFileSync(join(m, "made.txt"), "utf8"), "alpha\n");

    const kept = Object.fromEntries(["big.bin", "run.sh", "w.bat", "notes.txt", join("node_modules", "keep.js"), "made.txt"].map((f) => [f, stamp(join(m, f))]));
    writeFileSync(join(repo, "src", "a.txt"), "alpha, again\n");
    rmSync(join(repo, "src", "b.txt"));
    writeFileSync(join(repo, "src", "c.txt"), "gamma\n");
    const second = await p.run("k2", repo, "cat src/a.txt src/c.txt > made2.txt");
    const s2 = second.sync;
    assert.deepEqual([s2.files, s2.sent.files, s2.sent.bytes, s2.written, s2.removed, s2.sent.requests], [9, 2, 19, 2, 1, 1]);
    assert.equal(readFileSync(join(m, "src", "a.txt"), "utf8"), "alpha, again\n");
    assert.ok(!existsSync(join(m, "src", "b.txt")));
    assert.equal(readFileSync(join(m, "made2.txt"), "utf8"), "alpha, again\ngamma\n");
    for (const [file, was] of Object.entries(kept)) assert.deepEqual(stamp(join(m, file)), was, `${file} untouched`);
    assert.equal(readFileSync(join(m, "node_modules", "keep.js"), "utf8"), "warm\n");

    // Nothing changed: nothing goes.
    const third = await p.run("k3", repo, "true");
    assert.deepEqual([third.sync.sent.files, third.sync.written, third.sync.removed, third.sync.sent.requests], [0, 0, 0, 0]);
    // A synced file a command changed is kept when its source did not change.
    const fourth = await p.run("k4", repo, "echo local > src/a.txt");
    assert.equal(fourth.sync.sent.files, 0);
    const fifth = await p.run("k5", repo, "true");
    assert.deepEqual([fifth.sync.sent.files, fifth.sync.written], [0, 0]);
    assert.equal(readFileSync(join(m, "src", "a.txt"), "utf8"), "local\n");
    // Starting a started key again syncs nothing and returns its job.
    const again = await p.use("station_task", { key: "k5", action: "start" });
    assert.equal(again.job.id, fifth.started.job.id);
    assert.equal(again.sync, undefined);
  });

  test("another start preserves a synced file changed by the preceding task when the source is unchanged", async () => {
    const p = await pair();
    const dir = join(p.home, "recordings");
    mkdirSync(dir);
    writeFileSync(join(dir, "trace"), "original\n");
    await p.run("record", dir, "echo rerecorded > trace");
    await rounds(p.clock, "5 seconds", () => p.a.told.length === 1);
    await p.run("next", dir, "true");
    assert.equal(readFileSync(join(p.mirror("recordings"), "trace"), "utf8"), "rerecorded\n");
    assert.equal(readFileSync(join(dir, "trace"), "utf8"), "original\n");
  });

  test("sync refuses to overwrite different changes on the source and the mirror", async () => {
    const p = await pair();
    const dir = join(p.home, "conflicts");
    mkdirSync(dir);
    writeFileSync(join(dir, "trace"), "original\n");
    await p.run("record", dir, "echo remote > trace");
    await rounds(p.clock, "5 seconds", () => p.a.told.length === 1);
    writeFileSync(join(dir, "trace"), "local\n");
    await p.use("station_task", { key: "next", action: "prepare", command: "true", dir });
    await assert.rejects(p.use("station_task", { key: "next", action: "start" }), /conflict.*trace|trace.*conflict/i);
    assert.equal(readFileSync(join(p.mirror("conflicts"), "trace"), "utf8"), "remote\n");
    assert.equal(readFileSync(join(dir, "trace"), "utf8"), "local\n");
  });

  test("sync detects a remote change even when the task restored the file's mtime", async () => {
    const p = await pair();
    const dir = join(p.home, "same-mtime");
    mkdirSync(dir);
    writeFileSync(join(dir, "trace"), "before\n");
    await p.run("record", dir, "cp -p trace ../trace-stamp && printf 'remote\\n' > trace && touch -r ../trace-stamp trace");
    const manifestPath = join(p.b.remote.room("ws", p.A, "s1"), "mirrors", "same-mtime.json");
    const manifest = readJson(manifestPath);
    const st = statSync(join(p.mirror("same-mtime"), "trace"));
    assert.deepEqual([st.size, st.mtimeMs, st.ino], manifest.files.trace.slice(2, 5), "size, mtime and inode all match the synced file");
    // Even if a filesystem's ctime has the same coarse resolution, a path about to be overwritten is hashed again.
    manifest.files.trace[5] = st.ctimeMs;
    writeJson(manifestPath, manifest);
    writeFileSync(join(dir, "trace"), "source\n");
    await p.use("station_task", { key: "next", action: "prepare", command: "true", dir });
    await assert.rejects(p.use("station_task", { key: "next", action: "start" }), /conflict.*trace|trace.*conflict/i);
    assert.equal(readFileSync(join(p.mirror("same-mtime"), "trace"), "utf8"), "remote\n");
    assert.match(p.a.told.find(([, text]) => text.startsWith("Remote task record on "))![1], /changes\.patch/);
  });

  test("an older mirror manifest is rechecked without losing remote-only changes", async () => {
    const p = await pair();
    const dir = join(p.home, "old-manifest");
    mkdirSync(dir);
    writeFileSync(join(dir, "input"), "input\n");
    writeFileSync(join(dir, "trace"), "before\n");
    await p.run("record", dir, "cp -p trace ../old-stamp && printf 'remote\\n' > trace && touch -r ../old-stamp trace");
    const manifestPath = join(p.b.remote.room("ws", p.A, "s1"), "mirrors", "old-manifest.json");
    const manifest = readJson(manifestPath);
    for (const entry of Object.values(manifest.files) as unknown[][]) entry.length = 5;
    writeJson(manifestPath, manifest);
    await p.run("again", dir, "true");
    assert.equal(readFileSync(join(p.mirror("old-manifest"), "trace"), "utf8"), "remote\n");
    assert.equal(readJson(manifestPath).files.input.length, 6, "unchanged files are upgraded for the next sync");
    writeFileSync(join(dir, "trace"), "source\n");
    await p.use("station_task", { key: "next", action: "prepare", command: "true", dir });
    await assert.rejects(p.use("station_task", { key: "next", action: "start" }), /conflict.*trace|trace.*conflict/i);
    assert.equal(readFileSync(join(p.mirror("old-manifest"), "trace"), "utf8"), "remote\n");
  });

  test("sync refuses to overwrite a new result made in the mirror with a different new source file", async () => {
    const p = await pair();
    const dir = join(p.home, "new-results");
    mkdirSync(dir);
    writeFileSync(join(dir, "input"), "input\n");
    await p.run("record", dir, "echo remote > trace");
    await rounds(p.clock, "5 seconds", () => p.a.told.length === 1);
    writeFileSync(join(dir, "trace"), "local\n");
    await p.use("station_task", { key: "next", action: "prepare", command: "true", dir });
    await assert.rejects(p.use("station_task", { key: "next", action: "start" }), /conflict.*trace|trace.*conflict/i);
    assert.equal(readFileSync(join(p.mirror("new-results"), "trace"), "utf8"), "remote\n");
    assert.equal(readFileSync(join(dir, "trace"), "utf8"), "local\n");
  });

  test("a later task cannot replace a same-named result while the preceding task brings it back", async () => {
    const p = await pair();
    const dir = join(p.home, "back-race");
    mkdirSync(dir);
    writeFileSync(join(dir, "input"), "input\n");
    p.state.hold.add("file.get");
    try {
      await p.use("station_task", { key: "first", action: "prepare", command: "echo first > trace", dir, back: ["trace"] });
      const first = await p.use("station_task", { key: "first", action: "start" });
      await until("the first task ends", () => p.b.store.getJob(first.job.id)!.state !== "running");
      await until("the first result is being downloaded", () => p.state.held.length > 0);
      const mirrors = await p.use("station_task", { action: "mirrors" });
      assert.equal(mirrors.mirrors.find((m: Json) => m.name === "back-race").busy, true);
      await assert.rejects(cleaned(p.use, "back-race"), /in use/);
      await p.use("station_task", { key: "second", action: "prepare", command: "echo second > trace", dir, back: ["trace"] });
      await assert.rejects(p.use("station_task", { key: "second", action: "start" }), /first.*(collect|bring|result)/i);
    } finally {
      p.release();
    }
    await rounds(p.clock, "5 seconds", () => p.a.told.length === 1);
    assert.equal(readFileSync(join(p.home, "station-back", "first", "trace"), "utf8"), "first\n");
    const started = await p.use("station_task", { key: "second", action: "start" });
    await until("the second task ends", () => p.b.store.getJob(started.job.id)!.state !== "running");
    await rounds(p.clock, "5 seconds", () => p.a.told.length === 2);
    assert.equal(readFileSync(join(p.home, "station-back", "second", "trace"), "utf8"), "second\n");
  });

  test("a failed result download keeps the mirror until the result is saved and released", async () => {
    const p = await pair();
    const dir = join(p.home, "failed-back");
    mkdirSync(dir);
    writeFileSync(join(dir, "input"), "input\n");
    p.state.failFileGet = true;
    await p.run("first", dir, "echo first > trace", { back: ["trace"] });
    const notice = p.a.told.find(([, text]) => text.startsWith("Remote task first on "))![1];
    assert.match(notice, /not brought back.*station_file.*release/);
    await p.use("station_task", { key: "next", action: "prepare", command: "echo second > trace", dir });
    await assert.rejects(p.use("station_task", { key: "next", action: "start" }), /first.*(collect|bring|result)/i);
    await assert.rejects(cleaned(p.use, "failed-back"), /in use/);
    p.state.failFileGet = false;
    await p.use("station_file", { key: "first", direction: "download", path: "failed-back/trace", local: "saved-trace" });
    assert.equal(readFileSync(join(p.home, "saved-trace"), "utf8"), "first\n");
    await p.use("station_task", { key: "first", action: "release" });
    const next = await p.use("station_task", { key: "next", action: "start" });
    await until("the next task ends", () => p.b.store.getJob(next.job.id)!.state !== "running");
    assert.equal(readFileSync(join(p.mirror("failed-back"), "trace"), "utf8"), "second\n");
  });

  test("matching source and remote changes become the base for a later sync", async () => {
    const p = await pair();
    const dir = join(p.home, "adopt");
    mkdirSync(dir);
    writeFileSync(join(dir, "trace"), "original\n");
    await p.run("first", dir, "echo remote > trace");
    writeFileSync(join(dir, "trace"), "remote\n");
    const same = await p.run("same", dir, "true");
    assert.equal(same.sync.written, 0);
    writeFileSync(join(dir, "trace"), "new local\n");
    await p.run("new", dir, "true");
    assert.equal(readFileSync(join(p.mirror("adopt"), "trace"), "utf8"), "new local\n");
  });

  test("a target without result protection is refused before a task runs", async () => {
    const p = await pair();
    const dir = join(p.home, "old-target");
    mkdirSync(dir);
    writeFileSync(join(dir, "input"), "input\n");
    p.state.beforeSafe = true;
    await p.use("station_task", { key: "one", action: "prepare", command: "echo ran > result", dir });
    await assert.rejects(p.use("station_task", { key: "one", action: "start" }), /cannot protect remote results.*update/i);
    assert.equal(p.b.store.listJobs(null).length, 0);
  });

  test("a directory outside Git: all its files but dependencies and build output", async () => {
    const p = await pair();
    const dir = join(tempdir(), "plain");
    mkdirSync(join(dir, "src", "node_modules", "x"), { recursive: true });
    mkdirSync(join(dir, "target", "debug"), { recursive: true });
    writeFileSync(join(dir, "src", "main.c"), "int main;\n");
    writeFileSync(join(dir, "src", "node_modules", "x", "i.js"), "no\n");
    writeFileSync(join(dir, "target", "debug", "app"), "no\n");
    writeFileSync(join(dir, "same-1"), "twins\n");
    writeFileSync(join(dir, "same-2"), "twins\n");
    const local = await p.a.remote.listLocal(dir);
    assert.equal(local.git, false);
    assert.deepEqual(local.files.map((f: { path: string }) => f.path), ["same-1", "same-2", "src/main.c"]);
    const first = await p.run("p1", dir, "ls -R . > ../tree.txt");
    assert.deepEqual([first.sync.git, first.sync.files, first.sync.sent.files, first.sync.written], [false, 3, 2, 3], "one content sent once");
    const m = p.mirror("plain");
    assert.equal(readFileSync(join(m, "same-2"), "utf8"), "twins\n");
    assert.ok(!existsSync(join(m, "target")));
    assert.ok(!existsSync(join(m, "src", "node_modules")));
    // A rename on the source is a copy there, nothing sent.
    const before = stamp(join(m, "src", "main.c"));
    execFileSync("mv", [join(dir, "same-2"), join(dir, "renamed")]);
    const second = await p.run("p2", dir, "true");
    assert.deepEqual([second.sync.sent.files, second.sync.written, second.sync.removed], [0, 1, 1]);
    assert.equal(readFileSync(join(m, "renamed"), "utf8"), "twins\n");
    assert.deepEqual(stamp(join(m, "src", "main.c")), before);
  });

  test("a session's prepared tasks are kept in a directory of its own, one from before moved there; closing it removes them", async () => {
    const p = await pair();
    const dir = join(tempdir(), "kept");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.txt"), "a\n");
    const prepared = join(p.a.dir, "remote", "prepared");
    const own = join(prepared, hash("s1"));
    await p.use("station_task", { key: "k1", action: "prepare", command: "true", dir });
    const [name] = readdirSync(own);
    assert.ok(name!.endsWith(".json"));
    // Kept as before: started from there until it is moved, then moved into the session's.
    renameSync(join(own, name!), join(prepared, name!));
    assert.equal((await p.use("station_task", { key: "k1", action: "start" })).sync.git, false);
    await p.a.remote["movePrepared"]();
    assert.deepEqual(readdirSync(prepared), [hash("s1")]);
    assert.deepEqual(readdirSync(own), [name]);
    p.a.remote.closeSession("s1");
    await until("its prepared tasks go", () => !existsSync(own));
  });

  test("one task at a time in a mirror: a sync while one runs there is refused, nothing started", async () => {
    const p = await pair({ queue: true });
    const queueClock = p.queueClock!;
    const dir = join(tempdir(), "busy");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), "1\n");
    await p.use("station_task", { key: "long", action: "prepare", command: FOREVER, dir });
    const long = await p.use("station_task", { key: "long", action: "start" });
    assert.equal(long.job.state, "running");
    await p.use("station_task", { key: "next", action: "prepare", command: "true", dir });
    writeFileSync(join(dir, "f"), "2\n");
    await assert.rejects(p.use("station_task", { key: "next", action: "start" }), /nothing was started: task long is running in busy/);
    assert.equal(readFileSync(join(p.mirror("busy"), "f"), "utf8"), "1\n", "the running task's files untouched");
    assert.deepEqual((await p.use("station_task", { key: "next", action: "get" })).job, null);
    // Another directory of the session is free meanwhile.
    const other = join(tempdir(), "other");
    mkdirSync(other);
    writeFileSync(join(other, "g"), "g\n");
    // (started beside the long one once the queue has room: on its clock, a look at a time)
    await p.use("station_task", { key: "free", action: "prepare", command: "cat g", dir: other });
    const free = await p.use("station_task", { key: "free", action: "start" });
    assert.equal(free.sync.sent.files, 1);
    await rounds(queueClock, `${LOOK_MS} millis`, () => p.b.store.getJob(free.job.id)!.state !== "running");
    // (its stop's grace looks on that clock too)
    let stopped = false;
    const stopping = p.use("station_task", { key: "long", action: "stop" }).finally(() => (stopped = true));
    await rounds(queueClock, `${STOP_LOOK_MS} millis`, () => stopped);
    await stopping;
    await rounds(p.clock, "5 seconds", () => p.a.told.some(([, text]) => text.startsWith("Remote task long on ")));
    const next = await p.use("station_task", { key: "next", action: "start" });
    assert.equal(next.sync.sent.files, 1);
    assert.equal(readFileSync(join(p.mirror("busy"), "f"), "utf8"), "2\n");
  });

  test("the target's program unpacks the pieces sent: one asked again skipped, out of order or not its id refused, nothing left of them in Node", async () => {
    const p = await pair();
    const dir = join(p.home, "raw");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), "f\n");
    const prepared = await p.use("station_task", { key: "k", action: "prepare", command: "true", dir });
    const ask = (method: string, more: Json) => p.a.remote.ask(p.B, { workspace: "ws", session: "s1", key: "k", method, ...more });
    const { id } = await ask("sync.begin", { safe: 1 });
    const blobs = join(p.b.remote.room("ws", p.A, "s1"), "sync", prepared.dir, "blobs");
    const landing = join(p.b.dir, "remote", "landing");
    type Piece = [string, number, number, number];
    const put = (index: Piece[], data: Buffer, more: Json = {}) => ask("sync.put", withBytes({ id, blobs: index, ...more }, oneBytes(zstdCompressSync(data))));
    const content = randomBytes(1000);
    const hash = blobId(content);
    const head: Piece = [hash, 1000, 0, 600];
    const rest: Piece = [hash, 1000, 600, 400];
    const part = () => (existsSync(join(blobs, `${hash}.part`)) ? statSync(join(blobs, `${hash}.part`)).size : null);

    assert.deepEqual(await put([head], content.subarray(0, 600)), { pieces: 1 });
    assert.equal(part(), 600);
    // asked again (its answer lost): nothing written twice
    assert.deepEqual(await put([head], content.subarray(0, 600)), { pieces: 1 });
    assert.equal(part(), 600);
    await assert.rejects(put([[hash, 1000, 900, 100]], content.subarray(900)), /a content's pieces came out of order/);
    // From a station from before, base64 in the request; a path another station names is never where it is read.
    const old = { id, blobs: [rest], data: zstdCompressSync(content.subarray(600)).toString("base64"), landed: join(p.a.dir, "nothing") };
    assert.deepEqual(await ask("sync.put", old), { pieces: 1 });
    assert.equal(part(), null);
    assert.ok(readFileSync(join(blobs, hash)).equals(content));
    assert.deepEqual(await put([head, rest], content), { pieces: 2 }, "a content there already: skipped");
    assert.ok(readFileSync(join(blobs, hash)).equals(content));

    // A content that is not what its id says is not kept.
    const other = randomBytes(10);
    await assert.rejects(put([[blobId(randomBytes(10)), 10, 0, 10]], other), /a content sent does not match its id/);
    assert.deepEqual(readdirSync(blobs), [hash]);
    // What is refused before anything is written.
    await assert.rejects(put(Array.from({ length: 2001 }, (): Piece => [hash, 1, 0, 1]), Buffer.alloc(2001)), /bad pieces/);
    await assert.rejects(put([["not an id", 1, 0, 1]], Buffer.alloc(1)), /bad piece/);
    await assert.rejects(put([[hash, 10, 5, 6]], Buffer.alloc(6)), /bad piece/);
    await assert.rejects(put([[hash, 1024 ** 3 + 1, 0, 1]], Buffer.alloc(1)), /bad piece/);
    await assert.rejects(put([[hash, RAW + 1, 0, RAW + 1]], Buffer.alloc(1)), /too much in one request/);
    await assert.rejects(put([[hash, 10, 0, 10]], Buffer.alloc(5)), /pieces do not match their data/);
    // what unpacks to more than a request may hold is unpacked no further than that
    await assert.rejects(put([[hash, RAW, 0, RAW]], Buffer.alloc(RAW + 1)), /more than 16777216 bytes unpacked/);
    await assert.rejects(ask("sync.put", { id, blobs: [rest], data: "abc" }), /Invalid input length or symbol/);
    assert.deepEqual(readdirSync(blobs), [hash]);
    // each request's packed bytes landed for the program and let go once it answered
    assert.deepEqual(readdirSync(landing).flatMap((d) => readdirSync(join(landing, d))), []);
  });

  test("to a station from before, contents and files go in chunks of base64, each within its transport's message", async () => {
    const p = await pair({ before: true });
    const dir = join(p.home, "old");
    mkdirSync(dir);
    // Not compressible: in several requests.
    const big = randomBytes(3 * 1024 * 1024 + 17);
    writeFileSync(join(dir, "big.bin"), big);
    const ran = await p.run("k1", dir, "cp big.bin out.bin");
    assert.ok(ran.sync.sent.requests >= 5, `in pieces: ${ran.sync.sent.requests}`);
    assert.ok(readFileSync(join(p.mirror("old"), "big.bin")).equals(big));
    const input = join(p.home, "input.bin");
    writeFileSync(input, big);
    await p.use("station_task", { key: "up", action: "prepare", command: "cp input.bin copy.bin" });
    const before = p.state.asked.length;
    assert.equal((await p.use("station_file", { key: "up", direction: "upload", local: input, path: "input.bin" })).bytes, big.length);
    assert.ok(p.state.asked.slice(before).filter((m) => m === "file.put").length >= 12, "256 KiB at a time");
    const started = await p.use("station_task", { key: "up", action: "start" });
    await until("it ends", () => p.b.store.getJob(started.job.id)!.state !== "running");
    await p.use("station_file", { key: "up", direction: "download", path: "copy.bin", local: "copy.bin" });
    assert.ok(readFileSync(join(p.home, "copy.bin")).equals(big));
    assert.ok(p.state.asked.filter((m) => m === "file.get").length >= 12, "256 KiB at a time");
  });

  test("a station's syncs send their contents one request at a time, side by side as they go", async () => {
    const p = await pair();
    const dirs = ["one", "two", "three"].map((name) => {
      const dir = join(tempdir(), name);
      mkdirSync(dir);
      // Random, so nothing packs small.
      for (let i = 0; i < 3; i++) writeFileSync(join(dir, `f${i}`), randomBytes(900 * 1024));
      return dir;
    });
    for (const [i, dir] of dirs.entries()) await p.use("station_task", { key: `k${i}`, action: "prepare", command: "cat f0 f1 f2 | wc -c", dir });
    const started = await Promise.all(dirs.map((_, i) => p.use("station_task", { key: `k${i}`, action: "start" })));
    for (const s of started) assert.equal(s.sync.sent.files, 3);
    assert.equal(p.state.asked.filter((m) => m === "sync.put").length, 3, "each directory's contents after one request");
    assert.equal(p.state.most, 1, "never two contents' requests under way at once");
    for (const s of started) await until("it ends", () => p.b.store.getJob(s.job.id)!.state !== "running");
    await until("the first mirror's results are delivered", () => p.a.told.some(([, text]) => text.startsWith("Remote task k0 on ") && text.includes('"state":"exited"')));
    // A file uploaded meanwhile waits its turn the same way.
    const input = join(p.home, "input.bin");
    writeFileSync(input, randomBytes(700 * 1024));
    for (let i = 0; i < 3; i++) writeFileSync(join(dirs[0]!, `f${i}`), randomBytes(900 * 1024));
    await p.use("station_task", { key: "up", action: "prepare", command: "wc -c input.bin" });
    await p.use("station_task", { key: "k3", action: "prepare", command: "true", dir: dirs[0] });
    const [upload, synced] = await Promise.all([
      p.use("station_file", { key: "up", direction: "upload", local: input, path: "input.bin" }),
      p.use("station_task", { key: "k3", action: "start" }),
    ]);
    assert.equal(synced.sync.sent.files, 3);
    assert.equal(upload.bytes, 700 * 1024);
    assert.equal(p.state.most, 1);
  });

  test("a start whose sync outlasts its answer says so; asked again with the key it takes up that sync, not another", async () => {
    const p = await pair();
    const dir = join(tempdir(), "big");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), randomBytes(64 * 1024));
    await p.use("station_task", { key: "k", action: "prepare", command: "wc -c f", dir });
    p.state.hold.add("sync.put");
    const ask = () => {
      const answer = { value: null as Json };
      const asked = p.use("station_task", { key: "k", action: "start" }).then((v) => (answer.value = v));
      return { answer, asked };
    };
    // Its answer comes once SYNC_ANSWER_MS has gone by on the clock, whatever the sync does meanwhile.
    const first = ask();
    await until("the contents are sent", () => p.state.held.length === 1);
    await rounds(p.clock, "5 seconds", () => first.answer.value !== null);
    assert.equal(first.answer.value.syncing, true);
    assert.match(first.answer.value.note, /still being synced .*same key/);
    const again = ask();
    await rounds(p.clock, "5 seconds", () => again.answer.value !== null);
    assert.equal(again.answer.value.syncing, true);
    assert.equal(p.state.asked.filter((m) => m === "sync.begin").length, 1, "asked again: no other sync began");
    assert.equal(p.state.held.length, 1, "and nothing more was sent");
    // The sync ends while no start waits: the next start takes what it did and starts the task.
    p.release();
    await until("it is committed", () => p.state.asked.includes("sync.commit"));
    const last = await p.use("station_task", { key: "k", action: "start" });
    assert.equal(last.sync.sent.files, 1);
    // Started: running, or (`wc` is quick, and the start's record is written before it answers) already ended.
    assert.ok(["running", "exited"].includes(last.job.state), last.job.state);
    assert.equal(p.state.asked.filter((m) => m === "sync.begin").length, 1);
    await until("it ends", () => p.b.store.getJob(last.job.id)!.state !== "running");
    // A start after that is one asked again: the same job (its sync only finds the task started).
    const after = await p.use("station_task", { key: "k", action: "start" });
    assert.equal(after.job.id, last.job.id);
    assert.equal(p.state.asked.filter((m) => m === "sync.begin").length, 2);
  });

  test("a station from before directory sync is refused before anything runs there", async () => {
    const p = await pair();
    const dir = join(tempdir(), "repo");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), "1\n");
    p.state.old = true;
    await assert.rejects(p.use("station_task", { key: "k", action: "prepare", command: "make", dir }), /from before directory sync and would run the task without the files/);
    assert.ok(!p.state.asked.includes("task.prepare"));
    await assert.rejects(p.use("station_task", { key: "k", action: "prepare", command: "make", dir: "relative" }), /absolute path/);
    // One that changed under it after prepare: start refuses, nothing started.
    p.state.old = false;
    await p.use("station_task", { key: "k", action: "prepare", command: "make", dir });
    p.state.old = true;
    await assert.rejects(p.use("station_task", { key: "k", action: "start" }), /cannot sync directories .*nothing was started/);
    assert.ok(!p.state.asked.includes("task.start"));
    // And a target never starts a task with a directory that was not synced (a source that does not sync).
    p.state.old = false;
    await assert.rejects(p.b.remote.handle("ws", p.A, { method: "task.start", session: "s1", key: "k" }), /has not been synced/);
    // Tasks without a directory work as before.
    const plain = await p.use("station_task", { key: "plain", action: "prepare", command: "true" });
    assert.deepEqual(plain, { key: "plain", prepared: true });
  });

  test("what a task brings back comes into the session, and what it changed of its directory as a patch", async () => {
    const p = await pair();
    const repo = join(p.home, "proj");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.txt"), "one\n");
    writeFileSync(join(repo, "src", "gone.txt"), "bye\n");
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "first");
    const command = "mkdir -p out/sub && echo report > out/r.txt && printf 'bin' > out/sub/b.bin && echo two >> src/a.txt && rm src/gone.txt";
    const { started } = await p.run("k1", repo, command, { back: ["out", "missing.txt"] });
    assert.equal(p.b.store.getJob(started.job.id)!.exitCode, 0);
    await rounds(p.clock, "5 seconds", () => p.a.told.length > 0);
    const told = p.a.told[0]![1];
    const result = JSON.parse(told.slice(told.indexOf("{")));
    const back = join(p.home, "station-back", "k1");
    assert.deepEqual(result.back.files, { dir: back, count: 2, files: ["out/r.txt", "out/sub/b.bin"], missing: ["missing.txt: not there"] });
    assert.equal(readFileSync(join(back, "out", "r.txt"), "utf8"), "report\n");
    assert.equal(readFileSync(join(back, "out", "sub", "b.bin"), "utf8"), "bin");
    assert.deepEqual(result.back.changed.files, ["src/a.txt", "src/gone.txt"]);
    // Nothing here was changed; the patch applies.
    assert.equal(readFileSync(join(repo, "src", "a.txt"), "utf8"), "one\n");
    assert.equal(result.back.changed.patch, join(back, "changes.patch"));
    git(repo, "apply", "--check", result.back.changed.patch);
    git(repo, "apply", result.back.changed.patch);
    assert.equal(readFileSync(join(repo, "src", "a.txt"), "utf8"), "one\ntwo\n");
    assert.ok(!existsSync(join(repo, "src", "gone.txt")));
  });

  /// A directory of `files` (name → contents) under a new temporary one.
  const dirOf = (name: string, files: Record<string, string>) => {
    const dir = join(tempdir(), name);
    mkdirSync(dir);
    for (const [file, contents] of Object.entries(files)) writeFileSync(join(dir, file), contents);
    return dir;
  };
  /// Says when a mirror of the session was last used, as the target's record keeps it: once written (the program's
  /// sweep reads the record waiting only for its own writes, not for Node's).
  const usedAt = (p: Awaited<ReturnType<typeof pair>>, at: Record<string, number>) => {
    const record = join(p.b.remote.room("ws", p.A, "s1"), "mirrors-used.json");
    return writeJson(record, { ...readJson(record), ...at });
  };

  test("a mirror no task has used for a day goes with what its tasks made; the session's other files stay, the next start syncs it anew", async () => {
    const p = await pair();
    const old = dirOf("old", { "a.txt": "a\n", "b.txt": "b\n" });
    const fresh = dirOf("fresh", { "c.txt": "c\n" });
    await p.run("o1", old, "echo built > made.txt");
    await p.run("f1", fresh, "true");
    // Something a task made beside the mirrors, in the session's own directory.
    const own = join(p.b.remote.room("ws", p.A, "s1"), "work", "ember-src");
    mkdirSync(own);
    writeFileSync(join(own, "keep"), "x\n");
    const later = Date.now() + MIRROR_IDLE_MS + 60_000;
    await usedAt(p, { fresh: later - 1000 });
    await p.b.remote.sweep(later);
    assert.ok(!existsSync(p.mirror("old")), "the unused mirror went");
    assert.ok(existsSync(join(p.mirror("fresh"), "c.txt")), "the one used within the day stays");
    assert.ok(existsSync(join(own, "keep")), "what is not a mirror stays");
    assert.ok(existsSync(p.b.remote.room("ws", p.A, "s1")), "the session's directory stays");
    // Started again, it is synced from nothing: every file goes.
    const again = await p.run("o2", old, "cat a.txt b.txt > both.txt; test ! -e made.txt");
    assert.equal(p.b.store.getJob(again.started.job.id)!.exitCode, 0);
    assert.deepEqual([again.sync.sent.files, again.sync.written], [2, 2]);
    assert.equal(readFileSync(join(p.mirror("old"), "both.txt"), "utf8"), "a\nb\n");
  });

  test("on a disk running low the longest unused mirrors go first, until there is enough free; one in use or used within the hour stays", async () => {
    const p = await pair();
    const names = ["oldest", "older", "recent", "busy"];
    const dirs = Object.fromEntries(names.map((name) => [name, dirOf(name, { "f.txt": `${name}\n` })]));
    // One after another: an ended task counts as a use, so these were used in this order.
    for (const name of names) await p.run(`${name}-1`, dirs[name]!, "true");
    await p.use("station_task", { key: "busy-2", action: "prepare", command: FOREVER, dir: dirs.busy });
    await p.use("station_task", { key: "busy-2", action: "start" });
    const now = Date.now() + 3 * MIRROR_RECENT_MS;
    const left = () => names.filter((n) => existsSync(p.mirror(n)));
    // Plenty free: nothing goes.
    await p.b.remote.relieve(now);
    assert.deepEqual(left(), names);
    // Low until the first has gone.
    p.disk.free = () => (existsSync(p.mirror("oldest")) ? DISK_LOW_BYTES - 1 : DISK_LOW_BYTES);
    await p.b.remote.relieve(now);
    assert.deepEqual(left(), ["older", "recent", "busy"], "the longest unused went, and only it");
    // Still low: the rest go, but the one used within the hour and the one a task runs in.
    await usedAt(p, { recent: now - 60_000 });
    p.disk.free = () => DISK_LOW_BYTES - 1;
    await p.b.remote.relieve(now);
    assert.deepEqual(left(), ["recent", "busy"]);
    await p.use("station_task", { key: "busy-2", action: "stop" });
  });

  test("under critical low disk relieve evicts idle mirrors older than 2 minutes in LRU order and then idle session rooms", async () => {
    const p = await pair();
    const mOlder = dirOf("m-older", { "f.txt": "older\n" });
    const mNewer = dirOf("m-newer", { "f.txt": "newer\n" });
    const mFresh = dirOf("m-fresh", { "f.txt": "fresh\n" });
    const mBusy = dirOf("m-busy", { "f.txt": "busy\n" });
    await p.run("r1", mOlder, "true");
    await p.run("r2", mNewer, "true");
    await p.run("r3", mFresh, "true");
    await p.run("r4", mBusy, "true");
    await p.use("station_task", { key: "busy-keep", action: "prepare", command: FOREVER, dir: mBusy });
    const busyKeep = await p.use("station_task", { key: "busy-keep", action: "start" });

    // Non-mirror artifact in the session's room (outside mirrors).
    const room = p.b.remote.room("ws", p.A, "s1");
    writeFileSync(join(room, "work", "big.bin"), "x".repeat(64));

    const now = Date.now() + 10 * 60_000;
    await usedAt(p, {
      "m-older": now - 5 * 60_000,
      "m-newer": now - 3 * 60_000,
      "m-fresh": now - 30_000,
    });
    const left = () => ["m-older", "m-newer", "m-fresh", "m-busy"].filter((n) => existsSync(p.mirror(n)));

    // Soft pass (1 h recent window) leaves all four mirrors intact.
    p.disk.free = () => DISK_LOW_BYTES - 1;
    await p.b.remote.relieve(now, DISK_LOW_BYTES);
    assert.deepEqual(left(), ["m-older", "m-newer", "m-fresh", "m-busy"]);

    // Critical pass stops after removing the oldest >2 min mirror once space recovers.
    p.disk.free = () => (existsSync(p.mirror("m-older")) ? DISK_LOW_BYTES - 1 : DISK_LOW_BYTES);
    await p.b.remote.relieve(now, DISK_LOW_BYTES, { recentMs: MIRROR_LOW_RECENT_MS, evictRooms: true });
    assert.deepEqual(left(), ["m-newer", "m-fresh", "m-busy"], "oldest >2 min mirror evicted first");
    assert.ok(existsSync(room), "room stays once space recovered");

    // Still critically low: evicts m-newer (>2 min), keeps m-fresh (<2 min) and m-busy (running task), and keeps room while task runs.
    p.disk.free = () => DISK_LOW_BYTES - 1;
    await p.b.remote.relieve(now, DISK_LOW_BYTES, { recentMs: MIRROR_LOW_RECENT_MS, evictRooms: true });
    assert.deepEqual(left(), ["m-fresh", "m-busy"], "fresh (<2 min) and busy mirrors stay");
    assert.ok(existsSync(room), "room with a running task stays even under critical low disk");

    // Once the running task stops, its results are collected (`task.collected`), and the room has been idle past
    // MIRROR_LOW_RECENT_MS, critical low disk evicts the room too.
    await p.use("station_task", { key: "busy-keep", action: "stop" });
    await until("busy-keep stopped", () => {
      const st = p.b.store.getJob(busyKeep.job.id)!.state;
      return st !== "running" && st !== "stopping";
    });
    await rounds(p.clock, "5 seconds", () => p.a.told.some(([, text]) => text.startsWith("Remote task busy-keep on ")));
    const later = Date.now() + 20 * 60_000;
    await usedAt(p, { "m-fresh": later - 3 * 60_000, "m-busy": later - 3 * 60_000 });
    await p.b.remote.relieve(later, DISK_LOW_BYTES, { recentMs: MIRROR_LOW_RECENT_MS, evictRooms: true });
    assert.ok(!existsSync(room), "idle remote session room is evicted when disk stays critically low");
  });

  test("regular files and symlinks with identical hash never cross-reuse; exec bit changes reuse regular files", async () => {
    const p = await pair();
    const dir = join(tempdir(), "reuse-kind");
    mkdirSync(dir);
    writeFileSync(join(dir, "target.txt"), "payload\n");
    // Regular file whose content equals the symlink target string "target.txt" (same Git blob id!)
    writeFileSync(join(dir, "as-file"), "target.txt");
    const r1 = await p.run("rk1", dir, "true");
    assert.equal(r1.sync.sent.files, 2);
    const m = p.mirror("reuse-kind");
    assert.ok(!lstatSync(join(m, "as-file")).isSymbolicLink());
    assert.equal(readFileSync(join(m, "as-file"), "utf8"), "target.txt");

    // Standalone zero-upload batch: regular -> exec with identical hash (no symlink in batch)
    writeFileSync(join(dir, "as-exec-only"), "target.txt");
    chmodSync(join(dir, "as-exec-only"), 0o755);
    const rExecOnly = await p.run("rk1-exec", dir, "true");
    assert.equal(rExecOnly.sync.sent.files, 0, "regular -> exec same-hash reuse uploads 0 blobs");
    assert.ok(!lstatSync(join(m, "as-exec-only")).isSymbolicLink());
    assert.ok((statSync(join(m, "as-exec-only")).mode & 0o100) !== 0, "exec bit applied on zero-upload reuse");

    // Add a symlink pointing to "target.txt" (same hash as as-file) + an exec copy of as-file
    symlinkSync("target.txt", join(dir, "as-link"));
    writeFileSync(join(dir, "as-exec"), "target.txt");
    chmodSync(join(dir, "as-exec"), 0o755);
    const r2 = await p.run("rk2", dir, "true");
    // as-link must NOT reuse regular file as-file (1 blob sent); as-exec reuses regular file as-file
    assert.equal(r2.sync.sent.files, 1);
    assert.ok(lstatSync(join(m, "as-link")).isSymbolicLink());
    assert.equal(readlinkSync(join(m, "as-link")), "target.txt");
    assert.ok(!lstatSync(join(m, "as-exec")).isSymbolicLink());
    assert.ok((statSync(join(m, "as-exec")).mode & 0o100) !== 0, "exec bit restored on reused regular file");

    // Add another symlink with the same target -> reused from as-link without resending
    symlinkSync("target.txt", join(dir, "as-link-2"));
    const r3 = await p.run("rk3", dir, "true");
    assert.equal(r3.sync.sent.files, 0);
    assert.ok(lstatSync(join(m, "as-link-2")).isSymbolicLink());
    assert.equal(readlinkSync(join(m, "as-link-2")), "target.txt");

    // Flip regular -> symlink and symlink -> regular with same hash
    rmSync(join(dir, "as-file"));
    rmSync(join(dir, "as-exec"));
    symlinkSync("target.txt", join(dir, "as-file"));
    rmSync(join(dir, "as-link"));
    rmSync(join(dir, "as-link-2"));
    writeFileSync(join(dir, "as-link"), "target.txt");
    chmodSync(join(dir, "as-link"), 0o755);
    const r4 = await p.run("rk4", dir, "true");
    assert.ok(lstatSync(join(m, "as-file")).isSymbolicLink());
    assert.equal(readlinkSync(join(m, "as-file")), "target.txt");
    assert.ok(!lstatSync(join(m, "as-link")).isSymbolicLink());
    assert.equal(readFileSync(join(m, "as-link"), "utf8"), "target.txt");
    assert.ok((statSync(join(m, "as-link")).mode & 0o100) !== 0);
    assert.equal(r4.sync.written, 2);
  });

  test("put_blobs verifies complete .part length and hash before rename: valid retry, bad hash, oversize, empty file", async () => {
    const p = await pair();
    const dir = join(p.home, "part-verify");
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), "f\n");
    const prepared = await p.use("station_task", { key: "pv", action: "prepare", command: "true", dir });
    const ask = (method: string, more: Json) => p.a.remote.ask(p.B, { workspace: "ws", session: "s1", key: "pv", method, ...more });
    const { id } = await ask("sync.begin", { safe: 1 });
    const blobs = join(p.b.remote.room("ws", p.A, "s1"), "sync", prepared.dir, "blobs");
    mkdirSync(blobs, { recursive: true });
    type Piece = [string, number, number, number];
    const put = (index: Piece[], data: Buffer) => ask("sync.put", withBytes({ id, blobs: index }, oneBytes(zstdCompressSync(data))));

    // 1. Complete valid .part left on disk before rename -> last-piece retry verifies and renames to done
    const valid = randomBytes(1000);
    const validHash = blobId(valid);
    writeFileSync(join(blobs, `${validHash}.part`), valid);
    assert.deepEqual(await put([[validHash, 1000, 600, 400]], valid.subarray(600)), { pieces: 1 });
    assert.ok(!existsSync(join(blobs, `${validHash}.part`)));
    assert.ok(readFileSync(join(blobs, validHash)).equals(valid));

    // 2. Complete .part with bad hash -> refused, .part deleted, done not created, clean retry recovers
    const badContent = randomBytes(1000);
    const badHash = blobId(badContent);
    writeFileSync(join(blobs, `${badHash}.part`), Buffer.alloc(1000, 0xaa));
    await assert.rejects(put([[badHash, 1000, 600, 400]], badContent.subarray(600)), /a content sent does not match its id/);
    assert.ok(!existsSync(join(blobs, `${badHash}.part`)));
    assert.ok(!existsSync(join(blobs, badHash)));
    assert.deepEqual(await put([[badHash, 1000, 0, 1000]], badContent), { pieces: 1 });
    assert.ok(readFileSync(join(blobs, badHash)).equals(badContent));

    // 3. Oversize .part -> refused, .part deleted, clean retry recovers
    const overContent = randomBytes(500);
    const overHash = blobId(overContent);
    writeFileSync(join(blobs, `${overHash}.part`), Buffer.concat([overContent, Buffer.from("extra")]));
    await assert.rejects(put([[overHash, 500, 0, 500]], overContent), /a content sent does not match its id/);
    assert.ok(!existsSync(join(blobs, `${overHash}.part`)));
    assert.ok(!existsSync(join(blobs, overHash)));
    assert.deepEqual(await put([[overHash, 500, 0, 500]], overContent), { pieces: 1 });
    assert.ok(readFileSync(join(blobs, overHash)).equals(overContent));

    // 4. Empty file: oversize .part refused & cleaned; existing valid 0-byte .part verifies & commits
    const emptyHash = blobId(Buffer.alloc(0));
    writeFileSync(join(blobs, `${emptyHash}.part`), Buffer.from("not-empty"));
    await assert.rejects(put([[emptyHash, 0, 0, 0]], Buffer.alloc(0)), /a content sent does not match its id/);
    assert.ok(!existsSync(join(blobs, `${emptyHash}.part`)));
    writeFileSync(join(blobs, `${emptyHash}.part`), Buffer.alloc(0));
    assert.deepEqual(await put([[emptyHash, 0, 0, 0]], Buffer.alloc(0)), { pieces: 1 });
    assert.ok(!existsSync(join(blobs, `${emptyHash}.part`)));
    assert.equal(readFileSync(join(blobs, emptyHash)).length, 0);
  });

  test("remove distinguishes ENOENT, EACCES (preserving manifest for retry), and parent-directory escape", async () => {
    const p = await pair();
    const dir = join(tempdir(), "remove-edges");
    mkdirSync(join(dir, "sub"), { recursive: true });
    mkdirSync(join(dir, "esc"), { recursive: true });
    writeFileSync(join(dir, "gone.txt"), "gone\n");
    writeFileSync(join(dir, "sub", "locked.txt"), "locked\n");
    writeFileSync(join(dir, "esc", "same.txt"), "identical\n");
    await p.run("rm1", dir, "true");
    const m = p.mirror("remove-edges");
    const manifestPath = join(p.b.remote.room("ws", p.A, "s1"), "mirrors", "remove-edges.json");

    // 1. ENOENT: already deleted on mirror -> treated as removed
    rmSync(join(m, "gone.txt"));
    rmSync(join(dir, "gone.txt"));
    await p.run("rm2", dir, "true");
    assert.equal(readJson(manifestPath).files["gone.txt"], undefined);

    // 2. Parent symlink escape with identical content (passes conflict check, must be rejected by remove's file_path)
    const outside = tempdir();
    writeFileSync(join(outside, "same.txt"), "identical\n");
    rmSync(join(m, "esc"), { recursive: true });
    symlinkSync(outside, join(m, "esc"));
    rmSync(join(dir, "esc", "same.txt"));
    await p.use("station_task", { key: "rm3", action: "prepare", command: "true", dir });
    await assert.rejects(p.use("station_task", { key: "rm3", action: "start" }), /cannot remove esc\/same\.txt on the target:.*symbolic link/);
    assert.equal(readFileSync(join(outside, "same.txt"), "utf8"), "identical\n", "outside file never deleted");
    assert.ok(readJson(manifestPath).files["esc/same.txt"] !== undefined, "manifest entry preserved");
    // Restore esc and verify removal succeeds cleanly
    rmSync(join(m, "esc"));
    mkdirSync(join(m, "esc"));
    writeFileSync(join(m, "esc", "same.txt"), "identical\n");
    const recoveredEsc = await p.run("rm3-ok", dir, "true");
    assert.equal(recoveredEsc.sync.removed, 1);
    assert.equal(readJson(manifestPath).files["esc/same.txt"], undefined);

    // 3. EACCES (0555 & 0000, non-root only): read-only or unsearchable parent dir refuses remove, preserves manifest, and succeeds on retry
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      rmSync(join(dir, "sub", "locked.txt"));
      chmodSync(join(m, "sub"), 0o555);
      try {
        await p.use("station_task", { key: "rm4", action: "prepare", command: "true", dir });
        await assert.rejects(p.use("station_task", { key: "rm4", action: "start" }), /cannot remove sub\/locked\.txt on the target:.*check permissions or clean the mirror/);
        assert.ok(existsSync(join(m, "sub", "locked.txt")), "file still on disk");
        assert.ok(readJson(manifestPath).files["sub/locked.txt"] !== undefined, "manifest preserved on 0555 EACCES");
      } finally {
        chmodSync(join(m, "sub"), 0o755);
      }
      const retried = await p.run("rm5", dir, "true");
      assert.equal(retried.sync.removed, 1);
      assert.ok(!existsSync(join(m, "sub", "locked.txt")));
      assert.equal(readJson(manifestPath).files["sub/locked.txt"], undefined);

      // Unsearchable parent dir (chmod 0000): actual() misses file, fs.remove returns PermissionDenied, manifest stays intact
      mkdirSync(join(dir, "sub0"), { recursive: true });
      writeFileSync(join(dir, "sub0", "hidden.txt"), "hidden\n");
      await p.run("rm6-setup", dir, "true");
      rmSync(join(dir, "sub0", "hidden.txt"));
      chmodSync(join(m, "sub0"), 0o000);
      try {
        await p.use("station_task", { key: "rm6", action: "prepare", command: "true", dir });
        await assert.rejects(p.use("station_task", { key: "rm6", action: "start" }), /cannot remove sub0\/hidden\.txt on the target:.*check permissions or clean the mirror/);
        assert.ok(readJson(manifestPath).files["sub0/hidden.txt"] !== undefined, "manifest preserved on 0000 EACCES");
      } finally {
        chmodSync(join(m, "sub0"), 0o755);
      }
      assert.ok(existsSync(join(m, "sub0", "hidden.txt")), "file still on disk after 0000 EACCES");
      const retried0 = await p.run("rm7", dir, "true");
      assert.equal(retried0.sync.removed, 1);
      assert.ok(!existsSync(join(m, "sub0", "hidden.txt")));
      assert.equal(readJson(manifestPath).files["sub0/hidden.txt"], undefined);
    }

    // 4. ENOTDIR: parent directory replaced by regular file refuses remove, preserves manifest, and recovers once restored
    mkdirSync(join(dir, "notdir"), { recursive: true });
    writeFileSync(join(dir, "notdir", "leaf.txt"), "leaf\n");
    await p.run("rm8-setup", dir, "true");
    rmSync(join(dir, "notdir", "leaf.txt"));
    rmSync(join(m, "notdir"), { recursive: true });
    writeFileSync(join(m, "notdir"), "i am a regular file\n");
    await p.use("station_task", { key: "rm8", action: "prepare", command: "true", dir });
    await assert.rejects(p.use("station_task", { key: "rm8", action: "start" }), /cannot remove notdir\/leaf\.txt on the target:.*check permissions or clean the mirror/);
    assert.ok(readJson(manifestPath).files["notdir/leaf.txt"] !== undefined, "manifest preserved on ENOTDIR");
    rmSync(join(m, "notdir"));
    mkdirSync(join(m, "notdir"));
    writeFileSync(join(m, "notdir", "leaf.txt"), "leaf\n");
    const retriedNotDir = await p.run("rm9", dir, "true");
    assert.equal(retriedNotDir.sync.removed, 1);
    assert.ok(!existsSync(join(m, "notdir", "leaf.txt")));
    assert.equal(readJson(manifestPath).files["notdir/leaf.txt"], undefined);

    // 5. Untracked remote-only file (not in base manifest) named in sync.commit remove is never deleted or pruned
    mkdirSync(join(m, "remote-only"), { recursive: true });
    writeFileSync(join(m, "remote-only", "artifact.txt"), "remote-output\n");
    await p.use("station_task", { key: "rm10", action: "prepare", command: "true", dir });
    const begin = await p.b.remote.handle("ws", p.A, { method: "sync.begin", session: "s1", key: "rm10", mirror: "remove-edges", dir });
    const commitUntracked = await p.b.remote.handle("ws", p.A, {
      method: "sync.commit",
      session: "s1",
      key: "rm10",
      id: begin.id,
      set: [],
      remove: ["remote-only/artifact.txt"],
      final: true,
    });
    assert.equal(commitUntracked.removed, 0);
    assert.equal(readFileSync(join(m, "remote-only", "artifact.txt"), "utf8"), "remote-output\n", "remote-only file preserved");
    assert.ok(existsSync(join(m, "remote-only")), "remote-only parent dir preserved");
  });

  test("pooled git worktrees reuse 1 warm slot across 10 sequential branches, preserve build caches & mtime, expand under concurrency, and cap idle slots at 2", async () => {
    const p = await pair();
    const base = join(p.home, "pool-repo");
    mkdirSync(join(base, "src"), { recursive: true });
    writeFileSync(join(base, ".gitignore"), "target/\nnode_modules/\n");
    writeFileSync(join(base, "src", "shared.txt"), "shared-content\n");
    writeFileSync(join(base, "src", "branch.txt"), "main\n");
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "init");

    const wts: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const wt = join(p.home, `wt-${i}`);
      git(base, "worktree", "add", "-q", "-b", `feat-${i}`, wt, "HEAD");
      writeFileSync(join(wt, "src", "branch.txt"), `branch-${i}\n`);
      wts.push(wt);
    }

    // Run 1 populates build caches inside the warm slot
    const r1 = await p.run("seq-1", wts[0]!, "mkdir -p target node_modules/dep && echo obj > target/cache.o && echo dep > node_modules/dep/index.js && cat src/branch.txt > /dev/null");
    const slot1 = r1.prepared.dir;
    assert.equal(slot1, "pool-repo");
    const m1 = p.mirror(slot1);
    const sharedStamp = stamp(join(m1, "src", "shared.txt"));
    const cacheStamp = stamp(join(m1, "target", "cache.o"));

    // Runs 2..10 across 9 other worktrees reuse the exact same warm slot
    for (let i = 1; i < 10; i++) {
      const r = await p.run(`seq-${i + 1}`, wts[i]!, "test -f target/cache.o && test -f node_modules/dep/index.js");
      assert.equal(r.prepared.dir, slot1, `wt-${i + 1} reuses warm slot ${slot1}`);
      assert.equal(p.b.store.getJob(r.started.job.id)!.exitCode, 0);
      assert.equal(readFileSync(join(m1, "src", "branch.txt"), "utf8"), `branch-${i + 1}\n`);
      assert.deepEqual(stamp(join(m1, "src", "shared.txt")), sharedStamp, "unchanged file keeps mtime");
      assert.deepEqual(stamp(join(m1, "target", "cache.o")), cacheStamp, "build cache untouched");
    }

    // Check task.mirrors reports pool & dir metadata
    const listed = await p.use("station_task", { action: "mirrors" });
    assert.equal(listed.mirrors.length, 1);
    assert.equal(listed.mirrors[0].name, slot1);
    assert.ok(typeof listed.mirrors[0].pool === "string" && listed.mirrors[0].pool.length === 16);
    assert.equal(listed.mirrors[0].dir, wts[9]);

    // 3 concurrent tasks on 3 worktrees expand to 3 slots (pool-repo, pool-repo-s2, pool-repo-s3)
    const c1p = await p.use("station_task", { key: "conc-1", action: "prepare", command: FOREVER, dir: wts[0] });
    const c1s = await p.use("station_task", { key: "conc-1", action: "start" });
    const c2p = await p.use("station_task", { key: "conc-2", action: "prepare", command: FOREVER, dir: wts[1] });
    const c2s = await p.use("station_task", { key: "conc-2", action: "start" });
    const c3p = await p.use("station_task", { key: "conc-3", action: "prepare", command: FOREVER, dir: wts[2] });
    const c3s = await p.use("station_task", { key: "conc-3", action: "start" });
    const slots = [c1p.dir, c2p.dir, c3p.dir];
    assert.equal(new Set(slots).size, 3, `expected 3 distinct concurrent slots, got ${slots.join(", ")}`);
    assert.ok(slots.includes("pool-repo") && slots.includes("pool-repo-s2") && slots.includes("pool-repo-s3"), slots.join(", "));
    await p.use("station_task", { key: "conc-1", action: "stop" });
    await p.use("station_task", { key: "conc-2", action: "stop" });
    await p.use("station_task", { key: "conc-3", action: "stop" });
    await until("all 3 concurrent tasks stopped", () =>
      [c1s.job.id, c2s.job.id, c3s.job.id].every((id) => p.b.store.getJob(id)!.state !== "running" && p.b.store.getJob(id)!.state !== "stopping"),
    );
    await rounds(p.clock, "5 seconds", () =>
      ["conc-1", "conc-2", "conc-3"].every((k) => p.a.told.some(([, text]) => text.startsWith(`Remote task ${k} on `))),
    );

    // After 35 minutes idle (> POOL_EXTRA_IDLE_MS = 30m), sweep caps idle pool slots to POOL_IDLE_MAX = 2
    const later = Date.now() + 35 * 60_000;
    await usedAt(p, { [slots[0]!]: later - 35 * 60_000, [slots[1]!]: later - 34 * 60_000, [slots[2]!]: later - 33 * 60_000 });
    await p.b.remote.sweep(later);
    const remaining = slots.filter((n) => existsSync(p.mirror(n)));
    assert.equal(remaining.length, 2, `idle pool capped at 2, remaining: ${remaining.join(", ")}`);
    assert.ok(!existsSync(p.mirror(slots[0]!)), "oldest idle pool slot evicted first");
  });

  test("pooled worktree handoff hashes working-tree bytes so LF vs CRLF differences transfer accurately while unchanged files keep mtime", async () => {
    const p = await pair();
    const base = join(p.home, "eol-repo");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "script.txt"), "line1\nline2\n");
    writeFileSync(join(base, "keep.txt"), "unchanged\n");
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "init");

    const wtLf = join(p.home, "wt-lf");
    const wtCrlf = join(p.home, "wt-crlf");
    git(base, "worktree", "add", "-q", "-b", "lf", wtLf, "HEAD");
    git(base, "worktree", "add", "-q", "-b", "crlf", wtCrlf, "HEAD");
    // Same Git index entry (LF in object DB), different checked-out bytes on disk (CRLF)
    writeFileSync(join(wtCrlf, "script.txt"), "line1\r\nline2\r\n");

    const r1 = await p.run("eol-1", wtLf, "true");
    const m = p.mirror(r1.prepared.dir);
    assert.equal(readFileSync(join(m, "script.txt"), "utf8"), "line1\nline2\n");
    const keepStamp = stamp(join(m, "keep.txt"));

    const r2 = await p.run("eol-2", wtCrlf, "true");
    assert.equal(r2.prepared.dir, r1.prepared.dir);
    assert.equal(readFileSync(join(m, "script.txt"), "utf8"), "line1\r\nline2\r\n", "CRLF bytes delivered on handoff");
    assert.deepEqual(stamp(join(m, "keep.txt")), keepStamp, "unchanged file kept mtime");
  });

  test("commit lease protects warm slot until expiry; handoff revokes old launch right before disk mutation so delayed task.start never runs on a mixed tree", async () => {
    const p = await pair();
    const base = join(p.home, "lease-repo");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "v.txt"), "v1\n");
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "init");

    const wtA = join(p.home, "wt-a");
    const wtB = join(p.home, "wt-b");
    const wtC = join(p.home, "wt-c");
    git(base, "worktree", "add", "-q", "-b", "a", wtA, "HEAD");
    git(base, "worktree", "add", "-q", "-b", "b", wtB, "HEAD");
    git(base, "worktree", "add", "-q", "-b", "c", wtC, "HEAD");
    writeFileSync(join(wtA, "v.txt"), "from-A\n");
    writeFileSync(join(wtB, "v.txt"), "from-B\n");
    writeFileSync(join(wtC, "v.txt"), "from-C\n");

    // A prepares and commits sync WITHOUT starting yet -> commit lease active
    const prepA = await p.use("station_task", { key: "kA", action: "prepare", command: "echo ran-A > ran.txt", dir: wtA });
    const room = p.b.remote.room("ws", p.A, "s1");
    const slotPath = join(room, "slots", `${prepA.dir}.json`);
    const bA = await p.b.remote.handle("ws", p.A, { method: "sync.begin", session: "s1", key: "kA", mirror: prepA.dir, dir: wtA });
    const aBytes = Buffer.from("from-A\n");
    const aHash = blobId(aBytes);
    await p.b.remote.handle("ws", p.A, withBytes({ method: "sync.put", session: "s1", key: "kA", id: bA.id, blobs: [[aHash, aBytes.length, 0, aBytes.length]] }, oneBytes(zstdCompressSync(aBytes))));
    await p.b.remote.handle("ws", p.A, { method: "sync.commit", session: "s1", key: "kA", id: bA.id, set: [["v.txt", aHash, "100644"]], remove: [], final: true });
    const slotAfterA = readJson(slotPath);
    assert.equal(slotAfterA.ownerKey, "kA");
    assert.equal(slotAfterA.runnableSyncId, bA.id);

    // While A's commit lease is fresh, C preparing gets a separate slot (-s2)
    const prepCActive = await p.use("station_task", { key: "kC-active", action: "prepare", command: "true", dir: wtC });
    assert.notEqual(prepCActive.dir, prepA.dir, "active commit lease blocks C from stealing A's slot");

    // Simulate mid-mutation crash right after pre-mutation launch revocation (manifest still names A, slot runnableSyncId revoked)
    writeJson(slotPath, { ...slotAfterA, runnableSyncId: null, runnableVersion: null, syncedAt: null });
    await assert.rejects(
      p.b.remote.handle("ws", p.A, { method: "task.start", session: "s1", key: "kA" }),
      /re-sync|not ready|reassigned|revoked|synced/i,
    );
    assert.ok(!existsSync(join(p.mirror(prepA.dir), "ran.txt")), "0 executions on partially-mutated tree");

    // Restore A's lease as expired (> 10m ago), let B2 reclaim the slot, then verify A's delayed task.start is refused
    const expired = Date.now() - 15 * 60_000;
    writeJson(slotPath, { ...slotAfterA, assignedAt: expired, syncedAt: expired });
    const rB = await p.run("kB-reclaim", wtB, "cat v.txt");
    assert.equal(rB.prepared.dir, prepA.dir, "expired commit lease lets B reclaim warm slot");
    assert.equal(readFileSync(join(p.mirror(prepA.dir), "v.txt"), "utf8"), "from-B\n");
    await assert.rejects(
      p.b.remote.handle("ws", p.A, { method: "task.start", session: "s1", key: "kA" }),
      /reassigned|re-sync|not ready|synced/i,
    );
    assert.ok(!existsSync(join(p.mirror(prepA.dir), "ran.txt")), "delayed task.start from A never ran after B took over");
  });

  test("slotGen guards file.put before first byte, allows B's own uploads on handoff, and invalidates uploads after physical mirror eviction", async () => {
    const p = await pair();
    const base = join(p.home, "upload-repo");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "main.txt"), "base\n");
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "init");

    const wtA = join(p.home, "up-a");
    const wtB = join(p.home, "up-b");
    git(base, "worktree", "add", "-q", "-b", "ua", wtA, "HEAD");
    git(base, "worktree", "add", "-q", "-b", "ub", wtB, "HEAD");

    // Warm slot with A first
    const warm = await p.run("warm-up", wtA, "true");
    const slotName = warm.prepared.dir;
    const room = p.b.remote.room("ws", p.A, "s1");
    const slotPath = join(room, "slots", `${slotName}.json`);

    // A prepares (gen = N), its prepare lease expires (> 10m), then B prepares (gen = N + 1)
    await p.use("station_task", { key: "upA", action: "prepare", command: "test -f input.bin", dir: wtA });
    const slotA = readJson(slotPath);
    writeJson(slotPath, { ...slotA, assignedAt: Date.now() - 15 * 60_000 });
    const prepB = await p.use("station_task", { key: "upB", action: "prepare", command: "cat b-input.bin", dir: wtB });
    assert.equal(prepB.dir, slotName);
    const slotB = readJson(slotPath);
    assert.ok(slotB.gen > slotA.gen, "slotGen incremented on reassignment");

    // Delayed upload from A into the slot must be rejected BEFORE writing a single byte
    const lateLocal = join(p.home, "late.bin");
    writeFileSync(lateLocal, "stale-payload");
    await assert.rejects(
      p.use("station_file", { key: "upA", direction: "upload", local: lateLocal, path: `${slotName}/late.bin` }),
      /reassigned|slot|another task/i,
    );
    assert.ok(!existsSync(join(p.mirror(slotName), "late.bin")), "0 bytes written by stale A upload");

    // B uploads its own input into the warm slot BEFORE syncing/handoff -> handoff recognizes B's authorized upload and succeeds!
    const bLocal = join(p.home, "b-input.bin");
    writeFileSync(bLocal, "good-from-B\n");
    await p.use("station_file", { key: "upB", direction: "upload", local: bLocal, path: `${slotName}/b-input.bin` });
    const startB = await p.use("station_task", { key: "upB", action: "start" });
    await until("upB ends", () => p.b.store.getJob(startB.job.id)!.state !== "running");
    assert.equal(p.b.store.getJob(startB.job.id)!.exitCode, 0);
    assert.equal(readFileSync(join(p.mirror(slotName), "b-input.bin"), "utf8"), "good-from-B\n");

    // Physical eviction after upload invalidates uploaded markers so a task cannot silently run with missing input
    // 1. Cross-dir wtA skips dirty slot (still has B's leftover b-input.bin)
    const prepCross = await p.use("station_task", { key: "crossA", action: "prepare", command: "true", dir: wtA });
    assert.notEqual(prepCross.dir, slotName, "leftover b-input.bin keeps old slot isolated from cross-dir handoff");
    // 2. Same-dir evictB reuses warm manifested slotName, uploads need.bin, then mirror is physically cleaned
    const prepEv = await p.use("station_task", { key: "evictB", action: "prepare", command: "cat need.bin", dir: wtB });
    assert.equal(prepEv.dir, slotName, "same-dir affinity reuses manifested warm slot");
    const needLocal = join(p.home, "need.bin");
    writeFileSync(needLocal, "required-bytes\n");
    await p.use("station_file", { key: "evictB", direction: "upload", local: needLocal, path: `${slotName}/need.bin` });
    // Expire prepare & upload lease and physically clean the mirror
    const slotEv = readJson(slotPath);
    writeJson(slotPath, { ...slotEv, assignedAt: Date.now() - 35 * 60_000, uploadAt: Date.now() - 35 * 60_000 });
    await p.use("station_task", { action: "clean", mirror: slotName });
    assert.ok(!existsSync(p.mirror(slotName)), "mirror physically cleaned");
    await assert.rejects(
      p.use("station_task", { key: "evictB", action: "start" }),
      /upload|re-upload|evict|invalidated/i,
    );
  });

  test("handoff rejects nested unmanaged files (src/local.conf, .cargo/config.toml), post-prepare stray files, and supports bidirectional file <-> dir transitions", async () => {
    const p = await pair();
    const base = join(p.home, "boundary-repo");
    mkdirSync(join(base, "src"), { recursive: true });
    writeFileSync(join(base, "src", "main.ts"), "export const v = 1;\n");
    writeFileSync(join(base, "shape"), "i am a file\n");
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "init");

    const wt1 = join(p.home, "b-wt1");
    const wt2 = join(p.home, "b-wt2");
    const wt3 = join(p.home, "b-wt3");
    git(base, "worktree", "add", "-q", "-b", "b1", wt1, "HEAD");
    git(base, "worktree", "add", "-q", "-b", "b2", wt2, "HEAD");
    git(base, "worktree", "add", "-q", "-b", "b3", wt3, "HEAD");

    // 1. wt1 leaves nested unmanaged src/local.conf and .cargo/config.toml in mirror
    const r1 = await p.run("b-k1", wt1, "mkdir -p .cargo && echo secret > src/local.conf && echo '[build]' > .cargo/config.toml");
    const dirtySlot = r1.prepared.dir;

    // 2. wt2 prepares -> pre-screen skips dirty slot, preserves both unmanaged files untouched, allocates clean slot
    const r2 = await p.run("b-k2", wt2, "true");
    assert.notEqual(r2.prepared.dir, dirtySlot, "dirty slot with nested src/local.conf & .cargo/config.toml not handed off");
    assert.equal(readFileSync(join(p.mirror(dirtySlot), "src", "local.conf"), "utf8"), "secret\n");
    assert.equal(readFileSync(join(p.mirror(dirtySlot), ".cargo", "config.toml"), "utf8"), "[build]\n");

    // 3. Post-prepare, pre-commit stray file in clean slot -> handoff commit refuses without mutating slot
    const cleanSlot = r2.prepared.dir;
    const prep3 = await p.use("station_task", { key: "b-k3", action: "prepare", command: "true", dir: wt3 });
    assert.equal(prep3.dir, cleanSlot);
    writeFileSync(join(p.mirror(cleanSlot), "src", "stray.conf"), "late-stray\n");
    await assert.rejects(
      p.use("station_task", { key: "b-k3", action: "start" }),
      /handoff|unmanaged/i,
    );
    assert.equal(readFileSync(join(p.mirror(cleanSlot), "src", "stray.conf"), "utf8"), "late-stray\n");
    rmSync(join(p.mirror(cleanSlot), "src", "stray.conf"));

    // 4. Bidirectional file <-> dir/child transitions on clean slot
    rmSync(join(wt3, "shape"));
    mkdirSync(join(wt3, "shape"), { recursive: true });
    writeFileSync(join(wt3, "shape", "child.txt"), "now-a-dir\n");
    const r3 = await p.run("b-k4", wt3, "cat shape/child.txt");
    assert.equal(r3.prepared.dir, cleanSlot);
    assert.equal(readFileSync(join(p.mirror(cleanSlot), "shape", "child.txt"), "utf8"), "now-a-dir\n");

    // Transition back: dir/child -> regular file
    const r4 = await p.run("b-k5", wt2, "cat shape");
    assert.equal(r4.prepared.dir, cleanSlot);
    assert.equal(readFileSync(join(p.mirror(cleanSlot), "shape"), "utf8"), "i am a file\n");
  });

  test("non-Git directories never pool and distinct Git repos sharing a basename disambiguate with pool6", async () => {
    const p = await pair();
    // Non-Git dirs
    const ng1 = join(tempdir(), "plain");
    const ng2 = join(tempdir(), "plain");
    mkdirSync(ng1);
    mkdirSync(ng2);
    writeFileSync(join(ng1, "a.txt"), "1\n");
    writeFileSync(join(ng2, "b.txt"), "2\n");
    const rn1 = await p.run("ng-1", ng1, "true");
    const rn2 = await p.run("ng-2", ng2, "true");
    assert.notEqual(rn1.prepared.dir, rn2.prepared.dir, "unrelated non-Git dirs never share a slot");

    // Distinct Git repos both named `dupapp`
    const g1 = join(tempdir(), "dupapp");
    const g2 = join(tempdir(), "dupapp");
    mkdirSync(g1);
    mkdirSync(g2);
    writeFileSync(join(g1, "x.txt"), "repo1\n");
    writeFileSync(join(g2, "x.txt"), "repo2\n");
    git(g1, "init", "-q");
    git(g1, "add", "-A");
    git(g1, "commit", "-q", "-m", "r1");
    git(g2, "init", "-q");
    git(g2, "add", "-A");
    git(g2, "commit", "-q", "-m", "r2");
    const rg1 = await p.run("rg-1", g1, "true");
    const rg2 = await p.run("rg-2", g2, "true");
    assert.equal(rg1.prepared.dir, "dupapp");
    assert.match(rg2.prepared.dir, /^dupapp-[0-9a-f]{6}$/, `cross-pool basename uses slug-<pool6>, got ${rg2.prepared.dir}`);
    assert.equal(readFileSync(join(p.mirror(rg1.prepared.dir), "x.txt"), "utf8"), "repo1\n");
    assert.equal(readFileSync(join(p.mirror(rg2.prepared.dir), "x.txt"), "utf8"), "repo2\n");
  });

  test("stale sync.commit after B reclaims expired slot is refused without mutating slotGen or mirror bytes, and A.prepare respects B's fresh cross-dir prepare claim", async () => {
    const p = await pair();
    const base = join(p.home, "r1-reg");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "v.txt"), "from-A\n");
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "init");

    const wtA = join(p.home, "reg-a");
    const wtB = join(p.home, "reg-b");
    git(base, "worktree", "add", "-q", "-b", "ra", wtA, "HEAD");
    git(base, "worktree", "add", "-q", "-b", "rb", wtB, "HEAD");
    writeFileSync(join(wtB, "v.txt"), "from-B\n");

    // Warm slot with wtA (`manifest.dir == wtA`)
    const warm = await p.run("reg-warm", wtA, "true");
    const slotName = warm.prepared.dir;
    const room = p.b.remote.room("ws", p.A, "s1");
    const slotPath = join(room, "slots", `${slotName}.json`);

    // --- Regression 2: B.prepare -> A.prepare -> B.file.put (manifest.dir is still wtA) ---
    const prepB1 = await p.use("station_task", { key: "reg-B1", action: "prepare", command: "cat b1.bin", dir: wtB });
    assert.equal(prepB1.dir, slotName, "B reuses warm slot");
    const slotB1 = readJson(slotPath);
    assert.equal(slotB1.ownerKey, "reg-B1");
    assert.equal(slotB1.ownerDir, wtB);

    const prepA1 = await p.use("station_task", { key: "reg-A1", action: "prepare", command: "true", dir: wtA });
    assert.notEqual(prepA1.dir, slotName, "A.prepare must respect B's fresh cross-dir prepare claim");
    assert.equal(readJson(slotPath).ownerKey, "reg-B1", "slot ownerKey unchanged");
    assert.equal(readJson(slotPath).gen, slotB1.gen, "slot gen unchanged");

    const b1Local = join(p.home, "b1.bin");
    writeFileSync(b1Local, "b1-payload\n");
    await p.use("station_file", { key: "reg-B1", direction: "upload", local: b1Local, path: `${slotName}/b1.bin` });
    assert.equal(readFileSync(join(p.mirror(slotName), "b1.bin"), "utf8"), "b1-payload\n");
    rmSync(join(p.mirror(slotName), "b1.bin"));

    // --- Regression 1: A begins sync, pauses until sync + prepare leases expire, B prepares, then A's late final sync.commit is refused ---
    // Expire reg-B1's upload & prepare lease so reg-A2 can take slotName
    writeJson(slotPath, { ...readJson(slotPath), assignedAt: Date.now() - 40 * 60_000, uploadAt: Date.now() - 40 * 60_000 });
    const prepA2 = await p.use("station_task", { key: "reg-A2", action: "prepare", command: "true", dir: wtA });
    assert.equal(prepA2.dir, slotName);
    const bA2 = await p.b.remote.handle("ws", p.A, { method: "sync.begin", session: "s1", key: "reg-A2", mirror: slotName, dir: wtA });
    const staleBytes = Buffer.from("stale-A2\n");
    const staleHash = blobId(staleBytes);
    await p.b.remote.handle(
      "ws",
      p.A,
      withBytes({ method: "sync.put", session: "s1", key: "reg-A2", id: bA2.id, blobs: [[staleHash, staleBytes.length, 0, staleBytes.length]] }, oneBytes(zstdCompressSync(staleBytes))),
    );
    // Backdate sync dir/files (including state.json.updatedAt) AND slot assignedAt so both sync and prepare leases expire
    const syncDir = join(room, "sync", slotName);
    const oldDate = new Date(Date.now() - 2 * 3600_000);
    const syncStatePath = join(syncDir, "state.json");
    if (existsSync(syncStatePath)) writeJson(syncStatePath, { ...readJson(syncStatePath), updatedAt: oldDate.getTime() });
    for (const entry of readdirSync(syncDir)) utimesSync(join(syncDir, entry), oldDate, oldDate);
    utimesSync(syncDir, oldDate, oldDate);
    writeJson(slotPath, { ...readJson(slotPath), assignedAt: Date.now() - 40 * 60_000 });

    // B2 prepares and reclaims slotName with gen = N + 1 (without calling sync.begin yet)
    const prepB2 = await p.use("station_task", { key: "reg-B2", action: "prepare", command: "true", dir: wtB });
    assert.equal(prepB2.dir, slotName, "B2 reclaims expired slot");
    const slotB2 = readJson(slotPath);
    assert.equal(slotB2.ownerKey, "reg-B2");

    // A2's delayed final sync.commit must be refused, preserving B2's slot gen & mirror bytes untouched
    await assert.rejects(
      p.b.remote.handle("ws", p.A, {
        method: "sync.commit",
        session: "s1",
        key: "reg-A2",
        id: bA2.id,
        set: [["v.txt", staleHash, "100644"]],
        remove: [],
        final: true,
      }),
      /reassigned|slot/i,
    );
    const slotAfter = readJson(slotPath);
    assert.equal(slotAfter.ownerKey, "reg-B2", "B2 ownerKey preserved");
    assert.equal(slotAfter.gen, slotB2.gen, "B2 gen preserved");
    assert.equal(slotAfter.runnableSyncId, null, "A2 launch authority never restored");
    assert.equal(readFileSync(join(p.mirror(slotName), "v.txt"), "utf8"), "from-A\n", "mirror bytes untouched by stale commit");
  });
});
