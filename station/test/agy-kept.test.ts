// What an Antigravity CLI keeps of a conversation in a profile's home goes where its session goes (agents/agy-kept.ts):
// with the session deleted, from every home; once the session went on in another conversation, its scratch a while
// later, the current one never; from the home it was brought in from; its derived caches once archived, with no backup
// target; a text-only run's that nothing names, on a low disk. And the paths are Pion's (`station/test/fixtures/agy-kept.json`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AGY_REMADE, agyKept, agyLastWritten, agyLetGo, agyRemoveOneFs, type AgyKept } from "../src/agents/agy-kept.ts";
import { wall } from "../src/ops/fibers.ts";
import { AGY_ORPHANS_PER_ROUND, relieveAgyOrphans, relieveOrphanTranscripts } from "../src/ops/storage.ts";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { CloudArchive } from "../src/replica/cloud-archive.ts";
import { ColdRooms, LEFT_PACK_AFTER_MS, LEFT_TMP_AFTER_MS } from "../src/sessions/cold.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { ARCHIVE_UPKEEP_STARTUP_GRACE_MS, archive, deleteSession, packLeftSegments, runArchiveUpkeepIfDue } from "../src/sessions/lifecycle.ts";
import { Rig, message, settle } from "./hub-fakes.ts";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agy-kept.json");

test("a conversation's files in a home are the paths Pion's station_drivers agy_kept says, for the same cases", { skip: process.platform === "win32" && "the fixture's paths are POSIX" }, () => {
  const { cases } = JSON.parse(readFileSync(fixture, "utf8")) as { cases: { home: string; id: string; kept: AgyKept | null }[] };
  assert.ok(cases.length >= 5);
  for (const c of cases) assert.deepEqual(agyKept(c.home, c.id), c.kept, `${c.home} ${JSON.stringify(c.id)}`);
});

/// A rig whose hub keeps archived sessions cold, as the station's does.
function coldRig(): [Rig, ColdRooms] {
  let r!: Rig;
  const cold = new ColdRooms(() => r.hub);
  r = new Rig({ cold });
  return [r, cold];
}

/// A session of the rig whose turn has ended.
async function idleSession(r: Rig) {
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  return key;
}

const ID = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;

/// What an Antigravity CLI keeps of conversation `id` in `home`, every part of it there, last written `at` (ms).
function keep(home: string, id: string, at: number): AgyKept {
  const kept = agyKept(home, id)!;
  const files = [kept.db[0]!, kept.db[1]!, kept.annotations, join(kept.brain, "task.md"), join(kept.brain, ".system_generated", "logs", "transcript.jsonl"), ...kept.derived.map((d) => join(d, "piece"))];
  for (const f of files) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "x".repeat(1024));
  }
  for (const f of [...files, ...kept.derived, join(kept.brain, ".system_generated", "logs"), join(kept.brain, ".system_generated"), kept.brain]) utimesSync(f, at / 1000, at / 1000);
  return kept;
}

const nothingOf = (kept: AgyKept) => [...kept.db, kept.annotations, kept.brain].every((p) => !existsSync(p));
const allOf = (kept: AgyKept) => existsSync(kept.db[0]!) && existsSync(kept.annotations) && existsSync(join(kept.brain, "task.md")) && existsSync(kept.scratch);

/// Session `key` ran in Antigravity conversations `ids` (the last its current one), on profile `cc`, one after another
/// a second apart from `base` (ms).
function ranIn(r: Rig, key: string, ids: string[], base = 0) {
  ids.forEach((id, i) => {
    r.store.ranIn(key, id, "cc");
    r.store.db.prepare("UPDATE runtime_sessions SET runtime = 'agy', at = ? WHERE session_key = ? AND id = ?").run(base + 1000 * (i + 1), key, id);
  });
  r.store.setRuntimeSessionId(key, ids.at(-1)!);
}

