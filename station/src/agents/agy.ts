// Antigravity CLI driver: one `agy acp` per session, spoken to in ACP (acp.ts) with one ACP session in it. See
//. Beside what ACP says:
// - its files (sign-in, settings, conversations) are in the profile's, `--gemini-dir`: none of the machine's ~/.gemini,
//   and none of the OS keyring's (`AGY_FILE_TOKENS`);
// - the station's instructions are appended to its system prompt (`_meta.antigravity.systemPrompt.append` of
//   session/new and session/load, which initialize says it takes);
// - it runs without approvals (`--dangerously-skip-permissions`), with no telemetry and no updating itself;
// - a message for the running turn steers it (`promptTakeover`); its model is session/set_model;
// - the station keeps the transcript (acp.ts KeptTranscript), with each turn's usage: the prompt's answer says it.
import { execFile, spawn } from "node:child_process";
import { constants, watch, type FSWatcher, type Stats } from "node:fs";
import { access, copyFile, cp, link as hardLink, lstat, mkdir, mkdtemp, open as openFile, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Duration, Effect, type Clock } from "effect";
import { liveClock, wall } from "../ops/fibers.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { link as linkPath } from "../ops/links.ts";
import { log } from "../ops/log.ts";
import { samePath, within } from "../ops/paths.ts";
import { endCommand, startCommand } from "../ops/processes.ts";
import { walkBounded } from "../ops/walk.ts";
import { platform } from "../platform/index.ts";
import { findStationPionBinary } from "../read/mb-reader.ts";
import { mcpSocket, mcpUnixUrl, peerHttpBase } from "../tools/http.ts";
import { AGY_BRAIN_WALK, AGY_SCRATCH, type AgyKept, agyKept, agyLetGo, agyRemoveOneFs, withAgyLock } from "./agy-kept.ts";
import { ACP_STALL_MS, AcpDriver, AcpSession, KeptTranscript, errorText, splitMcpServers, type AcpStart } from "./acp.ts";
import { chars } from "./live.ts";
import type { Events, Replayed } from "./own-process.ts";
import { runnerId } from "./process.ts";
import { accessKind, expandRoute, profileEnv, profileModel, profileVia, vertexKeyFile } from "./profiles.ts";
import { AGY_REPO_RULES_COMMAND, agyHookCommand } from "./repo-rules.ts";
import type { RunnerInfo } from "./runner.ts";
import {
  cleanEnv,
  credentialLeaseExpired,
  credentialLeaseLentExpired,
  credentialLeaseNeedsEviction,
  driverCapabilities,
  externalCredentialLease,
  failureOf,
  ModelUnsupportedError,
  processBoundCredentialLease,
  uuid,
  type BackgroundTask,
  type CredentialLease,
  type DriverCapabilities,
  type FailureReason,
  type OpenOptions,
  type Profile,
  type TurnOutcome,
} from "./runtime.ts";
import { keepLocal } from "../ops/agent-env.ts";
import { applyGitIdentityEnv } from "../ops/git-identity.ts";
import { withShellCommand } from "../ops/shell-path.ts";

type Json = any;

/// Inherited variables that would let a session use another account or project than its profile's, or silence/redirect its hooks.
const SCRUBBED = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "AGY_ADC_AUTH", "AGY_ACCOUNT", "STILLFAIL_REPO_RULES", "STILLFAIL_AGY_STATE_DIR"];
/// The CLI's home in a profile's: what `agy` signs in to with this as its HOME, its .gemini/ the ACP server's
/// `--gemini-dir`.
export const agyHome = (home: string) => join(home, "agy");
export const geminiDir = (home: string) => join(agyHome(home), ".gemini");
/// Where its sign-in to a Google account lands in that home (its TUI's, `agy` with the profile's agy/ as its HOME:
/// accounts/login.ts), which the ACP server reads from `--gemini-dir`: a file, `id_token_email` whose account it is.
export const agyToken = (home: string) => agyTokenIn(geminiDir(home));
/// The sign-in's file in a `--gemini-dir`.
export const agyTokenIn = (gemini: string) => join(gemini, "antigravity-cli", "antigravity-oauth-token");
/// Where the station notes the Google account's email when `agyToken` is written or checked: the account's name, and
/// which keychain item is this profile's (`agyTakeBack`).
export const agyAccountFile = (home: string) => join(agyHome(home), "account.json");
/// Where `agy acp` keeps its conversation databases under `--gemini-dir` once a signed-in session opens.
export const agyConversations = (home: string) => join(geminiDir(home), "antigravity-cli", "conversations");

/// How many conversations this process brought in (`agyBringIn`): the names it copies beside under.
let bringSeq = 0;

/// Conversation `id` brought into the CLI's store of profile home `home` from another home beside it (the station's
/// `homes/`) that kept it last: what the CLI keeps of it there (agy-kept.ts `agyKept`: its database and `-wal`,
/// `annotations/<id>.pbtxt` and `brain/<id>/`, replica/carry.ts `cliKept`). A chat moved from another station comes with
/// what its CLI kept under the id of the profile it ran on there, which may be known here by another (a login lent:
/// `sh-…`); `session/load` finds the conversation only in the profile's own `--gemini-dir`. One that went from this
/// profile to another and back (a quota's switch, a move there and back on another login) finds an older copy here: the
/// home whose database or its `-wal` was written last is the one taken, here kept where none is later. What comes is
/// that home's whole, never joined with what was here: its `-wal` with its database, or none (a `-wal` left beside a
/// database it is not of is replayed into it, which the CLI then finds malformed, 2026-11-16), its `-journal` with it
/// (a write that never ended, rolled back as SQLite first opens it here), the `-shm` made again, `annotations` and
/// `brain` as there. In the order that leaves a database here whole at every step: what was here of it out, the database
/// put, then its `-wal` or `-journal`. Once it is here as it was there, it goes from there where that is a home of the
/// station's own (`<data>/homes` of the station's data directory `data`, taken from the caller, never guessed from a
/// path): a conversation is kept in one home of the station, never a stale copy per account it ran on. A home elsewhere
/// is only copied from. It stays there too where what came cannot be shown to be all of it: a `-journal` there (a write
/// that never ended), its database or `-wal` written as it was copied, or here not as large as there. Under the
/// station's lock of its conversations (`withAgyLock`) where the homes are its own. The name of the home it came from;
/// null where nothing was brought.
/// One another home writes (its database, brain or annotations) all the while it is copied (`AGY_BRING_TRIES`) is not
/// brought: what was here stays as it was, and the opening fails, to be tried again (`copied`: between each copy and its
/// check, where tests write the source).
export async function agyBringIn(home: string, id: string, data: string | null = null, seams: { copied?: () => Promise<void> } = {}): Promise<string | null> {
  if (!SESSION_ID.test(id)) return null;
  const homes = dirname(home);
  const realHomes = data === null ? null : await realpath(join(data, "homes")).catch(() => null);
  const own = realHomes !== null && (await realpath(homes).catch(() => null)) === realHomes;
  return own ? await withAgyLock(data!, () => bringIn(home, id, realHomes, seams)) : await bringIn(home, id, null, seams);
}

/// How many times a conversation is copied before it is given up on for being written meanwhile each time.
export const AGY_BRING_TRIES = 3;

/// Where a conversation's database, `-wal` and `-journal` are, each by size and time ("" where not): the same before and
/// after it was copied, no writer was at it meanwhile.
async function dbState(kept: AgyKept): Promise<string> {
  const out: string[] = [];
  for (const p of [kept.db[0]!, kept.db[1]!, kept.db[3]!]) {
    const st = await stat(p).catch(() => null);
    out.push(st === null ? "" : `${st.size}@${st.mtimeMs}`);
  }
  return out.join(" ");
}

/// Whether every destination path of a bringing (`db`, `annotations`, `brain`) stays owned by profile home `home`
/// without traversing any symlink: returns the first offending path, or null when all are owned.
async function unownedBringTarget(home: string, targets: readonly string[], realHomes: string | null): Promise<string | null> {
  const root = dirname(join(home, "agy"));
  let homeSt: Stats | null;
  try {
    homeSt = await lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return home;
    homeSt = null;
  }
  if (homeSt === null) {
    if (realHomes !== null) {
      const realParent = await realpath(dirname(root)).catch(() => null);
      if (realParent === null) return home;
      const realHome = join(realParent, basename(root));
      if (realHome === realHomes || !within(realHome, realHomes)) return home;
    }
    return null;
  }
  if (homeSt.isSymbolicLink() || !homeSt.isDirectory()) return home;
  const realHome = await realpath(root).catch(() => null);
  if (realHome === null) return home;
  if (realHomes !== null && (realHome === realHomes || !within(realHome, realHomes))) return home;
  for (const target of targets) {
    let cur = target;
    while (cur !== root) {
      let st: Stats | null;
      try {
        st = await lstat(cur);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return target;
        const parent = dirname(cur);
        if (parent === cur) return target;
        cur = parent;
        continue;
      }
      if (st.isSymbolicLink()) return target;
      const realCur = await realpath(cur).catch(() => null);
      const rel = relative(root, cur);
      if (realCur === null || rel === "" || rel.startsWith("..") || isAbsolute(rel) || !within(realCur, realHome) || !samePath(realCur, join(realHome, rel))) {
        return target;
      }
      break;
    }
  }
  return null;
}

/// Whether the brain a bringing would replace in `home` (all of it, or all but a scratch kept there) cannot be removed
/// whole on the home's own file system: itself on another, or another mounted in it, or a part of it that could not be
/// looked at (including when the bounded walk is truncated). Removing goes on the home's file system alone
/// (`agyRemoveOneFs`), so refusing a truncated walk here aborts before any deletion and guarantees the destination
/// brain is never half-deleted.
async function brainNotReplaceable(home: string, here: AgyKept): Promise<boolean> {
  const st = await lstat(here.brain, { bigint: true }).catch(() => null);
  if (st === null || !st.isDirectory()) return false;
  const homeSt = await lstat(dirname(join(home, "agy")), { bigint: true }).catch(() => null);
  if (homeSt === null || st.dev !== homeSt.dev) return true;
  const keepScratch = await lstat(here.scratch).then((s) => !s.isSymbolicLink(), () => false);
  let failed = false;
  const walked = await walkBounded(here.brain, (e) => (keepScratch && e.path === here.scratch ? "skip" : undefined), {
    ...AGY_BRAIN_WALK,
    onError: (_p, error) => void (error.code !== "ENOENT" && (failed = true)),
  });
  return walked.crossed > 0 || walked.truncated || failed;
}

