// What of a workspace's chats goes along beside their copy as a station is retired from it (retire.ts; replica/AGENTS.md),
// or a chat handed over (handover.ts): their agents' transcripts and each session's own directory (its room: the
// workspace, and an archived one's packed workspace beside it), gathered on the station they leave and put in place on
// the one they go to. Nothing in it is changed on the way: each file is taken by its bytes (by their hash, as a copy's
// files are) and put at the same place under the other station's data directory. A checkout's own repository (`.git` a
// directory) goes as its files; a linked worktree's is git's to make again there (retire.ts `rebuildGits`), from what
// the index says of it. What a build or an install makes again (footprint.ts `rebuildableSoon`), and what git ignores,
// stays behind. Only what is under the data directory's `sessions/` and `transcripts*/` goes, or is put, and what of an
// Antigravity CLI conversation the CLI keeps in a profile's home there (`cliKept`): the station's transcript alone does
// not take it up.
//
// The gathering, the placing and the preview are the reader's (`--builder replica-carry`,
// stillfail-pion), a process of its own each, so none of their walking, hashing, git or linking is on the main
// thread; a cancel ends it at once. The program is built for every system a station runs on: there is no gathering in
// TypeScript to fall back to (the one it replaced, station/test/carry-reference.ts, is the tests' only, which the
// program is compared with: station/test/mb-replica-carry.test.ts).
//
// A station has a million files under `sessions/`: none of it is one object. Each session's files are a list of their
// own on disk (a line each), and what goes along is an index of the lists (`CarryIndex`); the main thread reads the
// index and streams the lists, and what goes between the two stations is a list's piece at a time (retire.ts).
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { claudeProject } from "../read/transcript.ts";
import { HASH } from "./format.ts";
import { wall } from "../ops/fibers.ts";
import { MbProcess, readerBinary } from "../read/mb-reader.ts";
import { readerTelemetry } from "../read/reader-telemetry.ts";
import { BUILTIN_SKILLS, FEEDBACK_SKILL, RETIRED_SKILLS } from "../sessions/agent-home.ts";