/// Session `key` names Antigravity conversation `id` too (one it went on from).
function alsoIn(r: Rig, key: string, id: string) {
  r.store.ranIn(key, id, "cc");
  r.store.db.prepare("UPDATE runtime_sessions SET runtime = 'agy', at = 0 WHERE session_key = ? AND id = ?").run(key, id);
}

test("deleting a session lets go of its conversations' database, annotations and brain in every home, one no profile names too, and none another session names", async () => {
  const [r] = coldRig();
  const key = await idleSession(r);
  const other = await idleSession(r);
  const at = wall.now() - 60_000;
  const home = r.config.profiles[0]!.home;
  const gone = join(r.config.dataDir, "homes", "removed-since");
  ranIn(r, key, [ID(1), ID(2)]);
  ranIn(r, other, [ID(3)]);
  alsoIn(r, other, ID(2));
  const mine = [keep(home, ID(1), at), keep(gone, ID(1), at)];
  const shared = keep(home, ID(2), at);
  const theirs = keep(home, ID(3), at);
  await deleteSession(r.hub, key);
  for (const k of mine) assert.ok(nothingOf(k), `${k.brain} let go whole`);
  assert.ok(allOf(shared), "one another session names stays");
  assert.ok(allOf(theirs), "another session's stays");
  await r.close();
});

test("a conversation a session went on from goes once left a while, archived or not, its scratch never; the current one, one written lately and one another session names stay", async () => {
  const [r, cold] = coldRig();
  const key = await idleSession(r);
  const archived = await idleSession(r);
  const other = await idleSession(r);
  const home = r.config.profiles[0]!.home;
  const gone = join(r.config.dataDir, "homes", "removed-since");
  // (each ran a second after `base`, so each was left as the next began: `ID(1)` at base + 2000, and so on)
  const base = wall.now() - 10 * LEFT_TMP_AFTER_MS;
  ranIn(r, key, [ID(1), ID(2), ID(3)], base);
  ranIn(r, archived, [ID(4), ID(5)], base);
  ranIn(r, other, [ID(6)], base);
  alsoIn(r, other, ID(2));
  await archive(r.hub, archived, true);
  const left = [keep(home, ID(1), base), keep(gone, ID(1), base)];
  const named = keep(home, ID(2), base);
  const current = keep(home, ID(3), base);
  const archivedLeft = keep(home, ID(4), base);
  const archivedCurrent = keep(home, ID(5), base);
  const lately = keep(gone, ID(4), wall.now() - 60_000);
  assert.equal(await cold.dropLeftAgy(key, ID(1), base + 2000 + LEFT_PACK_AFTER_MS - 1), 0, "left lately: kept");
  assert.ok(allOf(left[0]!));
  // Left LEFT_PACK_AFTER_MS ago, not yet LEFT_TMP_AFTER_MS.
  r.hub.leftPackCursor = null;
  await packLeftSegments(r.hub, base + 5000 + LEFT_PACK_AFTER_MS);
  for (const k of [...left, archivedLeft]) {
    assert.ok(!existsSync(k.db[0]!) && !existsSync(k.db[1]!) && !existsSync(k.annotations), `${k.brain}: its database and annotations let go`);
    assert.ok(!existsSync(join(k.brain, "task.md")) && !existsSync(join(k.brain, ".system_generated")), "its brain but its scratch");
    assert.ok(existsSync(join(k.scratch, "piece")), "its scratch kept");
  }
  assert.ok(allOf(named), "one another session names stays");
  assert.ok(allOf(current), "the current one stays");
  assert.ok(allOf(archivedCurrent), "the archived session's current one stays");
  assert.ok(allOf(lately), "one written lately stays");
  // Long after, past LEFT_TMP_AFTER_MS too: its scratch stays (an agent's own work goes only with its session), and a
  // conversation with nothing left but its scratch is not let go of again.
  const later = wall.now() + LEFT_TMP_AFTER_MS + LEFT_PACK_AFTER_MS;
  assert.equal(await cold.dropLeftAgy(key, ID(1), later), 0, "nothing more to let go");
  r.hub.leftPackCursor = null;
  await packLeftSegments(r.hub, later);
  for (const k of [...left, archivedLeft]) assert.ok(existsSync(join(k.scratch, "piece")) && !existsSync(k.db[0]!), `${k.brain}: its scratch still kept`);
  assert.ok(allOf(current) && allOf(named) && allOf(archivedCurrent), "still kept");
  // Deleting the session lets go of its scratch with the rest.
  await deleteSession(r.hub, key);
  for (const k of left) assert.ok(nothingOf(k), `${k.brain}: gone with its session`);
  await r.close();
});