async function bringIn(home: string, id: string, realHomes: string | null, seams: { copied?: () => Promise<void> }): Promise<string | null> {
  const here = agyKept(home, id);
  if (here === null) return null;
  const homes = dirname(home);
  let best: { name: string; home: string; at: number } | null = null;
  const mine = await lastWritten(here);
  for (const name of (await readdir(homes).catch(() => [] as string[])).sort()) {
    const other = join(homes, name);
    if (other === home) continue;
    const kept = agyKept(other, id);
    const at = kept === null ? null : await lastWritten(kept);
    if (at !== null && (mine === null || at > mine) && (best === null || at > best.at)) best = { name, home: other, at };
  }
  if (best === null) return null;
  const from = agyKept(best.home, id)!;
  const [db, wal, shm, journal] = here.db as [string, string, string, string];
  const unowned = await unownedBringTarget(home, [db, here.annotations, here.brain], realHomes);
  if (unowned !== null) {
    log.warn("agy", "a conversation was not brought in: a destination path is not owned by this profile home", { id, from: best.name, to: home, path: unowned });
    throw new Error(`Antigravity conversation ${id} destination ${unowned} is not owned by this profile home`);
  }
  if (await brainNotReplaceable(home, here)) {
    log.warn("agy", "a conversation was not brought in: its brain here has another file system in it", { id, from: best.name, to: home });
    throw new Error(`Antigravity conversation ${id} brain in ${home} has another file system mounted in it, or a part that could not be looked at; nothing was brought in`);
  }
  await mkdir(dirname(db), { recursive: true });
  const homeDev = (await lstat(dirname(join(home, "agy")), { bigint: true })).dev;
  // (all of it copied beside first, under names of its own, so that two bringing it at once, or one left by a failed one,
  // are not each other's; put in place only once the copy is shown to be what was there all the while: its database,
  // -wal and -journal as large and as old after as before and the copy as large, and nothing of its brain or annotations
  // written meanwhile, as an agent's background work may write its scratch, which nothing of SQLite tells. A brain too
  // large to look through whole is not waited on: it is brought as copied, and never let go there)
  const n = ++bringSeq;
  const aside = (p: string) => `${p}.${process.pid}.${n}.bringing`;
  const [dbBringing, walBringing, journalBringing, annotationsBringing, brainBringing] = [db, wal, journal, here.annotations, here.brain].map(aside) as [string, string, string, string, string];
  const size = (p: string) => stat(p).then((s) => s.size, () => -1);
  const dropBringing = () => Promise.all([dbBringing, walBringing, journalBringing, annotationsBringing, brainBringing].map((p) => agyRemoveOneFs(p, homeDev)));
  let before = "";
  let keptBefore: string | null = null;
  let fromWal: string | null = null;
  let fromJournal: string | null = null;
  for (let tries = 1; ; tries++) {
    await dropBringing();
    before = await dbState(from);
    keptBefore = await keptState(from);
    fromWal = (await there(from.db[1]!)) ? from.db[1]! : null;
    fromJournal = (await there(from.db[3]!)) ? from.db[3]! : null;
    try {
      await cp(from.db[0]!, dbBringing, { preserveTimestamps: true });
      if (fromWal !== null) await cp(fromWal, walBringing, { preserveTimestamps: true });
      if (fromJournal !== null) await cp(fromJournal, journalBringing, { preserveTimestamps: true });
      for (const [to, of] of [[annotationsBringing, from.annotations], [brainBringing, from.brain]] as const) {
        if (!(await there(of))) continue;
        await mkdir(dirname(to), { recursive: true });
        // (a link in it is copied as it says, so one relative to the brain still names its file here once it went there)
        await cp(of, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      }
      await seams.copied?.();
    } catch (error) {
      await dropBringing();
      throw error;
    }
    const pairs: [string, string][] = [[from.db[0]!, dbBringing], ...(fromWal === null ? [] : [[fromWal, walBringing] as [string, string]]), ...(fromJournal === null ? [] : [[fromJournal, journalBringing] as [string, string]])];
    let steady = (await dbState(from)) === before && (keptBefore === null || (await keptState(from)) === keptBefore);
    for (const [a, b] of pairs) steady = steady && (await size(a)) === (await size(b));
    if (steady) break;
    if (tries >= AGY_BRING_TRIES) {
      await dropBringing();
      log.warn("agy", "a conversation was not brought in: another home wrote it each time it was copied", { id, from: best.name, tries });
      throw new Error(`Antigravity conversation ${id} was written in another home of the station while it was copied; try again`);
    }
  }
  const brainSt = await lstat(here.brain).catch(() => null);
  // (a scratch here stays as it is: one is here only where a bringing before did not let go of it, a copy of which may
  // since have been taken back older; and then what is brought does not go from where it came either, so that neither
  // home's scratch is lost)
  const scratchHere = brainSt !== null && !brainSt.isSymbolicLink() && brainSt.isDirectory() && (await lstat(here.scratch).then((s) => !s.isSymbolicLink(), () => false));
  // (swap all destination targets aside atomically before publishing the new conversation, rolling back in strict LIFO
  // order on any failure so brain, annotations, and database are never torn; reclaim old targets best-effort on the
  // home's file system only after the entire publish succeeds)
  const replacing = (p: string) => `${p}.${process.pid}.${n}.replacing`;
  const [dbOld, walOld, shmOld, journalOld, annotationsOld, brainOld] = [db, wal, shm, journal, here.annotations, here.brain].map(replacing) as [string, string, string, string, string, string];
  const undo: Array<() => Promise<void>> = [];
  const movedOlds: string[] = [];
  const moveAside = async (live: string, old: string): Promise<boolean> => {
    if (!(await lstat(live).then(() => true, () => false))) return false;
    await rename(live, old);
    movedOlds.push(old);
    undo.push(() => rename(old, live));
    return true;
  };
  const place = async (staged: string, live: string): Promise<void> => {
    await rename(staged, live);
    undo.push(() => rename(live, staged));
  };
  try {
    if (brainSt !== null) await moveAside(here.brain, brainOld);
    if (scratchHere) {
      if (!(await there(brainBringing))) await mkdir(brainBringing, { recursive: true });
      await agyRemoveOneFs(join(brainBringing, AGY_SCRATCH), homeDev);
      await rename(join(brainOld, AGY_SCRATCH), join(brainBringing, AGY_SCRATCH));
      undo.push(() => rename(join(brainBringing, AGY_SCRATCH), join(brainOld, AGY_SCRATCH)));
      await place(brainBringing, here.brain);
    } else if (await there(brainBringing)) {
      await place(brainBringing, here.brain);
    }
    await moveAside(here.annotations, annotationsOld);
    if (await there(annotationsBringing)) await place(annotationsBringing, here.annotations);
    await moveAside(wal, walOld);
    await moveAside(shm, shmOld);
    await moveAside(journal, journalOld);
    await moveAside(db, dbOld);
    await place(dbBringing, db);
    if (fromWal !== null) await place(walBringing, wal);
    if (fromJournal !== null) await place(journalBringing, journal);
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (let i = undo.length - 1; i >= 0; i--) {
      try {
        await undo[i]!();
      } catch (rollbackError) {
        rollbackErrors.push(errorText(rollbackError));
      }
    }
    if (rollbackErrors.length === 0) {
      await dropBringing();
      throw error;
    }
    log.error("agy", "failed to roll back bringing in a conversation; recovery files kept", {
      id,
      from: best.name,
      to: home,
      error: errorText(error),
      rollbackErrors,
    });
    throw new Error(`Antigravity conversation ${id} bring-in failed (${errorText(error)}) and rollback failed (${rollbackErrors.join("; ")}); recovery files kept`);
  }
  await Promise.all(movedOlds.map((p) => agyRemoveOneFs(p, homeDev).catch(() => 0)));
  if (movedOlds.includes(brainOld) && (await lstat(brainOld).then(() => true, () => false))) {
    log.warn("agy", "old brain left behind after bringing in a conversation", { id, from: best.name, to: home, path: brainOld });
  }
  const brainSteady = keptBefore !== null && !scratchHere;
  log.info("agy", "a conversation brought into the profile's CLI from another home of the station", { id, from: best.name, to: home });
  // What was brought goes from where it came, where that is a home of the station's own, once nothing there wrote it as
  // it was copied, no write of it there was left half done (a `-journal`), its database (and `-wal`) here are as large as
  // there and its brain is here whole (looked through as it was copied, no scratch of here's kept instead): what is left
  // there was only ever loaded again by another bringing in, which takes this one now. Else it stays there, a copy too
  // many rather than a conversation lost.
  if (realHomes === null) return best.name;
  const same = async (a: string, b: string) => (await stat(a).then((s) => s.size, () => -1)) === (await stat(b).then((s) => s.size, () => -2));
  const whole = brainSteady && fromJournal === null && (await dbState(from)) === before && (await same(db, from.db[0]!)) && (fromWal === null || (await same(wal, fromWal))) && (!(await there(from.brain)) || (await there(here.brain)));
  if (!whole) log.warn("agy", "a conversation brought in stays where it came from too: what came is not shown to be all of it", { id, from: best.name, journal: fromJournal !== null, brainUnknown: keptBefore === null, scratchKept: scratchHere });
  else {
    const freed = await agyLetGo(from, realHomes).catch((error) => {
      log.warn("agy", "a conversation brought in was not let go where it came from", { id, from: best.name, error: (error as Error).message });
      return 0;
    });
    if (freed > 0) log.info("agy", "a conversation brought in let go where it came from", { id, from: best.name, freed });
  }
  return best.name;
}

/// What a conversation's brain and annotations are (every entry by its kind, size and time, as the walk reaches them),
/// to tell whether any of it was written between two looks; null where its brain cannot be looked through whole.
async function keptState(kept: AgyKept): Promise<string | null> {
  const parts: string[] = [];
  const ann = await lstat(kept.annotations).catch(() => null);
  parts.push(ann === null ? "" : `${ann.size}@${ann.mtimeMs}`);
  let failed = false;
  const walked = await walkBounded(kept.brain, (e) => {
    if (e.stats !== null) parts.push(`${e.rel}:${e.directory ? "d" : e.symlink ? "l" : "f"}:${e.stats.size}@${e.stats.mtimeNs}`);
  }, { stat: true, ...AGY_BRAIN_WALK, onError: (_p, error) => void (error.code !== "ENOENT" && (failed = true)) });
  return walked.truncated || walked.crossed > 0 || failed ? null : parts.join("\n");
}

/// When a home's CLI last wrote a conversation (its database's time, or its `-wal`'s where later); null where it keeps
/// none.
async function lastWritten(kept: AgyKept): Promise<number | null> {
  const db = await stat(kept.db[0]!).catch(() => null);
  if (db === null) return null;
  const wal = await stat(kept.db[1]!).catch(() => null);
  return Math.max(db.mtimeMs, wal?.mtimeMs ?? 0);
}

const there = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/// The conversation's workspace as its CLI keeps it: a `file://` URI, field 7 of `trajectory_metadata_blob` (and 1.1).
const AGY_WORKSPACE_FIELD = 7;

/// A protobuf message's fields, each its key and where its bytes are; null where `b` is not one whole message.
function protoFields(b: Uint8Array): { key: number; wire: number; start: number; end: number; value?: [number, number] }[] | null {
  const varint = (i: number): [number, number] | null => {
    let v = 0;
    for (let shift = 1; i < b.length; shift *= 128) {
      const x = b[i++]!;
      v += (x & 0x7f) * shift;
      if ((x & 0x80) === 0) return [v, i];
      if (shift > 2 ** 42) return null;
    }
    return null;
  };
  const out: { key: number; wire: number; start: number; end: number; value?: [number, number] }[] = [];
  for (let i = 0; i < b.length; ) {
    const start = i;
    const k = varint(i);
    if (k === null || k[0] < 8) return null;
    const wire = k[0] % 8;
    i = k[1];
    if (wire === 0) {
      const v = varint(i);
      if (v === null) return null;
      i = v[1];
    } else if (wire === 1 || wire === 5) i += wire === 1 ? 8 : 4;
    else if (wire === 2) {
      const l = varint(i);
      if (l === null || l[1] + l[0] > b.length) return null;
      out.push({ key: k[0], wire, start, end: l[1] + l[0], value: [l[1], l[1] + l[0]] });
      i = l[1] + l[0];
      continue;
    } else return null;
    if (i > b.length) return null;
    out.push({ key: k[0], wire, start, end: i });
  }
  return out;
}

function protoVarint(n: number): number[] {
  const out: number[] = [];
  do {
    let x = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) x |= 0x80;
    out.push(x);
  } while (n > 0);
  return out;
}

/// Protobuf message `blob` with every string field that is URI `from`, or a path under it, said under `to` instead,
/// in messages nested at any depth (their lengths written again); null where none is.
export function agyRebased(blob: Uint8Array, from: string, to: string): Uint8Array | null {
  const f = Buffer.from(from);
  const t = Buffer.from(to);
  const walk = (b: Uint8Array, depth: number): Buffer | null => {
    const fields = protoFields(b);
    if (fields === null) return null;
    const parts: Uint8Array[] = [];
    let changed = false;
    for (const x of fields) {
      if (x.value === undefined) {
        parts.push(b.subarray(x.start, x.end));
        continue;
      }
      const v = Buffer.from(b.buffer, b.byteOffset + x.value[0], x.value[1] - x.value[0]);
      let next: Buffer | null = null;
      if (v.equals(f) || (v.length > f.length && v[f.length] === 0x2f && v.subarray(0, f.length).equals(f))) next = Buffer.concat([t, v.subarray(f.length)]);
      else if (depth < 32 && v.includes(f)) next = walk(v, depth + 1);
      if (next === null) {
        parts.push(b.subarray(x.start, x.end));
        continue;
      }
      changed = true;
      parts.push(Uint8Array.from([...protoVarint(x.key), ...protoVarint(next.length)]), next);
    }
    return changed ? Buffer.concat(parts) : null;
  };
  return walk(blob, 0);
}

/// The workspace conversation `id` of profile home `home` keeps for itself said as `cwd`, where it keeps another: one
/// moved from another station (or another data directory) under its old path. `session/load` takes `cwd` and its
/// `run_command` still runs in the kept one ("Command failed to run: <old>: no such directory", agy 1.5.22,
/// FB-109). Only before a process opens it; nothing where it keeps none, or that same one. Whether it was said anew.
export async function agyRebase(home: string, id: string, cwd: string): Promise<boolean> {
  if (!SESSION_ID.test(id)) return false;
  const file = join(agyConversations(home), `${id}.db`);
  if (!(await there(file))) return false;
  // (not a database: left as it is; one read without writing, so that its -wal stays as the CLI left it, written only
  // where it keeps another workspace)
  const head = await openFile(file, "r").then(async (f) => {
    try {
      const { buffer, bytesRead } = await f.read(Buffer.alloc(16), 0, 16, 0);
      return buffer.subarray(0, bytesRead).toString("latin1");
    } finally {
      await f.close();
    }
  }, () => "");
  if (head !== "SQLite format 3\u0000") return false;
  let read: DatabaseSync | null = null;
  let write: DatabaseSync | null = null;
  try {
    read = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
    const row = read.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as { data: Uint8Array | null } | undefined;
    read.close();
    read = null;
    if (row?.data == null) return false;
    const blob = Uint8Array.from(row.data);
    const kept = protoFields(blob)?.find((x) => x.key >> 3 === AGY_WORKSPACE_FIELD && x.value !== undefined);
    if (kept?.value === undefined) return false;
    const from = Buffer.from(blob.subarray(kept.value[0], kept.value[1])).toString("utf8");
    if (!from.startsWith("file://")) return false;
    const to = pathToFileURL(cwd).href;
    if (from === to) return false;
    const next = agyRebased(blob, from, to);
    if (next === null) return false;
    write = new DatabaseSync(file, { timeout: 1000 });
    write.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(next);
    log.info("agy", "a conversation's kept workspace said as its chat's working directory here", { id, from, to });
    return true;
  } catch (error) {
    // (not the CLI's database as known: left as it is, the process says what it finds)
    log.warn("agy", "a conversation's kept workspace could not be read or said anew", { id, error: (error as Error).message });
    return false;
  } finally {
    read?.close();
    write?.close();
  }
}

export function agyEmailIn(text: string): string | null {
  try {
    const email = JSON.parse(text)?.id_token_email;
    return typeof email === "string" && email !== "" ? email : null;
  } catch {
    return null;
  }
}

export async function noteAgyEmail(home: string, text: string): Promise<string | null> {
  let parsed: Json;
  try {
    parsed = JSON.parse(text);
  } catch {
    await rm(agyAccountFile(home), { force: true }).catch(() => {});
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    await rm(agyAccountFile(home), { force: true }).catch(() => {});
    return null;
  }
  const raw = parsed.id_token_email;
  const email = typeof raw === "string" && raw !== "" ? raw : null;
  try {
    await writeFile(agyAccountFile(home), `${JSON.stringify(email !== null ? { email } : {})}\n`);
  } catch {}
  return email;
}

export async function agyNotedEmail(home: string): Promise<string | null> {
  try {
    const email = JSON.parse(await readFile(agyAccountFile(home), "utf8"))?.email;
    return typeof email === "string" && email !== "" ? email : null;
  } catch {
    return null;
  }
}

/// On desktop OSes, `agy` keeps its sign-in in one OS keyring item for the whole user (service `gemini`, account
/// `antigravity`, through go-keyring: macOS login keychain, Linux Secret Service, Windows Credential Manager), which
/// `--gemini-dir` does not separate: it reads that item before the profile's `agyToken`, and moved the file there, so
/// every profile ran on whichever account was put there last (2026-11-14: a session moved to another account went on
/// with the first one's quota; on Linux the moved file also left the profile appearing signed out). Where it thinks it
/// is in an SSH session it keeps the sign-in in the file alone ("Using file-based token storage because SSH session
/// detected", 1.5.9), so the station's processes are given that (`agyEnv`, agy-quota.ts, `agyRenew`, accounts/login.ts).
/// From 1.5.17 an SSH session on macOS uses the login keychain again whenever it is unlocked, so a profile's process
/// read and ran on the machine's last account and its own file went into the keychain (2026-11-25); its own switch
/// `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is checked before the SSH session and keeps the file alone. `SSH_CLIENT` stays
/// for versions before it.
export const AGY_FILE_TOKENS = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", SSH_CLIENT: "127.0.0.1 0 0" };
/// Updates off for every `agy` the station starts. `agy` (1.5.30 `auto_updater.go`) takes only the exact word "true":
/// "1" left its updater on, whose `--bg-updater` and `agy --version` children flashed a console window on Windows
/// with every quota probe (FB-152).
export const AGY_NO_UPDATES = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };

// agy 1.5.30 changed the default menu. Keep the Google OAuth and Google Cloud choices the station answers.
export const AGY_LOGIN_ENV = { ...AGY_FILE_TOKENS, AGY_UNIFIED_LOGIN: "0" };

type KeyringExecResult = { error: (Error & { code?: string | number | null }) | null; stdout: string };
type KeyringExec = (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<KeyringExecResult>;

const defaultKeyringExec: KeyringExec = (file, args, env) =>
  new Promise((resolve) => {
    execFile(file, args, { env, timeout: 5000, killSignal: "SIGKILL" }, (error, stdout) =>
      resolve({ error, stdout: String(stdout) }),
    );
  });

const LINUX_KEYRING_NO_GI = 3;
const LINUX_KEYRING_PY = [
  "import sys",
  "try:",
  "    from gi.repository import Gio, GLib",
  "except Exception:",
  `    sys.exit(${LINUX_KEYRING_NO_GI})`,
  "bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)",
  "svc = Gio.DBusProxy.new_sync(bus, Gio.DBusProxyFlags.NONE, None, 'org.freedesktop.secrets', '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service', None)",
  "_, session = svc.call_sync('OpenSession', GLib.Variant('(sv)', ('plain', GLib.Variant('s', ''))), Gio.DBusCallFlags.NONE, 3000, None).unpack()",
  "try:",
  "    unlocked, _ = svc.call_sync('SearchItems', GLib.Variant('(a{ss})', ({'service': 'gemini', 'username': 'antigravity'},)), Gio.DBusCallFlags.NONE, 3000, None).unpack()",
  "    if not unlocked:",
  "        sys.exit(1)",
  "    secrets, = svc.call_sync('GetSecrets', GLib.Variant('(aoo)', ([unlocked[0]], session)), Gio.DBusCallFlags.NONE, 3000, None).unpack()",
  "    secret = secrets.get(unlocked[0])",
  "    if secret is None:",
  "        sys.exit(1)",
  "    sys.stdout.buffer.write(bytes(secret[2]))",
  "finally:",
  "    try:",
  "        Gio.DBusProxy.new_sync(bus, Gio.DBusProxyFlags.NONE, None, 'org.freedesktop.secrets', session, 'org.freedesktop.Secret.Session', None).call_sync('Close', None, Gio.DBusCallFlags.NONE, 1000, None)",
  "    except Exception:",
  "        pass",
].join("\n");

async function hasLinuxSessionBus(env: NodeJS.ProcessEnv): Promise<boolean> {
  if (typeof env.DBUS_SESSION_BUS_ADDRESS === "string" && env.DBUS_SESSION_BUS_ADDRESS.trim() !== "") return true;
  const runtimeDir = typeof env.XDG_RUNTIME_DIR === "string" ? env.XDG_RUNTIME_DIR.trim() : "";
  if (runtimeDir === "") return false;
  return stat(join(runtimeDir, "bus")).then(
    (s) => s.isSocket(),
    () => false,
  );
}

/// Reads the `gemini`/`antigravity` item from Linux Secret Service without prompting to unlock a locked keyring.
/// Queries unlocked items over D-Bus via PyGObject first, falling back to `secret-tool` only when `python3` or
/// `gi.repository` is unavailable.
export async function readLinuxAgyKeyring(env: NodeJS.ProcessEnv = process.env, run: KeyringExec = defaultKeyringExec): Promise<string | null> {
  if (!(await hasLinuxSessionBus(env))) return null;
  const py = await run("python3", ["-c", LINUX_KEYRING_PY], env);
  if (py.error === null) {
    const text = py.stdout.trim();
    return text === "" ? null : text;
  }
  const code = (py.error as { code?: unknown }).code;
  if (code !== "ENOENT" && code !== LINUX_KEYRING_NO_GI) return null;
  const tool = await run("secret-tool", ["lookup", "service", "gemini", "username", "antigravity"], env);
  if (tool.error !== null) return null;
  const text = tool.stdout.trim();
  return text === "" ? null : text;
}

/// The keyring item `agy` kept a sign-in in before `AGY_FILE_TOKENS`, or null. Replaced in tests.
export const agyKeychain = {
  read: (): Promise<string | null> => {
    if (platform.hasKeychain) {
      return new Promise<string | null>((resolve) => {
        execFile("/usr/bin/security", ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], { timeout: 5000, killSignal: "SIGKILL" }, (error, stdout) => {
          if (error) return resolve(null);
          const text = String(stdout).trim();
          resolve(text === "" ? null : text);
        });
      });
    }
    if (platform.os === "linux") return readLinuxAgyKeyring();
    return Promise.resolve(null);
  },
};