/// A file that goes along, a line of its session's list: where it is (under the station's data directory), its bytes'
/// hash, how big, its mode and time; a symbolic link its target instead (nothing to send).
export type CarriedFile = { path: string; hash: string; size: number; mode: number; mtimeMs: number } | { path: string; link: string };
/// A linked git worktree of a working directory (its `.git` a file naming its repository elsewhere): where it is, the
/// remote it came from, its branch (null: detached), its commit, and its commits no remote has (a bundle's hash; null:
/// none).
export type CarriedGit = { dir: string; remote: string; branch: string | null; head: string; bundle: string | null };
/// A session whose things go along: its key, its working directory, its room (null: not in the station's layout, so
/// nothing of its directory goes); its list (the hash of its file, the name it is sent by), how many files and bytes
/// it names; `at`: where the list is on the station it was gathered on.
export type CarriedSession = { key: string; workspace: string; room: string | null; list: string; files: number; bytes: number; at: string };
/// A job or service a session had running as its chats stopped: what it takes to run it again on the station the chats
/// go to, as one runs again after its station restarted (jobs.ts `relaunch`): where it ran, its port (a web service),
/// whether it is a watch (retire.ts `#startJobs`). One gathered by a station from before has only its name and command,
/// and is not started again there (its agent is told it did not move).
export type CarriedJob = { session: string; name: string; command: string; cwd?: string; port?: number | null; watch?: boolean };
/// What of a workspace's agent home goes along (its MEMORY.md, presets.json and the skills people or agents made: not
/// the station's own, nor those of the deployment linked beside them): where it is on the station gathered on, and its
/// list as a session's (retire.ts merges it into the agent home there, agent-carry.ts).
export type CarriedHome = { dir: string; list: string; files: number; bytes: number; at: string };
/// What goes along with a workspace's chats, all but the files: `dataDir` the retired station's; each session and its
/// list; the linked worktrees; the sessions whose directory is not the station's own (a person's project), which stays;
/// the jobs that were running; where each worktree's bundle is on the station gathered on; its agent home (none in an
/// index of a station from before, or where it has none).
export type CarryIndex = { v: 2; dataDir: string; sessions: CarriedSession[]; gits: CarriedGit[]; skipped: string[]; jobs: CarriedJob[]; bundles: Record<string, string>; files: number; bytes: number; agent?: CarriedHome | null };
/// What a gathering answers (the rest is on disk): where its index is, and how much it names.
/// `unreadable`: the files (and directories) of what goes that this station could not read: none goes left out silently,
/// what gathered them says so (the first few; `unreadableCount` all of them).
export type Gathered = { index: string; files: number; bytes: number; gits: number; skipped: number; unreadable?: string[]; unreadableCount?: number };
/// What a placing answers: how many it put, how many it lacked the bytes of, how many were in place already.
export type Placed = { placed: number; missing: number; kept: number };
/// A sizing of rooms (move/sizes.ts): what a move would send of each session, by the gathering's own walk (the same
/// rules, so the same files), each file's size added and nothing hashed, listed or written; at most `most` entries a
/// session, past which what it found is said as at least (`complete` false). `places`: the other station's side, the
/// places a session's things would go to here (its room, its transcripts' files and directories), sized by the same
/// walk, no database read.
export type Sizing = { most: number; places?: SizedPlaces[] };
export type SizedPlaces = { key: string; room: string | null; transcripts: string[] };
/// A session sized: its bytes, whether all of it was walked, and where its things are (here: what the other station is
/// asked to size of its own).
/// `transcriptBytes`: of `bytes`, what the runtimes ran by (its transcripts, an Antigravity CLI's own store), which a move
/// asks about before taking a gigabyte of (move/chats.ts `HISTORY_ASK_BYTES`).
export type Sized = SizedPlaces & { bytes: number; transcriptBytes?: number; files: number; complete: boolean };
/// The most of a session's transcripts' places a sizing names (more are left out of the other station's sizing, which
/// then says less there: the move is never refused for them).
export const SIZED_TRANSCRIPTS = 64;
/// What a retirement of a workspace would take of its sessions here (retire.ts `preview`).
export type Counted = { chats: number; archived: number; outside: number };

/// Whether `name` is a safe single filename (no path separators, `:`, NUL, `.`, `..`, or Windows device names).
const WIN_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
export function validSingleFilename(name: string): boolean {
  if (name === "" || name === "." || name === "..") return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c === 0 || c === 47 || c === 92 || c === 58) return false;
  }
  const base = name.split(".")[0]!.replace(/ +$/, "");
  return !WIN_DEVICE.test(base);
}

