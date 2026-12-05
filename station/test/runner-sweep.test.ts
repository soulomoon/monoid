// The files of runners gone (src/agents/runner.ts `sweepRunners`): a runner removes its own only when it ends well, and a
// chat's runner has an id of its own each time, so what a killed or crashed one left stayed for good (1.1 GB of output
// on a station, 2026-11-15). Those of a runner alive stay, whatever their age.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RUNNER_LEFT_MS, liveRunner, runnersDir, sweepRunners, type RunnerInfo } from "../src/agents/runner.ts";
import { wall } from "../src/ops/fibers.ts";
import { tempDir } from "./temp-dir.ts";

/// A pid no process has now: one that ran and ended.
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

function info(id: string, runner: number, startedAt: number): RunnerInfo {
  return { id, runner, pid: runner, pgid: runner, startedAt, program: "claude", args: [], socket: `/nowhere/${id}.sock` };
}

test("a runner's files go once it is gone; those of one alive, and those just written, stay", async () => {
  const data = tempDir(join(tmpdir(), "rs-"));
  const dir = runnersDir(data);
  mkdirSync(dir, { recursive: true });
  const now = wall.now();
  const files = (id: string) => ["json", "out", "err", "sock"].map((e) => join(dir, `${id}.${e}`));
  // Gone (killed with its agent: nothing removed its files).
  for (const f of files("claude-chat_a-1")) writeFileSync(f, "x");
  writeFileSync(join(dir, "claude-chat_a-1.json"), JSON.stringify(info("claude-chat_a-1", deadPid(), now - 60_000)));
  // Alive: this process stands for its runner.
  for (const f of files("codex-p")) writeFileSync(f, "x");
  writeFileSync(join(dir, "codex-p.json"), JSON.stringify(info("codex-p", process.pid, now)));
  for (const f of files("codex-p")) utimesSync(f, 1, 1);
  // A pid reused: alive, but started after its runner said it had (a year before).
  writeFileSync(join(dir, "claude-chat_b-2.json"), JSON.stringify(info("claude-chat_b-2", process.pid, now - 365 * 24 * 3600_000)));
  // Output with no info file: left over once old; one being started (just made) stays.
  writeFileSync(join(dir, "claude-chat_c-3.out"), "x");
  utimesSync(join(dir, "claude-chat_c-3.out"), (now - RUNNER_LEFT_MS - 1000) / 1000, (now - RUNNER_LEFT_MS - 1000) / 1000);
  writeFileSync(join(dir, "claude-chat_d-4.out"), "x");
  writeFileSync(join(dir, "claude-chat_d-4.err"), "x");
  // A half-written info file, old.
  writeFileSync(join(dir, "claude-chat_e-5.json.tmp"), "{");
  utimesSync(join(dir, "claude-chat_e-5.json.tmp"), 1, 1);

  const gone = await sweepRunners(data, now);
  assert.deepEqual(gone.sort(), ["claude-chat_a-1", "claude-chat_b-2", "claude-chat_c-3", "claude-chat_e-5.json"].sort());
  assert.deepEqual(readdirSync(dir).sort(), ["claude-chat_d-4.err", "claude-chat_d-4.out", "codex-p.err", "codex-p.json", "codex-p.out", "codex-p.sock"]);
  assert.deepEqual(await sweepRunners(data, now), [], "nothing more");
});

test("a runner alive is told from a pid reused", async () => {
  const now = wall.now();
  assert.equal(await liveRunner(info("x", process.pid, now)), true);
  assert.equal(await liveRunner(info("x", deadPid(), now)), false);
  assert.equal(await liveRunner(info("x", process.pid, now - 365 * 24 * 3600_000)), false, "this process started long after that");
});

test("sweepRunners removes only its own derived S_IFSOCK short socket and never deletes untrusted info.socket targets", { skip: process.platform === "win32" }, async () => {
  const base = tempDir(join(tmpdir(), "rs-ext-"));
  const data = join(base, "a_very_long_data_dir_segment_exceeding_macos_sun_len_104_bytes_0123456789");
  const otherData = join(base, "b_other_long_data_dir_segment_exceeding_macos_sun_len_104_bytes_9876543210");
  const dir = runnersDir(data);
  const otherDir = runnersDir(otherData);
  mkdirSync(dir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });

  const euid = process.geteuid!();
  const shortDir = `/tmp/sf-r-${euid}`;
  mkdirSync(shortDir, { recursive: true, mode: 0o700 });
  chmodSync(shortDir, 0o700);
  const derive = (rdir: string, id: string) => {
    const canonical = realpathSync(rdir);
    const hex24 = createHash("sha256").update(canonical).update("\0").update(id).digest("hex").slice(0, 24);
    return join(shortDir, `${hex24}.sock`);
  };
  const makeSock = async (sockPath: string) => {
    rmSync(sockPath, { force: true });
    const srv = createServer();
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(sockPath, () => resolve());
    });
    return srv;
  };

  const now = wall.now();
  const deadId = "claude-dead-0123456789abcdef0123456789abcdef";
  const liveId = "claude-live-0123456789abcdef0123456789abcdef";
  const spoofFileId = "claude-spoof-file-0123456789abcdef01234567";
  const spoofOtherId = "claude-spoof-other-0123456789abcdef0123456";
  const ownDeadSock = derive(dir, deadId);
  const ownLiveSock = derive(dir, liveId);
  const otherDataSock = derive(otherDir, "claude-foreign-0123456789abcdef0123456789ab");
  const outsideRegularFile = join(base, "do-not-delete.txt");
  writeFileSync(outsideRegularFile, "keep-me");

  const s1 = await makeSock(ownDeadSock);
  const s2 = await makeSock(ownLiveSock);
  const s3 = await makeSock(otherDataSock);
  try {
    writeFileSync(join(dir, `${deadId}.json`), JSON.stringify({ ...info(deadId, deadPid(), now - 60_000), socket: ownDeadSock }));
    writeFileSync(join(dir, `${liveId}.json`), JSON.stringify({ ...info(liveId, process.pid, now), socket: ownLiveSock }));
    // Adversarial 1: dead runner .json points socket to an outside regular file -> MUST NOT delete.
    writeFileSync(join(dir, `${spoofFileId}.json`), JSON.stringify({ ...info(spoofFileId, deadPid(), now - 60_000), socket: outsideRegularFile }));
    // Adversarial 2: dead runner .json points socket to another data dir's real S_IFSOCK in /tmp/sf-r-<euid> -> MUST NOT delete.
    writeFileSync(join(dir, `${spoofOtherId}.json`), JSON.stringify({ ...info(spoofOtherId, deadPid(), now - 60_000), socket: otherDataSock }));

    const gone = await sweepRunners(data, now);
    assert.deepEqual(gone.sort(), [deadId, spoofFileId, spoofOtherId].sort());
    assert.equal(existsSync(ownDeadSock), false, "1. legitimate derived S_IFSOCK short socket must be removed");
    assert.equal(existsSync(ownLiveSock), true, "live runner's derived short socket must stay");
    assert.equal(existsSync(outsideRegularFile), true, "2. outside regular file referenced by info.socket must NOT be deleted");
    assert.equal(existsSync(otherDataSock), true, "3. another data dir's real socket in /tmp/sf-r-<euid> must NOT be deleted");
  } finally {
    s1.close();
    s2.close();
    s3.close();
    rmSync(ownDeadSock, { force: true });
    rmSync(ownLiveSock, { force: true });
    rmSync(otherDataSock, { force: true });
  }
});