/// go-keyring's stored value as `agy` wrote it: base64 or hex behind a prefix, else as it is.
export function goKeyringValue(stored: string): string {
  if (stored.startsWith("go-keyring-base64:")) return Buffer.from(stored.slice("go-keyring-base64:".length), "base64").toString("utf8");
  if (stored.startsWith("go-keyring-encoded:")) return Buffer.from(stored.slice("go-keyring-encoded:".length), "hex").toString("utf8");
  return stored;
}

/// Whether the profile has its sign-in in its `agyToken`, moving it back there from the OS keyring where `agy` moved
/// it before `AGY_FILE_TOKENS`: only when the item is the account the profile noted (`agyAccountFile`), since the item
/// is the last account signed in on the machine, not necessarily this profile's. One whose item is another account's
/// signs in again. The item is left: it may be the user's own `agy`'s.
export async function agyTakeBack(home: string): Promise<boolean> {
  try {
    await lstat(agyToken(home));
    return true;
  } catch {}
  if (!platform.hasKeychain && platform.os !== "linux") return false;
  const noted = await agyNotedEmail(home);
  if (noted === null) return false;
  const stored = await agyKeychain.read();
  if (stored === null) return false;
  const text = goKeyringValue(stored);
  if (agyEmailIn(text) !== noted) return false;
  try {
    await writePrivateSoon(agyToken(home), text);
  } catch (error) {
    log.warn("agents::agy", "could not move a profile's sign-in out of the keyring", { home, error: String(error) });
    return false;
  }
  log.info("agents::agy", "a profile's sign-in moved back from the keyring to its file", { home });
  return true;
}

/// Whether a sign-in's file is one `agy` runs on: a token, and for a company's account (`enterprise`, or a way of signing
/// in other than a person's Google account, `consumer`) its tier or Google Cloud project too. Such an account's file is
/// written first with its token alone, before its licence is chosen or its project given, and `agy` takes a file
/// with neither as signed out ("incomplete GCP onboarding", 1.5.9).
export function agyTokenReady(text: string, enterprise: boolean): boolean {
  let parsed: Json;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const filled = (v: unknown) => typeof v === "string" && v !== "";
  if (!filled(parsed?.token?.access_token)) return false;
  const company = enterprise || companyMethod(parsed.auth_method);
  return !company || filled(parsed.user_tier) || filled(parsed.project_id);
}

/// A way of signing in that is a company's (Google Cloud's: `gcp`), not a person's Google account (`consumer`; `oauth`
/// before 1.5).
const companyMethod = (method: unknown) => typeof method === "string" && method !== "" && method !== "consumer" && method !== "oauth";

/// Whether a sign-in's file is a company's Google account's.
export function agyCompany(text: string): boolean {
  try {
    return companyMethod(JSON.parse(text)?.auth_method);
  } catch {
    return false;
  }
}

/// Whether a sign-in's file is a consumer Google subscription (`daily-cloudcode-pa.googleapis.com`), with no GCP project.
export function agyIsConsumerToken(text: string): boolean {
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    if (typeof parsed.token?.access_token !== "string" || parsed.token.access_token === "") return false;
    const method = parsed.auth_method;
    if (method !== "consumer" && method !== "oauth") return false;
    if (typeof parsed.project_id === "string" && parsed.project_id.trim() !== "") return false;
    return true;
  } catch {
    return false;
  }
}

async function agyIsConsumerSubscription(profile: Profile): Promise<boolean> {
  if (accessKind(profile) !== "subscription") return false;
  const raw = await readFile(agyToken(profile.home), "utf8").catch(() => null);
  return raw !== null && agyIsConsumerToken(raw);
}

/// Whether the effective launch environment overrides the Cloud Code endpoint or routes traffic through an explicit
/// proxy (`CLOUD_CODE_URL`, `AGY_LLM_GATEWAY_PROXY_URL`, `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`). When set, the
/// station skips its per-process loopback wrapper so operator overrides from the station environment, `config.json`
/// `agentEnv`, or profile env keep full control.
export function agyHasCustomUpstreamEnv(env: Record<string, string | undefined>): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.trim() === "") continue;
    const lower = key.toLowerCase();
    if (
      lower === "cloud_code_url" ||
      lower === "agy_llm_gateway_proxy_url" ||
      lower === "https_proxy" ||
      lower === "http_proxy" ||
      lower === "all_proxy"
    ) {
      return true;
    }
  }
  return false;
}

/// Exact live-verified `agy` CLI versions for `AGY_LLM_GATEWAY_PROXY_URL` byte-level CONNECT routing and `unix://`
/// MCP transport (`1.5.20`, `1.5.25`; prerelease and unverified versions fail open to direct `agy`).
const AGY_PROXY_VERIFIED_VERSIONS = new Set(["1.5.20", "1.5.25"]);

export function agyVersionSupportsProxy(raw: string): boolean {
  const m = /(?:^|\s)v?(\d+\.\d+\.\d+)(?=$|\s)/.exec(raw.trim());
  return m !== null && AGY_PROXY_VERIFIED_VERSIONS.has(m[1]!);
}

export function agyRunnerIsProxied(info: Pick<RunnerInfo, "program" | "args">): boolean {
  const args = Array.isArray(info.args) ? info.args : [];
  if (args[0] === "agy-upstream-proxy") return true;
  for (const a of args) {
    if (a === "--") break;
    const base = a.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
    if (base === "agy-upstream-proxy.mjs") return true;
  }
  return false;
}

export interface AgyVersionProbeStream {
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  destroy(): unknown;
}

export interface AgyVersionProbeChild {
  pid?: number | undefined;
  stdout: AgyVersionProbeStream | null;
  stderr: AgyVersionProbeStream | null;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface AgyVersionProbeDeps {
  spawn?: (
    command: string,
    args: readonly string[],
    options: { env: Record<string, string>; stdio: ["ignore", "pipe", "pipe"]; windowsHide: boolean; detached: boolean },
  ) => AgyVersionProbeChild;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  after?: (ms: number, f: () => void) => () => void;
}

export function probeAgyProxyVersion(
  command: string,
  env: Record<string, string>,
  timeoutMs = 2000,
  hardKillMs = 200,
  deps?: AgyVersionProbeDeps,
): Promise<boolean> {
  const spawnProc = deps?.spawn ?? spawn;
  const killPid = deps?.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const afterMs = deps?.after ?? wall.after;
  return new Promise((resolveProbe) => {
    let settled = false;
    let timedOut = false;
    let stopSoft: (() => void) | null = null;
    let stopHard: (() => void) | null = null;
    let child: AgyVersionProbeChild | null = null;
    let childPid: number | undefined;
    const finish = (ok: boolean, cancelHard = true) => {
      if (settled) return;
      settled = true;
      stopSoft?.();
      stopSoft = null;
      if (cancelHard) {
        stopHard?.();
        stopHard = null;
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      resolveProbe(ok);
    };
    const killTree = (signal: NodeJS.Signals) => {
      const pid = childPid ?? child?.pid;
      if (typeof pid !== "number" || pid <= 1) return;
      if (platform.os !== "windows") {
        try {
          killPid(-pid, signal);
          return;
        } catch {}
      }
      try {
        child?.kill(signal);
      } catch {}
    };
    try {
      child = spawnProc(command, ["--version"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: platform.os !== "windows",
      });
      childPid = child.pid;
    } catch {
      return finish(false);
    }
    let out = "";
    let err = "";
    const MAX_BYTES = 4096;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < MAX_BYTES) out += chunk.toString("utf8").slice(0, MAX_BYTES - out.length);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (err.length < MAX_BYTES) err += chunk.toString("utf8").slice(0, MAX_BYTES - err.length);
    });
    // timer: soft timeout sends SIGTERM, then hard SIGKILL deadline guarantees neither shim nor grandchildren hold launch
    stopSoft = afterMs(timeoutMs, () => {
      if (settled) return;
      timedOut = true;
      killTree("SIGTERM");
      // timer: hard SIGKILL escalation stays armed for the grace interval even if the leader exits on SIGTERM
      stopHard = afterMs(hardKillMs, () => {
        stopHard = null;
        killTree("SIGKILL");
        finish(false, false);
      });
    });
    child.on("error", () => finish(false, !timedOut));
    child.on("exit", (code, signal) => {
      if (timedOut || code !== 0 || signal !== null) finish(false, !timedOut);
    });
    child.on("close", (code, signal) => {
      if (timedOut || code !== 0 || signal !== null) return finish(false, !timedOut);
      finish(agyVersionSupportsProxy(`${out}\n${err}`), true);
    });
  });
}

/// Google can return the same display name for both Ultra tiers. Use the ID first, then Google's display name.
export function agyPlan(tier: { id?: unknown; name?: unknown } | null | undefined, company = false): string | null {
  const id = typeof tier?.id === "string" ? tier.id.trim().toLowerCase() : "";
  const known: Record<string, string> = {
    "free-tier": "Free",
    "g1-plus-tier": "Plus",
    "g1-pro-tier": "Pro",
    "g1-ultra-lite-tier": "Ultra 5x",
    "g1-ultra-tier": "Ultra 20x",
    "gcp-ge-standard-tier": "Enterprise",
    "gcp-ge-plus-tier": "Enterprise Plus",
    "gcp-ge-ultra-tier": "Enterprise Ultra",
  };
  if (Object.hasOwn(known, id)) return known[id]!;
  const name = typeof tier?.name === "string" ? tier.name.trim() : "";
  if (name !== "" && name.toLowerCase() !== "unknown") return name;
  if (id.startsWith("gcp-") || company) return "Enterprise";
  return null;
}

/// The plan in a profile's sign-in file.
export function agyPlanIn(text: string, enterprise = false): string | null {
  try {
    const parsed = JSON.parse(text);
    return agyPlan({ id: parsed?.user_tier, name: parsed?.tier_display_name }, enterprise || companyMethod(parsed?.auth_method));
  } catch {
    return enterprise ? "Enterprise" : null;
  }
}