/// Extract exact 2-level `<root>/sessions/<connect>/<id>` room for a path under `dataDir`, or null.
export function sessionRoomOfPath(dataDir: string, path: string): string | null {
  const root = resolve(dataDir);
  const sessionsRoot = join(root, "sessions");
  const rel = relative(sessionsRoot, resolve(path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  if (parts.length < 2 || !parts[0] || !parts[1] || parts[0] === "." || parts[0] === ".." || parts[1] === "." || parts[1] === "..") return null;
  return join(sessionsRoot, parts[0], parts[1]);
}

/// Verify `path` is strictly under `root`, has no empty/`.`/`..`/NUL segments, no existing intermediate symlink,
/// and its real parent stays within `realpath(root)`. Returns resolved path or throws.
export async function safePlaceUnder(root: string, path: string): Promise<string> {
  if (root.includes("\0") || path.includes("\0")) throw new Error("unsafe path containing NUL byte");
  const resolvedRoot = resolve(root);
  const resolvedPath = resolve(path);
  const rel = relative(resolvedRoot, resolvedPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`unsafe path outside root: ${resolvedPath}`);
  const parts = rel.split(sep);
  for (const seg of parts) {
    if (seg === "" || seg === "." || seg === "..") throw new Error(`unsafe path segment in: ${resolvedPath}`);
  }
  let cur = resolvedRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    const st = await lstat(cur).catch(() => null);
    if (st === null) break;
    if (st.isSymbolicLink()) throw new Error(`unsafe path: intermediate directory is a symlink: ${cur}`);
    if (!st.isDirectory()) throw new Error(`unsafe path: intermediate component is not a directory: ${cur}`);
  }
  const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
  let realParent = dirname(resolvedPath);
  const tail: string[] = [];
  for (let at = realParent; ; at = dirname(at)) {
    const r = await realpath(at).catch(() => null);
    if (r !== null) {
      realParent = join(r, ...tail.reverse());
      break;
    }
    if (dirname(at) === at) break;
    tail.push(at.slice(dirname(at).length + 1));
  }
  const relReal = relative(realRoot, realParent);
  if (relReal.startsWith("..") || isAbsolute(relReal)) throw new Error(`unsafe path: resolved parent escapes root: ${resolvedPath}`);
  return resolvedPath;
}

/// Verify `<dir>/<name>` is a single regular file strictly inside `dir` (no traversal, no symlink).
export async function safeSingleFileIn(dir: string, name: string, requireHash = false): Promise<string | null> {
  if (requireHash ? !HASH.test(name) : !validSingleFilename(name)) return null;
  const resolvedDir = resolve(dir);
  const candidate = join(resolvedDir, name);
  const st = await lstat(candidate).catch(() => null);
  if (st === null || !st.isFile()) return null;
  const realDir = await realpath(resolvedDir).catch(() => resolvedDir);
  const realFile = await realpath(candidate).catch(() => null);
  if (realFile === null) return null;
  const rel = relative(realDir, realFile);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return candidate;
}

/// Whether `path` is one that goes along, or is put: under `dataDir`'s `sessions/` or a `transcripts*/` of it, or what
/// an Antigravity CLI keeps of its conversations in a profile's home there (`cliKept`).
export function carriedPlace(dataDir: string, path: string): boolean {
  const rel = relative(dataDir, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return parts.length > 1 && (parts[0] === "sessions" || parts[0]!.startsWith("transcripts") || cliKept(parts));
}

/// The directories of a profile's home (`homes/<profile>/`, agents/agy.ts `geminiDir`) where an Antigravity CLI keeps
/// a conversation by its id, which `session/load` takes it up from: its database (`conversations/<id>.db`, with its
/// `-wal`), its `brain/<id>/` and `annotations/<id>.pbtxt`. The station's transcript of it
/// (`transcripts/agy/`) is only what it read: a chat moved without these went on to "trajectory not found"
/// (2026-11-16). What a placing puts there it puts at the same profile's id; the profile it runs on there brings it
/// into its own home as it takes the conversation up (agy.ts `agyBringIn`).
export const CLI_KEPT = ["conversations", "brain", "annotations"] as const;
const CLI_HOME = ["agy", ".gemini", "antigravity-cli"] as const;
/// Whether the parts of a path under the data directory are in one of `CLI_KEPT` of a profile's home.
export const cliKept = (parts: readonly string[]): boolean =>
  parts.length >= 7 && parts[0] === "homes" && CLI_HOME.every((p, i) => parts[i + 2] === p) && (CLI_KEPT as readonly string[]).includes(parts[5]!);
/// What of conversation `id` of the Antigravity CLI of profile `profile` would go along (`cliKept`), under `dataDir`:
/// the files, and the directory that goes whole. Empty for an id or a profile that is not one path segment.
export function cliKeptOf(dataDir: string, profile: string, id: string): { files: string[]; dirs: string[] } {
  if (!ONE_SEGMENT.test(profile) || !ONE_SEGMENT.test(id)) return { files: [], dirs: [] };
  const cli = join(dataDir, "homes", profile, ...CLI_HOME);
  return { files: [join(cli, "conversations", `${id}.db`), join(cli, "conversations", `${id}.db-wal`), join(cli, "annotations", `${id}.pbtxt`)], dirs: [join(cli, "brain", id)] };
}
/// (a path segment of its own: no separator, never `.` or `..`)
const ONE_SEGMENT = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/;

/// Where a gathering keeps its index and its lists, in `scratch`.
export const indexFile = (scratch: string) => join(scratch, "index.json");
export const listFile = (scratch: string, key: string) => join(scratch, "lists", `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.jsonl`);

/// The agent home's skills that are the station's own, which it writes again at every start: none of them goes along.
const OWN_SKILLS = [...BUILTIN_SKILLS, FEEDBACK_SKILL, ...RETIRED_SKILLS];

/// One ask of the program (`--builder replica-carry`): its answer, or its error; ended at once where `signal` says (a
/// cancel: "called off"). `binary`: the program (readerBinary unless a test says). Settled only once the program has
/// ended (it ends as it answers; a cancel kills it): what asked never goes on while it still runs (a test file's end
/// found one so on Linux, setup-env.mjs's leftover, and failed the file).
const MISSING_CARRY_BINARY_ERROR = "the station's reader (stillfail-pion) is not here: its files cannot be gathered or placed";

export function inProgram<T>(
  asked: Record<string, unknown> & { dataDir: string },
  signal?: AbortSignal,
  binary?: string | null,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("called off"));
    if (binary === null) return reject(new Error(MISSING_CARRY_BINARY_ERROR));

    const spawnAndRun = (bin: string) => {
      if (signal?.aborted) return reject(new Error("called off"));
      const startedAt = wall.now();
      let p: MbProcess;
      try {
        p = new MbProcess(bin, ["--builder", "replica-carry", "--sep", sep, "--shell-dir", join(asked.dataDir, "shell")]);
      } catch (e) {
        return reject(e instanceof Error ? e : new Error(String(e)));
      }
      // (what it comes to, the first thing told: given as the program has ended)
      let outcome: (() => void) | null = null;
      const decide = (f: () => void, ok?: boolean) => {
        if (outcome !== null) return;
        outcome = f;
        signal?.removeEventListener("abort", stop);
        if (ok !== undefined) readerTelemetry.recordCall(p.engine, p.mode, wall.now() - startedAt, ok);
      };
      const stop = () => {
        decide(() => reject(new Error("called off")));
        p.kill();
      };
      signal?.addEventListener("abort", stop, { once: true });
      p.on("message", (m: { answer?: T; error?: string }) => decide(() => (m.error !== undefined ? reject(new Error(m.error)) : resolve(m.answer as T)), m.error === undefined));
      // (an error is one that could not be started: no end of it to wait for)
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        outcome!();
      };
      p.on("error", (e: Error) => {
        decide(() => reject(e), false);
        end();
      });
      p.on("exit", (code: number) => {
        decide(() => reject(new Error(`the gathering's program ended saying nothing (${code})`)), false);
        end();
      });
      try {
        p.postMessage(asked);
      } catch (e) {
        decide(() => reject(e instanceof Error ? e : new Error(String(e))), false);
        p.kill();
      }
    };

    if (binary !== undefined) {
      spawnAndRun(binary);
      return;
    }

    let resolved: string;
    try {
      resolved = readerBinary();
    } catch {
      return reject(new Error(MISSING_CARRY_BINARY_ERROR));
    }
    spawnAndRun(resolved);
  });
}