test("an archived conversation's caches Antigravity makes again go with no backup target configured; its scratch and the rest of its brain stay", async () => {
  const [r] = coldRig();
  const key = await idleSession(r);
  const home = r.config.profiles[0]!.home;
  ranIn(r, key, [ID(7)]);
  const kept = keep(home, ID(7), wall.now() - 60_000);
  await archive(r.hub, key, true);
  const cloud = new CloudArchive({
    store: r.store, config: () => r.config, backup: () => readBackupConfig({}), home: () => "ws", origin: () => "st", now: () => wall.now(),
  });
  await cloud.upkeep(wall.now() + 2 * 86_400_000);
  for (const d of kept.remade) assert.ok(!existsSync(d), `${d} let go`);
  assert.equal(AGY_REMADE.length, kept.remade.length);
  assert.ok(existsSync(join(kept.scratch, "piece")), "its scratch stays: no archive holds it");
  assert.ok(existsSync(kept.db[0]!) && existsSync(join(kept.brain, "task.md")) && existsSync(join(kept.brain, ".system_generated", "logs", "transcript.jsonl")), "what is not made again stays");
  await r.close();
});

test("a text-only run's conversation no session names, ended before it let go of it, goes on a low disk a day after; one named, one with a station transcript and one written lately stay", async () => {
  const [r] = coldRig();
  const key = await idleSession(r);
  ranIn(r, key, [ID(8)]);
  const home = r.config.profiles[0]!.home;
  const dayAgo = wall.now() - 86_400_000 - 60_000;
  const orphan = keep(home, ID(9), dayAgo);
  const elsewhere = keep(join(r.config.dataDir, "homes", "removed-since"), ID(1), dayAgo);
  const named = keep(home, ID(8), dayAgo);
  const transcribed = keep(home, ID(2), dayAgo);
  mkdirSync(join(r.config.dataDir, "transcripts", "agy"), { recursive: true });
  writeFileSync(join(r.config.dataDir, "transcripts", "agy", `${ID(2)}.jsonl`), "{}\n");
  const lately = keep(home, ID(3), wall.now() - 60_000);
  const gone = await relieveOrphanTranscripts(r.config.dataDir, wall.now(), r.store, () => 0, 1, { full: true });
  assert.ok(nothingOf(orphan) && nothingOf(elsewhere), `orphans let go (${gone.join(", ")})`);
  assert.ok(allOf(named) && allOf(transcribed) && allOf(lately));
  await r.close();
});

test("each round of archive upkeep lets go of Antigravity conversations no session names, a few a round, with no low disk", async () => {
  const [r] = coldRig();
  const key = await idleSession(r);
  ranIn(r, key, [ID(8)]);
  const home = r.config.profiles[0]!.home;
  const dayAgo = wall.now() - 86_400_000 - 60_000;
  const orphan = keep(home, ID(9), dayAgo);
  const named = keep(home, ID(8), dayAgo);
  assert.ok(AGY_ORPHANS_PER_ROUND > 0);
  assert.ok(await runArchiveUpkeepIfDue(r.hub, r.hub.startedAt + ARCHIVE_UPKEEP_STARTUP_GRACE_MS + 1));
  assert.ok(nothingOf(orphan), "let go by the round");
  assert.ok(allOf(named), "one a session names stays");
  await r.close();
});

