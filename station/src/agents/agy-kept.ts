// What an Antigravity CLI keeps of one conversation in a profile's home (its `--gemini-dir`'s `antigravity-cli/`), said
// once for whatever carries, archives, brings in or lets it go: its database and what SQLite keeps beside it, its
// annotations, its brain, and what of the brain the CLI makes again. A conversation goes where its session goes: away
// with the session deleted (sessions/lifecycle.ts `deleteSession`), once the session went on in another
// (`packLeftSegments`, sessions/cold.ts `dropLeftAgy`: all but its scratch), from a home of the station it was brought
// in from (agy.ts `agyBringIn`), what is made again of it once archived (replica/cloud-archive.ts `dropDerivedCaches`,
// never its scratch), and a
// text-only one's that nothing names (ops/storage.ts `relieveAgyOrphans`, each round of archive upkeep and on a low
// disk). Pion's is station_drivers `agy_kept`; both are held to
// `station/test/fixtures/agy-kept.json`.
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { within } from "../ops/paths.ts";
import { WALK_YIELD_EVERY, walkBounded, yieldLoop } from "../ops/walk.ts";
import { sharedTranscripts } from "../read/transcript.ts";
import { withLock } from "../sessions/archive.ts";

/// Where a profile's home keeps its Antigravity CLI's own files.
export const AGY_CLI = ["agy", ".gemini", "antigravity-cli"] as const;
export const agyCli = (home: string) => join(home, ...AGY_CLI);
/// What SQLite keeps beside a conversation's database.
export const AGY_DB_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
/// What of a conversation's brain no copy keeps (replica/AGENTS.md): what Antigravity makes again, and its scratch.
export const AGY_DERIVED = [join(".system_generated", "steps"), join(".system_generated", "logs", "chunks"), "scratch"] as const;
/// What of `AGY_DERIVED` Antigravity makes again itself: let go of an archived conversation, sealed or not.
export const AGY_REMADE = [join(".system_generated", "steps"), join(".system_generated", "logs", "chunks")] as const;
/// Where an agent of the conversation keeps its own work in its brain, which a later turn of its session may still use
/// by its path, and which no copy or cloud archive holds: it goes only with its session (`deleteSession`). Letting it go
/// by age is a product decision not taken.
export const AGY_SCRATCH = "scratch";
/// A conversation's id as the CLI makes it: only such an id's files are ever let go.
export const AGY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/// An id that is one path segment of its own (a conversation brought from another station may have been named so).
const ONE_SEGMENT = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/;

export type AgyKept = {
  /// The database, then its `-wal`, `-shm` and `-journal`.
  db: string[];
  annotations: string;
  brain: string;
  /// The parts of `brain` no copy keeps (`AGY_DERIVED`, its scratch with them).
  derived: string[];
  /// The parts of `brain` the CLI makes again itself (`AGY_REMADE`).
  remade: string[];
  /// The agent's own work in `brain`.
  scratch: string;
};

/// Conversation `id`'s files in profile home `home`; null for an id that is not one path segment.
export function agyKept(home: string, id: string): AgyKept | null {
  if (!ONE_SEGMENT.test(id) || id === "." || id === "..") return null;
  const cli = agyCli(home);
  const brain = join(cli, "brain", id);
  return {
    db: AGY_DB_SUFFIXES.map((s) => join(cli, "conversations", `${id}.db${s}`)),
    annotations: join(cli, "annotations", `${id}.pbtxt`),
    brain,
    derived: AGY_DERIVED.map((d) => join(brain, d)),
    remade: AGY_REMADE.map((d) => join(brain, d)),
    scratch: join(brain, AGY_SCRATCH),
  };
}

/// The homes a conversation may be kept in on this station: the profiles' (`first`'s first), then every other under
/// `<data>/homes` that has an Antigravity CLI (a profile removed since, a login lent once), each once by its real path.
export async function agyHomes(dataDir: string, profileHomes: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = async (home: string) => {
    const real = await realpath(home).catch(() => null);
    if (real === null || seen.has(real)) return;
    seen.add(real);
    out.push(home);
  };
  for (const home of profileHomes) await add(home);
  const homes = join(dataDir, "homes");
  for (const name of (await readdir(homes).catch(() => [] as string[])).sort()) {
    if (name.startsWith(".")) continue;
    const home = join(homes, name);
    const st = await lstat(agyCli(home)).catch(() => null);
    if (st !== null && st.isDirectory()) await add(home);
  }
  return out;
}

/// How far `agyLastWritten` looks into a brain: past either, or where a directory of it cannot be read, it is taken
/// for written now.
export const AGY_BRAIN_WALK = { maxEntries: 20_000, maxDepth: 32 } as const;

/// When anything of `kept` was last written: its database files, annotations, and every entry of its brain (a file
/// written in place inside it changes no directory's time above it); null where none of it is there, `Infinity` where its
/// brain could not be looked through whole (too large, too deep, unreadable, another file system mounted in it or as it):
/// such a one is never let go for its age.
export async function agyLastWritten(kept: AgyKept): Promise<number | null> {
  let at: number | null = null;
  for (const p of [...kept.db, kept.annotations]) {
    const st = await lstat(p).catch(() => null);
    if (st !== null) at = Math.max(at ?? 0, st.mtimeMs);
  }
  const brain = await lstat(kept.brain).catch(() => null);
  if (brain === null) return at;
  at = Math.max(at ?? 0, brain.mtimeMs);
  if (!brain.isDirectory()) return at;
  // (a brain that is itself another file system mounted there)
  const brains = await lstat(dirname(kept.brain)).catch(() => null);
  if (brains === null || brains.dev !== brain.dev) return Number.POSITIVE_INFINITY;
  let failed = false;
  const walked = await walkBounded(kept.brain, (e) => {
    if (e.stats !== null) at = Math.max(at ?? 0, Number(e.stats.mtimeMs));
  }, { stat: true, ...AGY_BRAIN_WALK, onError: () => void (failed = true) });
  return walked.truncated || failed || walked.crossed > 0 ? Number.POSITIVE_INFINITY : at;
}