export const gatherSoon = (
  dataDir: string,
  db: string,
  ws: string,
  home: boolean,
  scratch: string,
  signal?: AbortSignal,
  agent: string | null = null,
  keys: readonly string[] | null = null,
  /// None of what the runtimes ran by (a chat moved alone, move/chats.ts `history`): it goes on afresh there.
  noHistory = false,
) => inProgram<Gathered>({ op: "gather", dataDir, db, ws, home, scratch, agent, keys, own: OWN_SKILLS, ...(noHistory ? { noHistory: true } : {}) }, signal);

export type PlaceAuth = {
  allowedRooms?: Record<string, string>;
  allowedWorkspaces?: Record<string, string>;
  allowedTranscripts?: readonly string[];
  skipUnallowedTranscripts?: boolean;
};

export const placeSoon = (
  dataDir: string,
  index: string,
  from: string,
  made: string | null = null,
  aside: string | null = null,
  placed: string | null = null,
  projects = false,
  auth?: PlaceAuth,
) =>
  inProgram<Placed>(
    {
      op: "place",
      dataDir,
      index,
      from,
      made,
      aside,
      placed,
      projects,
      ...(auth?.allowedRooms !== undefined ? { allowedRooms: auth.allowedRooms } : {}),
      ...(auth?.allowedWorkspaces !== undefined ? { allowedWorkspaces: auth.allowedWorkspaces } : {}),
      ...(auth?.allowedTranscripts !== undefined ? { allowedTranscripts: [...auth.allowedTranscripts] } : {}),
      ...(auth?.skipUnallowedTranscripts === true ? { skipUnallowedTranscripts: true } : {}),
    },
  );