test("a conversation is as lately written as anything deep in its brain: one whose only fresh file is nested stays, as it goes on being written in place", async () => {
  const [r] = coldRig();
  const home = r.config.profiles[0]!.home;
  const dayAgo = wall.now() - 86_400_000 - 60_000;
  const busy = keep(home, ID(9), dayAgo);
  const nested = join(busy.brain, ".system_generated", "logs", "transcript.jsonl");
  const fresh = wall.now() - 60_000;
  utimesSync(nested, fresh / 1000, fresh / 1000);
  assert.ok(Math.abs((await agyLastWritten(busy))! - fresh) < 1000, "its nested file's time");
  const idle = keep(home, ID(8), dayAgo);
  const gone = await relieveAgyOrphans(r.config.dataDir, wall.now(), r.store);
  assert.ok(allOf(busy), "written in place lately: stays");
  assert.ok(nothingOf(idle), `the idle one goes (${gone.join(", ")})`);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    // A brain that cannot be looked through whole is taken for written now.
    const locked = keep(home, ID(7), dayAgo);
    const logs = join(locked.brain, ".system_generated", "logs");
    chmodSync(logs, 0o000);
    try {
      assert.equal(await agyLastWritten(locked), Number.POSITIVE_INFINITY);
      await relieveAgyOrphans(r.config.dataDir, wall.now(), r.store);
    } finally {
      chmodSync(logs, 0o755);
    }
    assert.ok(allOf(locked), "unreadable: stays");
  }
  await r.close();
});

test("a conversation of which only its annotations, or only what SQLite keeps beside its database, is left is an orphan like any other", async () => {
  const [r] = coldRig();
  const home = r.config.profiles[0]!.home;
  const dayAgo = (wall.now() - 86_400_000 - 60_000) / 1000;
  const annotated = agyKept(home, ID(6))!;
  const sidecar = agyKept(home, ID(5))!;
  for (const f of [annotated.annotations, sidecar.db[1]!, sidecar.db[2]!]) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "x");
    utimesSync(f, dayAgo, dayAgo);
  }
  await relieveAgyOrphans(r.config.dataDir, wall.now(), r.store);
  assert.ok(nothingOf(annotated) && nothingOf(sidecar), "both let go");
  await r.close();
});

test("letting a conversation go never follows a link on the way to it: what another directory of the station keeps stays", async () => {
  const [r] = coldRig();
  const data = r.config.dataDir;
  const home = join(data, "homes", "linked");
  const kept = agyKept(home, ID(4))!;
  const elsewhere = join(data, "elsewhere");
  mkdirSync(join(elsewhere, ID(4)), { recursive: true });
  writeFileSync(join(elsewhere, ID(4), "theirs.md"), "theirs");
  mkdirSync(dirname(kept.db[0]!), { recursive: true });
  writeFileSync(kept.db[0]!, "db");
  symlinkSync(elsewhere, dirname(kept.brain));
  await agyLetGo(kept, realpathSync(data));
  assert.ok(!existsSync(kept.db[0]!), "its own database goes");
  assert.equal(readFileSync(join(elsewhere, ID(4), "theirs.md"), "utf8"), "theirs", "the linked directory's stays");
  await r.close();
});

test("letting a conversation go stays on its own file system: a directory of another one mounted in its brain stays, with the directories above it, and the rest goes", async () => {
  const [r] = coldRig();
  const home = r.config.profiles[0]!.home;
  const kept = keep(home, ID(3), 0);
  const mounted = join(kept.brain, ".system_generated", "logs");
  writeFileSync(join(mounted, "theirs.md"), "theirs");
  // (the lstat it goes by says `logs` is of another file system, as a mount there would be)
  const look = async (p: string) => {
    const st = await lstat(p, { bigint: true });
    if (p === mounted) Object.defineProperty(st, "dev", { value: st.dev + 1n });
    return st;
  };
  const freed = await agyRemoveOneFs(kept.brain, lstatSync(home, { bigint: true }).dev, look);
  assert.ok(freed > 0, "what is on its own file system went");
  assert.equal(readFileSync(join(mounted, "theirs.md"), "utf8"), "theirs", "what the other file system keeps stays");
  assert.ok(!existsSync(join(kept.brain, "task.md")) && !existsSync(kept.scratch), "the rest of its brain went");
  assert.ok(existsSync(join(kept.brain, ".system_generated")), "the directories above the mount stay");
  await r.close();
});