/// Whether nothing of `kept` is there but its scratch (none at all included): nothing left of it to let go but with its
/// session.
export async function agyOnlyScratch(kept: AgyKept): Promise<boolean> {
  for (const p of [...kept.db, kept.annotations]) if ((await lstat(p).catch(() => null)) !== null) return false;
  const names = await readdir(kept.brain).catch(() => [] as string[]);
  return names.every((n) => join(kept.brain, n) === kept.scratch);
}

/// The profile home a conversation's files are in (`agyKept`'s `brain` is `<home>/agy/.gemini/antigravity-cli/brain/<id>`).
const homeOf = (kept: AgyKept) => dirname(dirname(dirname(dirname(dirname(kept.brain)))));

/// `path`, in profile home `home`, as it really is: null where a link stands anywhere between the home and it (letting it
/// go would let go of what another directory keeps, another profile's or the station's own), or where the home is not
/// within the real data directory `realData`.
export async function agyOwnReal(home: string, path: string, realData: string): Promise<string | null> {
  const rel = relative(home, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  const realHome = await realpath(home).catch(() => null);
  if (realHome === null || realHome === realData || !within(realHome, realData)) return null;
  const real = await realpath(path).catch(() => null);
  return real !== null && real === join(realHome, rel) ? real : null;
}

/// What of `kept` is there, let go, never through a link (at it or on the way to it from its home) nor outside the real
/// data directory `realData`: all of it, or all but its scratch (`keepScratch`). The bytes let go.
export async function agyLetGo(kept: AgyKept, realData: string, opts: { keepScratch?: boolean } = {}): Promise<number> {
  const paths = [...kept.db, kept.annotations, kept.brain];
  const home = homeOf(kept);
  const dev = (await lstat(realData, { bigint: true }).catch(() => null))?.dev;
  if (dev === undefined) return 0;
  const removed = (path: string) => agyRemoveOneFs(path, dev);
  let freed = 0;
  for (const p of paths) {
    const st = await lstat(p).catch(() => null);
    if (st === null || st.isSymbolicLink()) continue;
    if ((await agyOwnReal(home, p, realData)) === null) continue;
    if (st.isDirectory() && p === kept.brain && opts.keepScratch) {
      // (the brain but its scratch: what else is in it goes, the directory stays for the scratch to go later)
      for (const name of await readdir(p).catch(() => [] as string[])) {
        const child = join(p, name);
        if (child === kept.scratch) continue;
        freed += await removed(child);
      }
      continue;
    }
    freed += await removed(p);
  }
  return freed;
}

/// How deep `agyRemoveOneFs` goes into a directory: what is deeper stays, and so do the directories above it.
const AGY_REMOVE_DEPTH = 256;

/// `path` removed, a directory from the bottom up, on file system `dev` alone, the trusted directory's it is under (the
/// real data directory's: Pion host_upkeep `remove_tree_under_root`, `upkeep_rm_rf_one_fs`): never through a link (one is
/// removed as itself), never `path` itself where it is a directory of another file system (mounted there), never into a
/// directory of another one mounted in it, which stays with the directories above it. The blocks of what went. (`look`: the lstat it
/// goes by.)
export async function agyRemoveOneFs(path: string, dev: bigint, look: (p: string) => Promise<BigIntStats> = (p) => lstat(p, { bigint: true })): Promise<number> {
  const st = await look(path).catch(() => null);
  if (st === null) return 0;
  // (only directories are told apart by their file system: overlayfs says a file's as the layer it is on)
  if (!st.isDirectory()) return (await unlink(path).then(() => true, () => false)) ? blocks(st) : 0;
  if (st.dev !== dev) return 0;
  let bytes = 0;
  let seen = 0;
  const down = async (dir: string, depth: number): Promise<void> => {
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (++seen % WALK_YIELD_EVERY === 0) await yieldLoop();
      const p = join(dir, name);
      const s = await look(p).catch(() => null);
      if (s === null) continue;
      if (!s.isDirectory()) {
        if (await unlink(p).then(() => true, () => false)) bytes += blocks(s);
        continue;
      }
      if (s.dev !== dev || depth >= AGY_REMOVE_DEPTH) continue;
      await down(p, depth + 1);
      if (await rmdir(p).then(() => true, () => false)) bytes += blocks(s);
    }
  };
  await down(path, 1);
  if (await rmdir(path).then(() => true, () => false)) bytes += blocks(st);
  return bytes;
}


const blocks = (st: { blocks?: number | bigint; size: number | bigint }) =>
  st.blocks !== undefined && Number(st.blocks) >= 0 ? Number(st.blocks) * 512 : Number(st.size);

/// `f` under the station's one lock of its Antigravity conversations (`<data>/transcripts/agy`), held by whatever brings
/// one in or lets one go, so a conversation is never let go while it is brought in, nor brought in half gone.
export async function withAgyLock<T>(dataDir: string, f: () => Promise<T>): Promise<T> {
  const dir = sharedTranscripts(dataDir, "agy");
  await mkdir(dir, { recursive: true });
  return await withLock(dir, f);
}
