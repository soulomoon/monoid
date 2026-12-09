// Cold storage through the hub (the Rust station's hub/tests.rs: archiving compresses owned history and restores it before
// resuming, cleans what can be made again, keeps running jobs and shared projects, the auto-archive timer does not sweep;
// a session archived long enough, or before its time while the disk is low, keeps only its history and the files sent in
// its chat).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import { DISK_LOW_BYTES } from "../src/ops/disk.ts";
import { packFileIf, packWorkspaceIf, packed, workspaceArchive, workspaceFile } from "../src/sessions/archive.ts";
import { packedProgram, type PackedProgram } from "../src/sessions/packed-mb.ts";
import { BUSY_RETRY_EXPIRY_MARGIN_MS, ColdRooms, LEFT_PACK_AFTER_MS, LEFT_TMP_AFTER_MS, MAX_PACK_WORKSPACE_BYTES, WORKSPACE_BUSY_BACKOFF_MS } from "../src/sessions/cold.ts";
import { wall } from "../src/ops/fibers.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { archive, autoArchive, deleteSession, expireArchived, packLeftSegments, relieveArchived } from "../src/sessions/lifecycle.ts";
import { TranscriptTail } from "./reference/tail.ts";
import { writeCompressed } from "../src/store/archive.ts";
import { MANUAL } from "../src/store/store.ts";
import { Rig, type Setup, message, reply, settle, testClock } from "./hub-fakes.ts";

/// A rig whose hub keeps archived sessions cold, as the station's does.
function coldRig(setup: Setup = {}, coldOpts?: ConstructorParameters<typeof ColdRooms>[1]): [Rig, ColdRooms] {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub, coldOpts);
  r = new Rig({ ...setup, cold });
  return [r, cold];
}