test("a brain with another file system mounted in it is taken for written now, and nothing of what is mounted goes as its conversation is let go", { skip: (process.platform !== "linux" || process.getuid?.() !== 0) && "mounting a file system needs root on Linux" }, async (t) => {
  const [r] = coldRig();
  const home = r.config.profiles[0]!.home;
  const dayAgo = wall.now() - 86_400_000 - 60_000;
  const kept = keep(home, ID(2), dayAgo);
  const mounted = join(kept.brain, "mnt");
  mkdirSync(mounted);
  utimesSync(mounted, dayAgo / 1000, dayAgo / 1000);
  utimesSync(kept.brain, dayAgo / 1000, dayAgo / 1000);
  try {
    execFileSync("mount", ["-t", "tmpfs", "-o", "size=1m", "tmpfs", mounted], { stdio: "ignore" });
  } catch {
    t.skip("tmpfs cannot be mounted here");
    await r.close();
    return;
  }
  try {
    writeFileSync(join(mounted, "theirs.md"), "theirs");
    utimesSync(join(mounted, "theirs.md"), dayAgo / 1000, dayAgo / 1000);
    utimesSync(mounted, dayAgo / 1000, dayAgo / 1000);
    assert.notEqual(lstatSync(mounted).dev, lstatSync(kept.brain).dev);
    assert.equal(await agyLastWritten(kept), Number.POSITIVE_INFINITY, "not looked through whole");
    await relieveAgyOrphans(r.config.dataDir, wall.now(), r.store);
    assert.ok(allOf(kept), "never let go for its age");
    await agyLetGo(kept, realpathSync(r.config.dataDir));
    assert.equal(readFileSync(join(mounted, "theirs.md"), "utf8"), "theirs", "let go as its session goes: what is mounted stays");
    assert.ok(!existsSync(kept.db[0]!) && !existsSync(join(kept.brain, "task.md")), "the rest goes");
  } finally {
    execFileSync("umount", [mounted], { stdio: "ignore" });
  }
  await r.close();
});

test("a brain that is itself another file system mounted there is taken for written now, and nothing of it goes as its conversation is let go", { skip: (process.platform !== "linux" || process.getuid?.() !== 0) && "mounting a file system needs root on Linux" }, async (t) => {
  const [r] = coldRig();
  const home = r.config.profiles[0]!.home;
  const dayAgo = wall.now() - 86_400_000 - 60_000;
  const kept = keep(home, ID(1), dayAgo);
  try {
    execFileSync("mount", ["-t", "tmpfs", "-o", "size=1m", "tmpfs", kept.brain], { stdio: "ignore" });
  } catch {
    t.skip("tmpfs cannot be mounted here");
    await r.close();
    return;
  }
  try {
    writeFileSync(join(kept.brain, "theirs.md"), "theirs");
    utimesSync(join(kept.brain, "theirs.md"), dayAgo / 1000, dayAgo / 1000);
    utimesSync(kept.brain, dayAgo / 1000, dayAgo / 1000);
    assert.equal(await agyLastWritten(kept), Number.POSITIVE_INFINITY, "not looked through whole");
    await agyLetGo(kept, realpathSync(r.config.dataDir));
    assert.equal(readFileSync(join(kept.brain, "theirs.md"), "utf8"), "theirs", "what the other file system keeps stays");
    assert.ok(!existsSync(kept.db[0]!), "the rest goes");
  } finally {
    execFileSync("umount", [kept.brain], { stdio: "ignore" });
  }
  await r.close();
});