export const sizesSoon = (
  dataDir: string,
  db: string,
  keys: readonly string[],
  sizing: Sizing,
) => inProgram<Sized[]>({ op: "sizes", dataDir, db, keys, sizing, own: OWN_SKILLS });

export const previewSoon = (
  dataDir: string,
  db: string,
  ws: string,
  home: boolean,
) => inProgram<Counted>({ op: "preview", dataDir, db, ws, home });

export type RuntimeTranscriptEntry = { key: string; runtime: string; id: string; profile: string | null; oldWorkspace?: string | null };

/// Derive authoritative allowed transcript target paths under `dataDir` from verified `(runtime, profile, id)` entries.
/// Shared by Handover (`handover.ts`) and Retire (`retire.ts`) so carry lists never self-authorize transcript paths.
export async function deriveAllowedTranscripts(
  dataDir: string,
  entries: readonly RuntimeTranscriptEntry[],
  allowedWorkspacesMap: Readonly<Record<string, string>>,
): Promise<{ allowedTranscripts: string[]; claudeNullProject: boolean }> {
  const out = new Set<string>();
  let claudeNullProject = false;
  for (const e of entries) {
    if (!validSingleFilename(e.runtime) || !validSingleFilename(e.id)) continue;
    if (e.runtime === "claude") {
      const wsCandidates: string[] = [];
      const wsPath = allowedWorkspacesMap[e.key];
      if (wsPath) {
        wsCandidates.push(wsPath);
        const realWs = await realpath(wsPath).catch(() => wsPath);
        if (realWs !== wsPath) wsCandidates.push(realWs);
      }
      if (typeof e.oldWorkspace === "string" && e.oldWorkspace !== "") wsCandidates.push(e.oldWorkspace);
      if (wsCandidates.length > 0) {
        const projs = new Set(wsCandidates.map((w) => claudeProject(w)).filter((p): p is string => p !== null));
        if (projs.size === 0) claudeNullProject = true;
        for (const proj of projs) {
          for (const base of ["transcripts", "transcripts-old"]) {
            const dirP = join(dataDir, base, "claude", proj);
            out.add(join(dirP, `${e.id}.jsonl`));
            out.add(join(dirP, `${e.id}.jsonl.zst`));
            out.add(join(dirP, e.id));
          }
        }
      }
    } else if (e.runtime === "agy") {
      out.add(join(dataDir, "transcripts", "agy", `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", "agy", `${e.id}.jsonl.zst`));
      if (e.profile !== null && validSingleFilename(e.profile)) {
        const kept = cliKeptOf(dataDir, e.profile, e.id);
        for (const f of kept.files) out.add(f);
        for (const d of kept.dirs) out.add(d);
      }
    } else if (e.runtime === "codex") {
      out.add(join(dataDir, "transcripts", "codex", `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", "codex", `${e.id}.jsonl.zst`));
      out.add(join(dataDir, "transcripts", "codex", e.id));
      out.add(`codex-id:${e.id}`);
    } else if (e.runtime === "grok") {
      out.add(join(dataDir, "transcripts", "grok", `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", "grok", `${e.id}.jsonl.zst`));
      out.add(`grok-id:${e.id}`);
    } else if (e.runtime === "dsh") {
      out.add(join(dataDir, "transcripts", "dsh", `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", "dsh", `${e.id}.jsonl.zst`));
      out.add(`dsh-id:${e.id}`);
    } else {
      out.add(join(dataDir, "transcripts", e.runtime, `${e.id}.jsonl`));
      out.add(join(dataDir, "transcripts", e.runtime, `${e.id}.jsonl.zst`));
      out.add(join(dataDir, "transcripts", e.runtime, `${e.id}.json`));
      out.add(join(dataDir, "transcripts", e.runtime, e.id));
    }
  }
  return { allowedTranscripts: [...out], claudeNullProject };
}