function transcriptOf(r: Rig, key: string, text: string): string {
  const path = join(r.config.profiles[0]!.home, "projects", "x", `${r.session(key).runtimeSessionId}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/// hub.rs `finish_archive`: the archive operation already asked for, waited on.
async function finishArchive(r: Rig, key: string) {
  const actor = r.hub.actor(r.session(key));
  await actor.evict();
  await actor.cleanArchive();
}

/// A session whose turn has ended (it said final).
async function idleSession(r: Rig) {
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  return { m, key };
}

test("archiving a session compresses owned history and restores it before resuming", async () => {
  const [r] = coldRig();
  const { m, key } = await idleSession(r);
  const transcript = transcriptOf(r, key, '{"type":"user","message":{"content":"history"}}\n');
  const workspace = r.session(key).workspace;
  writeFileSync(join(workspace, "uncommitted.txt"), "keep this");
  // A key is no file name on Windows (its `:`): no station there ever left this legacy copy.
  const legacy = process.platform !== "win32";
  const copy = join(r.store.archiveDir(), "transcripts", `${key}.jsonl.zst`);
  if (legacy) writeCompressed(copy, "old redundant copy");
  await archive(r.hub, key, true);
  await finishArchive(r, key);
  assert.ok(!existsSync(transcript), "compression replaces the original rather than adding another copy");
  assert.ok(existsSync(packed(transcript)));
  if (legacy) assert.ok(!existsSync(copy), "legacy redundant copy removed only after successful compression");
  assert.equal(new TranscriptTail("claude", transcript).read()[1][0]!.text, "history");
  assert.ok(!existsSync(join(workspace, "uncommitted.txt")));
  assert.ok(existsSync(workspaceArchive(dirname(workspace))));
  assert.ok(existsSync(join(dirname(workspace), "cold")));
  assert.ok(await r.hub.cold.isCold(key));
  await r.accept(reply(m, "9999.9", "<@UBOT> continue", { addressed: true }));
  await r.hub.actor(r.session(key)).warm();
  assert.ok(existsSync(transcript), "new input restores runtime history before opening the agent");
  assert.equal(readFileSync(join(workspace, "uncommitted.txt"), "utf8"), "keep this");
  assert.ok(!existsSync(workspaceArchive(dirname(workspace))));
  assert.ok(!existsSync(join(dirname(workspace), "cold")));
  assert.ok(!(await r.hub.cold.isCold(key)));
  await r.close();
});

test("archiving a session cleans what can be made again from its directory", async () => {
  const [r, cold] = coldRig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "app/node_modules/x"), { recursive: true });
  writeFileSync(join(workspace, "app/node_modules/x/index.js"), Buffer.alloc(50_000, 1));
  writeFileSync(join(workspace, "notes.md"), "kept");
  assert.equal(await cold.cleanRebuildable(key), 0, "not while in the lists");
  await archive(r.hub, key, true);
  await settle();
  assert.equal(await cold.cleanRebuildable(key), 0, "not while at work");
  assert.ok(existsSync(join(workspace, "app/node_modules")));
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  await archive(r.hub, key, false);
  await archive(r.hub, key, true);
  // Cleaned once archived (in the background, on the file system: looked at every 10 ms, no deadline).
  while (existsSync(join(workspace, "app/node_modules"))) await new Promise((res) => setTimeout(res, 10));
  await finishArchive(r, key);
  assert.deepEqual(await workspaceFile(dirname(workspace), "notes.md"), Buffer.from("kept"));
  archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.equal(readFileSync(join(workspace, "notes.md"), "utf8"), "kept");
  await r.close();
});

test("what was left running in an archived session's workspace is stopped as it is packed", { skip: process.platform === "win32" }, async () => {
  const [r, cold] = coldRig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "sub"), { recursive: true });
  // As adb's server its `adb` started: on its own, in the workspace.
  const left = spawn("sleep", ["60"], { cwd: join(workspace, "sub"), stdio: "ignore", detached: true });
  const elsewhere = spawn("sleep", ["60"], { cwd: dirname(workspace), stdio: "ignore", detached: true });
  const gone = new Promise<string | null>((resolve) => left.once("exit", (_c, signal) => resolve(signal)));
  try {
    await r.call(key, "chat_state", { kind: "final" });
    r.claude.last().complete();
    await settle();
    await archive(r.hub, key, true);
    await finishArchive(r, key);
    await cold.pack(key);
    assert.equal(await gone, "SIGTERM");
    assert.equal(elsewhere.exitCode, null, "one elsewhere runs on");
  } finally {
    left.kill("SIGKILL");
    elsewhere.kill("SIGKILL");
    await r.close();
  }
});

test("archive cleanup keeps running jobs and shared projects", async () => {
  const [r] = coldRig();
  const { key } = await idleSession(r);
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "app/node_modules"), { recursive: true });
  writeFileSync(join(workspace, "app/node_modules/dependency.js"), Buffer.alloc(50_000, 1));
  writeFileSync(join(workspace, "unfinished.rs"), "uncommitted work");
  // The archive operation is deferred while another task still needs these files.
  r.store.setArchived(key, true, MANUAL);
  const job = {
    id: "archive_job", sessionKey: "another-session", name: "preview", command: "serve", cwd: join(workspace, "app"), port: 9123,
    token: "archive_job_token", state: "running", pgid: null, exitCode: null, startedAt: Date.now(), endedAt: null, restarts: 0,
    log: "/dev/null", watch: false,
  };
  r.store.insertJob(job);
  await finishArchive(r, key);
  assert.ok(existsSync(join(workspace, "app/node_modules")), "another session's service uses this directory");
  r.store.jobEnded(job.id, "exited", 1);
  await finishArchive(r, key);
  assert.ok(existsSync(join(workspace, "app/node_modules")), "a service waiting to restart still needs its files");
  r.store.jobEnded(job.id, "stopped", null);
  r.store.insertSession({
    key: "shared_archive_project", connect: "cl", runtime: "claude", profile: "cc", token: "shared_archive_token", workspace: r.dir,
    cwd: join(workspace, "app"), createdAt: Date.now(), lastActiveAt: Date.now(),
  });
  await finishArchive(r, key);
  assert.ok(existsSync(join(workspace, "app/node_modules")), "another session is working inside the archived directory");
  r.store.deleteSession("shared_archive_project");
  await finishArchive(r, key);
  assert.ok(!existsSync(join(workspace, "app/node_modules")), "old archive cleaned after the job stops");
  assert.deepEqual(await workspaceFile(dirname(workspace), "unfinished.rs"), Buffer.from("uncommitted work"));
  await finishArchive(r, key);
  archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.equal(readFileSync(join(workspace, "unfinished.rs"), "utf8"), "uncommitted work");
  mkdirSync(join(workspace, "app/node_modules"), { recursive: true });
  await finishArchive(r, key);
  assert.ok(existsSync(join(workspace, "app/node_modules")), "restored sessions are left alone");
  await r.close();
});

test("the auto-archive reads the state of sessions idle long enough alone", async () => {
  // Read for every session shown and every member of their chats at each look, the station's thread was held 17 s on
  // a station short of memory (2026-11-03).
  const [r] = coldRig();
  const { key } = await idleSession(r);
  const read: string[] = [];
  const workOf = r.store.workOf.bind(r.store);
  r.store.workOf = (session: string) => (read.push(session), workOf(session));
  autoArchive(r.hub, Date.now());
  assert.deepEqual(read, [], "none idle long enough: no state read");
  autoArchive(r.hub, Date.now() + 3 * 86_400_000);
  assert.deepEqual(read, [key], "the one idle long enough, once");
  await r.close();
});

test("the auto-archive timer does not sweep previously archived workspaces", async () => {
  const [r] = coldRig();
  const { key } = await idleSession(r);
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "node_modules"), { recursive: true });
  writeFileSync(join(workspace, "source.rs"), "old archive");
  r.store.setArchived(key, true, MANUAL);
  autoArchive(r.hub, Date.now() + 3 * 86_400_000);
  await settle();
  assert.ok(existsSync(join(workspace, "node_modules")), "a timer must not clean old archives");
  assert.ok(existsSync(join(workspace, "source.rs")));
  assert.ok(!existsSync(workspaceArchive(dirname(workspace))));
  await archive(r.hub, key, true);
  await finishArchive(r, key);
  assert.ok(!existsSync(join(workspace, "node_modules")), "an explicit archive does clean");
  assert.ok(existsSync(workspaceArchive(dirname(workspace))));
  await r.close();
});

test("the Rust station's transcript copies are let go once the transcripts are packed, the workspace left as it is", { skip: process.platform === "win32" && "no station there ever left these copies" }, async () => {
  const [r, cold] = coldRig();
  const { key } = await idleSession(r);
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "node_modules"), { recursive: true });
  writeFileSync(join(workspace, "source.rs"), "old archive");
  const transcript = transcriptOf(r, key, '{"type":"user","message":{"content":"history"}}\n');
  // Archived by the Rust station: its copy made, the transcript and the workspace left as they were.
  const copy = join(r.store.archiveDir(), "transcripts", `${key}.jsonl.zst`);
  writeCompressed(copy, "old redundant copy");
  r.store.setArchived(key, true, MANUAL);
  // A copy whose session is back in the lists stays.
  const { key: shown } = await idleSession(r);
  const shownCopy = join(r.store.archiveDir(), "transcripts", `${shown}.jsonl.zst`);
  writeCompressed(shownCopy, "another copy");
  await cold.finishLegacyCopies();
  assert.ok(!existsSync(transcript) && existsSync(packed(transcript)), "the transcript packed in place");
  assert.equal(new TranscriptTail("claude", transcript).read()[1][0]!.text, "history");
  assert.ok(!existsSync(copy), "its copy let go");
  assert.ok(existsSync(shownCopy));
  assert.ok(existsSync(join(workspace, "node_modules")) && existsSync(join(workspace, "source.rs")), "the workspace left as it is");
  assert.ok(!existsSync(workspaceArchive(dirname(workspace))));
  await r.close();
});

test("deleting an archived session lets go of the git worktrees it locked and removes its directory", async () => {
  const [r] = coldRig();
  const { key } = await idleSession(r);
  const workspace = r.session(key).workspace;
  const gitdir = join(r.dir, "repo.git", "worktrees", "project");
  mkdirSync(gitdir, { recursive: true });
  mkdirSync(join(workspace, "project"));
  writeFileSync(join(workspace, "project", ".git"), `gitdir: ${gitdir}\n`);
  await archive(r.hub, key, true);
  await finishArchive(r, key);
  assert.ok(existsSync(join(gitdir, "locked")));
  await deleteSession(r.hub, key);
  assert.ok(!existsSync(join(gitdir, "locked")));
  assert.ok(!existsSync(dirname(workspace)));
  await r.close();
});

const DAY = 86_400_000;

/// An idle session archived and packed, with work of its own, a file sent in its chat and a git worktree.
async function packedSession(r: Rig, worktree = "project") {
  const { m, key } = await idleSession(r);
  const transcript = transcriptOf(r, key, '{"type":"user","message":{"content":"history"}}\n');
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  writeFileSync(join(workspace, "uploads", "shot.png"), "a picture");
  mkdirSync(join(workspace, "app", "src"), { recursive: true });
  writeFileSync(join(workspace, "app", "src", "main.rs"), "work");
  const gitdir = join(r.dir, "repo.git", "worktrees", worktree);
  mkdirSync(gitdir, { recursive: true });
  mkdirSync(join(workspace, worktree));
  writeFileSync(join(workspace, worktree, ".git"), `gitdir: ${gitdir}\n`);
  await archive(r.hub, key, true);
  await finishArchive(r, key);
  assert.ok(existsSync(workspaceArchive(dirname(workspace))));
  assert.ok(existsSync(join(gitdir, "locked")));
  return { m, key, workspace, transcript, gitdir };
}

test("a session archived long enough keeps only its history and the files sent in its chat", async () => {
  const [r] = coldRig();
  const { m, key, workspace, transcript, gitdir } = await packedSession(r);
  const archivedAt = r.session(key).archivedAt!;
  assert.equal(await expireArchived(r.hub, archivedAt + 6 * DAY), archivedAt + 7 * DAY, "not yet: it comes due a week after");
  assert.ok(existsSync(workspaceArchive(dirname(workspace))));
  assert.equal(await expireArchived(r.hub, archivedAt + 7 * DAY), null);
  assert.ok(!existsSync(workspaceArchive(dirname(workspace))), "its workspace's archive is gone");
  assert.deepEqual(readdirSync(workspace), ["uploads"]);
  assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), "a picture", "the files sent in its chat are on the disk again");
  assert.ok(!existsSync(join(gitdir, "locked")), "its worktrees are let go");
  assert.ok(existsSync(packed(transcript)), "its history stays");
  assert.ok(await r.hub.cold.isCold(key));
  // Nothing left to do the next time.
  assert.equal(await r.hub.cold.holdsMore!(key), false);
  // Brought back, it goes on in its history, with the files of its chat.
  await r.accept(reply(m, "9999.9", "<@UBOT> continue", { addressed: true }));
  await r.hub.actor(r.session(key)).warm();
  assert.ok(existsSync(transcript));
  assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), "a picture");
  assert.ok(!existsSync(join(workspace, "app")));
  await r.close();
});

test("a workspace archived long enough is emptied even when it was never packed, and one shown again is not", async () => {
  const [r, cold] = coldRig();
  const { key, workspace } = await packedSession(r);
  archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.ok(existsSync(join(workspace, "app", "src", "main.rs")));
  const shownAt = Date.now();
  await expireArchived(r.hub, shownAt + 30 * DAY);
  assert.ok(existsSync(join(workspace, "app", "src", "main.rs")), "shown again, it is not archived");
  // Archived again, and left unpacked (as when packing could not finish): emptied all the same once due.
  r.store.setArchived(key, true, MANUAL);
  writeFileSync(join(dirname(workspace), "cold"), "workspace and history may be compressed\n");
  const archivedAt = r.session(key).archivedAt!;
  await cold.expire(key, archivedAt - 1);
  assert.ok(existsSync(join(workspace, "app")), "archived after the cutoff: not yet");
  await expireArchived(r.hub, archivedAt + 7 * DAY);
  assert.deepEqual(readdirSync(workspace), ["uploads"]);
  await r.close();
});

test("with the disk low, archived workspaces are emptied before their time, the longest archived first, until there is room", async () => {
  const time = testClock();
  const [r] = coldRig({ clock: time.clock });
  await time.adjust(DAY);
  const first = await packedSession(r, "first");
  await time.adjust(DAY);
  const second = await packedSession(r, "second");
  const archived = (s: { workspace: string }) => existsSync(workspaceArchive(dirname(s.workspace)));
  await relieveArchived(r.hub, () => DISK_LOW_BYTES);
  assert.ok(archived(first) && archived(second), "room enough: nothing goes");
  // Room again once the one archived first is emptied.
  await relieveArchived(r.hub, () => (archived(first) ? DISK_LOW_BYTES - 1 : DISK_LOW_BYTES));
  assert.deepEqual(readdirSync(first.workspace), ["uploads"]);
  assert.equal(readFileSync(join(first.workspace, "uploads", "shot.png"), "utf8"), "a picture", "the files sent in its chat stay");
  assert.ok(!existsSync(join(first.gitdir, "locked")), "its worktrees are let go");
  assert.ok(archived(second), "the one archived later stays");
  // Still low: the next goes too.
  await relieveArchived(r.hub, () => DISK_LOW_BYTES - 1);
  assert.deepEqual(readdirSync(second.workspace), ["uploads"]);
  await r.close();
});

test("archivedWorkspaceDays 0 keeps archived workspaces", async () => {
  const [r] = coldRig();
  const { key, workspace } = await packedSession(r);
  r.config = hubConfig({ ...r.raw, archivedWorkspaceDays: 0 }, r.dir);
  assert.equal(await expireArchived(r.hub, r.session(key).archivedAt! + 365 * DAY), null);
  await relieveArchived(r.hub, () => 0);
  assert.ok(existsSync(workspaceArchive(dirname(workspace))));
  assert.deepEqual(await workspaceFile(dirname(workspace), "app/src/main.rs"), Buffer.from("work"));
  await r.close();
});

test("oversize archived workspace skips tar compression, marks cold, packs transcript, expires, and restores", async () => {
  assert.equal(MAX_PACK_WORKSPACE_BYTES, 2 * 1024 ** 3);
  const [r, cold] = coldRig({}, { maxPackWorkspaceBytes: 2048 });
  const { key } = await idleSession(r);
  const transcript = transcriptOf(r, key, '{"type":"user","message":{"content":"oversize-history"}}\n');
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  writeFileSync(join(workspace, "uploads", "shot.png"), "pic");
  writeFileSync(join(workspace, "huge.bin"), Buffer.alloc(64 * 1024, 0x41));
  archive(r.hub, key, true);
  await finishArchive(r, key);
  const room = dirname(workspace);
  assert.ok(!existsSync(workspaceArchive(room)), "oversize workspace must not be compressed");
  assert.ok(existsSync(join(workspace, "huge.bin")), "original workspace files stay intact");
  assert.ok(existsSync(join(room, "cold")), "cold marker still written");
  assert.ok(!existsSync(transcript) && existsSync(packed(transcript)), "transcript still compressed");
  assert.equal(await cold.needsPack(key), false, "needsPack must be false so backfill does not loop");
  assert.equal(await cold.holdsMore(key), true, "holdsMore stays true for expiry/reclamation");

  // Unarchiving returns immediately and restores transcript in background.
  archive(r.hub, key, false);
  assert.equal(r.session(key).archivedAt, null);
  await r.hub.waitRestore(key);
  assert.ok(existsSync(transcript), "transcript restored");
  assert.ok(!existsSync(join(room, "cold")), "cold marker removed");
  assert.ok(existsSync(join(workspace, "huge.bin")));

  // Re-archive and expire: oversize unpacked workspace is still emptied keeping uploads/.
  archive(r.hub, key, true);
  await finishArchive(r, key);
  assert.ok(!existsSync(workspaceArchive(room)));
  const archivedAt = r.session(key).archivedAt!;
  await expireArchived(r.hub, archivedAt + 7 * DAY);
  assert.deepEqual(readdirSync(workspace), ["uploads"]);
  assert.equal(readFileSync(join(workspace, "uploads", "shot.png"), "utf8"), "pic");
  await r.close();
});

test("cleaning rebuildable directories below threshold still compresses the workspace", async () => {
  const [r] = coldRig({}, { maxPackWorkspaceBytes: 32 * 1024 });
  const { key } = await idleSession(r);
  const workspace = r.session(key).workspace;
  mkdirSync(join(workspace, "app/node_modules/pkg"), { recursive: true });
  writeFileSync(join(workspace, "app/node_modules/pkg/big.js"), Buffer.alloc(128 * 1024, 1));
  writeFileSync(join(workspace, "small.txt"), "tiny");
  archive(r.hub, key, true);
  await finishArchive(r, key);
  assert.ok(!existsSync(join(workspace, "app/node_modules")));
  assert.ok(existsSync(workspaceArchive(dirname(workspace))), "workspace compressed once rebuildables are removed");
  assert.deepEqual(await workspaceFile(dirname(workspace), "small.txt"), Buffer.from("tiny"));
  await r.close();
});

test("incomplete walk skips compression when freed === 0 and re-measures when freed > 0", async () => {
  // Case 1: incomplete walk with freed === 0 -> skip workspace compression, still mark cold and pack transcript.
  {
    const [r] = coldRig({}, {
      maxPackWorkspaceBytes: 64 * 1024,
      measureRoom: async () => ({ bytes: 100, rebuild: [], complete: false, reason: "entries" }),
    });
    const { key } = await idleSession(r);
    const transcript = transcriptOf(r, key, '{"type":"user","message":{"content":"inc-0"}}\n');
    const workspace = r.session(key).workspace;
    writeFileSync(join(workspace, "file.txt"), "keep");
    archive(r.hub, key, true);
    await finishArchive(r, key);
    assert.ok(!existsSync(workspaceArchive(dirname(workspace))), "skipped on incomplete walk with freed === 0");
    assert.ok(existsSync(join(workspace, "file.txt")));
    assert.ok(existsSync(join(dirname(workspace), "cold")));
    assert.ok(existsSync(packed(transcript)));
    await r.close();
  }

  // Case 2: incomplete walk with freed > 0 and remaining fits limit -> secondary bounded measure allows compression.
  {
    let wsPath = "";
    const [r] = coldRig({}, {
      maxPackWorkspaceBytes: 32 * 1024,
      measureRoom: async () => ({
        bytes: 128 * 1024,
        rebuild: [[join(wsPath, "node_modules"), 120 * 1024]],
        complete: false,
        reason: "entries",
      }),
    });
    const { key } = await idleSession(r);
    wsPath = r.session(key).workspace;
    mkdirSync(join(wsPath, "node_modules"), { recursive: true });
    writeFileSync(join(wsPath, "node_modules/a.js"), Buffer.alloc(16 * 1024, 1));
    writeFileSync(join(wsPath, "src.txt"), "small");
    archive(r.hub, key, true);
    await finishArchive(r, key);
    assert.ok(!existsSync(join(wsPath, "node_modules")));
    assert.ok(existsSync(workspaceArchive(dirname(wsPath))), "secondary measure confirmed workspace fits limit");
    await r.close();
  }

  // Case 3: incomplete walk with freed > 0 and remaining still exceeds limit -> secondary bounded measure skips compression.
  {
    let wsPath = "";
    const [r] = coldRig({}, {
      maxPackWorkspaceBytes: 2048,
      measureRoom: async () => ({
        bytes: 128 * 1024,
        rebuild: [[join(wsPath, "node_modules"), 127 * 1024]],
        complete: false,
        reason: "entries",
      }),
    });
    const { key } = await idleSession(r);
    wsPath = r.session(key).workspace;
    mkdirSync(join(wsPath, "node_modules"), { recursive: true });
    writeFileSync(join(wsPath, "node_modules/a.js"), Buffer.alloc(8 * 1024, 1));
    writeFileSync(join(wsPath, "big.bin"), Buffer.alloc(64 * 1024, 2));
    archive(r.hub, key, true);
    await finishArchive(r, key);
    assert.ok(!existsSync(join(wsPath, "node_modules")));
    assert.ok(!existsSync(workspaceArchive(dirname(wsPath))), "secondary measure saw remaining > limit");
    assert.ok(existsSync(join(wsPath, "big.bin")));
    await r.close();
  }
});

test("unarchive returns immediately while restore runs in background, and openAgent waits for it", async () => {
  const restoreStarted = Promise.withResolvers<void>();
  const restoreGate = Promise.withResolvers<void>();
  let restoreCalls = 0;
  let isColdNow = false;
  const r = new Rig({
    cold: {
      isCold: async () => isColdNow,
      restore: async () => {
        restoreCalls++;
        restoreStarted.resolve();
        await restoreGate.promise;
        isColdNow = false;
      },
      pack: () => {},
    },
  });
  try {
    const { m, key } = await idleSession(r);
    archive(r.hub, key, true);
    await finishArchive(r, key);
    isColdNow = true;
    assert.notEqual(r.session(key).archivedAt, null);

    // Unarchive returns synchronously while slow restore is still blocked.
    archive(r.hub, key, false);
    assert.equal(r.session(key).archivedAt, null, "session is immediately back in the list");
    await restoreStarted.promise;
    assert.equal(restoreCalls, 1);

    // Sending a message before background restore finishes must wait for restore before opening agent.
    let warmed = false;
    const warmPromise = r.accept(reply(m, "9999.1", "<@UBOT> wake up", { addressed: true }))
      .then(() => r.hub.actor(r.session(key)).warm())
      .then(() => { warmed = true; });
    for (let i = 0; i < 5; i++) await new Promise<void>((res) => setImmediate(res));
    assert.equal(warmed, false, "openAgent waits while background restore is in flight");
    assert.equal(restoreCalls, 1, "does not start a duplicate restore while one is in flight");

    restoreGate.resolve();
    await warmPromise;
    assert.equal(warmed, true);
    assert.equal(isColdNow, false);
  } finally {
    restoreGate.resolve();
    await r.close();
  }
});

test("rapid unarchive then re-archive skips unpacking via onlyIfUnarchived", async () => {
  const [r, cold] = coldRig();
  const { key, workspace } = await packedSession(r);
  const room = dirname(workspace);
  assert.ok(existsSync(workspaceArchive(room)));

  // Hold the room lock so background restore cannot enter yet, unarchive, then immediately re-archive.
  const { withLock } = await import("../src/sessions/archive.ts");
  const releaseLock = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<void>();
  const hold = withLock(room, async () => {
    locked.resolve();
    await releaseLock.promise;
  });
  await locked.promise;

  archive(r.hub, key, false);
  assert.equal(r.session(key).archivedAt, null);
  archive(r.hub, key, true);
  assert.notEqual(r.session(key).archivedAt, null);

  releaseLock.resolve();
  await hold;
  await r.hub.waitRestore(key);
  assert.ok(existsSync(workspaceArchive(room)), "onlyIfUnarchived prevents unpacking a re-archived session");
  assert.ok(await cold.isCold(key));
  await r.close();
});

test("deleteSession cancels pack and waits for in-flight background restore before removing directory", async () => {
  const restoreStarted = Promise.withResolvers<void>();
  const restoreGate = Promise.withResolvers<void>();
  let canceledKey: string | null = null;
  let wroteAfterDelete = false;
  let r!: Rig;
  r = new Rig({
    cold: {
      isCold: async () => false,
      cancelPack: (k) => { canceledKey = k; },
      restore: async (k) => {
        restoreStarted.resolve();
        await restoreGate.promise;
        const row = r.store.getSession(k);
        if (!row) wroteAfterDelete = true;
      },
      pack: () => {},
    },
  });
  try {
    const { key } = await idleSession(r);
    archive(r.hub, key, true);
    archive(r.hub, key, false);
    await restoreStarted.promise;

    let deleted = false;
    const delPromise = deleteSession(r.hub, key).then(() => { deleted = true; });
    await new Promise<void>((res) => setImmediate(res));
    assert.equal(canceledKey, key, "deleteSession cancels any in-flight pack");
    assert.equal(deleted, false, "deleteSession waits for background restore");

    restoreGate.resolve();
    await delPromise;
    assert.equal(deleted, true);
    assert.equal(wroteAfterDelete, false, "restore finished before session row and room were removed");
  } finally {
    restoreGate.resolve();
    await r.close();
  }
});

const failing = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

/// A workspace packing that fails with `code` while `held` says so, and packs as the station's does otherwise.
function heldPacking(code: string, held: () => boolean): typeof packWorkspaceIf {
  return async (room, ready, opts) => {
    if (held()) throw failing(code);
    return packWorkspaceIf(room, ready, opts);
  };
}

/// An idle session with a transcript, a file of its own and one sent in its chat, archived (in the store alone:
/// `archive` would also pack it on its own, at a time of its own), the wall's clock at its archiving.
async function archivedHere(t: TestContext, coldOpts: ConstructorParameters<typeof ColdRooms>[1]) {
  const [r, cold] = coldRig({}, coldOpts);
  t.after(() => r.close());
  const { key } = await idleSession(r);
  const transcript = transcriptOf(r, key, '{"type":"user","message":{"content":"held"}}\n');
  const workspace = r.session(key).workspace;
  writeFileSync(join(workspace, "kept.txt"), "kept");
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  writeFileSync(join(workspace, "uploads", "shot.png"), "pic");
  r.store.setArchived(key, true, MANUAL);
  const archivedAt = r.session(key).archivedAt!;
  const clock = { now: archivedAt };
  mock.method(wall, "now", () => clock.now);
  t.after(() => mock.restoreAll());
  return { r, cold, key, transcript, workspace, room: dirname(workspace), archivedAt, clock };
}

test("a workspace a lock keeps from being packed has its transcripts packed, no cold mark, and is packed once the lock goes and its wait is over", async (t) => {
  let held = true;
  let tries = 0;
  const { cold, key, transcript, workspace, room, clock } = await archivedHere(t, {
    packWorkspace: (room, ready, opts) => (tries++, heldPacking("EPERM", () => held)(room, ready, opts)),
  });
  await cold.pack(key);
  assert.equal(tries, 1);
  assert.ok(!existsSync(transcript) && existsSync(packed(transcript)), "its transcripts are packed all the same");
  assert.ok(!existsSync(join(room, "cold")), "no cold mark while its workspace is not packed");
  assert.ok(!existsSync(workspaceArchive(room)));
  assert.equal(readFileSync(join(workspace, "kept.txt"), "utf8"), "kept");
  assert.equal(await cold.needsPack(key), false, "not asked again within its wait");
  clock.now += WORKSPACE_BUSY_BACKOFF_MS[0] - 1;
  assert.equal(await cold.needsPack(key), false);
  // Still held once its wait is over: waited on longer the second time.
  clock.now += 1;
  assert.equal(await cold.needsPack(key), true);
  await cold.pack(key);
  assert.equal(tries, 2);
  assert.ok(!existsSync(join(room, "cold")));
  clock.now += WORKSPACE_BUSY_BACKOFF_MS[0];
  assert.equal(await cold.needsPack(key), false, "the second wait is longer");
  clock.now += WORKSPACE_BUSY_BACKOFF_MS[1] - WORKSPACE_BUSY_BACKOFF_MS[0];
  assert.equal(await cold.needsPack(key), true);
  // The lock gone: packed, and marked cold.
  held = false;
  await cold.pack(key);
  assert.ok(existsSync(workspaceArchive(room)));
  assert.ok(!existsSync(join(workspace, "kept.txt")));
  assert.ok(existsSync(join(room, "cold")));
  assert.equal(await cold.needsPack(key), false);
  assert.ok(await cold.isCold(key));
});

test("a workspace held by a lock through every wait is marked cold unpacked, and emptied in time", async (t) => {
  let tries = 0;
  const { r, cold, key, transcript, workspace, room, archivedAt, clock } = await archivedHere(t, {
    packWorkspace: (room, ready, opts) => (tries++, heldPacking("EBUSY", () => true)(room, ready, opts)),
  });
  for (const wait of WORKSPACE_BUSY_BACKOFF_MS) {
    assert.equal(await cold.needsPack(key), true);
    await cold.pack(key);
    assert.ok(!existsSync(join(room, "cold")), "waited on while it has waits left");
    assert.equal(await cold.needsPack(key), false);
    clock.now += wait;
  }
  assert.equal(await cold.needsPack(key), true);
  await cold.pack(key);
  assert.equal(tries, WORKSPACE_BUSY_BACKOFF_MS.length + 1);
  assert.ok(existsSync(join(room, "cold")), "its waits spent: marked cold as it is");
  assert.ok(!existsSync(workspaceArchive(room)) && existsSync(join(workspace, "kept.txt")));
  assert.ok(existsSync(packed(transcript)));
  assert.equal(await cold.needsPack(key), false);
  await expireArchived(r.hub, archivedAt + 7 * DAY);
  assert.deepEqual(readdirSync(workspace), ["uploads"], "emptied once archived long enough");
});

test("a workspace held by a lock near the end of its archived days is marked cold unpacked at once", async (t) => {
  // Its first wait would end just short of the backfill's last rounds before it is due to be emptied: still waited on.
  {
    const { cold, key, room, archivedAt, clock } = await archivedHere(t, { packWorkspace: heldPacking("EPERM", () => true) });
    clock.now = archivedAt + 7 * DAY - WORKSPACE_BUSY_BACKOFF_MS[0] - BUSY_RETRY_EXPIRY_MARGIN_MS - 1;
    await cold.pack(key);
    assert.ok(!existsSync(join(room, "cold")));
    assert.equal(await cold.needsPack(key), false);
    mock.restoreAll();
  }
  let tries = 0;
  const { r, cold, key, workspace, room, archivedAt, clock } = await archivedHere(t, {
    packWorkspace: (room, ready, opts) => (tries++, heldPacking("EPERM", () => true)(room, ready, opts)),
  });
  // Within those rounds: the backfill might not reach it again in time.
  clock.now = archivedAt + 7 * DAY - WORKSPACE_BUSY_BACKOFF_MS[0] - BUSY_RETRY_EXPIRY_MARGIN_MS + 1;
  await cold.pack(key);
  assert.equal(tries, 1);
  assert.ok(existsSync(join(room, "cold")));
  assert.equal(await cold.needsPack(key), false);
  await expireArchived(r.hub, archivedAt + 7 * DAY);
  assert.deepEqual(readdirSync(workspace), ["uploads"]);
});

test("a session unarchived while its locked workspace waits is restored whole and its wait forgotten", async (t) => {
  let tries = 0;
  const { r, cold, key, transcript, workspace } = await archivedHere(t, {
    packWorkspace: (room, ready, opts) => (tries++, heldPacking("EBUSY", () => true)(room, ready, opts)),
  });
  await cold.pack(key);
  assert.ok(existsSync(packed(transcript)));
  assert.ok(await cold.isCold(key), "its packed transcripts say it is put away");
  assert.equal(await cold.needsPack(key), false);
  archive(r.hub, key, false);
  await r.hub.waitRestore(key);
  assert.ok(existsSync(transcript) && !existsSync(packed(transcript)), "its transcripts restored");
  assert.equal(new TranscriptTail("claude", transcript).read()[1][0]!.text, "held");
  assert.equal(readFileSync(join(workspace, "kept.txt"), "utf8"), "kept");
  // Archived again at once: packed without waiting out what was left of the wait before.
  r.store.setArchived(key, true, MANUAL);
  assert.equal(await cold.needsPack(key), true, "the wait went with the restore");
  await cold.pack(key);
  assert.equal(tries, 2);
});

test("a workspace packing that fails for anything but a lock leaves it marked cold unpacked, its transcripts packed, and emptied in time", async (t) => {
  for (const code of ["ENOSPC", ""]) {
    let tries = 0;
    const { r, cold, key, transcript, workspace, room, archivedAt } = await archivedHere(t, {
      packWorkspace: async () => { tries++; throw code === "" ? new Error("broken") : failing(code); },
    });
    await cold.pack(key);
    assert.equal(tries, 1);
    assert.ok(existsSync(join(room, "cold")), "not compressed again every round");
    assert.ok(!existsSync(transcript) && existsSync(packed(transcript)));
    assert.ok(existsSync(join(workspace, "kept.txt")));
    assert.equal(await cold.needsPack(key), false);
    await expireArchived(r.hub, archivedAt + 7 * DAY);
    assert.deepEqual(readdirSync(workspace), ["uploads"]);
    mock.restoreAll();
  }
});

test("a workspace that waited on a lock and has grown too large to pack is marked cold, its wait forgotten", async (t) => {
  let tries = 0;
  const { cold, key, workspace, room } = await archivedHere(t, {
    maxPackWorkspaceBytes: 32 * 1024,
    packWorkspace: (room, ready, opts) => (tries++, heldPacking("EPERM", () => true)(room, ready, opts)),
  });
  await cold.pack(key);
  assert.equal(tries, 1);
  assert.equal(await cold.needsPack(key), false);
  writeFileSync(join(workspace, "huge.bin"), Buffer.alloc(64 * 1024, 0x41));
  // (packed again before its wait is over, as an archive of it asks)
  await cold.pack(key);
  assert.equal(tries, 1, "too large: not packed");
  assert.ok(existsSync(join(room, "cold")));
  unlinkSync(join(room, "cold"));
  assert.equal(await cold.needsPack(key), true, "its wait went with the cold mark");
});

test("a transcript that keeps changing while packing defers cold without failing cleanArchive, packs siblings, and packs once settled", async (t) => {
  const real = packedProgram();
  let changing = true;
  let packCalls = 0;
  const fakePacked = {
    ask: async (op: string, params: Record<string, unknown>) => {
      if (op === "pack" && changing && !(params.path as string).includes("subagents")) {
        packCalls++;
        throw new Error(`transcript changed while archiving ${params.path as string}`);
      }
      return real.ask(op, params);
    },
  } as unknown as PackedProgram;
  const { r, cold, key, transcript, room, clock } = await archivedHere(t, {
    packed: fakePacked,
    packFile: (path, ready, opts) => packFileIf(path, ready, { ...opts, sleep: async () => {} }),
  });
  const sub = join(dirname(transcript), r.session(key).runtimeSessionId!, "subagents", "a1.jsonl");
  mkdirSync(dirname(sub), { recursive: true });
  writeFileSync(sub, '{"type":"user","message":{"content":"sub"}}\n');

  await finishArchive(r, key);
  assert.ok(packCalls >= 1);
  assert.ok(existsSync(transcript) && !existsSync(packed(transcript)), "changing transcript kept unpacked");
  assert.ok(!existsSync(sub) && existsSync(packed(sub)), "unaffected sibling transcript still packed");
  assert.ok(!existsSync(join(room, "cold")), "no cold mark while transcript was not packed");
  assert.equal(await cold.needsPack(key), false, "backed off until retry window");
  clock.now += WORKSPACE_BUSY_BACKOFF_MS[0];
  assert.equal(await cold.needsPack(key), true, "eligible again once backoff elapses");
  changing = false;
  await cold.pack(key);
  assert.ok(!existsSync(transcript) && existsSync(packed(transcript)), "transcript packed once settled");
  assert.ok(existsSync(join(room, "cold")), "cold mark written once settled");
  assert.equal(await cold.needsPack(key), false);
});

test("a transcript that stays changing through every wait is marked cold unpacked, and simultaneous workspace+transcript busy only bumps backoff once", async (t) => {
  const real = packedProgram();
  const fakePacked = {
    ask: async (op: string, params: Record<string, unknown>) => {
      if (op === "pack") throw new Error(`transcript changed while archiving ${params.path as string}`);
      return real.ask(op, params);
    },
  } as unknown as PackedProgram;
  // Simultaneous workspace + transcript busy: backoff increments once per pack(), not twice.
  {
    const { cold, key, room, clock } = await archivedHere(t, {
      packed: fakePacked,
      packWorkspace: heldPacking("EPERM", () => true),
      packFile: (path, ready, opts) => packFileIf(path, ready, { ...opts, sleep: async () => {} }),
    });
    await cold.pack(key);
    assert.ok(!existsSync(join(room, "cold")));
    assert.equal(await cold.needsPack(key), false);
    clock.now += WORKSPACE_BUSY_BACKOFF_MS[0] - 1;
    assert.equal(await cold.needsPack(key), false);
    clock.now += 1;
    assert.equal(await cold.needsPack(key), true, "backoff used first slot only, not double-incremented");
    mock.restoreAll();
  }
  // Exhausting all waits marks cold unpacked so backfill does not loop forever.
  const { cold, key, transcript, room, clock } = await archivedHere(t, {
    packed: fakePacked,
    packFile: (path, ready, opts) => packFileIf(path, ready, { ...opts, sleep: async () => {} }),
  });
  for (const wait of WORKSPACE_BUSY_BACKOFF_MS) {
    assert.equal(await cold.needsPack(key), true);
    await cold.pack(key);
    assert.ok(!existsSync(join(room, "cold")), "deferred while waits remain");
    assert.equal(await cold.needsPack(key), false);
    clock.now += wait;
  }
  assert.equal(await cold.needsPack(key), true);
  await cold.pack(key);
  assert.ok(existsSync(join(room, "cold")), "marked cold unpacked once waits spent");
  assert.ok(existsSync(transcript) && !existsSync(packed(transcript)));
  assert.equal(await cold.needsPack(key), false);
});

/// Session `key` gone on from runtime session `left` to `current` (another account, sessions/afresh.ts), each with its
/// transcript, the left one with a subagent's, written `ago` ms before `now`.
function wentOn(r: Rig, key: string, ago: number, now: number) {
  const profile = r.config.profiles[0]!;
  const left = r.session(key).runtimeSessionId!;
  r.store.ranIn(key, left, profile.id);
  const main = transcriptOf(r, key, '{"type":"user","message":{"content":"before the switch"}}\n');
  const sub = join(dirname(main), left, "subagents", "agent-a1.jsonl");
  mkdirSync(dirname(sub), { recursive: true });
  writeFileSync(sub, '{"type":"user","message":{"content":"a subagent"}}\n');
  const then = (now - ago) / 1000;
  for (const path of [main, sub]) utimesSync(path, then, then);
  r.store.setRuntimeSessionId(key, "current-runtime-session");
  r.store.ranIn(key, "current-runtime-session", profile.id);
  const current = transcriptOf(r, key, '{"type":"user","message":{"content":"after the switch"}}\n');
  return { left, main, sub, current };
}

test("the runtime sessions a session went on from are packed once untouched long enough, and stay packed when it goes on", async () => {
  const [r, cold] = coldRig();
  const { m, key } = await idleSession(r);
  const now = wall.now();
  const { left, main, sub, current } = wentOn(r, key, LEFT_PACK_AFTER_MS - 60_000, now);
  assert.equal(await cold.packLeft(key, left, now), 0, "one written lately is left as it is");
  assert.ok(existsSync(main) && existsSync(sub));
  const then = (now - LEFT_PACK_AFTER_MS - 60_000) / 1000;
  for (const path of [main, sub]) utimesSync(path, then, then);
  assert.equal(await cold.packLeft(key, "current-runtime-session", now), 0, "the one it goes on with is never packed");
  r.hub.leftPackCursor = null;
  await packLeftSegments(r.hub, now);
  assert.ok(!existsSync(main) && existsSync(packed(main)), "its own transcript packed in place");
  assert.ok(!existsSync(sub) && existsSync(packed(sub)), "its subagents' packed with it");
  assert.ok(existsSync(current), "the current transcript left as it is");
  assert.equal(new TranscriptTail("claude", main).read()[1][0]!.text, "before the switch");
  assert.ok(!(await r.hub.cold.isCold(key)), "a session with only left runtime sessions packed is not cold");
  await r.accept(reply(m, "9999.9", "<@UBOT> continue", { addressed: true }));
  await r.hub.actor(r.session(key)).warm();
  assert.ok(!existsSync(main) && existsSync(packed(main)), "going on does not unpack what it went on from");
  await r.close();
});

test("a left subagent's transcript carried on and still the start of the copy there is let go, not packed", async () => {
  const [r, cold] = coldRig();
  const { key } = await idleSession(r);
  const now = wall.now();
  const { left, main, sub } = wentOn(r, key, LEFT_PACK_AFTER_MS + 60_000, now);
  const subs = dirname(sub);
  const ours = (name: string) => join(dirname(main), "current-runtime-session", "subagents", name);
  mkdirSync(dirname(ours("agent-a1.jsonl")), { recursive: true });
  // a1 carried on and gone on there; a2 carried and then not the same; a3 never carried
  writeFileSync(ours("agent-a1.jsonl"), readFileSync(sub, "utf8") + '{"type":"user","message":{"content":"went on"}}\n');
  writeFileSync(join(subs, "agent-a2.jsonl"), '{"type":"user","message":{"content":"two"}}\n');
  writeFileSync(ours("agent-a2.jsonl"), '{"type":"user","message":{"content":"TWO"}}\n');
  writeFileSync(join(subs, "agent-a3.jsonl"), '{"type":"user","message":{"content":"three"}}\n');
  const then = (now - LEFT_PACK_AFTER_MS - 60_000) / 1000;
  for (const name of ["agent-a2.jsonl", "agent-a3.jsonl"]) utimesSync(join(subs, name), then, then);
  await cold.packLeft(key, left, now);
  assert.ok(!existsSync(sub) && !existsSync(packed(sub)), "the carried copy's start let go");
  assert.match(readFileSync(ours("agent-a1.jsonl"), "utf8"), /a subagent.*\n.*went on/s, "all of it kept where it went on");
  for (const name of ["agent-a2.jsonl", "agent-a3.jsonl"]) assert.ok(!existsSync(join(subs, name)) && existsSync(packed(join(subs, name))), `${name} packed`);
  assert.ok(!existsSync(main) && existsSync(packed(main)), "its own transcript packed as ever");
  await r.close();
});

test("a left subagent's transcript an archived session still names is packed, not let go", async () => {
  const [r, cold] = coldRig();
  const { key } = await idleSession(r);
  const now = wall.now();
  const { left, main, sub } = wentOn(r, key, LEFT_PACK_AFTER_MS + 60_000, now);
  const ours = join(dirname(main), "current-runtime-session", "subagents", "agent-a1.jsonl");
  mkdirSync(dirname(ours), { recursive: true });
  writeFileSync(ours, readFileSync(sub, "utf8") + '{"type":"user","message":{"content":"went on"}}\n');
  const other = await idleSession(r);
  r.store.setRuntimeSessionId(other.key, left);
  r.store.setArchived(other.key, true, MANUAL);
  await cold.packLeft(key, left, now);
  assert.ok(!existsSync(sub) && existsSync(packed(sub)), "packed, as the archived one may still read it");
  await r.close();
});

test("a left subagent's transcript packed before is let go once found the start of where it went on", async () => {
  const [r, cold] = coldRig();
  const { key } = await idleSession(r);
  const now = wall.now();
  const { left, main, sub } = wentOn(r, key, LEFT_PACK_AFTER_MS + 60_000, now);
  const other = join(dirname(sub), "agent-a2.jsonl");
  writeFileSync(other, '{"type":"user","message":{"content":"two"}}\n');
  const then = (now - LEFT_PACK_AFTER_MS - 60_000) / 1000;
  utimesSync(other, then, then);
  r.store.setRuntimeSessionId(key, "elsewhere");
  // (packed as #9236 packed them, before the copies went on in the current one were looked at)
  await cold.packLeft(key, left, now);
  assert.ok(existsSync(packed(sub)) && existsSync(packed(other)) && existsSync(packed(main)));
  r.store.setRuntimeSessionId(key, "current-runtime-session");
  const ours = (name: string) => join(dirname(main), "current-runtime-session", "subagents", name);
  mkdirSync(dirname(ours("agent-a1.jsonl")), { recursive: true });
  writeFileSync(ours("agent-a1.jsonl"), '{"type":"user","message":{"content":"a subagent"}}\n{"type":"user","message":{"content":"on"}}\n');
  writeFileSync(ours("agent-a2.jsonl"), '{"type":"user","message":{"content":"not two"}}\n');
  assert.ok((await cold.packLeft(key, left, now)) > 0);
  assert.ok(!existsSync(packed(sub)) && !existsSync(sub), "the packed start of the carried copy let go");
  assert.ok(existsSync(packed(other)), "one that is not the start of its copy stays packed");
  assert.deepEqual(readdirSync(dirname(sub)).filter((n) => n.includes("comparing")), [], "nothing left aside");
  assert.equal(await cold.packLeft(key, left, now), 0, "found not the same once: not restored to be checked again");
  assert.ok(existsSync(packed(main)));
  await r.close();
});

test("an archived session shown again unpacks only the runtime session it goes on with", async () => {
  const [r] = coldRig();
  const { m, key } = await idleSession(r);
  const now = wall.now();
  const { main, sub, current } = wentOn(r, key, LEFT_PACK_AFTER_MS + 60_000, now);
  await archive(r.hub, key, true);
  await finishArchive(r, key);
  for (const path of [main, sub, current]) assert.ok(!existsSync(path) && existsSync(packed(path)));
  assert.ok(await r.hub.cold.isCold(key));
  await r.accept(reply(m, "9999.9", "<@UBOT> continue", { addressed: true }));
  await r.hub.actor(r.session(key)).warm();
  assert.ok(existsSync(current), "the runtime session it goes on with is unpacked before its agent opens");
  assert.ok(!existsSync(main) && existsSync(packed(main)), "the one it went on from stays packed");
  assert.ok(!existsSync(sub) && existsSync(packed(sub)));
  await r.close();
});

test("a runtime session another session in use goes on with is not packed", async () => {
  const [r, cold] = coldRig();
  const { key } = await idleSession(r);
  const now = wall.now();
  const { left, main } = wentOn(r, key, LEFT_PACK_AFTER_MS + 60_000, now);
  const other = await idleSession(r);
  r.store.setRuntimeSessionId(other.key, left);
  assert.equal(await cold.packLeft(key, left, now), 0);
  assert.ok(existsSync(main));
  await r.close();
});

/// Where Claude Code keeps runtime session `id`'s temporary files under `base` for the session's workspace.
const claudeTmp = (base: string, workspace: string, id: string) =>
  join(base, `claude-${process.getuid?.() ?? 0}`, workspace.replace(/[^a-zA-Z0-9]/g, "-"), id);

test("a session's runtime keeps its temporary files in the session's room, let go as it is archived", { skip: process.platform === "win32" && "Claude Code's temporary files are kept elsewhere there" }, async () => {
  const [r] = coldRig();
  const { key } = await idleSession(r);
  const workspace = r.session(key).workspace;
  assert.equal(r.claude.last().options.tmpDir, join(dirname(workspace), "tmp"), "the session's tmp/ beside its workspace");
  const own = claudeTmp(join(dirname(workspace), "tmp"), workspace, r.session(key).runtimeSessionId!);
  const legacy = claudeTmp("/tmp", workspace, r.session(key).runtimeSessionId!);
  for (const dir of [own, legacy]) {
    mkdirSync(join(dir, "scratchpad"), { recursive: true });
    writeFileSync(join(dir, "scratchpad", "notes.txt"), "scratch");
  }
  await archive(r.hub, key, true);
  await finishArchive(r, key);
  assert.ok(!existsSync(join(dirname(workspace), "tmp")), "its tmp/ let go");
  assert.ok(!existsSync(dirname(legacy)), "and what Claude kept of it in /tmp before");
  await r.close();
});

test("a left Claude runtime session's temporary files are let go a while after it was left, the current one's kept", { skip: process.platform === "win32" && "Claude Code's temporary files are kept elsewhere there" }, async () => {
  const [r, cold] = coldRig();
  const { key } = await idleSession(r);
  const workspace = r.session(key).workspace;
  const left = "11111111-2222-4333-8444-555555555555";
  const current = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  const profile = r.config.profiles[0]!;
  r.store.ranIn(key, left, profile.id);
  r.store.db.prepare("UPDATE runtime_sessions SET at = 1000 WHERE session_key = ? AND id = ?").run(key, left);
  r.store.setRuntimeSessionId(key, current);
  r.store.ranIn(key, current, profile.id);
  r.store.db.prepare("UPDATE runtime_sessions SET at = 2000 WHERE session_key = ? AND id = ?").run(key, current);
  const dirs = [join(dirname(workspace), "tmp"), "/tmp"].flatMap((base) => [claudeTmp(base, workspace, left), claudeTmp(base, workspace, current)]);
  for (const dir of dirs) {
    mkdirSync(join(dir, "tasks"), { recursive: true });
    writeFileSync(join(dir, "tasks", "a.output"), "x".repeat(4096));
  }
  try {
    assert.equal(await cold.dropLeftTmp(key, left, 2000 + LEFT_TMP_AFTER_MS - 1), 0, "left lately: kept");
    assert.equal(await cold.dropLeftTmp(key, current, 2000 + LEFT_TMP_AFTER_MS * 10), 0, "the current one's never");
    assert.ok((await cold.dropLeftTmp(key, left, 2000 + LEFT_TMP_AFTER_MS)) > 0);
    assert.ok(!existsSync(dirs[0]!) && !existsSync(dirs[2]!), "the left one's let go, in tmp/ and in /tmp");
    assert.ok(existsSync(dirs[1]!) && existsSync(dirs[3]!), "the current one's kept");
  } finally {
    rmSync(dirname(dirs[2]!), { recursive: true, force: true });
    await r.close();
  }
});

test("deleting a session lets go of what Claude kept of it in /tmp before its room had a tmp/", { skip: process.platform === "win32" && "Claude Code's temporary files are kept elsewhere there" }, async () => {
  const [r] = coldRig();
  const { key } = await idleSession(r);
  const workspace = r.session(key).workspace;
  const legacy = claudeTmp("/tmp", workspace, r.session(key).runtimeSessionId!);
  mkdirSync(join(legacy, "scratchpad"), { recursive: true });
  try {
    await deleteSession(r.hub, key);
    assert.ok(!existsSync(dirname(legacy)));
    assert.ok(!existsSync(dirname(workspace)));
  } finally {
    rmSync(dirname(legacy), { recursive: true, force: true });
    await r.close();
  }
});

test("ColdRooms.pack serializes concurrent packs across sessions and cancelPack drops queued sessions immediately", async () => {
  const active: string[] = [];
  let maxConcurrent = 0;
  const started: string[] = [];
  const entered = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const onEnter = (room: string) => {
    let w = entered.get(room);
    if (!w) entered.set(room, (w = Promise.withResolvers<void>()));
    return w;
  };
  const [r, cold] = coldRig({}, {
    packWorkspace: async (room) => {
      active.push(room);
      maxConcurrent = Math.max(maxConcurrent, active.length);
      started.push(room);
      const gate = Promise.withResolvers<void>();
      gates.set(room, gate);
      onEnter(room).resolve();
      try {
        await gate.promise;
      } finally {
        const i = active.indexOf(room);
        if (i !== -1) active.splice(i, 1);
      }
    },
  });
  try {
    const s1 = await idleSession(r);
    const s2 = await idleSession(r);
    const s3 = await idleSession(r);
    const r1 = dirname(r.session(s1.key).workspace);
    const r2 = dirname(r.session(s2.key).workspace);
    const r3 = dirname(r.session(s3.key).workspace);
    r.store.setArchived(s1.key, true, MANUAL);
    r.store.setArchived(s2.key, true, MANUAL);
    r.store.setArchived(s3.key, true, MANUAL);

    const p1 = cold.pack(s1.key);
    const p2 = cold.pack(s2.key);
    const p3 = cold.pack(s3.key);

    await onEnter(r1).promise;
    assert.deepEqual(started, [r1], "s2 and s3 must wait behind s1");
    assert.equal(maxConcurrent, 1);

    // Cancel s2 while it is queued: p2 must settle immediately without waiting on s1.
    cold.cancelPack(s2.key);
    await p2;
    assert.ok(!existsSync(join(r2, "cold")), "cancelled s2 is not marked cold");

    // Release s1 -> s3 starts next and finishes cleanly.
    gates.get(r1)!.resolve();
    await p1;
    await onEnter(r3).promise;
    assert.deepEqual(started, [r1, r3], "s2 was skipped and s3 ran after s1");
    assert.equal(maxConcurrent, 1);
    gates.get(r3)!.resolve();
    await p3;
    assert.ok(existsSync(join(r1, "cold")) && existsSync(join(r3, "cold")));
  } finally {
    for (const g of gates.values()) g.resolve();
    await r.close();
  }
});

test("ColdRooms indexed room conflict checks detect nested cwd sharing and invalidate on archive/unarchive", async () => {
  const [r, cold] = coldRig();
  try {
    const ws1 = join(r.dir, "sessions", "cl", "s1", "workspace");
    const nested = join(ws1, "sub", "nested");
    mkdirSync(nested, { recursive: true });
    r.store.insertSession({
      key: "cl:C:100.1",
      connect: "cl",
      runtime: "claude",
      profile: "cc",
      workspace: ws1,
      runtimeSessionId: null,
      token: "tok-s1",
      createdAt: 1,
      lastActiveAt: 1,
    });
    r.store.setArchived("cl:C:100.1", true, MANUAL);

    // Another live session whose cwd sits inside s1's room blocks packing s1.
    const ws2 = join(r.dir, "sessions", "cl", "other", "workspace");
    mkdirSync(ws2, { recursive: true });
    r.store.insertSession({
      key: "cl:C:200.1",
      connect: "cl",
      runtime: "claude",
      profile: "cc",
      workspace: ws2,
      cwd: nested,
      runtimeSessionId: null,
      token: "tok-nested",
      createdAt: 1,
      lastActiveAt: 1,
    });
    assert.equal(await cold.needsPack("cl:C:100.1"), false, "nested live cwd blocks packing");
    assert.equal(cold.archiveRoom("cl:C:100.1"), null);

    // Archiving the sharing session immediately invalidates the cached room index.
    r.store.setArchived("cl:C:200.1", true, MANUAL);
    assert.equal(await cold.needsPack("cl:C:100.1"), true, "archiving sharing session allows packing");
    assert.ok(cold.archiveRoom("cl:C:100.1") !== null);

    // Unarchiving it again immediately re-blocks packing.
    r.store.setArchived("cl:C:200.1", false, MANUAL);
    assert.equal(cold.archiveRoom("cl:C:100.1"), null, "unarchiving re-blocks packing immediately");
  } finally {
    await r.close();
  }
});

test("ColdRooms invalidates followed cache and roomIndex conservatively when a symlink changes mid-follow", async () => {
  let now = 1_000_000;
  let failPath: string | null = null;
  const [r, cold] = coldRig({}, {
    now: () => now,
    followPath: async (p) => {
      if (p === failPath) throw Object.assign(new Error("EINVAL: link changed mid-follow"), { code: "EINVAL" });
      return p;
    },
  });
  try {
    const ws1 = join(r.dir, "sessions", "cl", "s-arch", "workspace");
    const ws2 = join(r.dir, "sessions", "cl", "s-live-link", "workspace");
    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });
    r.store.insertSession({
      key: "cl:C:300.1",
      connect: "cl",
      runtime: "claude",
      profile: "cc",
      workspace: ws1,
      runtimeSessionId: null,
      token: "tok-s-arch",
      createdAt: 1,
      lastActiveAt: 1,
    });
    r.store.setArchived("cl:C:300.1", true, MANUAL);
    r.store.insertSession({
      key: "cl:C:301.1",
      connect: "cl",
      runtime: "claude",
      profile: "cc",
      workspace: ws2,
      runtimeSessionId: null,
      token: "tok-s-live",
      createdAt: 1,
      lastActiveAt: 1,
    });

    // Initially ws2 resolves cleanly outside s-arch's room, so packing is allowed.
    assert.equal(await cold.needsPack("cl:C:300.1"), true);
    assert.ok(cold.archiveRoom("cl:C:300.1") !== null);

    // After FOLLOWED_MS expires, ws2 fails to follow (link changed mid-follow): the stale entry must be dropped and
    // followedVersion bumped so roomIndex treats s-live-link as unfollowed and blocks packing conservatively.
    now += 16 * 60_000;
    failPath = ws2;
    assert.equal(await cold.needsPack("cl:C:300.1"), false, "failed re-follow must drop stale followed entry and block packing");
    assert.equal(cold.archiveRoom("cl:C:300.1"), null);

    // Once ws2 resolves cleanly again, packing is allowed again.
    failPath = null;
    assert.equal(await cold.needsPack("cl:C:300.1"), true);
    assert.ok(cold.archiveRoom("cl:C:300.1") !== null);
  } finally {
    await r.close();
  }
});