/// When the access token of the profile's sign-in runs out (its `token.expiry`), 0 when it has none or none readable.
export function agyExpiryIn(text: string): number {
  try {
    const at = Date.parse(JSON.parse(text)?.token?.expiry);
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

export async function agyExpiry(home: string): Promise<number> {
  try {
    return agyExpiryIn(await readFile(agyToken(home), "utf8"));
  } catch {
    return 0;
  }
}

/// The profile's sign-in renewed by `agy` itself, which holds the OAuth client Google renews it for (the station has
/// none of its own): a copy of it, marked run out, given to `agy models` in a directory of its own, which renews it
/// there (1.5.9: 2-3 s), and the renewed one written over the profile's, whose running sessions read it again as it
/// changes. The profile's own file is never marked run out, so nothing running on it is made to renew it too. A
/// failure leaves the profile's file as it was.
export async function agyRenew(home: string, command = "agy"): Promise<void> {
  const had = await readFile(agyToken(home), "utf8");
  const parsed = JSON.parse(had);
  if (typeof parsed?.token?.refresh_token !== "string" || parsed.token.refresh_token === "") throw new Error("no refresh token");
  const dir = join(agyHome(home), "renewing");
  await rm(dir, { recursive: true, force: true });
  try {
    const gemini = join(dir, ".gemini");
    await mkdir(join(gemini, "antigravity-cli"), { recursive: true });
    const marked = agyTokenIn(gemini);
    await writePrivateSoon(marked, JSON.stringify({ ...parsed, token: { ...parsed.token, expiry: "1970-01-01T00:00:00Z" } }));
    // (Windows: `agy models` takes no `--gemini-dir` and Go's `os.UserHomeDir()` reads `USERPROFILE`, ignoring `HOME`.)
    const env: Record<string, string> = { ...cleanEnv(SCRUBBED), HOME: dir, USERPROFILE: dir, ANTIGRAVITY_GEMINI_DIR: gemini, ...AGY_NO_UPDATES, ...AGY_FILE_TOKENS };
    const ran = await new Promise<Error | null>((resolve) => {
      execFile(command, ["models"], { env, cwd: dir, timeout: 30_000 }, (error) => resolve(error));
    });
    const renewed = ran === null ? await readFile(marked, "utf8") : "";
    if (ran !== null || agyExpiryIn(renewed) <= wall.now()) {
      // (`agy models` says "Please sign in" alike for a refresh token Google refused and for a network it could not
      // reach; only its log tells them apart, so the login over here is known as such: `agyRefusalIn`)
      const refused = agyRefusalIn(await agyLogsIn(gemini));
      if (refused !== null) throw new Error(`${AGY_RENEW_REFUSED}${refused}`);
      throw ran ?? new Error("agy did not renew the sign-in");
    }
    // What else the sign-in held (a company's project, region and tier) kept where the renewed one leaves it out.
    const fresh = JSON.parse(renewed);
    await writePrivateSoon(agyToken(home), JSON.stringify({ ...parsed, ...fresh, token: fresh.token }));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/// What a renewal `agy` was refused says (share/index.ts `overHere`, Pion share_agy.pion `agy_renew_in`): its login
/// over here, signed in again to go on.
export const AGY_RENEW_REFUSED = "the Antigravity CLI sign-in's renewal was refused: ";
/// How much of a renewal's log is read: one `agy models` writes some 50 lines.
const AGY_RENEW_LOG_MOST = 256 * 1024;

/// What `agy` logged of a refresh token its provider refused (1.5.18: `keyringAuth: saved token invalid: oauth2:
/// "invalid_grant" "Bad Request"`), the last said, or null where it said none: one it could not ask for a network
/// (`token validation failed due to network error`) is not that.
export function agyRefusalIn(log: string): string | null {
  let said: string | null = null;
  for (const m of log.matchAll(/saved token invalid: ([^\r\n]*)/g)) said = m[1]!.trim() || "invalid";
  return said;
}

/// The logs `agy` wrote under a `--gemini-dir` (its `antigravity-cli/log/cli-*.log`), together, AGY_RENEW_LOG_MOST of
/// each at most.
async function agyLogsIn(gemini: string): Promise<string> {
  const dir = join(gemini, "antigravity-cli", "log");
  const names = await readdir(dir).catch(() => [] as string[]);
  const texts = await Promise.all(names.filter((n) => n.endsWith(".log")).sort().map(async (n) => {
    const text = await readFile(join(dir, n), "utf8").catch(() => "");
    return text.length > AGY_RENEW_LOG_MOST ? text.slice(-AGY_RENEW_LOG_MOST) : text;
  }));
  return texts.join("\n");
}

/// A sign-in as a borrower keeps it: the access token its host lent, no refresh token (so `agy` never renews it here,
/// and asks to sign in once it runs out, which the station prevents by asking its host again first); with what else
/// the host's file holds (`stored`: a company's project, region and tier, without which `agy` takes it as signed out),
/// where a host lends it.
export function agyLentFile(lent: { token: Json; email?: string | null; auth_method?: string | null; stored?: Json }): string {
  const { refresh_token: _, ...token } = lent.token ?? {};
  const stored = lent.stored !== null && typeof lent.stored === "object" && !Array.isArray(lent.stored) ? lent.stored : {};
  return JSON.stringify({ ...stored, token, auth_method: lent.auth_method ?? stored.auth_method ?? "consumer", ...(lent.email ? { id_token_email: lent.email } : {}) });
}
/// How many bytes of the station's tools a session's model is declared (tools/mcp.ts `fitted`). `agy` 1.5.6 in ACP
/// declares an MCP server's tools only while all of them together stay within about 57-60 KB, dropping the largest
/// beyond that, and offers no call_mcp_tool for those it dropped: measured 2026-11-12 with the station's 42 tools
/// (73 KB; chat_post, station_task and secret_save were dropped, so its sessions could not post) and with subsets of
/// them (57 KB declared whole). That limit is on the tools as `agy` declares them, not as the station lists them, and is
/// shared: each becomes `mcp_stillfail_<name>`, its description given "This is a tool from the stillfail MCP server.\n"
/// (46 B) and its parameters a required `toolSummary` (275 B), so about AGY_TOOL_WRAP more a tool; and one pool holds
/// them with the workspace's skills, workflows and subagents (`.agent/skills`, which #6685 fills with the workspace's
/// skills: 37 of them, some 16-18 KB), and with 1.5.8/1.5.9's tools of their own (`swarm`, `run_workflow`, `schedule`,
/// `manage_task`, `send_message`). Measured on 1.5.8/1.5.9: 45,000 (40 tools listed, 43,877 B, ~56.7 KB wrapped) and
/// 26,000 on Windows (longer `.agent/skills` paths plus 1.5.9's extra built-ins) pushed the combined pool past ~58 KB
/// and dropped `chat_post` (4,704 B, the largest), every session answered `unknown tool: "mcp_stillfail_chat_post"`.
/// So the list is fitted to this, and what it comes to in `agy` (each tool's AGY_TOOL_WRAP added) is held under
/// AGY_TOOL_CEILING (test/agy.test.ts): with some 20 KB of skills beside it, well within the pool.
/// side/agy-real.test.ts holds it on the real CLI with 37 skills of that size.
export const AGY_TOOL_BUDGET = 22_000;
/// What `agy` adds to each tool it is declared, rounded up (46 B of description and 275 B of `toolSummary`, 2026-11-16).
export const AGY_TOOL_WRAP = 350;
/// The most the station's list may come to as `agy` declares it, its AGY_TOOL_WRAP a tool counted: what leaves room in
/// `agy`'s pool for the workspace's skills (some 20 KB) and its own tools.
export const AGY_TOOL_CEILING = 31_000;

/// Where the station keeps its sessions' transcripts.
export const SESSIONS = "sessions";

/// The conversation ids it gives: a path segment of the transcript's.
const SESSION_ID = /^[a-zA-Z0-9_-]+$/;

/// What failed a turn, from what it said of it.
export const classifyFailure = (text: string): FailureReason =>
  failureOf(text, { auth: ["authentication required", "not logged into antigravity", "authentication expired", "couldn't sign in", "invalid_grant", "unauthenticated", "token expired", "verification required"], limit: ["resource_exhausted", "quota"] });

/// A failure Antigravity CLI tells only in words: a turn whose answer is end_turn, all it said one line of its own
/// notice (⚠). Its spent quota came so on 1.5.9 (2026-11-15: "⚠ Individual quota reached. Please upgrade your
/// subscription to increase your limits. Resets in 56m33s.", where its log says RESOURCE_EXHAUSTED (code 429)), and a
/// session went on asking the spent account instead of moving to another. It comes after the turn's calls too, its
/// last words (2026-11-15: a turn of tool calls and thinking ending on it was taken as finished). What the model says
/// is never one: a notice is all of the turn's last words, one line of its own, and only what tells the account, a
/// limit or the provider counts (not `model`, the rest). What the program reads a process by does this (stillfail-pion
/// `notice_failure`); this is what it is held to.
/// Its own words for any failure it gives no reason for (1.5.8 `AGY_TERMINATED`: a token run out under it, 2026-11-16;
/// 1.5.9 `AGY_EXECUTOR_ERROR`: its executor's error line), even after partial streamed text, fail the turn too, never
/// forwarded as the agent's last words.
export function noticeFailure(said: string): FailureReason | null {
  const text = said.trim();
  const last = text.slice(text.lastIndexOf("\n") + 1).trim();
  const lower = last.toLowerCase();
  if (lower === AGY_TERMINATED) return "other";
  if (lower.startsWith(AGY_EXECUTOR_ERROR)) {
    const reason = classifyFailure(last);
    return reason === "model" ? "other" : reason;
  }
  if (lower.startsWith(AGY_UNAUTHENTICATED)) return "auth";
  if (lower.startsWith(AGY_VERIFICATION_REQUIRED)) return "auth";
  if (AGY_QUOTA_REACHED.some((prefix) => lower.startsWith(prefix))) return classifyFailure(last);
  if (lower.startsWith("⚠") && lower.includes(AGY_LOCATION_REFUSED)) return "refused";
  if (!text.startsWith("⚠") || text.includes("\n")) return null;
  if (lower.startsWith(AGY_PERMISSION_DENIED) && lower.includes("denied")) return "auth";
  if (lower.startsWith(AGY_UNABLE_TO_SUBMIT)) return "other";
  const reason = classifyFailure(text);
  return reason === "model" ? null : reason;
}

/// What Antigravity CLI says of a turn its executor ended on an error (1.5.8: unnamed; 1.5.9: named or HTTP 401; 1.5.14: verification gate).
const AGY_TERMINATED = "⚠ agent execution terminated due to error.";
const AGY_EXECUTOR_ERROR = "⚠ agent executor error:";
const AGY_UNAUTHENTICATED = "⚠ unauthenticated (code 401):";
const AGY_VERIFICATION_REQUIRED = "⚠ verification required";
/// Its spent quota, even after the turn's own text (2026-11-24: "…\n⚠ Individual quota reached. … Resets in 4h46m59s."
/// ended a turn as finished, the session kept the spent account, and the process stopped answering; 2026-11-30:
/// "⚠ Third-party quota reached. … Resets in 51h30m25s." for Claude models via agy).
const AGY_QUOTA_REACHED = ["⚠ individual quota reached", "⚠ third-party quota reached"];
/// Google turning away where the station's requests come from, even after the turn's own text (2026-12-02: "⚠
/// FAILED_PRECONDITION (code 400): User location is not supported for the API use." read as a process missing the
/// station's tools, every agy account passed over).
const AGY_LOCATION_REFUSED = "user location is not supported";
const AGY_PERMISSION_DENIED = "⚠ permission '";
const AGY_UNABLE_TO_SUBMIT = "⚠ unable to submit request";

/// Per-process log file inside `stateDir` (`--log-file`), read on open to catch startup experiment failures and removed
/// with `stateDir` on exit.
export const agyLogFile = (stateDir: string) => join(stateDir, "acp.log");

/// The process's arguments: the profile's files, no telemetry, no approvals unless `textOnly` asks to keep approvals
/// off, and an optional per-process `--log-file` path.
export const agyArgs = (home: string, textOnly = false, logFile?: string) => [
  "acp",
  "--gemini-dir",
  geminiDir(home),
  ...(textOnly ? [] : ["--dangerously-skip-permissions"]),
  "--disable-telemetry",
  ...(logFile !== undefined && logFile !== "" ? ["--log-file", logFile] : []),
];

/// Whether an Antigravity CLI startup log shows that post-auth `ListExperiments` failed without later loading Mendel
/// flags: `agy` gates MCP tool declarations on `CASCADE_ENABLE_MCP_TOOLS`, so a turn started in that state omits all
/// `mcp_stillfail_*` tools until the background poll recovers (~60 s later) on a subsequent turn. Fail-open on empty
/// or unrecognized logs.
export function agyExperimentsFailed(logText: string): boolean {
  let failed = false;
  for (const line of logText.split(/\r?\n/)) {
    if (line.includes("Failed to poll ListExperiments:") && !line.includes("You are not logged into Antigravity")) {
      failed = true;
    } else if (
      line.includes("UseAICodeMendel routing switch changed: false -> true") ||
      line.includes("serving AICode FetchConfig flags")
    ) {
      failed = false;
    }
  }
  return failed;
}

/// Environment of an Antigravity CLI process: the station's scrubbed environment, the profile's own variables (which
/// win), its `--gemini-dir` (`ANTIGRAVITY_GEMINI_DIR`, for sandbox sync too), its sign-in in that file alone
/// (`AGY_FILE_TOKENS`), updates off, the peer HTTP endpoint, and (for non-probe sessions) the per-process directory
/// where its `Stop` hook records whether background work is still running; and the most context it runs with
/// (sessions/context-cap.ts), which it compacts at (`AGY_CLI_AUTO_COMPACT_OVERRIDE`: tokens, 1.5.25), over the profile's.
export function agyEnv(options: OpenOptions, stateDir?: string): Record<string, string> {
  const env: Record<string, string> = keepLocal({ ...cleanEnv(SCRUBBED), ...expandRoute(profileEnv(options.profile, "agy"), options.route) });
  if (options.context !== undefined) env.AGY_CLI_AUTO_COMPACT_OVERRIDE = String(options.context);
  env.ANTIGRAVITY_GEMINI_DIR = geminiDir(options.profile.home);
  Object.assign(env, AGY_FILE_TOKENS, AGY_NO_UPDATES);
  env.STILLFAIL_PEER_HTTP = peerHttpBase(options.mcpUrl);
  if (options.instructions === "" || options.textOnly) env.STILLFAIL_REPO_RULES = "0";
  if (stateDir !== undefined && stateDir !== "") env.STILLFAIL_AGY_STATE_DIR = stateDir;
  applyGitIdentityEnv(env, options.gitIdentity);
  return env;
}

/// What session/new and session/load are given besides the working directory and the station's tools: its instructions,
/// after its own system prompt.
export const agyOpening = (instructions: string): Json => (instructions === "" ? {} : { _meta: { antigravity: { systemPrompt: { append: instructions } } } });

/// Where `agy acp` reads global hooks under `--gemini-dir`, outside the session's workspace.
export const agyHooksFile = (home: string) => join(geminiDir(home), "config", "hooks.json");

/// The hook that records whether an Antigravity CLI conversation still has background work running (`fullyIdle: false`)
/// when its execution loop stops (`assets/agents/agy-stop-hook.mjs`), so the station does not evict an idle `agy acp`
/// process while its subagents, background commands or schedules are still active.
export const AGY_STOP_HOOK = fileURLToPath(import.meta.url.endsWith(".ts") ? new URL("../../assets/agents/agy-stop-hook.mjs", import.meta.url) : new URL("./agy-stop-hook.mjs", import.meta.url));
export const AGY_STOP_COMMAND = agyHookCommand(AGY_STOP_HOOK);
/// State file written by `stillfail-station-pion agy-upstream-proxy` inside `STILLFAIL_AGY_STATE_DIR` for bounded ACP
/// stall watchdog re-arming.
const AGY_PROXY_RESET_FILE = "_proxy_reset.json";
const AGY_PROXY_STATE_MAX_BYTES = 4096;
/// Node diagnostic env vars scrubbed from the wrapper's launch environment so HTTP/child-process diagnostics never
/// persist `Authorization` headers or the loopback capability URL to runner stderr (keeping `NODE_EXTRA_CA_CERTS`).
const AGY_PROXY_SCRUBBED_ENV = new Set(["node_debug", "node_debug_native", "node_trace_events", "node_diagnostic_dir", "node_options"]);

/// Verifies that `<data>/run/mcp.sock` is a live, owner-only (`0o600`), non-symlink Unix domain socket actively
/// accepting connections before enabling the per-process CONNECT proxy.
export async function isUnixSocketListening(socketPath: string): Promise<boolean> {
  if (!platform.hasUnixSockets || socketPath === "") return false;
  const st = await lstat(socketPath).catch(() => null);
  if (st === null || !st.isSocket()) return false;
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return false;
  if ((st.mode & 0o077) !== 0) return false;
  return await new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolveProbe(ok);
    };
    const sock = createConnection({ path: socketPath });
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

export async function readBoundedRegularFile(path: string, maxBytes: number): Promise<string | null> {
  // Open non-blocking on POSIX so a FIFO at a watched state filename can never block `open()` before `fstat()`.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fh;
  try {
    fh = await openFile(path, flags);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    const cap = Math.min(st.size + 1, maxBytes + 1);
    const buf = Buffer.allocUnsafe(cap);
    let offset = 0;
    while (offset < cap) {
      const { bytesRead } = await fh.read(buf, offset, cap - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return null;
    return buf.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/// Per-process directory under `<data>/run/agy-state/<runnerId>/<runId>` where `agy-stop-hook.mjs` writes
/// `<conversationId>.json` for this `agy acp` process.
export const agyStateDir = (data: string, key: string, runId: string = uuid()) => join(data, "run", "agy-state", runnerId("agy", key), runId);

/// Finds the newest per-process state directory for `runner` that holds `<sessionId>.json` (used after a station crash
/// when there is no handover snapshot).
async function findAgyStateDir(data: string, runner: string, sessionId: string): Promise<string | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  const parent = join(data, "run", "agy-state", runner);
  const entries = await readdir(parent).catch(() => [] as string[]);
  let best: { dir: string; mtimeMs: number } | null = null;
  for (const name of entries) {
    const dir = join(parent, name);
    const st = await stat(join(dir, `${sessionId}.json`)).catch(() => null);
    if (st !== null && st.isFile() && (best === null || st.mtimeMs > best.mtimeMs)) best = { dir, mtimeMs: st.mtimeMs };
  }
  return best?.dir ?? null;
}

/// The tools of Antigravity CLI that touch files or directories in a repository (`repo-rules-hook.mjs`).
export const AGY_REPO_RULES_TOOLS = "run_command|read_file|write_file|edit_file|view_file|grep_search|find_by_name|list_dir";
const AGY_HOOK_SECONDS = 10;

/// Keeps the profile's global `hooks.json` telling repository rules (`AGENTS.md`, `CLAUDE.md`) as `agy`'s tools touch
/// directories below the session's workspace (`PostToolUse` queues, `PostInvocation` injects) and noting background work
/// on loop stop (`Stop` writes `<STILLFAIL_AGY_STATE_DIR>/<conversationId>.json`). Always kept enabled in the shared
/// `--gemini-dir/config/hooks.json` (`agy` re-reads it on each prompt across concurrent sessions on one profile); a
/// session without the station's instructions silences the repo-rules hook via `STILLFAIL_REPO_RULES=0` in `agyEnv`,
/// while probes and text-only sessions omit `STILLFAIL_AGY_STATE_DIR` so the stop hook is a no-op for them.
export async function agyHooks(home: string): Promise<void> {
  const file = agyHooksFile(home);
  let current: Record<string, unknown> = {};
  let rawNow: string | null = null;
  try {
    rawNow = await readFile(file, "utf8");
    const parsed = JSON.parse(rawNow);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed;
  } catch {}
  const next = {
    ...current,
    stillfail: {
      PostToolUse: [{ matcher: AGY_REPO_RULES_TOOLS, hooks: [{ type: "command", command: AGY_REPO_RULES_COMMAND, timeout: AGY_HOOK_SECONDS }] }],
      PostInvocation: [{ type: "command", command: AGY_REPO_RULES_COMMAND, timeout: AGY_HOOK_SECONDS }],
      Stop: [{ type: "command", command: AGY_STOP_COMMAND, timeout: AGY_HOOK_SECONDS }],
    },
  };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (rawNow === text) return;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

const NOT_SKILL_ENTRIES = new Set([".git", "node_modules", ".venv"]);

/// How many bytes of skills `agy` is given (`agySkills`): each counted as it declares one in the pool its tools share
/// (AGY_TOOL_BUDGET), its SKILL.md's front matter and its path. The station's tools were fitted beside some 20 KB of
/// skills; a workspace of 149 skills (2026-11-25, some 60 KB of descriptions) filled the pool, `agy` dropped the
/// largest of the station's tools (`chat_post`) and its sessions could not post.
export const AGY_SKILL_BUDGET = 20_000;
/// What a skill's entry in `agy`'s pool adds to its front matter and path, rounded up.
const AGY_SKILL_WRAP = 64;

/// A skill as `agy` declares it, in bytes: its SKILL.md's front matter (what is between the leading `---` lines, or
/// the first KB where there is none) and the path it is found at.
export function agySkillBytes(text: string, path: string): number {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const head = fm ? fm[1]! : text.slice(0, 1024);
  return Buffer.byteLength(head) + Buffer.byteLength(path) + AGY_SKILL_WRAP;
}

/// Which skills fit AGY_SKILL_BUDGET: the session's own first (`own`, its workspace's and any preset's, in name order),
/// then the shared ones smallest first, as many as fit; the rest are left out.
export function agySkillsFitted(skills: readonly { name: string; bytes: number; own: boolean }[], budget = AGY_SKILL_BUDGET): { kept: Set<string>; left: string[] } {
  const order = [...skills].sort((a, b) => Number(b.own) - Number(a.own) || (a.own ? a.name.localeCompare(b.name) : a.bytes - b.bytes || a.name.localeCompare(b.name)));
  const kept = new Set<string>();
  const left: string[] = [];
  let used = 0;
  for (const s of order) {
    if (used + s.bytes <= budget) {
      kept.add(s.name);
      used += s.bytes;
    } else left.push(s.name);
  }
  return { kept, left };
}

/// Appends a short note to `instructions` when `agySkills` left workspace skills out of `.agent/skills` to keep within
/// `AGY_SKILL_BUDGET`, so the model knows to discover them with `search` (`kinds: ["skill"]`) and read them with
/// `skill_read`. Leaves empty instructions (terminal / instructions-less sessions) untouched.
export function agyWithOmittedSkills(instructions: string, left: number): string {
  if (left <= 0 || instructions === "") return instructions;
  const noun = left === 1 ? "workspace skill was" : "workspace skills were";
  return `${instructions}\n\nNote: ${left} additional ${noun} omitted from .agent/skills to stay within Antigravity CLI's declaration budget. Use search with kinds=["skill"] to find relevant skills and skill_read to read them in full.`;
}

async function replaceAgySkillLink(skillMd: string, dstMd: string, srcStat: Stats): Promise<void> {
  const dstMeta = await lstat(dstMd).catch(() => null);
  const sameInode = dstMeta !== null && !dstMeta.isSymbolicLink() && dstMeta.dev === srcStat.dev && dstMeta.ino === srcStat.ino;
  const sameCopy = dstMeta !== null && !dstMeta.isSymbolicLink() && dstMeta.dev !== srcStat.dev && dstMeta.size === srcStat.size && Math.abs(dstMeta.mtimeMs - srcStat.mtimeMs) < 1;
  if (sameInode || sameCopy) return;
  const tmp = join(dirname(dstMd), `.SKILL.md.${process.pid}.${uuid()}.tmp`);
  try {
    await hardLink(skillMd, tmp).catch(async () => {
      await copyFile(skillMd, tmp);
    });
    await rename(tmp, dstMd);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/// Refreshes already-materialized `.agent/skills/<name>/SKILL.md` hard links before a turn without re-reading every
/// skill file: if a shared skill was atomically replaced (`rename`), the session's hard link would otherwise stay
/// pinned to the old inode.
export async function refreshAgySkillLinks(cwd: string, skillsDir?: string): Promise<void> {
  const root = join(cwd, ".agent", "skills");
  const names = await readdir(root).catch(() => [] as string[]);
  if (names.length === 0) return;
  const dotAgents = join(cwd, ".agents", "skills");
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const target = join(root, name);
    const targetMeta = await lstat(target).catch(() => null);
    if (targetMeta === null || !targetMeta.isDirectory()) continue;
    let resolved: { skillMd: string; stat: Stats } | null = null;
    for (const base of skillsDir !== undefined ? [dotAgents, skillsDir] : [dotAgents]) {
      try {
        const dir = await realpath(join(base, name));
        const skillMd = await realpath(join(dir, "SKILL.md"));
        const st = await stat(skillMd);
        if (st.isFile()) {
          resolved = { skillMd, stat: st };
          break;
        }
      } catch {}
    }
    if (resolved === null) {
      await rm(target, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    await replaceAgySkillLink(resolved.skillMd, join(target, "SKILL.md"), resolved.stat).catch(() => {});
  }
}

/// Antigravity CLI confines workspace skills to paths inside the workspace (`pinnedEvalSymlinks` skips symbolic links in
/// `.agents/skills/` that resolve outside `cwd`, 1.5.9). Materializes each skill of `<cwd>/.agents/skills/` (the
/// workspace's and any preset's, `sessionSkills` and `keepCopy`) and `skillsDir` into `<cwd>/.agent/skills/<name>/` as a
/// directory of its own with `SKILL.md` hard-linked (or copied across devices) and its sibling scripts and references
/// linked beside it, without adding the shared skills directory to `Active Workspaces`.
export async function agySkills(cwd: string, skillsDir?: string): Promise<{ kept: number; left: string[] }> {
  const sources = new Map<string, string>();
  const dotAgents = join(cwd, ".agents", "skills");
  for (const name of await readdir(dotAgents).catch(() => [] as string[])) {
    if (!name.startsWith(".")) sources.set(name, join(dotAgents, name));
  }
  if (skillsDir !== undefined) {
    for (const name of await readdir(skillsDir).catch(() => [] as string[])) {
      if (!name.startsWith(".") && !sources.has(name)) sources.set(name, join(skillsDir, name));
    }
  }
  const root = join(cwd, ".agent", "skills");
  const found = new Map<string, { dir: string; skillMd: string; stat: Stats }>();
  const sizes: { name: string; bytes: number; own: boolean }[] = [];
  // A shared skill is linked into `.agents/skills` too (agent-home.ts `sessionSkills`): what is the session's own is
  // told by where it really is.
  const shared = skillsDir === undefined ? null : await realpath(skillsDir).catch(() => skillsDir);
  const inShared = (dir: string) => shared !== null && (dir === shared || dir.startsWith(shared.endsWith(sep) ? shared : shared + sep));
  for (const [name, src] of sources) {
    try {
      const dir = await realpath(src);
      const skillMd = await realpath(join(dir, "SKILL.md"));
      const st = await stat(skillMd);
      if (!st.isFile()) continue;
      found.set(name, { dir, skillMd, stat: st });
      const text = await readFile(skillMd, "utf8");
      sizes.push({ name, bytes: agySkillBytes(text, join(root, name, "SKILL.md")), own: !inShared(dir) });
    } catch {}
  }
  const { kept, left } = agySkillsFitted(sizes);
  if (left.length > 0) log.info("agy", "skills left out of what agy is given, beyond its pool", { cwd, kept: kept.size, left: left.length });
  const valid = new Map([...found].filter(([name]) => kept.has(name)));
  for (const old of await readdir(root).catch(() => [] as string[])) {
    if (!valid.has(old)) await rm(join(root, old), { recursive: true, force: true });
  }
  if (valid.size === 0) return { kept: 0, left };
  await mkdir(root, { recursive: true });
  for (const [name, { dir, skillMd, stat: srcStat }] of valid) {
    const target = join(root, name);
    const targetMeta = await lstat(target).catch(() => null);
    if (targetMeta !== null && !targetMeta.isDirectory()) await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    await replaceAgySkillLink(skillMd, join(target, "SKILL.md"), srcStat);
    const siblings = (await readdir(dir).catch(() => [] as string[])).filter((e) => e !== "SKILL.md" && !NOT_SKILL_ENTRIES.has(e));
    const keep = new Set(["SKILL.md", ...siblings]);
    for (const existing of await readdir(target).catch(() => [] as string[])) {
      if (!keep.has(existing)) await rm(join(target, existing), { recursive: true, force: true });
    }
    for (const entry of siblings) {
      const at = join(target, entry);
      if ((await lstat(at).catch(() => null)) === null) {
        await linkPath(join(dir, entry), at, { junction: true }).catch(() => {});
      }
    }
  }
  return { kept: valid.size, left };
}

/// The thinking levels Antigravity's ACP models append to a family's name (`gemini-4-carbon-high`, `claude-opus-5-5-medium`).
export const AGY_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/// A raw ACP `modelId` split into its base model and thinking level (`gemini-4-carbon-high` → `gemini-4-carbon` at `high`,
/// `gemini-3.5-flash` → `gemini-3.5-flash`).
export function agyBaseModel(id: string): { model: string; effort?: string } {
  const trimmed = id.trim();
  const effort = AGY_LEVELS.find((l) => trimmed.endsWith(`-${l}`) && trimmed.length > l.length + 1);
  return effort === undefined ? { model: trimmed } : { model: trimmed.slice(0, -effort.length - 1), effort };
}

/// `plan`: the subscription label from the Antigravity session, when available.
export type AgyCatalog = { models: string[]; efforts: Record<string, string[]>; defaults: Record<string, string>; plan?: string };

/// The account's plan from session/new or session/load.
export function agySessionPlan(result: Json): string | null {
  return agyPlan(result?._meta?.antigravity?.tier);
}

/// The base models, their thinking levels (`[]` where at most one variant is offered, e.g. `gpt-oss-120b-medium`), and
/// any default level (`currentModelId`'s for its model, else `medium` where offered, else `high`).
export function agyCatalog(availableModels: readonly string[], currentModelId?: string | null): AgyCatalog {
  const models: string[] = [];
  const levels = new Map<string, Set<string>>();
  for (const raw of availableModels) {
    const { model, effort } = agyBaseModel(raw);
    if (model === "") continue;
    if (!models.includes(model)) models.push(model);
    if (effort !== undefined) {
      let set = levels.get(model);
      if (!set) levels.set(model, (set = new Set()));
      set.add(effort);
    }
  }
  const efforts: Record<string, string[]> = {};
  const defaults: Record<string, string> = {};
  const cur = typeof currentModelId === "string" && currentModelId.trim() !== "" ? agyBaseModel(currentModelId) : null;
  for (const model of models) {
    const sorted = AGY_LEVELS.filter((l) => levels.get(model)?.has(l) === true);
    efforts[model] = sorted.length >= 2 ? sorted : [];
    if (sorted.length >= 2) {
      defaults[model] =
        cur !== null && cur.model === model && cur.effort !== undefined && sorted.includes(cur.effort)
          ? cur.effort
          : sorted.includes("medium")
            ? "medium"
            : sorted.includes("high")
              ? "high"
              : sorted[sorted.length - 1]!;
    }
  }
  return { models, efforts, defaults };
}

/// The ACP `modelId` for `(model, effort)` among `availableModels`, or `null` when `availableModels` is non-empty and
/// offers neither `model` nor any level of it.
export function agyVariant(model: string, effort: string | undefined, availableModels: readonly string[], defaultModelId?: string | null): string | null {
  const { model: base, effort: inline } = agyBaseModel(model);
  const wanted = effort !== undefined && AGY_LEVELS.includes(effort) ? effort : inline;
  if (wanted === undefined && typeof defaultModelId === "string" && defaultModelId !== "" && agyBaseModel(defaultModelId).model === base) {
    if (availableModels.length === 0 || availableModels.includes(defaultModelId)) return defaultModelId;
  }
  if (availableModels.length === 0) {
    return wanted !== undefined && inline === undefined ? `${base}-${wanted}` : model;
  }
  if (wanted !== undefined && availableModels.includes(`${base}-${wanted}`)) return `${base}-${wanted}`;
  if (effort === undefined && availableModels.includes(model)) return model;
  if (availableModels.includes(base)) return base;
  const variants = availableModels.filter((m) => agyBaseModel(m).model === base);
  if (variants.length === 0) return null;
  return variants.find((m) => m === `${base}-medium`) ?? variants.find((m) => m === `${base}-high`) ?? variants[0]!;
}

/// The models session/new or session/load lists (ACP's `models`), the current first.
export function agyModels(result: Json): string[] {
  const valid = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  const out = new Set<string>();
  if (valid(result?.models?.currentModelId)) out.add(result.models.currentModelId);
  for (const m of Array.isArray(result?.models?.availableModels) ? result.models.availableModels : []) if (valid(m?.modelId)) out.add(m.modelId);
  return [...out];
}

/// A turn's counts as the prompt's answer says them (ACP's `usage`), as the transcript keeps them: Cursor's names, input
/// apart from the cache's. None when it says none.
export function turnUsage(answer: Json): { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number } | null {
  const u = answer?.result?.usage;
  if (u === null || typeof u !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return { inputTokens: n(u.inputTokens), cacheReadTokens: n(u.cachedReadTokens), cacheWriteTokens: n(u.cachedWriteTokens), outputTokens: n(u.outputTokens) };
}

export type AgyDriverOptions = {
  /// The station's data directory: runners live in <data>/run/runners.
  data: string;
  /// The CLI, by name on the agent's PATH or a path.
  command?: string;
  /// Another station's subscription, borrowed (share/index.ts): its sign-in file written with the access token the
  /// station signed in on it lent (`write`, when it runs out).
  /// `reachable`: whether a host could be asked now (the mesh attached: mesh/bus.ts `isAttached`); none says it can.
  lent?: { borrowed(profile: Profile): boolean; write(profile: Profile): Promise<number>; reachable?(): boolean };
  /// Wrap consumer subscriptions with the per-process pure-Pion loopback upstream proxy (`stillfail-station-pion agy-upstream-proxy`).
  upstreamProxy?: boolean;
  /// Path to `stillfail-station-pion` used to run `agy-upstream-proxy` (defaults to `findStationPionBinary()`, failing open when absent).
  proxyBinary?: string | null;
  /// What it waits on between openings of a process that could not load its models (`AGY_CATALOG_RETRY_MS`), and its
  /// sessions' deadlines (`STOP_GRACE_MS`, `ACP_STALL_MS`).
  clock?: Clock.Clock;
};

/// `agy acp` that cannot reach its backend as it starts (1.5.8, 1.5.9: a machine just restarted, its network not up yet)
/// fails neither session/new nor session/load: it answers them with no models (`models: null`), and offers none for the
/// rest of its life, so its session/set_model is refused ("Unknown model ID", tokyo-mac-studio-0 2026-11-16: five
/// sessions failed as the machine came up, its network four seconds later). Such a process is ended and another opened
/// after these waits; the last failure is the network's (`failureOf`), never the model's.
export const AGY_CATALOG_RETRY_MS = [1000, 2000, 4000];
/// `session/set_model` refusal patterns indicating the profile's account does not offer the requested model.
const AGY_MODEL_UNSUPPORTED_RE = /\bunknown model id\b|\bmodel not supported\b|\bunsupported model\b|\bmodel_not_found\b/i;

/// What an opening that offered no models fails with: the network's words (`failureOf`), so its caller keeps the
/// conversation it was resuming and says the network failed. Not `unreached`: an empty catalog is also what a key or
/// an endpoint set wrong gives, so its start goes to a person after `START_RETRY_MOST` tries. A process that could not
/// reach its model service says so in its log first (`AgyUnreached`).
export class AgyNoCatalog extends Error {
  constructor() {
    super("Antigravity CLI could not load its model catalog: connection failed");
  }
}

/// What an opening whose process could not dial its model service fails with, as soon as its `--log-file` says so
/// (`agyUnreached`): `agy` waits on each address it cannot resolve or reach (20 s a lookup with the usual resolver) and
/// answers session/new only after them, past the station's deadline. The network's words (`failureOf`), so the
/// conversation it was resuming is kept.
export class AgyUnreached extends Error {
  readonly unreached = true;
  constructor(said: string) {
    super(`Antigravity CLI could not reach its model service: connection failed (${said})`);
  }
}

/// The line of an Antigravity CLI process's startup log (`--log-file`) that says it could not dial its model service,
/// before it opened a conversation; null for any other. Only an error or warning naming a dial that failed (an address
/// not resolved or not answering, refused) to its model service, a `googleapis.com` host (Google's Code Assist backend
/// for subscriptions, the Gemini API for keys): a dial that failed to any other host (a person's own MCP server, a
/// proxy) or to this machine (the station's own tools) does not keep it from opening, so it never gives its opening up.
export function agyUnreached(log: string): string | null {
  let found: string | null = null;
  for (const line of log.split("\n")) {
    if (line.includes("Created conversation")) return null;
    if (found !== null || !/^[EW]\d{4} /.test(line)) continue;
    if (!/dial tcp|i\/o timeout|connection refused/.test(line) || !line.includes("googleapis.com")) continue;
    if (/127\.0\.0\.1|localhost|\[::1\]|unix:/.test(line)) continue;
    const at = line.indexOf("] ");
    found = (at >= 0 ? line.slice(at + 2) : line).trim().slice(0, 300);
  }
  return found;
}

/// The error and warning lines a process's startup log (`--log-file`) ended on, at most `AGY_UNOPENED_LINES` of
/// `AGY_UNOPENED_CHARS` each: what an opening given up before it opened is logged with, its log removed with it.
export function agyUnopenedLines(log: string): string[] {
  return log.split("\n").filter((l) => /^[EWF]\d{4} /.test(l)).slice(-AGY_UNOPENED_LINES).map((l) => l.slice(0, AGY_UNOPENED_CHARS));
}
const AGY_UNOPENED_LINES = 12;
const AGY_UNOPENED_CHARS = 300;
/// How much of a startup log is read for it (its end).
const AGY_STARTUP_LOG_MAX = 256 * 1024;

/// How long `probeAgyNoCatalog` waits for `agy -p /usage` to report an immediate auth or verification refusal before
/// letting `AgyDriver.begin` treat an empty model catalog as a transient connection failure and retry.
const AGY_NO_CATALOG_PROBE_MS = 5_000;

/// When `agy acp` returns an empty model catalog for a subscription profile, `loadCodeAssist` may have failed due to
/// a revoked OAuth token (`oauth2: "invalid_grant"`, `401 UNAUTHENTICATED`) or Google account verification rather than
/// a network outage. Ask `agy -p /usage --output-format json`, which surfaces that refusal immediately, and return the
/// refusal text when it is an auth or verification error; otherwise return null so the caller retries as a network issue.
async function probeAgyNoCatalog(command: string, options: OpenOptions, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  if (!(await access(agyToken(options.profile.home)).then(() => true, () => false))) return null;
  const lookupEnv: Record<string, string> = keepLocal({
    ...cleanEnv([...SCRUBBED, "SSH_CONNECTION"]),
    ...expandRoute(profileEnv(options.profile, "agy"), options.route),
  });
  const baseEnv: Record<string, string> = {
    ...lookupEnv,
    HOME: agyHome(options.profile.home),
    // (Windows: `agy -p /usage` takes no `--gemini-dir` and Go's `os.UserHomeDir()` reads `USERPROFILE`, ignoring `HOME`.)
    USERPROFILE: agyHome(options.profile.home),
    ANTIGRAVITY_GEMINI_DIR: geminiDir(options.profile.home),
    ...AGY_FILE_TOKENS,
    ...AGY_NO_UPDATES,
  };
  const runEnv = await withShellCommand(command, baseEnv, lookupEnv);
  if (signal?.aborted) return null;
  return await new Promise<string | null>((resolve) => {
    // A group of its own, ended whole (agy-quota.ts `runAgyUsage`).
    const child = startCommand(command, ["--log-file", devNull, "-p", "/usage", "--output-format", "json"], {
      cwd: options.profile.home,
      env: runEnv as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let authPrompted = false;
    let settled = false;
    const timeout = AbortSignal.timeout(AGY_NO_CATALOG_PROBE_MS);
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      timeout.removeEventListener("abort", onAbort);
      signal?.removeEventListener("abort", onAbort);
      endCommand(child, "SIGKILL");
      resolve(value);
    };
    const onAbort = () => done(null);
    timeout.addEventListener("abort", onAbort, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", () => done(null));
    const checkPrompt = (chunk: string) => {
      if (!authPrompted && (chunk.includes("Authentication required.") || chunk.includes("Waiting for authentication"))) {
        authPrompted = true;
        done("Authentication required");
      }
    };
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      checkPrompt(stdout);
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-4000);
      checkPrompt(stderr);
    });
    child.once("close", () => {
      if (settled) return;
      let parsed: Json = null;
      for (const line of stdout.trim().split(/\r?\n/).reverse()) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          parsed = JSON.parse(trimmed);
          break;
        } catch {}
      }
      if (parsed?.status === "SUCCESS") return done(null);
      const said = typeof parsed?.error === "string" && parsed.error.trim() !== "" ? parsed.error.trim() : stderr.trim() || stdout.trim();
      if (said !== "" && (classifyFailure(said) === "auth" || /verify your account|validation_required/i.test(said))) {
        return done(said);
      }
      done(null);
    });
  });
}

/// What an opening whose startup `ListExperiments` poll failed fails with: the network's words (`failureOf`), retried
/// like `AgyNoCatalog` so a turn never starts with `CASCADE_ENABLE_MCP_TOOLS` off and all `mcp_stillfail_*` tools
/// omitted.
export class AgyNoExperiments extends Error {
  constructor() {
    super("Antigravity CLI could not load its experiments: connection failed");
  }
}

/// A borrowed sign-in is asked of its host again as a process opens on it once it has less than this left. A running
/// `agy` never reads its sign-in's file again (1.5.9, measured 2026-11-15: a file renewed under it, its next call still
/// "oauth2: token expired and refresh token is not set"), so one that runs out under a process fails its turn as a
/// sign-in's failure (`classifyFailure`), which the session's actor answers by ending the process and going on once in a
/// new one (stillfail-pion `auth_retry`), opened here on a sign-in lent anew. Google's access tokens last an hour; `agy`
/// refuses to start on one with under 5 minutes.
export const AGY_LENT_RENEW_MS = 40 * 60_000;
/// What `agy` needs left of a sign-in to start on it (it asks to sign in under 5 minutes, 1.5.9), with a margin.
const AGY_LENT_LEAST_MS = 10 * 60_000;
/// Margin before a borrowed sign-in's recorded expiry within which an auth failure is taken as that token running out
/// (covers host/borrower clock skew and early expiry; well below AGY_LENT_LEAST_MS so a freshly opened process does
/// not match it immediately).
export const AGY_LENT_EXPIRE_MARGIN_MS = 5 * 60_000;
/// Minimum time a process must have been open on its borrowed sign-in before another mid-turn expiry reopens it past
/// the one-shot `auth_retried` guard, so even severe clock skew cannot loop retries.
export const AGY_LENT_MIN_RUN_MS = 5 * 60_000;
/// How long an Antigravity CLI turn may hear nothing with no tool call or background task open before its process is
/// ended: `agy` streams thinking and text chunks incrementally during normal model calls, whereas its own HTTP/2 stream
/// idle timeout waits 10 minutes silently when a connection blackholes. Four minutes cuts silent hangs well below 10
/// minutes while leaving headroom for large-context prompt prefill, and lets `sessions_actors` reopen and continue.
export const AGY_STALL_MS = 4 * 60_000;
/// Grace period (ms) after Antigravity CLI streams a terminal runtime error banner (`noticeFailure`, e.g.
/// `⚠ agent executor error: ... oauth2: token expired`) with no tool open before ending a hung process that never
/// returns its `session/prompt` reply (`agy 1.5.25` executor hang).
export const AGY_TERMINAL_NOTICE_GRACE_MS = 15_000;

function agyNoticeMessage(said: string): string {
  const text = said.trim();
  return chars(text.slice(text.lastIndexOf("\n") + 1).trim(), 1000);
}

export class AgyDriver extends AcpDriver<AgySession> {
  protected readonly keepsTranscript = true;
  private readonly command: string;
  private readonly proxyBinary: string | null | undefined;
  private readonly lent: AgyDriverOptions["lent"];
  private readonly upstreamProxy: boolean;
  private readonly lost = new Set<string>();
  readonly #clock: Clock.Clock;

  constructor(options: AgyDriverOptions) {
    super(options.data, undefined, options.clock);
    this.command = options.command ?? "agy";
    this.proxyBinary = options.proxyBinary;
    this.lent = options.lent;
    this.upstreamProxy = options.upstreamProxy === true;
    this.#clock = options.clock ?? liveClock;
  }

  /// Marks conversation `id` as missing its trajectory in the CLI (`trajectory not found` on `session/prompt`), so the
  /// next open starts afresh even if a broken `.db` file is still on disk.
  noteLost(id: string) {
    if (SESSION_ID.test(id)) this.lost.add(id);
  }

  /// A conversation resumed or taken up is one its CLI keeps in `--gemini-dir`, brought in from another home of this
  /// station where needed (`agyBringIn`): `session/load` answers without checking the CLI's store, and every prompt
  /// then fails with "trajectory not found" (2026-11-16).
  private async ensureConversation(home: string, id: string): Promise<void> {
    if (!SESSION_ID.test(id)) return;
    if (this.lost.has(id)) throw new Error(`Antigravity conversation ${id} lost its trajectory in its CLI's store`);
    await agyBringIn(home, id, this.data);
    if (!(await there(join(agyConversations(home), `${id}.db`)))) throw new Error(`no Antigravity conversation ${id} in its CLI's store`);
  }

  /// A borrowed sign-in with little left (AGY_LENT_RENEW_MS) lent again before a process opens on it. Where none is lent,
  /// one that still lasts long enough for `agy` to start on is gone on with (said), else the failure is the opening's.
  private async renewLent(profile: Profile): Promise<void> {
    const until = await agyExpiry(profile.home);
    if (until - wall.now() >= AGY_LENT_RENEW_MS) return;
    // (no host can be asked yet, a station just started: one that lasts long enough to start on is gone on with at
    // once, lent anew behind it, rather than its opening waiting on the mesh)
    if (this.lent!.reachable?.() === false && until - wall.now() >= AGY_LENT_LEAST_MS) {
      log.info("agents::agy", "its borrowed sign-in runs out soon and no host can be asked yet; it goes on with the one it has", { profile: profile.id });
      void this.lent!.write(profile).catch(() => {});
      return;
    }
    try {
      await this.lent!.write(profile);
    } catch (error) {
      if (until - wall.now() < AGY_LENT_LEAST_MS) throw error;
      log.warn("agents::agy", "its borrowed sign-in runs out soon and no new one was lent; it goes on with the one it has", { profile: profile.id, error: (error as Error).message });
    }
  }

  runtime(): "agy" {
    return "agy";
  }

  capabilities(): DriverCapabilities {
    return driverCapabilities("agy");
  }

  /// The models a profile's CLI offers, normalized into base models and their thinking levels: a session opened only to ask.
  async catalog(profile: Profile): Promise<AgyCatalog> {
    const session = await this.begin({ key: `models-${profile.id}-${uuid()}`, profile, cwd: agyHome(profile.home), instructions: "", mcpToken: "", mcpUrl: "", route: "model-discovery" }, () => {}, true);
    try {
      const catalog = agyCatalog(session.availableModels, session.currentModelId);
      return session.plan !== null ? { ...catalog, plan: session.plan } : catalog;
    } finally {
      await session.dispose();
    }
  }

  /// The models a profile's CLI offers: a session opened only to ask.
  async models(profile: Profile): Promise<string[]> {
    return (await this.catalog(profile)).models;
  }

  protected session(options: OpenOptions, events: Events, start?: AcpStart) {
    return new AgySession(this, events, options, start?.env.STILLFAIL_AGY_STATE_DIR ?? null, start?.mcpUrl !== undefined);
  }

  protected override async crashed(options: OpenOptions, replayed: Replayed, info: RunnerInfo, events: Events): Promise<AgySession> {
    const session = await super.crashed(options, replayed, info, events);
    session.setProxied(agyRunnerIsProxied(info));
    if (session.id() !== "") {
      const dir = await findAgyStateDir(this.data, info.id, session.id());
      if (dir !== null) session.setStateDir(dir);
    }
    return session;
  }

  /// Opening attempts that still have `AGY_CATALOG_RETRY_MS` retries left for `AgyNoExperiments`: once retries run out
  /// with a non-empty model catalog, `ready()` opens anyway and relies on `toolsUnheard` at turn end rather than hard-failing.
  readonly #retryExperiments = new WeakSet<OpenOptions>();

  /// One opening, opened again after `AGY_CATALOG_RETRY_MS` while its process offers no models (`AgyNoCatalog`) or a
  /// consumer subscription failed to load experiments (`AgyNoExperiments`); any other failure is the caller's at once.
  /// Given up (`OpenOptions.signal`: timed out, stopped, suspended, closed), it opens nothing again and starts no process.
  protected async begin(options: OpenOptions, events: Events, probe: boolean): Promise<AgySession> {
    const signal = options.signal;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new Error("open aborted");
      const retryExperiments = AGY_CATALOG_RETRY_MS[attempt] !== undefined;
      try {
        return await this.beginOnce(options, events, probe, retryExperiments);
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt === 0 && error instanceof AgyNoCatalog && accessKind(options.profile) === "subscription") {
          const refused = await probeAgyNoCatalog(this.command, options, signal).catch(() => null);
          if (signal?.aborted) throw new Error("open aborted");
          if (refused !== null) throw new Error(refused);
        }
        const wait = AGY_CATALOG_RETRY_MS[attempt];
        if ((!(error instanceof AgyNoCatalog) && !(error instanceof AgyNoExperiments)) || wait === undefined) throw error;
        log.warn(
          "agents::agy",
          error instanceof AgyNoExperiments
            ? "its process could not load experiments (its network not up?); opened again after a wait"
            : "its process offered no models (its network not up?); opened again after a wait",
          { key: options.key, attempt: attempt + 1, waitMs: wait },
        );
        // timer: retry after a failure (its wait interrupted as the opening is given up)
        const waited = Effect.runPromise(this.#clock.sleep(Duration.millis(wait)), signal === undefined ? undefined : { signal });
        await waited.catch((error: unknown) => {
          if (!signal?.aborted) throw error;
        });
      }
    }
  }

  private async beginOnce(options: OpenOptions, events: Events, probe: boolean, retryExperiments: boolean): Promise<AgySession> {
    const borrowed = this.lent?.borrowed(options.profile) === true;
    if (borrowed) await this.renewLent(options.profile);
    else if (accessKind(options.profile) === "subscription") await agyTakeBack(options.profile.home);
    else if (accessKind(options.profile) === "api-provider" && profileVia(options.profile).provider === "google-vertex") {
      const key = typeof (options.profile.access as { key?: unknown } | undefined)?.key === "string" ? (options.profile.access as { key: string }).key.trim() : "";
      if (key !== "") {
        const file = vertexKeyFile(options.profile.home);
        const existing = await readFile(file, "utf8").catch(() => null);
        if (existing !== key) await writePrivateSoon(file, key);
      }
    }
    // Read before the process starts: the token it reads, never read again (AGY_LENT_RENEW_MS).
    const until = borrowed ? await agyExpiry(options.profile.home) : null;
    // Failed here, before anything starts, so the session goes on in a new conversation and reads back.
    if (options.resume !== undefined) await this.ensureConversation(options.profile.home, options.resume);
    const textOnly = options.textOnly === true;
    // (a conversation moved here from another data directory: its kept workspace said as its cwd here, FB-109)
    if (options.resume !== undefined && !textOnly) await agyRebase(options.profile.home, options.resume, options.cwd);
    const tempDir = textOnly ? await mkdtemp(join(tmpdir(), "stillfail-agy-text-")) : null;
    let openOptions = textOnly ? { ...options, cwd: tempDir!, skills: undefined } : options;
    try {
      if (!probe && !textOnly) {
        await agyHooks(options.profile.home);
        if (options.skills !== undefined) {
          const { left } = await agySkills(options.cwd, options.skills);
          if (left.length > 0) openOptions = { ...options, instructions: agyWithOmittedSkills(options.instructions, left.length) };
        }
      }
      // (given up while it was made ready: no process started)
      if (options.signal?.aborted) throw new Error("open aborted");
      const attemptOptions = retryExperiments ? { ...openOptions } : openOptions;
      if (retryExperiments) this.#retryExperiments.add(attemptOptions);
      const session = await super.begin(attemptOptions, events, probe);
      session.signInUntil = until;
      session.signInOpenedAt = borrowed ? wall.now() : null;
      return session;
    } catch (error) {
      if (tempDir !== null) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  override async adopt(options: OpenOptions, snapshot: unknown | null, events: Events): Promise<AgySession> {
    // A warm process opened before #6608 (or whose CLI database went away) answered `session/load` and would otherwise
    // be taken up across a station update, failing every prompt there too (Office-Host-2 0.1.9517, 2026-11-16): refused
    // here, `endOrphans` ends its runner and the session goes on in a new conversation.
    const id = typeof (snapshot as { id?: unknown } | null)?.id === "string" ? (snapshot as { id: string }).id : options.resume;
    if (id !== undefined) {
      await this.ensureConversation(options.profile.home, id);
      options.taking?.();
    }
    const session = await super.adopt(options, snapshot, events);
    // One handed over says the token it opened on (`kept`); one taken up after a crash, or from a station from before,
    // does not, and is opened again before its next turn: the file may hold a token lent since, for another process.
    if (this.lent?.borrowed(options.profile) !== true) {
      session.signInUntil = null;
      session.signInOpenedAt = null;
    } else if (session.signInUntil === null) {
      session.signInUntil = 0;
      session.signInOpenedAt = null;
    } else if (session.signInOpenedAt === null && session.signInUntil > 0) {
      session.signInOpenedAt = session.signInUntil - 60 * 60_000;
    }
    if (session.id() !== id) {
      try {
        await this.ensureConversation(options.profile.home, session.id());
      } catch (error) {
        await session.dispose();
        throw error;
      }
      options.taking?.();
    }
    await agyHooks(options.profile.home);
    if (options.skills !== undefined) await agySkills(options.cwd, options.skills);
    options.taking?.();
    return session;
  }

  protected async starting(options: OpenOptions, probe: boolean): Promise<AcpStart> {
    if (options.resume !== undefined && !SESSION_ID.test(options.resume)) throw new Error("invalid Antigravity conversation id");
    const sessions = join(agyHome(options.profile.home), SESSIONS);
    await mkdir(sessions, { recursive: true });
    await mkdir(geminiDir(options.profile.home), { recursive: true });
    // Not one the station kept.
    if (options.resume !== undefined && !(await access(join(sessions, `${options.resume}.jsonl`)).then(() => true, () => false))) throw new Error(`no Antigravity conversation ${options.resume}`);
    const stateDir = probe || options.textOnly ? undefined : agyStateDir(this.data, options.key);
    const env = agyEnv(options, stateDir);
    // `agy --log-file` creates its parent directory itself at spawn, so direct launches do not pre-create `stateDir`.
    const logFile = stateDir !== undefined && accessKind(options.profile) === "subscription" ? agyLogFile(stateDir) : undefined;
    const args = agyArgs(options.profile.home, options.textOnly === true, logFile);
    let useProxy = false;
    let proxyBin: string | null = null;
    if (
      this.upstreamProxy &&
      options.profile.agyFastReset === true &&
      platform.hasUnixSockets &&
      !probe &&
      !options.textOnly &&
      options.mcpUrl !== "" &&
      stateDir !== undefined &&
      accessKind(options.profile) === "subscription" &&
      !agyHasCustomUpstreamEnv(env)
    ) {
      proxyBin = this.proxyBinary !== undefined ? this.proxyBinary : await findStationPionBinary();
      if (
        proxyBin !== null &&
        proxyBin !== "" &&
        (await there(proxyBin)) &&
        (await isUnixSocketListening(mcpSocket(this.data)))
      ) {
        const tokenText = await readFile(agyToken(options.profile.home), "utf8").catch(() => null);
        if (tokenText !== null && agyIsConsumerToken(tokenText) && (await probeAgyProxyVersion(this.command, env))) {
          useProxy = true;
        }
      }
    }
    if (useProxy && proxyBin !== null) {
      if (stateDir !== undefined) await mkdir(stateDir, { recursive: true });
      for (const k of Object.keys(env)) {
        if (AGY_PROXY_SCRUBBED_ENV.has(k.toLowerCase())) delete env[k];
      }
      return {
        command: proxyBin,
        args: ["agy-upstream-proxy", "--verified", "--", this.command, ...args],
        env,
        opening: agyOpening(options.instructions),
        mcpUrl: mcpUnixUrl(this.data),
      };
    }
    return { command: this.command, args, env, opening: agyOpening(options.instructions) };
  }

  /// `stillfail` and each third-party server apart (acp.ts `splitMcpServers`), on `session/new` and `session/load` alike:
  /// in one server, `AGY_TOOL_BUDGET` pushed a session server's every tool behind `station_tool`, whose count-only
  /// form named none of them, and the model took the server for not mounted.
  protected override toolServers(url: string, options: OpenOptions): Json[] {
    return splitMcpServers(url, options.mcpToken, options.noLocalTools ? [] : (options.mcpServers ?? []));
  }

  protected override async initialized(session: AgySession, answer: Json, options: OpenOptions): Promise<void> {
    // (its backend booted as session/new or session/load is asked: a dial its log says failed ends the opening at once)
    session.watchOpening();
    if (accessKind(options.profile) !== "api-provider" || !Array.isArray(answer?.result?.authMethods)) return;
    const provider = profileVia(options.profile).provider;
    const methodId = provider === "google" ? "gemini-api-key" : provider === "google-vertex" ? "agent-platform" : null;
    if (methodId !== null && answer.result.authMethods.some((m: Json) => m?.id === methodId)) {
      await session.request(`auth:${uuid()}`, "authenticate", { methodId });
    }
  }

  protected async ready(session: AgySession, options: OpenOptions, probe: boolean) {
    // Its backend not reached as it started: no model it would take (AGY_CATALOG_RETRY_MS). The opening's catch ends it.
    if (session.availableModels.length === 0) throw new AgyNoCatalog();
    // Consumer subscriptions: startup ListExperiments failed even though models recovered (`agy` omits MCP tools until
    // Mendel recovers ~60 s later). Retry through AGY_CATALOG_RETRY_MS; if retries exhaust with models loaded, open
    // anyway and rely on `toolsUnheard` at turn end rather than hard-failing.
    if (!probe && !options.textOnly && (await agyIsConsumerSubscription(options.profile)) && (await session.experimentsFailed())) {
      if (this.#retryExperiments.has(options)) throw new AgyNoExperiments();
      log.warn("agents::agy", "its process still reported ListExperiments failure after retries; opening anyway", { key: options.key });
    }
    const model = probe ? undefined : (options.model ?? profileModel(options.profile));
    if (model === undefined) return;
    const target = agyVariant(model, options.effort, session.availableModels, session.defaultModelId);
    if (target === null) {
      throw new ModelUnsupportedError(`agy session/set_model: Unknown model ID: ${model}`, options.profile.id);
    }
    if (target !== session.currentModelId) {
      try {
        await session.request(`model:${uuid()}`, "session/set_model", { sessionId: session.id(), modelId: target });
      } catch (error) {
        const msg = (error as Error)?.message ?? String(error);
        if (AGY_MODEL_UNSUPPORTED_RE.test(msg)) {
          throw new ModelUnsupportedError(msg, options.profile.id);
        }
        throw error;
      }
    }
    session.currentModelId = target;
    session.model = agyBaseModel(model).model;
  }
}

export class AgySession extends AcpSession {
  /// Whether this session's profile opted into `agyFastReset` (4-minute silent-turn watchdog, auto-reopen on stall,
  /// and backgrounded-call stall re-arming alongside the transparent proxy; persisted in snapshot across handover).
  #fastReset = false;
  protected override stallMs(): number {
    return this.#fastReset ? AGY_STALL_MS : ACP_STALL_MS;
  }
  protected override autoReopenOnStall(): boolean {
    return this.#fastReset;
  }
  protected override backgroundCallsRearmStall(): boolean {
    return this.#fastReset;
  }
  protected override terminalNoticeGraceMs(): number | null {
    return noticeFailure(this.saidLast()) !== null ? AGY_TERMINAL_NOTICE_GRACE_MS : null;
  }
  /// When an Antigravity CLI process stalls or exits mid-turn, classify by its real cause before falling back to
  /// generic stall/exit errors so `sessions_actors` runs real auth/borrowed-lease recovery (`lentExpired`) instead
  /// of masking known failures behind `network, silent: true`.
  protected override exitOutcome(said: string, why: string): TurnOutcome {
    if (this.stopAsked()) return super.exitOutcome(said, why);
    const spoken = this.saidLast();
    const noticed = noticeFailure(spoken);
    if (noticed !== null) {
      const message = agyNoticeMessage(spoken);
      const reason: FailureReason = noticed === "other" && message.toLowerCase() === AGY_TERMINATED && this.signInExpired() ? "auth" : noticed;
      return { kind: "failed", reason, message };
    }
    if (this.signInExpired()) {
      return { kind: "failed", reason: "auth", message: "Antigravity CLI sign-in expired" };
    }
    return super.exitOutcome(said, why);
  }
  /// What session/new or session/load said it offers.
  availableModels: string[] = [];
  /// The raw ACP `modelId` currently active in the process.
  currentModelId: string | null = null;
  /// The raw ACP `modelId` the process opened on before any `session/set_model`.
  defaultModelId: string | null = null;
  /// The account's plan, as session/new or session/load said it.
  plan: string | null = null;
  /// The context its last call had and the model's window, as usage_update says them.
  private context = { used: 0, size: 0 };
  /// When the borrowed sign-in its process opened on runs out (ms); null on a sign-in of this station's own, which
  /// `agy` renews itself.
  signInUntil: number | null = null;
  /// When the process opened on its borrowed sign-in (ms); null on a sign-in of this station's own or unknown.
  signInOpenedAt: number | null = null;
  /// Profile id this session opened on (used to construct its explicit `CredentialLease`).
  readonly profileId: string;
  private readonly agyDriver: AgyDriver;
  /// Per-process directory where `agy-stop-hook.mjs` writes `<conversationId>.json` (`fullyIdle`).
  #stateDir: string | null;
  /// Whether `agy`'s Stop hook last reported `fullyIdle: false` for this conversation (subagents, background commands,
  /// or schedules still active inside the process).
  #holding = false;
  /// Wall timestamp when `#holding` became true (preserved across consecutive `fullyIdle: false` stops).
  #holdingSince: number | null = null;
  /// Serialized in-flight async reads of `#stateDir/<sessionId>.json`.
  #stateSync: Promise<void> | null = null;
  /// Coalesced in-flight async read of `#stateDir/_proxy_reset.json`.
  #proxySync: Promise<void> | null = null;
  #proxyDirty = false;
  #proxyRearmPending = false;
  /// Highest monotonic `seq` already observed in `#stateDir/_proxy_reset.json`.
  #lastProxySeq = 0;
  /// Whether this process was started under `stillfail-station-pion agy-upstream-proxy` (persisted in snapshot across handover).
  #proxied = false;
  /// In-flight removal of `#stateDir`, shared across `exited()`, `settled()`, and `dispose()` so callers never observe
  /// a half-removed directory after `dispose()` or `closed`.
  #stateDirRemoval: Promise<void> | null = null;
  /// Non-recursive directory watcher on `#stateDir`, open during active turns (to observe `_proxy_reset.json` from
  /// `stillfail-station-pion agy-upstream-proxy`) and while `#holding` is true (so idle background work finishing clears `#holding`
  /// immediately without polling).
  #watcher: FSWatcher | null = null;
  /// True once disposed, exited, detached, or frozen for handover so late async callbacks never open a watcher or emit.
  #closed = false;
  /// True once the underlying process has exited (distinct from handover/detach, which keep `#stateDir` alive).
  #exited = false;
  /// Session workspace and shared workspace skills directory for refreshing `.agent/skills` hard links before each turn.
  #cwd: string;
  #skillsDir: string | undefined;
  /// Profile home and empty temp cwd to clean up on dispose for `textOnly` sessions (null for normal sessions).
  #textOnlyHome: string | null;
  #textOnlyDir: string | null;
  #textOnlyCleanup: Promise<void> | null = null;

  constructor(driver: AgyDriver, events: Events, options: OpenOptions, stateDir: string | null = null, proxied = false) {
    const textOnly = options.textOnly === true;
    super(driver, events, textOnly ? null : new KeptTranscript("agy", join(agyHome(options.profile.home), SESSIONS)));
    this.profileId = options.profile.id;
    this.agyDriver = driver;
    this.#stateDir = stateDir;
    this.#proxied = proxied;
    this.#fastReset = options.profile.agyFastReset === true;
    this.#cwd = options.cwd;
    this.#skillsDir = options.skills;
    this.#textOnlyHome = textOnly ? options.profile.home : null;
    this.#textOnlyDir = textOnly ? options.cwd : null;
  }

  /// Whether session/new or session/load answered (`opened`): one disposed before has its startup log's errors logged.
  #opened = false;
  /// The state directory followed while it opens (`watchOpening`), and its log's read under way, read again once more
  /// when it changed meanwhile.
  #openWatch: FSWatcher | null = null;
  #openRead: Promise<void> | null = null;
  #openDirty = false;

  /// Follows its `--log-file` while it opens: a dial to its model service that failed ends the opening at once
  /// (`AgyUnreached`), what waits on its answers failing with it, rather than at the station's deadline. Its directory
  /// is the one `agy` made as it started (none: no log to follow).
  watchOpening() {
    const dir = this.#stateDir;
    if (dir === null || this.#opened || this.#closed || this.#openWatch !== null) return;
    try {
      const watcher = watch(dir, () => this.#readOpening());
      watcher.on("error", () => {
        if (this.#openWatch === watcher) this.#unwatchOpening();
      });
      watcher.unref();
      this.#openWatch = watcher;
    } catch {
      return;
    }
    // (what it wrote before it was followed)
    this.#readOpening();
  }

  #readOpening() {
    if (this.#openWatch === null) return;
    if (this.#openRead !== null) {
      this.#openDirty = true;
      return;
    }
    const run = async () => {
      do {
        this.#openDirty = false;
        const dir = this.#stateDir;
        if (dir === null) return;
        const said = agyUnreached(await this.#startupLog(dir));
        if (said !== null && this.#openWatch !== null) {
          this.#unwatchOpening();
          log.warn("agents::agy", "its process could not reach its model service as it opened; given up at once", { said });
          this.gaveUp(new AgyUnreached(said));
          return;
        }
      } while (this.#openDirty && this.#openWatch !== null);
    };
    const reading = run().finally(() => {
      if (this.#openRead === reading) this.#openRead = null;
    });
    this.#openRead = reading;
  }

  #unwatchOpening() {
    const watcher = this.#openWatch;
    this.#openWatch = null;
    try {
      watcher?.close();
    } catch {}
  }

  /// The end of its startup log (`AGY_STARTUP_LOG_MAX`), "" where there is none.
  async #startupLog(dir: string): Promise<string> {
    const raw = await readFile(agyLogFile(dir)).catch(() => null);
    if (raw === null) return "";
    return raw.subarray(Math.max(0, raw.length - AGY_STARTUP_LOG_MAX)).toString("utf8");
  }

  /// An opening given up before its process opened (its deadline, a stop, a dial that failed, its process gone by
  /// itself): the errors its startup log ended on, logged once, before the log goes with its state directory
  /// (`#removeStateDir` waits on this read). Timestamps and errors only, never a prompt. What it says of a dial to its
  /// model service that failed (`agyUnreached`), or null.
  #tellUnopened(): Promise<string | null> {
    if (this.#unopened !== null) return this.#unopened;
    const dir = this.#stateDir;
    if (dir === null) return Promise.resolve(null);
    this.#unopened = this.#startupLog(dir).then((text) => {
      const lines = agyUnopenedLines(text);
      if (lines.length > 0) log.warn("agents::agy", "a process ended before it opened; its log's last errors", { lines });
      return agyUnreached(text);
    });
    return this.#unopened;
  }
  #unopened: Promise<string | null> | null = null;

  /// Restores the per-process state directory discovered during crash recovery before `adopted()` reads it.
  setStateDir(dir: string) {
    this.#stateDir = dir;
    if (this.#exited) void this.#removeStateDir();
  }

  /// Restores whether the recovered runner was actually launched under `agy-upstream-proxy`.
  setProxied(proxied: boolean) {
    this.#proxied = proxied;
  }

  /// Checks this process's startup `--log-file` for an unrecovered post-auth `ListExperiments` failure (fail-open when
  /// the log is absent or unreadable).
  async experimentsFailed(): Promise<boolean> {
    if (this.#stateDir === null) return false;
    const raw = await readFile(agyLogFile(this.#stateDir), "utf8").catch(() => "");
    return agyExperimentsFailed(raw);
  }

  background(): BackgroundTask[] {
    if (!this.#holding) return [];
    return [
      {
        id: "agy-background",
        kind: "command",
        description: "Antigravity background work",
        ...(this.#holdingSince === null ? {} : { startedAt: this.#holdingSince }),
      },
    ];
  }

  #stateFile(): string | null {
    if (this.#stateDir === null || this.sessionId === "" || !SESSION_ID.test(this.sessionId)) return null;
    return join(this.#stateDir, `${this.sessionId}.json`);
  }

  #proxyResetFile(): string | null {
    if (!this.#proxied || this.#stateDir === null) return null;
    return join(this.#stateDir, AGY_PROXY_RESET_FILE);
  }

  /// Highest monotonic proxy signal `seq` already observed from `<stateDir>/_proxy_reset.json`.
  get lastProxySeq(): number {
    return this.#lastProxySeq;
  }

  #watchState() {
    if (this.#watcher !== null || this.#closed || this.#stateDir === null) return;
    try {
      const watcher = watch(this.#stateDir, (_event, filename) => {
        if (this.#closed) return;
        const name = typeof filename === "string" ? filename : "";
        if (this.#proxied && (name === "" || name === AGY_PROXY_RESET_FILE || name.startsWith(`${AGY_PROXY_RESET_FILE}.`))) {
          void this.#syncProxyReset(true);
        }
        const own = this.sessionId !== "" ? `${this.sessionId}.json` : "";
        if (own !== "" && (name === "" || name === own || name.startsWith(`${own}.`))) {
          void this.#syncHolding(true);
        }
      });
      watcher.on("error", () => {
        if (this.#watcher === watcher) this.#unwatchState();
      });
      watcher.unref();
      this.#watcher = watcher;
    } catch {}
  }

  /// Coalesced bounded, no-follow read of `<stateDir>/_proxy_reset.json` (regular file, <= 4 KiB). Checks
  /// `canObserveProxySignal()` before doing disk I/O when `rearm` is true (zero I/O once idle or past
  /// `ACP_PROXY_MAX_REARMS`, while still advancing `#lastProxySeq` during foreground calls so stale seqs never replay).
  #syncProxyReset(rearm: boolean): Promise<void> {
    if (!this.#proxied || this.#closed) return Promise.resolve();
    if (rearm && !this.canObserveProxySignal()) return Promise.resolve();
    if (this.#proxySync !== null) {
      this.#proxyDirty = true;
      if (rearm) this.#proxyRearmPending = true;
      return this.#proxySync;
    }
    this.#proxyRearmPending = rearm;
    const run = async () => {
      while (!this.#closed) {
        const shouldRearm = this.#proxyRearmPending;
        this.#proxyDirty = false;
        this.#proxyRearmPending = false;
        if (shouldRearm && !this.canObserveProxySignal()) break;
        const file = this.#proxyResetFile();
        if (file === null) break;
        const raw = await readBoundedRegularFile(file, AGY_PROXY_STATE_MAX_BYTES);
        if (this.#closed) break;
        if (raw !== null) {
          let parsed: Json = null;
          try {
            parsed = JSON.parse(raw);
          } catch {}
          const seq = parsed?.seq;
          const level = parsed?.level;
          const event = parsed?.event;
          if (typeof seq === "number" && Number.isInteger(seq) && seq > this.#lastProxySeq && (level === 1 || level === 2) && (event === "reset" || event === "retry")) {
            this.#lastProxySeq = seq;
            if (shouldRearm) this.rearmStallForProxy();
          }
        }
        if (!this.#proxyDirty) break;
      }
    };
    const p = run().finally(() => {
      if (this.#proxySync === p) this.#proxySync = null;
    });
    this.#proxySync = p;
    return p;
  }

  protected override onTurnEnded(): void {
    if (!this.#holding) this.#unwatchState();
  }

  #unwatchState() {
    const watcher = this.#watcher;
    this.#watcher = null;
    try {
      watcher?.close();
    } catch {}
  }

  #removeStateDir(): Promise<void> {
    if (this.#stateDirRemoval !== null) return this.#stateDirRemoval;
    const dir = this.#stateDir;
    this.#stateDir = null;
    if (dir === null) return Promise.resolve();
    const reading = this.#unopened;
    const removal = (async () => {
      // (its startup log read first where an opening given up reads it, `#tellUnopened`)
      await reading?.catch(() => null);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await rmdir(dirname(dir)).catch(() => {});
    })();
    this.#stateDirRemoval = removal;
    void removal.then(() => {
      if (this.#stateDirRemoval === removal) this.#stateDirRemoval = null;
    });
    return removal;
  }

  /// Reads `<stateDir>/<sessionId>.json` off the main thread and updates `#holding`. Awaited by `settled()` before
  /// `turnEnded` reaches the actor, and re-run on watcher events when background work finishes while idle.
  #syncHolding(emit: boolean): Promise<void> {
    const run = async () => {
      if (this.#closed) return;
      const file = this.#stateFile();
      if (file === null) return;
      const readState = async (): Promise<{ fullyIdle: boolean; at?: number } | null> => {
        let raw: string;
        try {
          raw = await readFile(file, "utf8");
        } catch {
          return null;
        }
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed?.fullyIdle !== "boolean") return null;
          return { fullyIdle: parsed.fullyIdle, at: typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : undefined };
        } catch {
          return null;
        }
      };
      const first = await readState();
      if (this.#closed) return;
      if (first === null) {
        if (!this.#holding && !this.turn.busy) this.#unwatchState();
        return;
      }
      const prev = this.#holding;
      let next = !first.fullyIdle;
      if (next) {
        const openedWatcher = this.#watcher === null;
        this.#watchState();
        // Re-read once after attaching the watcher so a `fullyIdle: true` written between the first read and
        // `fs.watch` starting is never missed.
        if (openedWatcher && this.#watcher !== null) {
          const after = await readState();
          if (this.#closed) return;
          if (after !== null) next = !after.fullyIdle;
        }
      }
      this.#holding = next;
      if (next) {
        if (this.#holdingSince === null) this.#holdingSince = first.at ?? wall.now();
      } else {
        this.#holdingSince = null;
        if (!this.turn.busy) this.#unwatchState();
      }
      if (next !== prev && emit && !this.#closed) {
        this.events({ type: "live", event: { kind: "tasks", tasks: this.background() } });
      }
    };
    const next = (this.#stateSync ?? Promise.resolve()).then(run);
    this.#stateSync = next;
    void next.then(() => {
      if (this.#stateSync === next) this.#stateSync = null;
    });
    return next;
  }

  override async adopted() {
    // (one opened, or taken up opened: its startup is not what its end is told of)
    this.#opened = true;
    if (this.#proxied) await this.#syncProxyReset(false);
    await this.#syncHolding(false);
    await super.adopted();
    if ((this.#proxied && this.turn.busy) || this.#holding) this.#watchState();
  }

  protected override settled(): Promise<void> | null {
    const pending = [super.settled(), this.#stateSync, this.#proxySync, this.#stateDirRemoval].filter((p): p is Promise<void> => p !== null);
    if (pending.length === 0) return null;
    if (pending.length === 1) return pending[0]!;
    return Promise.all(pending).then(() => undefined);
  }

  protected override handOver() {
    this.#closed = true;
    this.#unwatchState();
    return super.handOver();
  }

  override detach() {
    this.#closed = true;
    this.#unwatchState();
    super.detach();
  }

  protected override exited(said: string, stderr: string) {
    // Keep `#holding` intact so the actor's `closed` handler sees what background work died with the process and
    // wakes a waiting session immediately (`BACKGROUND_STOPPED_WAITING`).
    this.#closed = true;
    this.#exited = true;
    this.#unwatchState();
    this.#unwatchOpening();
    if (this.#opened || this.#stateDir === null) {
      void this.#removeStateDir();
      return super.exited(said, stderr);
    }
    // (gone by itself before it opened: its startup log read before its state directory goes, and a dial to its model
    // service that failed is what its opening fails with, before the exit's own words)
    return this.#tellUnopened()
      .catch(() => null)
      .then((dialed) => {
        if (dialed !== null) this.gaveUp(new AgyUnreached(dialed));
        void this.#removeStateDir();
        return super.exited(said, stderr);
      });
  }

  #cleanupTextOnly(): Promise<void> {
    if (this.#textOnlyCleanup !== null) return this.#textOnlyCleanup;
    const home = this.#textOnlyHome;
    const dir = this.#textOnlyDir;
    const id = this.sessionId;
    if (home === null && dir === null) return Promise.resolve();
    const targets: string[] = [];
    if (dir !== null) targets.push(dir);
    // (what the CLI kept of it, agy-kept.ts `agyKept`; one ended before it got here is found by its station on a low
    // disk instead, ops/storage.ts `relieveOrphanTranscripts`)
    const kept = home !== null && id !== "" && SESSION_ID.test(id) ? agyKept(home, id) : null;
    if (kept !== null) targets.push(...kept.db, kept.annotations, kept.brain);
    this.#textOnlyCleanup = Promise.all(targets.map((p) => rm(p, { recursive: true, force: true }).catch(() => {}))).then(() => undefined);
    return this.#textOnlyCleanup;
  }

  override async dispose() {
    this.#closed = true;
    this.#unwatchState();
    this.#unwatchOpening();
    // (read before its process is ended: its end removes the state directory, `exited`)
    if (!this.#opened) await this.#tellUnopened();
    await super.dispose();
    await this.#removeStateDir();
    await this.#cleanupTextOnly();
  }

  named(id: string) {
    if (!SESSION_ID.test(id)) throw new Error("invalid Antigravity conversation id");
    super.named(id);
  }

  opened(result: Json, resumed = false) {
    this.#opened = true;
    this.#unwatchOpening();
    super.opened(result, resumed);
    this.availableModels = agyModels(result);
    this.plan = agySessionPlan(result) ?? this.plan;
    const current = result?.models?.currentModelId;
    if (typeof current === "string" && current !== "") {
      this.currentModelId = current;
      this.defaultModelId = current;
      this.model = agyBaseModel(current).model;
    }
  }

  protected kept() {
    return {
      availableModels: this.availableModels,
      currentModelId: this.currentModelId,
      defaultModelId: this.defaultModelId,
      context: this.context,
      signInUntil: this.signInUntil,
      signInOpenedAt: this.signInOpenedAt,
      ...(this.#stateDir === null ? {} : { stateDir: this.#stateDir }),
      ...(this.#proxied ? { proxied: true } : {}),
      fastReset: this.#fastReset,
      ...(this.#holding ? { holding: true, ...(this.#holdingSince === null ? {} : { holdingSince: this.#holdingSince }) } : {}),
    };
  }

  protected taken(snapshot: Json) {
    this.availableModels = Array.isArray(snapshot.availableModels) ? snapshot.availableModels.filter((m: unknown): m is string => typeof m === "string") : [];
    this.currentModelId = typeof snapshot.currentModelId === "string" ? snapshot.currentModelId : this.model;
    this.defaultModelId = typeof snapshot.defaultModelId === "string" ? snapshot.defaultModelId : null;
    const c = snapshot.context;
    if (c && typeof c === "object") this.context = { used: typeof c.used === "number" ? c.used : 0, size: typeof c.size === "number" ? c.size : 0 };
    this.signInUntil = typeof snapshot.signInUntil === "number" ? snapshot.signInUntil : null;
    this.signInOpenedAt = typeof snapshot.signInOpenedAt === "number" ? snapshot.signInOpenedAt : null;
    this.#stateDir = typeof snapshot.stateDir === "string" && snapshot.stateDir !== "" ? snapshot.stateDir : null;
    this.#proxied = snapshot.proxied === true;
    if (typeof snapshot.fastReset === "boolean") this.#fastReset = snapshot.fastReset;
    this.#holding = snapshot.holding === true;
    this.#holdingSince = this.#holding && typeof snapshot.holdingSince === "number" && Number.isFinite(snapshot.holdingSince) ? snapshot.holdingSince : null;
  }

  /// Explicit credential lease bound to this Antigravity CLI process:
  /// - borrowed sign-ins are `process_bound` (`isCredentialLeaseHotReloadable === false`) because `agy` never re-reads its token file;
  /// - own sign-ins / API keys are `external` (`isCredentialLeaseHotReloadable === true`, `expiresAtMs: null`).
  credentialLease(): CredentialLease {
    if (this.signInUntil !== null) {
      return processBoundCredentialLease(this.profileId, this.signInUntil, this.signInOpenedAt);
    }
    return externalCredentialLease(this.profileId);
  }

  /// Its process's borrowed sign-in has less than AGY_LENT_RENEW_MS left: it takes no turn on it, but is ended and
  /// opened again before the next (on a token lent anew, `renewLent`). Without it a process kept warm for an hour ran
  /// out under every turn, which `agy` told only as "⚠ Agent execution terminated due to error." (1.5.9; its log said
  /// "oauth2: token expired and refresh token is not set"), no sign-in failure `auth_retry` answers: Office-Host-2,
  /// 2026-11-16, five chats failing every turn in 0.1 s.
  outlived() {
    return credentialLeaseNeedsEviction(this.credentialLease(), wall.now(), AGY_LENT_RENEW_MS);
  }

  /// When a turn ends on `AGY_TERMINATED` (1.5.8), whether its process's borrowed sign-in has already run out under the
  /// turn (within AGY_LENT_EXPIRE_MARGIN_MS; 0 when taken up without a known expiry): `stillfail-pion` then answers it
  /// as `auth`, ending the process and going on in a new one on a sign-in lent anew (`auth_retry`).
  signInExpired() {
    return credentialLeaseExpired(this.credentialLease(), wall.now(), AGY_LENT_EXPIRE_MARGIN_MS);
  }

  /// Whether this process opened on a known borrowed sign-in, ran for at least AGY_LENT_MIN_RUN_MS, and that sign-in
  /// has now reached expiry: lets a long-running turn reopen on a newly lent token across multiple hourly expiries
  /// while stopping immediately on a broken login or severe clock skew.
  lentExpired() {
    return credentialLeaseLentExpired(this.credentialLease(), wall.now(), AGY_LENT_EXPIRE_MARGIN_MS, AGY_LENT_MIN_RUN_MS);
  }

  protected updated(update: Json, _owner: string | null) {
    if (update?.sessionUpdate !== "usage_update") return;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    if (n(update.used) > 0) this.context.used = n(update.used);
    if (n(update.size) > 0) this.context.size = n(update.size);
  }

  /// The turn's usage, into the transcript before its end, and the Stop hook's latest `fullyIdle` state read before
  /// `turnEnded` reaches the actor (`settled()` awaits it).
  protected ending(id: string, answer: Json) {
    if (answer?.error !== undefined && /\btrajectory not found\b/i.test(errorText(answer.error))) this.agyDriver.noteLost(this.sessionId);
    const usage = turnUsage(answer);
    if (usage !== null) this.transcript?.keep(this.sessionId, { type: "usage", run: id.slice(id.indexOf(":") + 1), model: this.model, usage, calls: 1, context: this.context.used, window: this.context.size });
    void this.#syncHolding(true);
  }

  protected ignored(id: string, answer: Json) {
    this.ending(id, answer);
  }

  /// Refreshes hard-linked `.agent/skills/<name>/SKILL.md` entries before sending a turn so atomic renames to shared
  /// skills never leave a warm Antigravity CLI session reading a stale inode.
  override async prompt(text: string, options?: { resend?: boolean }) {
    if (!this.turn.closed && !this.turn.busy && this.#skillsDir !== undefined) {
      await refreshAgySkillLinks(this.#cwd, this.#skillsDir).catch(() => {});
    }
    if (this.#proxied || this.#holding) this.#watchState();
    return super.prompt(text, options);
  }

  /// Into the running turn: Antigravity CLI immediately resolves the superseded prompt and finishes on the new one.
  async steer(text: string) {
    if (!this.turn.closed && this.#skillsDir !== undefined) {
      await refreshAgySkillLinks(this.#cwd, this.#skillsDir).catch(() => {});
    }
    return this.promptTakeover(text);
  }

  /// Between turns, another model or thinking level is set in the running process, read from its next turn on.
  retune(options: OpenOptions) {
    if (this.turn.closed || this.turn.busy || this.sessionId === "" || this.outlived()) return false;
    this.#cwd = options.cwd;
    if (options.skills !== undefined) {
      this.#skillsDir = options.skills;
      void agySkills(options.cwd, options.skills).catch(() => {});
    }
    const model = options.model ?? profileModel(options.profile);
    if (model === undefined) return false;
    const target = agyVariant(model, options.effort, this.availableModels, this.defaultModelId);
    if (target === null) return false;
    if (target !== this.currentModelId) this.send("session/set_model", { sessionId: this.sessionId, modelId: target });
    this.currentModelId = target;
    this.model = agyBaseModel(model).model;
    return true;
  }
}
