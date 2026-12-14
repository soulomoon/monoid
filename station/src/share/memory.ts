// The agents' memory, one for every station of a workspace (the user, 2026-11-14: 「直接全局共享，跟 station 相关的直接说明是
// 哪个 station」): its MEMORY.md and its skills (the team's own, not the station's built-in ones, not a link: a deployment's,
// a skill borrowed from another station's share) are the same on each, kept level between them over the station
// transport (`memory.get`, `memory.blobs`, `memory.put`). What is of one machine alone says which station it is of
// (the agents' instructions tell them so). Nobody shares anything or is asked: a station from before answers none of
// it and keeps its own as before.
//
// - Each file is a record (`Rec`): its content's hash ("" once deleted), when it was made by a clock that only rises
//   (the machine's time, or past the latest seen), the station that made it, and the hashes it was made after (`prev`),
//   so a station tells a version that comes after its own from one made beside it. The content of each version it keeps
//   is in blobs/ by hash, a file's recent ones too (what a merge reads as the version both were made from).
// - An edit here is found by the station looking at the files (a watch, settled a moment) and made a record of its own.
//   A version from another station that comes after this one's is written over it; one made beside it is merged
//   (stillfail-pion, the reader's: memory-mb.ts), each station computing the same from the same two, so
//   they come to one with no station to decide. The files are read, hashed and kept in blobs/ there too, none of their
//   bytes on the station's thread but those it writes or sends.
// - No station is the one to follow: a station off keeps its copy, and is brought level when it is back. What a station
//   was given goes on to the others as anything changed here does.
// - Each workspace's own: a station in two keeps each one's apart (sessions/agent-home.ts `workspaceAgentHome`), and
//   gives one only to the stations of its workspace (the transport says which a request is of).
import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { chmod, constants, copyFile, lstat, mkdir, open, readdir, readFile, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { Clock } from "effect";
import type { Cloud } from "../cloud/state.ts";
import { Fibers } from "../ops/fibers.ts";
import { PrivateFile, renameRetrying, writePrivateSoon } from "../ops/files.ts";
import { FollowedTree, type Watch } from "../ops/follow.ts";
import { log } from "../ops/log.ts";
import { Refused, codedRefusal } from "../api/request.ts";
import { PROJECTS_INFO_FILE, PROJECTS_INFO_MAX_BYTES, withProjectsFileLock } from "../projects/info.ts";
import { portableName } from "../ops/paths.ts";
import { BUILTIN_SKILLS, FEEDBACK_SKILL, RETIRED_SKILLS, workspaceAgentHome, workspaceAgentHomePath } from "../sessions/agent-home.ts";
import { MemoryProgram } from "./memory-mb.ts";
import { HUB_PEER } from "../mesh/hub-protocol.ts";
import type { HubMirror } from "../mesh/hub-sync.ts";

type Json = any;

/// A file of the memory, as each station keeps and tells it. `hash` "" once deleted; `size` of its content; `mode` its
/// permission bits (0o644 or 0o755: a file of a skill only its owner may read, a key's, stays on its machine; MEMORY.md
/// is shared whatever its own); `origin`: what a station had before the memory was shared (its first
/// look), merged with another such without a version both were made from.
export type Rec = { hash: string; at: number; by: string; prev: string[]; size: number; mode: number; origin?: true };
/// `dir`: where in the agents' home the files were last looked at ("" the home itself, `workspaces/<id>` a joined
/// workspace's), so that a change of the station's home workspace is not taken for edits (`#placed`).
type Kept = { clock: number; files: Record<string, Rec>; dir?: string };

/// A file is shared up to this size, a skill up to SKILL_MOST bytes and SKILL_FILES files: past them it is kept here
/// as it is and not sent (its copies elsewhere stay as they were).
export const FILE_MOST = PROJECTS_INFO_MAX_BYTES;
export const PROJECTS_INFO_PATH = PROJECTS_INFO_FILE;
const SKILL_MOST = 4 * 1024 * 1024;
const SKILL_FILES = 200;
/// A request carries at most this many bytes of content (the station transport takes 1 MB a request, base64 inflating).
const BATCH_BYTES = 600 * 1024;
/// The versions of a file kept after its present one.
const PREV_MOST = 16;
/// Edits are looked at once they have settled this long.
const SETTLE_MS = 2000;
/// A station not brought level is tried again after this, twice as long each time up to RETRY_MOST_MS.
export const RETRY_MS = 5_000;
const RETRY_MOST_MS = 10 * 60_000;
/// What a station writes in a MEMORY.md of nothing yet (agent-home.ts and stations of before): no memory of its own.
const EMPTY = new Set(["", "# still.fail memory", "# ember memory"]);
/// What is never part of a skill as shared: what a program makes beside its files.
export const SKIPPED = new Set(["__pycache__", "node_modules", ".venv", ".git", ".DS_Store"]);
/// The most directories of the agents' home watched (an inotify watch each on Linux, of the user's
/// fs.inotify.max_user_watches, 8192 on older kernels, shared with every program of theirs).
const FOLLOW_MOST = 1000;

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const HEX64 = /^[0-9a-f]{64}$/;
const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const BUILTIN = new Set([...BUILTIN_SKILLS, FEEDBACK_SKILL, ...RETIRED_SKILLS]);
const BUILTIN_LOWER = new Set([...BUILTIN].map((n) => n.toLowerCase()));
const SKIPPED_LOWER = new Set([...SKIPPED].map((n) => n.toLowerCase()));
/// A file only its owner may read (a key, a host's address kept beside a skill): this machine's alone, never shared.
const own = (m: number) => (m & 0o077) === 0;

/// Whether `path` names a file of the memory: MEMORY.md, or a file under skills/<name>/ of a team's skill (no built-in
/// one's), each component a portable name and none hidden.
export function memoryPath(path: unknown): path is string {
  if (typeof path !== "string" || path.length > 512) return false;
  if (path === "MEMORY.md" || path === PROJECTS_INFO_PATH) return true;
  const parts = path.split("/");
  if (parts.length < 3 || parts[0] !== "skills" || BUILTIN.has(parts[1]!)) return false;
  return parts.slice(1).every((p) => portableName(p) && !SKIPPED.has(p));
}

/// Whether a person may write `path` from a page (`MemorySync.edit`): `MEMORY.md`, or a Markdown file directly in a
/// team skill's directory (`SKILL.md` or a reference beside it), not a copy kept beside another (`SKILL.conflict-…`).
/// Names are told apart as a file system that ignores case would (macOS's, Windows'): `skills/Stillfail-Browser` is the
/// built-in skill there, `SKILL.CONFLICT-x.md` a copy kept beside.
export function editablePath(path: unknown): path is string {
  if (path === "MEMORY.md") return true;
  if (typeof path !== "string" || !memoryPath(path)) return false;
  const parts = path.split("/");
  if (parts.length !== 3) return false;
  const [skill, file] = [parts[1]!.toLowerCase(), parts[2]!.toLowerCase()];
  if (BUILTIN_LOWER.has(skill) || SKIPPED_LOWER.has(skill) || SKIPPED_LOWER.has(file)) return false;
  return parts[2]!.endsWith(".md") && !file.startsWith("skill.conflict-");
}

/// Whether `name` is one a person may give a team skill made from a page (`MemorySync.create`): a portable name, not
/// hidden, no built-in nor skipped one's (ignoring case, as macOS's and Windows' file systems would).
export function skillName(name: unknown): name is string {
  if (typeof name !== "string" || !portableName(name) || name.length > 128) return false;
  const lower = name.toLowerCase();
  return !BUILTIN_LOWER.has(lower) && !SKIPPED_LOWER.has(lower) && memoryPath(`skills/${name}/SKILL.md`);
}

/// Whether `path` is a copy kept beside a team skill's SKILL.md (`skills/<name>/SKILL.conflict-<station>.md`, its case as
/// a file system that ignores it would take it): one a person drops or takes from a page.
export function conflictPath(path: unknown): path is string {
  if (typeof path !== "string" || !memoryPath(path)) return false;
  const parts = path.split("/");
  if (parts.length !== 3 || !skillName(parts[1])) return false;
  const file = parts[2]!.toLowerCase();
  return file.startsWith("skill.conflict-") && file.endsWith(".md") && file.length > "skill.conflict-.md".length;
}

/// Whether `shared` (config.json `sharedSkills`) shares skill `name`: a name in another case is the same directory on
/// macOS's and Windows' file systems.
export function sharesSkill(shared: unknown, name: string): boolean {
  if (shared === null || typeof shared !== "object" || Array.isArray(shared)) return false;
  const lower = name.toLowerCase();
  return Object.keys(shared).some((k) => k.toLowerCase() === lower);
}

/// `bytes` written at `full` 0644: beside it under a short name of its own, made anew (never a name past the system's,
/// never one already there), then put in its place.
async function writeShared(full: string, bytes: Buffer): Promise<void> {
  const tmp = join(dirname(full), `.sf-mem-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fh = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o644);
    try {
      await fh.writeFile(bytes);
      await fh.chmod(0o644);
    } finally {
      await fh.close();
    }
    await renameRetrying(tmp, full);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/// What under a skill's directory `dir` keeps it from being deleted from a page: a link (a file of it kept elsewhere),
/// a file only its owner reads (this machine's alone: a key, a host's address), or something not a plain file; null
/// for none. Walked without following a link.
async function heldIn(dir: string): Promise<"link" | "private" | "odd" | null> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    const st = await lstat(full);
    if (st.isSymbolicLink()) return "link";
    if (st.isDirectory()) {
      const inner = await heldIn(full);
      if (inner !== null) return inner;
    } else if (!st.isFile()) return "odd";
    else if (own(st.mode)) return "private";
  }
  return null;
}

/// Whether the file at `full` (`there`: it was when looked at) is the version of hash `base`: read without following a
/// link and no further than a file of the memory goes (a larger one is no version a person read), nothing for one not
/// there. A UTF-8 byte order mark at its head is what a read for a page drops, so the version without it counts too;
/// `memory` (MEMORY.md): one of nothing yet is the version of nothing.
async function sameAs(full: string, there: boolean, base: string, memory: boolean): Promise<boolean> {
  let had = Buffer.alloc(0);
  if (there) {
    const f = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      // (made a link since it was looked at)
      if (e.code === "ELOOP") throw new Refused(403, "not a plain file");
      throw e;
    });
    if (f !== null) {
      try {
        const room = Buffer.alloc(FILE_MOST + 4);
        const { bytesRead } = await f.read(room, 0, room.length, 0);
        if (bytesRead > FILE_MOST + 3) return false;
        had = room.subarray(0, bytesRead);
      } finally {
        await f.close();
      }
    }
  }
  if (sha(had) === base) return true;
  const bom = had.length >= 3 && had[0] === 0xef && had[1] === 0xbb && had[2] === 0xbf;
  if (bom && sha(had.subarray(3)) === base) return true;
  // (a MEMORY.md of nothing yet, as a station writes one where there was none (agent-home.ts): what a page read as
  // nothing)
  return memory && base === sha(Buffer.alloc(0)) && EMPTY.has((bom ? had.subarray(3) : had).toString("utf8").trim());
}

/// A record as a peer tells it; null when it is none.
export function recOf(raw: unknown): Rec | null {
  if (!isObject(raw)) return null;
  const { hash, at, by, prev, size, mode } = raw;
  if (typeof hash !== "string" || (hash !== "" && !HEX64.test(hash)) || !Number.isSafeInteger(at) || at < 0) return null;
  if (typeof by !== "string" || !HEX64.test(by) || !Array.isArray(prev) || prev.length > PREV_MOST * 2 || !prev.every((h) => typeof h === "string" && HEX64.test(h))) return null;
  if (!Number.isSafeInteger(size) || size < 0 || size > FILE_MOST || ![0o644, 0o755].includes(mode)) return null;
  return { hash, at, by, prev: [...prev], size, mode, ...(raw.origin === true ? { origin: true as const } : {}) };
}

const history = (r: Rec) => [r.hash, ...r.prev].filter((h) => h !== "");
/// Whether `a` was made after `b` (an edit of it, its deletion, or a file made again after it was deleted). `prev`
/// names versions by their content, which comes back (a file made again as it was, an edit undone), so `b`'s version
/// in `a.prev` may be one before `b`: only a clock past `b`'s says `a` came after `b` itself (each record is made past
/// the one it follows: `#tick`, a merge's `at`). A deletion is followed by what names the version it deleted.
/// Same as stillfail-pion's `descends` (`pion/station/packages/memory`).
export const descends = (a: Rec, b: Rec): boolean => {
  const head = b.hash !== "" ? b.hash : (b.prev[0] ?? "");
  return a.at > b.at && head !== "" && a.prev.includes(head);
};
const after = (r: Rec, prev: string[]) => [...new Set([r.hash, ...prev, ...r.prev].filter((h) => h !== ""))].slice(0, PREV_MOST);

/// What one station's record of a file and another's make, as the program decides it (stillfail-pion): the
/// one that comes after the other, or, made beside each other, a merge both stations compute alike (its content kept in
/// blobs/ by then; `beside`: the other's version kept beside it, where it could not be merged).
type Outcome = { kind: "keep" } | { kind: "take"; content: boolean } | { kind: "merge"; rec: Rec; beside: { path: string; rec: Rec } | null };

/// What the program found of a file of the memory (stillfail-pion `scan`): its content's hash (kept in
/// blobs/ where it changed), size, shared mode and mtime; `empty`: a MEMORY.md of nothing yet, not kept.
type Found = { path: string; hash: string; size: number; mode: number; mtime: number; empty?: true };

export type MemoryDeps = {
  data: string;
  /// Which stations are in each of the station's workspaces, and this one's id and name.
  cloud: Cloud;
  /// A request to another station of workspace `workspace` (the station transport).
  ask: (station: string, workspace: string, request: Json) => Promise<Json>;
  /// The agents' home (its MEMORY.md and skills/ are the home workspace's, a joined one's in workspaces/<id>).
  agentHome: () => string;
  clock?: Clock.Clock;
  /// Tests: nothing set going by itself (no watch, no station brought level but by `levelNow`).
  still?: boolean;
  /// Tests: a directory's watch (ops/follow.ts).
  watch?: Watch;
  /// Tests: the reader (readerBinary's where none is given).
  binary?: string;
  /// Called whenever `PROJECTS.jsonl` changes locally or is updated from a peer in workspace `ws`.
  onProjectsChanged?: (ws: string) => void;
  /// Whether the home workspace's skill `name` is shared from this station (config.json `sharedSkills`): not deleted
  /// from a page while it is (its share would be left with nothing).
  sharedSkill?: (name: string) => boolean;
};

/// Whether the agents' home's directory at `rel` is followed: skills/ and what is shared of each skill in it, of the home
/// workspace and of each joined one (workspaces/<id>/skills/…), MEMORY.md being seen by its directory's watch. Nothing
/// else in the home (a repository, a cache an agent put there) is listed or watched.
export function memoryFollowed(rel: string): boolean {
  const parts = rel.split("/");
  let i = 0;
  if (parts[0] === "workspaces") {
    if (parts.length === 1) return true;
    if (!/^[0-9A-Za-z_-]{1,128}$/.test(parts[1]!)) return false;
    if (parts.length === 2) return true;
    i = 2;
  }
  if (parts[i] !== "skills") return false;
  if (parts.length === i + 1) return true;
  if (BUILTIN.has(parts[i + 1]!)) return false;
  return parts.slice(i + 1).every((n) => portableName(n) && !SKIPPED.has(n));
}

/// Same ordering as `stillfail-pion` `newer` (and `pion/station/packages/memory/src/decide.pion` `rec_newer`).
const newer = (a: Rec, b: Rec): boolean =>
  a.at !== b.at ? a.at > b.at : a.by !== b.by ? a.by > b.by : a.hash > b.hash;

/// A station from before the memory was shared: nothing to bring level with it.
/// (Before 0.1.9133 a station answers a method it does not know as a task's request it lacks the keys of.)
const before = (e: unknown) => /unsupported peer method|unknown memory method|session and task key are required/i.test((e as Error)?.message ?? "");

export class MemorySync {
  readonly #deps: MemoryDeps;
  readonly #time: Fibers;
  readonly #program: MemoryProgram;
  readonly #kept = new Map<string, Kept>();
  readonly #files = new Map<string, PrivateFile>();
  /// One look, merge or write at a time a workspace: what the station does to its files there goes in this order.
  readonly #lanes = new Map<string, Promise<unknown>>();
  /// Monotonic look ticket & highest completed ticket per workspace so concurrent `#lane` callers share one fresh scan.
  #lookTicket = 0;
  readonly #lookCompleted = new Map<string, number>();
  /// Clean `#mend` signature per workspace when `asides` returned empty, avoiding repeated full-skill blob reads.
  readonly #mendedClean = new Map<string, string>();
  /// Workspaces with a queued `#again` scan waiting to enter `#lane`, mapped to the latest `#lookTicket` observed when
  /// `#again` was requested so coalesced calls never skip a scan after a mid-look edit.
  readonly #pendingAgain = new Map<string, number>();
  readonly #levelAt = new Map<string, string>();
  readonly #going = new Set<string>();
  readonly #retries = new Map<string, { wait: number; due: boolean; cancel: () => void }>();
  readonly #settle = new Map<string, () => void>();
  /// The hub's state, while the station is connected through one (mesh/hub-sync.ts): the one peer brought level with.
  #hub: HubMirror | null = null;
  #unhub: (() => void) | null = null;
  #tree: FollowedTree | null = null;
  #followRetry: { wait: number; due: boolean; cancel: () => void } | null = null;
  #followOver = false;
  #stops: (() => void)[] = [];
  #stopped = false;

  constructor(deps: MemoryDeps) {
    this.#deps = deps;
    this.#time = new Fibers("memory", deps.clock);
    this.#program = new MemoryProgram(this.#root(), {
      ...(deps.binary === undefined ? {} : { binary: deps.binary }),
    });
  }

  /// The program let go if nothing is asked of it (read/pool.ts `onTrim`): 1, else 0.
  trimIdle(): number {
    return this.#program.trimIdle();
  }

  get #me(): string {
    return this.#deps.cloud.state?.station ?? "";
  }

  #root(): string {
    return join(this.#deps.data, "share", "memory");
  }

  /// Where workspace `ws`'s memory is, made where it is a joined one's not made yet.
  #home(ws: string): Promise<string> {
    return workspaceAgentHome(this.#deps.agentHome(), ws, this.#deps.cloud.home());
  }

  /// A station's name in `ws` as its roster says (the same on every station of it): what marks its lines and names a
  /// version kept beside another.
  #nameOf(ws: string, station: string): string {
    const peers = this.#deps.cloud.membership(ws)?.peers ?? [];
    const named = peers.find((p: Json) => p?.id === station)?.name;
    if (typeof named === "string" && named.trim() !== "") return named.trim();
    if (station === this.#me && typeof this.#deps.cloud.state?.name === "string" && this.#deps.cloud.state.name.trim() !== "") return this.#deps.cloud.state.name.trim();
    return station.slice(0, 8);
  }

  #lane<A>(ws: string, f: () => Promise<A>): Promise<A> {
    const run = (this.#lanes.get(ws) ?? Promise.resolve()).then(f, f);
    this.#lanes.set(ws, run.catch(() => undefined));
    return run;
  }

  // ── what is kept ──

  async #state(ws: string): Promise<Kept & { fresh: boolean }> {
    const had = this.#kept.get(ws);
    if (had) return { ...had, fresh: false };
    let kept: Kept | null = null;
    try {
      const raw = JSON.parse(await readFile(join(this.#root(), `${ws}.json`), "utf8"));
      const files: Record<string, Rec> = {};
      for (const [path, r] of Object.entries(isObject(raw?.files) ? raw.files : {})) {
        const rec = recOf(r);
        if (rec !== null && memoryPath(path)) files[path] = rec;
      }
      kept = { clock: Number.isSafeInteger(raw?.clock) ? raw.clock : 0, files, ...(typeof raw?.dir === "string" ? { dir: raw.dir } : {}) };
    } catch {}
    const fresh = kept === null;
    kept ??= { clock: 0, files: {} };
    this.#kept.set(ws, kept);
    return { ...kept, fresh };
  }

  #save(ws: string): void {
    const kept = this.#kept.get(ws);
    if (!kept) return;
    let file = this.#files.get(ws);
    if (!file) this.#files.set(ws, (file = new PrivateFile(join(this.#root(), `${ws}.json`))));
    void file.write(JSON.stringify(kept)).catch((e) => log.warn("memory", "the memory's records not written", { workspace: ws, error: (e as Error).message }));
  }

  /// Once what was kept is written (tests).
  async written(): Promise<void> {
    await Promise.all([...this.#lanes.values()]);
    await Promise.all([...this.#files.values()].map((f) => f.written()));
  }

  #tick(ws: string, atLeast = 0): number {
    const kept = this.#kept.get(ws)!;
    kept.clock = Math.max(kept.clock + 1, this.#time.now(), atLeast);
    return kept.clock;
  }

  #blob(hash: string): string {
    return join(this.#root(), "blobs", hash);
  }

  async #content(hash: string): Promise<Buffer | null> {
    if (hash === "") return null;
    try {
      const bytes = await readFile(this.#blob(hash));
      return sha(bytes) === hash ? bytes : null;
    } catch {
      return null;
    }
  }

  /// `bytes`, of version `hash`, kept unless they are already.
  async #keepBlob(hash: string, bytes: Buffer): Promise<void> {
    try {
      await lstat(this.#blob(hash));
    } catch {
      await writePrivateSoon(this.#blob(hash), bytes);
    }
  }

  /// A version's bytes to write: what a peer brought, else what blobs/ keeps of it (the program read it or made it
  /// there); null when neither has it.
  async #bytes(hash: string, given: Map<string, Buffer>): Promise<Buffer | null> {
    return given.get(hash) ?? (await readFile(this.#blob(hash)).catch(() => null));
  }

  // ── the files as they are ──

  /// The memory's files in `dir` as they are now, in the order they were read, those changed since the station kept
  /// them kept in blobs/, and the skills that are not shared as they are (too large, a link): their records stay as they
  /// were. Read by the program (stillfail-pion `scan`, as test/reference/memory-merge.ts `readMemory`).
  async #read(dir: string, kept: Record<string, Rec>): Promise<{ files: Map<string, Found>; held: Set<string> }> {
    const answer = await this.#program.ask<{ files: Found[]; held: string[] }>("scan", {
      dir, blobs: join(this.#root(), "blobs"), kept: Object.fromEntries(Object.entries(kept).map(([p, r]) => [p, r.hash])),
      builtin: [...BUILTIN], skipped: [...SKIPPED], fileMost: FILE_MOST, skillMost: SKILL_MOST, skillFiles: SKILL_FILES,
    });
    return { files: new Map(answer.files.map((f) => [f.path, f])), held: new Set(answer.held) };
  }

  /// Records made of what changed in `ws`'s files since the last look (whether any did).
  async #look(ws: string): Promise<boolean> {
    const state = await this.#state(ws);
    const kept = this.#kept.get(ws)!;
    const me = this.#me;
    if (me === "") return false;
    const dir = await this.#home(ws);
    // (files of another workspace's where this one's now are: none of them its own, not even as it had them before)
    const fresh = !(await this.#placed(ws, dir, state.fresh)) && state.fresh;
    const { files, held } = await this.#read(dir, kept.files);
    const isHeld = (path: string) => held.has(path) || [...held].some((h) => h.endsWith("/") && path.startsWith(h));
    let changed = false;
    let projectsChanged = false;
    for (const [path, f] of files) {
      const hash = f.hash;
      const rec = kept.files[path];
      if (rec?.hash === hash) continue;
      if (rec === undefined && path === "MEMORY.md" && f.empty === true) continue;
      // What it had before the memory was shared (its first look) goes as when it was last changed; anything after, as now.
      const origin = fresh && rec === undefined;
      const at = origin ? this.#tick(ws, f.mtime) : this.#tick(ws, rec === undefined ? 0 : rec.at + 1);
      kept.files[path] = { hash, at, by: me, prev: rec === undefined ? [] : after(rec, []), size: f.size, mode: f.mode, ...(origin ? { origin: true as const } : {}) };
      changed = true;
      if (path === PROJECTS_INFO_PATH && !origin) projectsChanged = true;
    }
    for (const [path, rec] of Object.entries(kept.files)) {
      if (rec.hash === "" || files.has(path) || isHeld(path)) continue;
      kept.files[path] = { hash: "", at: this.#tick(ws, rec.at + 1), by: me, prev: after(rec, []), size: 0, mode: rec.mode };
      changed = true;
      if (path === PROJECTS_INFO_PATH) projectsChanged = true;
    }
    if (await this.#mend(ws)) changed = true;
    if (changed || state.fresh) this.#save(ws);
    if (projectsChanged) this.#deps.onProjectsChanged?.(ws);
    return changed;
  }

  /// `ws`'s files brought to `dir` where they were last looked at elsewhere: the station's home workspace changed
  /// (cloud/state.ts `succeed`, an enrolment anew), so the agents' home or workspaces/<id> is `ws`'s now and holds
  /// another workspace's files, or none. Nothing there is taken for an edit or a deletion of `ws`'s: what is not of
  /// `ws`'s records is moved aside (share/memory/aside/), and `ws`'s records are written there from what blobs/ keeps
  /// (one that cannot be is forgotten, for the other stations to bring again). The same where `ws` is looked at the
  /// first time in a directory another workspace's records say is theirs. Whether it was so.
  async #placed(ws: string, dir: string, fresh: boolean): Promise<boolean> {
    const kept = this.#kept.get(ws)!;
    const at = this.#at(dir);
    if (kept.dir === at) return false;
    const was = kept.dir;
    // (records from before `dir` was kept were made here)
    if (was === undefined && !(fresh && (await this.#claimed(ws, at)))) {
      kept.dir = at;
      if (!fresh) this.#save(ws);
      return false;
    }
    const aside = join(this.#root(), "aside", `${ws}-${this.#time.now()}`);
    let moved = 0;
    let lost = 0;
    // (cut short, what is kept here let go of: read again at the next look as it was before it, the move done again)
    try {
      const { files, held } = await this.#read(dir, kept.files);
      for (const [path, f] of files) {
        if (f.empty === true || kept.files[path]?.hash === f.hash) continue;
        const full = join(dir, ...path.split("/"));
        // (a MEMORY.md of nothing yet, sessions/agent-home.ts's: written over)
        if (path === "MEMORY.md" && EMPTY.has(((await readFile(full).catch(() => null))?.toString("utf8") ?? "\0").trim())) continue;
        await mkdir(dirname(join(aside, path)), { recursive: true });
        await renameRetrying(full, join(aside, ...path.split("/")));
        moved++;
        for (let d = dirname(full); path.startsWith("skills/") && d.length > join(dir, "skills").length; d = dirname(d)) {
          if (!(await rmdir(d).then(() => true, () => false))) break;
        }
      }
      for (const [path, rec] of Object.entries(kept.files)) {
        if (rec.hash === "" || files.get(path)?.hash === rec.hash) continue;
        const old = was === undefined ? null : await readFile(join(this.#deps.agentHome(), ...was.split("/"), ...path.split("/"))).catch(() => null);
        const content = (await this.#content(rec.hash)) ?? (old !== null && sha(old) === rec.hash ? old : null);
        if (content === null || held.has(path) || [...held].some((h) => h.endsWith("/") && path.startsWith(h))) {
          delete kept.files[path];
          lost++;
          continue;
        }
        const full = join(dir, ...path.split("/"));
        await mkdir(dirname(full), { recursive: true });
        const tmp = `${full}.${process.pid}.memory-tmp`;
        try {
          await writeFile(tmp, content, { mode: rec.mode });
          await chmod(tmp, rec.mode);
          await renameRetrying(tmp, full);
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => {});
          throw error;
        }
        await this.#keepBlob(rec.hash, content);
      }
    } catch (error) {
      this.#kept.delete(ws);
      throw error;
    }
    // (where it is now only once all of it is there: one cut short is brought again at the next look)
    kept.dir = at;
    this.#mendedClean.delete(ws);
    this.#save(ws);
    log.info("memory", "the memory's files brought to where the workspace's now are", { workspace: ws, from: was ?? null, to: at, aside: moved === 0 ? null : aside, forgotten: lost });
    return true;
  }

  /// Where `dir` is in the agents' home, as `Kept.dir` says it.
  #at(dir: string): string {
    return relative(this.#deps.agentHome(), dir).split(sep).join("/");
  }

  /// Whether another workspace's records say `at` of the agents' home is where its files are.
  async #claimed(ws: string, at: string): Promise<boolean> {
    let names: string[] = [];
    try {
      names = await readdir(this.#root());
    } catch {
      return false;
    }
    for (const name of names) {
      const other = name.endsWith(".json") ? name.slice(0, -".json".length) : null;
      if (other === null || other === ws) continue;
      const dir = this.#kept.has(other)
        ? this.#kept.get(other)!.dir
        : await readFile(join(this.#root(), name), "utf8").then((t) => JSON.parse(t)?.dir, () => undefined);
      if (dir === at) return true;
    }
    return false;
  }

  /// Runs `#look(ws)` unless a look started strictly after `needAfter` already completed cleanly for `ws`.
  async #lookFresh(ws: string, needAfter: number): Promise<boolean> {
    if (this.#kept.has(ws) && (this.#lookCompleted.get(ws) ?? 0) > needAfter) return false;
    const ticket = ++this.#lookTicket;
    const changed = await this.#look(ws);
    if (this.#me !== "") this.#lookCompleted.set(ws, ticket);
    return changed;
  }

  /// What stations of 0.1.9133 to 0.1.9168 left of skills kept apart, mended as each looks, each station alike: two or
  /// more kept apart from one skill with one body (a station had taken another's copy first and named it for itself,
  /// `stillfail-MBA` beside `stillfail-Mini1`) come to one, the one named for the station whose record it is (else the
  /// first by name), the others deleted as an agent would delete them; and a file only its owner reads that was moved
  /// into one kept apart is put back beside the skill it came from as well (where what is outside the station reads it).
  async #mend(ws: string): Promise<boolean> {
    const kept = this.#kept.get(ws)!;
    // Skills kept apart: `<base>-<tag>` whose front matter names it so and says `[<station>]` of that tag (each
    // SKILL.md read by the program: stillfail-pion `asides`).
    const skills: { skill: string; hash: string; author: string }[] = [];
    for (const [path, rec] of Object.entries(kept.files)) {
      const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
      if (m === null || rec.hash === "") continue;
      skills.push({ skill: m[1]!, hash: rec.hash, author: this.#nameOf(ws, rec.by) });
    }
    if (skills.length === 0) {
      this.#mendedClean.set(ws, "");
      return false;
    }
    const sig = skills.map((s) => `${s.skill}\0${s.hash}\0${s.author}`).sort().join("\n");
    if (this.#mendedClean.get(ws) === sig) return false;
    const aside = (await this.#program.ask<{ asides: { skill: string; base: string; tag: string; author: string; body: string }[] }>("asides", { blobs: join(this.#root(), "blobs"), skills })).asides;
    if (aside.length === 0) {
      this.#mendedClean.set(ws, sig);
      return false;
    }
    this.#mendedClean.delete(ws);
    let changed = false;
    const gone = new Set<string>();
    const groups = new Map<string, typeof aside>();
    for (const a of aside) groups.set(`${a.base}\0${a.body}`, [...(groups.get(`${a.base}\0${a.body}`) ?? []), a]);
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((x, y) => Number(y.tag === y.author) - Number(x.tag === x.author) || (x.skill < y.skill ? -1 : 1));
      for (const extra of group.slice(1)) {
        for (const [path, r] of Object.entries(kept.files)) {
          if (!path.startsWith(`skills/${extra.skill}/`) || r.hash === "") continue;
          if (await this.#write(ws, path, { hash: "", at: this.#tick(ws, r.at + 1), by: this.#me, prev: after(r, []), size: 0, mode: r.mode }, null)) changed = true;
        }
        gone.add(extra.skill);
        log.info("memory", "a skill kept apart twice made one", { workspace: ws, kept: group[0]!.skill, gone: extra.skill });
      }
    }
    for (const a of aside) {
      if (gone.has(a.skill)) continue;
      const from = join(await this.#home(ws), "skills", a.skill);
      const to = join(await this.#home(ws), "skills", a.base);
      try {
        if (!(await lstat(to)).isDirectory()) continue;
      } catch {
        continue;
      }
      let entries: Dirent[] = [];
      try {
        entries = await readdir(from, { withFileTypes: true });
      } catch {}
      for (const e of entries) {
        if (!e.isFile()) continue;
        const st = await lstat(join(from, e.name));
        if (!own(st.mode)) continue;
        try {
          await lstat(join(to, e.name));
          continue;
        } catch {}
        await copyFile(join(from, e.name), join(to, e.name)).then(() => chmod(join(to, e.name), st.mode & 0o777)).catch((err) => log.warn("memory", "a file of a skill kept apart not put back", { skill: a.skill, file: e.name, error: (err as Error).message }));
      }
    }
    return changed;
  }

  /// `rec`'s version of `path` written in `ws`'s files (deleted where it is), unless the file changed since the last look
  /// (an edit not yet looked at: it is looked at first, and merged). Whether it was.
  async #write(ws: string, path: string, rec: Rec, content: Buffer | null): Promise<boolean> {
    const dir = await this.#home(ws);
    const full = join(dir, ...path.split("/"));
    const run = async (): Promise<boolean> => {
      const kept = this.#kept.get(ws)!;
      // (the home workspace changed since the last look: its files are brought where they now are first)
      if (kept.dir !== undefined && kept.dir !== this.#at(dir)) {
        this.#again(ws);
        return false;
      }
      const parts = path.split("/");
      // A skill this station has as a link (a deployment's, one borrowed from a share) stays as it is: the record is kept.
      if (parts[0] === "skills") {
        try {
          if ((await lstat(join(dir, "skills", parts[1]!))).isSymbolicLink()) {
            kept.files[path] = rec;
            return true;
          }
        } catch {}
      }
      // Never overwrite or delete a file that is currently owner-only private (0600/0700), even if it was shared earlier.
      // Exempt MEMORY.md so legacy 0600 MEMORY.md continues to merge and widen to 0644 as before.
      if (path !== "MEMORY.md") {
        const curStat = await lstat(full).catch(() => null);
        if (curStat !== null && curStat.isFile() && own(curStat.mode)) {
          return false;
        }
      }
      const nowHash = (await this.#program.ask<{ hash: string | null }>("hash", { path: full })).hash ?? "";
      const was = kept.files[path];
      // (a MEMORY.md of nothing yet is read only where it may be one: no record of it, something there)
      const empty = async () => EMPTY.has(((await readFile(full).catch(() => null))?.toString("utf8") ?? "\0").trim());
      if (nowHash !== (was?.hash ?? "") && !(was === undefined && path === "MEMORY.md" && nowHash !== "" && (await empty()))) {
        // Edited here since it was looked at: looked at again (and merged, made beside it) before anything is written.
        this.#again(ws);
        return false;
      }
      if (content === null) {
        await unlink(full).catch(() => undefined);
        // Its directories, emptied, go too (up to the skill's).
        for (let d = dirname(full); parts[0] === "skills" && d.length > join(dir, "skills").length; d = dirname(d)) {
          if (!(await rmdir(d).then(() => true, () => false))) break;
        }
      } else {
        await mkdir(dirname(full), { recursive: true });
        const tmp = `${full}.${process.pid}.memory-tmp`;
        try {
          await writeFile(tmp, content, { mode: rec.mode });
          await chmod(tmp, rec.mode);
          await renameRetrying(tmp, full);
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => {});
          throw error;
        }
        await this.#keepBlob(rec.hash, content);
      }
      if (/^skills\/[^/]+\/SKILL\.md$/.test(path)) this.#mendedClean.delete(ws);
      kept.files[path] = rec;
      return true;
    };
    return path === PROJECTS_INFO_PATH ? withProjectsFileLock(full, run) : run();
  }

  /// What another station said of `ws`'s files taken here: each version that comes after this one's written, each made
  /// beside it merged. `given`: the versions' content it brought. Whether anything here changed.
  async #take(ws: string, theirs: Record<string, Rec>, given: Map<string, Buffer>): Promise<boolean> {
    const kept = this.#kept.get(ws)!;
    let changed = await this.#apart(ws, theirs, given);
    let projectsUpdated = false;
    for (const [path, rec] of Object.entries(theirs)) {
      const mine = kept.files[path];
      // Short-circuit guaranteed Keep decisions locally (matching stillfail-pion) so syncing workspaces with
      // hundreds of unchanged skills does not issue a serial stdio IPC round-trip per file.
      if (mine !== undefined && (mine.hash === rec.hash ? !newer(rec, mine) : descends(mine, rec))) continue;
      // What it brought of the versions this decision may read (the rest are blobs/'s), and the stations' names.
      const brought: Record<string, string> = {};
      for (const h of new Set([rec.hash, ...rec.prev, ...history(mine ?? rec)])) {
        const b = given.get(h);
        if (b !== undefined) brought[h] = b.toString("hex");
      }
      const names: Record<string, string> = { [rec.by]: this.#nameOf(ws, rec.by), ...(mine ? { [mine.by]: this.#nameOf(ws, mine.by) } : {}) };
      const outcome = await this.#program.ask<Outcome>("decide", { path, mine: mine ?? null, theirs: rec, names, given: brought, blobs: join(this.#root(), "blobs"), prevMost: PREV_MOST });
      if (outcome.kind === "keep") continue;
      if (outcome.kind === "take") {
        // (`content`: the program found it, brought or kept, as what it is)
        const content = rec.hash === "" || !outcome.content ? null : await this.#bytes(rec.hash, given);
        if (rec.hash !== "" && content === null) continue;
        if (kept.files[path]?.hash === rec.hash) kept.files[path] = rec;
        else if (!(await this.#write(ws, path, rec, content))) continue;
        kept.clock = Math.max(kept.clock, rec.at);
        changed = true;
        if (path === PROJECTS_INFO_PATH) projectsUpdated = true;
        continue;
      }
      const content = await this.#bytes(outcome.rec.hash, given);
      if (content === null) continue;
      if (!(await this.#write(ws, path, outcome.rec, content))) continue;
      kept.clock = Math.max(kept.clock, outcome.rec.at);
      const beside = outcome.beside !== null && memoryPath(outcome.beside.path) ? outcome.beside : null;
      if (beside !== null && kept.files[beside.path]?.hash !== beside.rec.hash) {
        const lc = await this.#bytes(beside.rec.hash, given);
        if (lc !== null) await this.#write(ws, beside.path, beside.rec, lc);
      }
      log.info("memory", "a file of the memory made apart merged", { workspace: ws, path, beside: beside?.path ?? null });
      changed = true;
      if (path === PROJECTS_INFO_PATH) projectsUpdated = true;
    }
    if (changed) this.#save(ws);
    if (projectsUpdated) this.#deps.onProjectsChanged?.(ws);
    return changed;
  }

  /// Skills two stations each had before the memory was shared, of one name and nothing alike (Mini1's `stillfail` its
  /// own machine's, ccvm's the project's): not merged, the smaller (the station of the lesser id, of two alike) kept as
  /// a skill of its own, `<name>-<station>`, its SKILL.md saying so. Each station comes to the same: the one whose
  /// skill it is moves its own aside and takes the other's; the other leaves its own and takes the moved one beside it.
  /// Their records of the name are taken out of `theirs` where this station's stays. Whether anything here changed.
  async #apart(ws: string, theirs: Record<string, Rec>, given: Map<string, Buffer>): Promise<boolean> {
    const kept = this.#kept.get(ws)!;
    const me = this.#me;
    const skillsOf = (files: Record<string, Rec>) => {
      const out = new Map<string, [string, Rec][]>();
      for (const [path, r] of Object.entries(files)) {
        const parts = path.split("/");
        if (parts[0] !== "skills" || r.hash === "") continue;
        out.set(parts[1]!, [...(out.get(parts[1]!) ?? []), [path, r]]);
      }
      return out;
    };
    const mineBy = skillsOf(kept.files);
    let changed = false;
    for (const [name, their] of skillsOf(theirs)) {
      const mine = mineBy.get(name);
      if (mine === undefined) continue;
      const skillMd = `skills/${name}/SKILL.md`;
      const ms = kept.files[skillMd];
      const ts = theirs[skillMd];
      if (!ms || !ts || ms.hash === ts.hash || [...mine, ...their].some(([, r]) => r.origin !== true)) continue;
      if (history(ms).some((h) => history(ts).includes(h))) continue;
      // One skill each kept on (copied once, edited on both since): merged file by file, not kept apart.
      const tb = given.get(ts.hash);
      const { alike } = await this.#program.ask<{ alike: boolean | null }>("alikeKept", { blobs: join(this.#root(), "blobs"), a: ms.hash, b: ts.hash, given: tb === undefined ? {} : { [ts.hash]: tb.toString("hex") } });
      if (alike !== false) continue;
      const size = (files: [string, Rec][]) => files.reduce((n, [, r]) => n + r.size, 0);
      const [sm, st] = [size(mine), size(their)];
      const mineAside = sm !== st ? sm < st : me < ts.by;
      // Named for the station that made it, not the one keeping it (a station that took another's copy first).
      const owner = (mineAside ? ms : ts).by;
      const aside = `${name}-${(await this.#program.ask<{ tags: string[] }>("tags", { names: [this.#nameOf(ws, owner)] })).tags[0]}`;
      if (!portableName(aside) || BUILTIN.has(aside)) continue;
      const moved: [string, Rec, Buffer][] = [];
      for (const [path, r] of mineAside ? mine : their) {
        const content = mineAside ? await this.#content(r.hash) : (given.get(r.hash) ?? (await this.#content(r.hash)));
        if (content === null) {
          moved.length = 0;
          break;
        }
        const to = `skills/${aside}/${path.slice(`skills/${name}/`.length)}`;
        const bytes = path === skillMd ? asideSkill(content, aside, this.#nameOf(ws, owner)) : content;
        moved.push([to, { hash: sha(bytes), at: r.at, by: r.by, prev: [], size: bytes.length, mode: r.mode, origin: true }, bytes]);
      }
      if (moved.length === 0) continue;
      for (const [to, r, bytes] of moved) if (kept.files[to]?.hash !== r.hash && !(await this.#write(ws, to, r, bytes))) return changed;
      if (mineAside) {
        // Its own moved aside: gone from under the name with no record of it, for the other's to come in as new.
        for (const [path, r] of mine) if (await this.#write(ws, path, { ...r, hash: "" }, null)) delete kept.files[path];
        await this.#copyRest(ws, name, aside);
      } else for (const [path] of their) delete theirs[path];
      log.info("memory", "two skills of one name kept apart", { workspace: ws, skill: name, aside });
      changed = true;
    }
    return changed;
  }

  /// What is left of skill `name` here once its shared files moved aside (a file only its owner reads, which never
  /// leaves this machine): copied beside them, where the skill says it is, and left where it was too, since what is
  /// outside the station may read it there (Mini1's release job reads `skills/stillfail/station-update-host`).
  async #copyRest(ws: string, name: string, aside: string): Promise<void> {
    const from = join(await this.#home(ws), "skills", name);
    const to = join(await this.#home(ws), "skills", aside);
    const walk = async (rel: string): Promise<void> => {
      let entries: Dirent[] = [];
      try {
        entries = await readdir(join(from, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const sub = rel === "" ? e.name : join(rel, e.name);
        if (e.isDirectory()) await walk(sub);
        else if (e.isFile()) {
          try {
            await lstat(join(to, sub));
            continue;
          } catch {}
          await mkdir(dirname(join(to, sub)), { recursive: true });
          try {
            await copyFile(join(from, sub), join(to, sub));
            await chmod(join(to, sub), (await lstat(join(from, sub))).mode & 0o777);
          } catch (err) {
            log.warn("memory", "a file of a skill kept apart not copied beside it", { skill: name, file: sub, error: (err as Error).message });
          }
        }
      }
    };
    await walk("");
  }

  // ── a person's edit ──

  /// The workspace a page's write is of (null: the home workspace's), refused while the station stops or is not enrolled.
  #pageWorkspace(workspace: string | null): string {
    if (this.#stopped) throw new Refused(503, "station stopping");
    const ws = workspace ?? this.#deps.cloud.home();
    if (ws === null) throw new Refused(503, "station not enrolled");
    return ws;
  }

  /// In `ws`'s lane, before a page's write: no link on the way to its files (not to the agents' home nor a joined
  /// workspace's, looked at before anything there is made or read), and the files where they now are (#placed: a home
  /// workspace changed since the last look), so what is written is not taken for another workspace's and moved aside
  /// after. Where its files are.
  async #pageHome(ws: string): Promise<string> {
    const agentHome = this.#deps.agentHome();
    const homePath = workspaceAgentHomePath(agentHome, ws, this.#deps.cloud.home());
    const outer = homePath === agentHome ? [agentHome] : [agentHome, join(agentHome, "workspaces"), homePath];
    for (const d of outer) {
      const st = await lstat(d).catch(() => null);
      if (st !== null && (st.isSymbolicLink() || !st.isDirectory())) throw new Refused(403, "the memory's directory is a link");
    }
    await this.#lookFresh(ws, this.#lookTicket);
    return this.#home(ws);
  }

  /// `skills/` and skill `skill`'s directory in `home`, each there and no link (a borrowed skill, one a deployment
  /// linked, one leading out of the home): refused with 404 for one not there.
  async #skillDirs(home: string, skill: string): Promise<string> {
    const dirs = [home, join(home, "skills"), join(home, "skills", skill)];
    for (const [i, d] of dirs.entries()) {
      const st = await lstat(d).catch(() => null);
      if (st === null) throw new Refused(404, i === dirs.length - 1 ? "no such skill" : "no skills here");
      if (st.isSymbolicLink() || !st.isDirectory()) throw codedRefusal(403, "a linked skill is edited where it is kept", "station.refused.memory.linkedSkill");
    }
    return dirs[2]!;
  }

  /// After a page's write in `ws`'s lane: looked at at once, its record written before the answer (the next GET /memory
  /// says who changed it), and the other stations brought level without waiting for the watch.
  async #pageWritten(ws: string): Promise<void> {
    await this.#lookFresh(ws, this.#lookTicket);
    await this.#files.get(ws)?.written();
    queueMicrotask(() => this.#lookAll());
  }

  /// What a person wrote of workspace `ws`'s memory from a page (PUT /memory; null `ws`: the home workspace's):
  /// `MEMORY.md` or a Markdown file of a team skill this station keeps as its own (not a link: a borrowed skill is
  /// edited where it is shared from). `baseHash`: the SHA-256 of the version the person edited (that of nothing for a
  /// file not there yet), refused with 409 where the file changed since; none writes over whatever is there.
  /// `resolveConflict`: a copy kept beside the skill's SKILL.md (`path`) the write settles, deleted once it is written
  /// (never where the write is refused; one gone meanwhile is no matter). Looked at at once, so the other stations are
  /// brought level without waiting for the watch.
  async edit(workspace: string | null, path: unknown, text: unknown, baseHash: unknown, resolveConflict?: unknown): Promise<{ hash: string; size: number }> {
    const ws = this.#pageWorkspace(workspace);
    if (!editablePath(path)) throw new Refused(400, "not a file of the memory a person edits");
    if (typeof text !== "string") throw new Refused(400, "text must be a string");
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > FILE_MOST) throw codedRefusal(413, `a file of the memory is at most ${FILE_MOST} bytes`, "station.refused.memory.tooLarge", { most: FILE_MOST });
    if (baseHash !== undefined && baseHash !== null && (typeof baseHash !== "string" || (baseHash !== "" && !HEX64.test(baseHash)))) throw new Refused(400, "baseHash must be a SHA-256");
    const base = typeof baseHash === "string" ? (baseHash === "" ? sha(Buffer.alloc(0)) : baseHash) : null;
    let settles: string | null = null;
    if (resolveConflict !== undefined && resolveConflict !== null) {
      if (!conflictPath(resolveConflict) || path !== `skills/${resolveConflict.split("/")[1]}/SKILL.md`) throw new Refused(400, "resolveConflict must be a copy kept beside the SKILL.md written");
      settles = resolveConflict;
    }
    return this.#lane(ws, async () => {
      const home = await this.#pageHome(ws);
      const parts = path.split("/");
      if (parts.length > 1) await this.#skillDirs(home, parts[1]!);
      else {
        const st = await lstat(home).catch(() => null);
        if (st !== null && (st.isSymbolicLink() || !st.isDirectory())) throw codedRefusal(403, "a linked skill is edited where it is kept", "station.refused.memory.linkedSkill");
      }
      const full = join(home, ...parts);
      const now = await lstat(full).catch(() => null);
      if (now !== null && (now.isSymbolicLink() || !now.isFile())) throw new Refused(403, "not a plain file");
      // (a file only its owner reads stays this machine's: never widened to be shared)
      if (now !== null && own(now.mode)) throw codedRefusal(403, "a private file of this station's", "station.refused.memory.privateFile");
      const copy = settles === null ? null : join(home, ...settles.split("/"));
      if (copy !== null) {
        const st = await lstat(copy).catch(() => null);
        if (st !== null && (st.isSymbolicLink() || !st.isFile())) throw new Refused(403, "not a plain file");
        if (st !== null && own(st.mode)) throw codedRefusal(403, "a private file of this station's", "station.refused.memory.privateFile");
      }
      if (base !== null && !(await sameAs(full, now !== null, base, path === "MEMORY.md"))) throw codedRefusal(409, "the file changed since it was read", "station.refused.memory.changed");
      await mkdir(dirname(full), { recursive: true });
      await writeShared(full, bytes);
      // (the copy it settles gone with it: one gone meanwhile leaves the write as it is)
      if (copy !== null) await unlink(copy).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
      await this.#pageWritten(ws);
      return { hash: sha(bytes), size: bytes.length };
    });
  }

  /// A team skill a person made from a page (POST /memory) in workspace `ws` (null: the home workspace's): `name` its
  /// directory's (skillName), `text` its SKILL.md, written 0644. Refused with 409 where something of that name is there
  /// already (a skill, a link, a file; its name in another case too), never written over. Looked at at once, so the
  /// other stations have it without waiting for the watch.
  async create(workspace: string | null, name: unknown, text: unknown): Promise<{ path: string; hash: string; size: number }> {
    const ws = this.#pageWorkspace(workspace);
    if (!skillName(name)) throw new Refused(400, "not a name of a skill a person makes");
    if (typeof text !== "string") throw new Refused(400, "text must be a string");
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > FILE_MOST) throw codedRefusal(413, `a file of the memory is at most ${FILE_MOST} bytes`, "station.refused.memory.tooLarge", { most: FILE_MOST });
    return this.#lane(ws, async () => {
      const home = await this.#pageHome(ws);
      for (const d of [home, join(home, "skills")]) {
        const st = await lstat(d).catch(() => null);
        if (st !== null && (st.isSymbolicLink() || !st.isDirectory())) throw codedRefusal(403, "a linked skill is edited where it is kept", "station.refused.memory.linkedSkill");
      }
      const skills = join(home, "skills");
      const lower = name.toLowerCase();
      const had = await readdir(skills).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return [] as string[]; throw e; });
      if (had.some((n) => n.toLowerCase() === lower)) throw codedRefusal(409, "a skill of that name is there already", "station.refused.memory.exists");
      await mkdir(skills, { recursive: true });
      const dir = join(skills, name);
      await mkdir(dir, { mode: 0o755 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "EEXIST") throw codedRefusal(409, "a skill of that name is there already", "station.refused.memory.exists");
        throw e;
      });
      try {
        await writeShared(join(dir, "SKILL.md"), bytes);
      } catch (error) {
        await rmdir(dir).catch(() => {});
        throw error;
      }
      await this.#pageWritten(ws);
      return { path: `skills/${name}/SKILL.md`, hash: sha(bytes), size: bytes.length };
    });
  }

  /// What a person deleted of workspace `ws`'s memory from a page (DELETE /memory; null `ws`: the home workspace's): a
  /// team skill whole (`skills/<name>`), or a copy kept beside its SKILL.md (conflictPath; `baseHash` the version the
  /// person read, refused with 409 where it changed since). Never a link nor through one (a borrowed skill is deleted
  /// where it is kept), never a file only this station's owner reads (a key kept in a skill), never a skill this
  /// station shares (stopped first); MEMORY.md never. Looked at at once: each of its files a deletion the other stations
  /// take, so none of them brings it back.
  async remove(workspace: string | null, path: unknown, baseHash: unknown): Promise<void> {
    const ws = this.#pageWorkspace(workspace);
    const parts = typeof path === "string" ? path.split("/") : [];
    const whole = parts.length === 2 && parts[0] === "skills" && skillName(parts[1]);
    if (!whole && !conflictPath(path)) throw new Refused(400, "not a part of the memory a person deletes");
    if (baseHash !== undefined && baseHash !== null && (whole || typeof baseHash !== "string" || !HEX64.test(baseHash))) throw new Refused(400, "baseHash must be a SHA-256 of the file");
    const base = typeof baseHash === "string" ? baseHash : null;
    const skill = parts[1]!;
    return this.#lane(ws, async () => {
      const home = await this.#pageHome(ws);
      const dir = await this.#skillDirs(home, skill);
      if (whole) {
        if (ws === this.#deps.cloud.home() && this.#deps.sharedSkill?.(skill) === true) throw codedRefusal(409, "a skill shared from this station is deleted once its sharing stopped", "station.refused.memory.sharedSkill");
        const held = await heldIn(dir);
        if (held === "link") throw codedRefusal(403, "a linked skill is edited where it is kept", "station.refused.memory.linkedSkill");
        if (held === "private") throw codedRefusal(403, "a private file of this station's", "station.refused.memory.privateFile");
        if (held === "odd") throw new Refused(403, "not a plain file");
        await rm(dir, { recursive: true });
      } else {
        const full = join(dir, parts[2]!);
        const now = await lstat(full).catch(() => null);
        if (now === null) throw new Refused(404, "no such file");
        if (now.isSymbolicLink() || !now.isFile()) throw new Refused(403, "not a plain file");
        if (own(now.mode)) throw codedRefusal(403, "a private file of this station's", "station.refused.memory.privateFile");
        if (base !== null && !(await sameAs(full, true, base, false))) throw codedRefusal(409, "the file changed since it was read", "station.refused.memory.changed");
        await unlink(full);
      }
      await this.#pageWritten(ws);
    });
  }

  // ── between the stations ──

  /// A peer's `memory.*` request in workspace `ws` (the transport checked it is of it).
  async handle(_peer: string, request: Json, ws: string | undefined): Promise<Json> {
    if (!ws || this.#deps.cloud.membership(ws) === null) throw new Error("not a workspace of this station's");
    switch (request?.method) {
      case "memory.get": {
        const needAfter = this.#lookTicket;
        return this.#lane(ws, async () => {
          await this.#lookFresh(ws, needAfter);
          return { files: { ...this.#kept.get(ws)!.files }, supports: [PROJECTS_INFO_PATH] };
        });
      }
      case "memory.blobs": {
        const out: Record<string, string> = {};
        let bytes = 0;
        for (const h of Array.isArray(request.hashes) ? request.hashes : []) {
          if (typeof h !== "string" || !HEX64.test(h) || bytes > BATCH_BYTES) continue;
          // Only what a record of this workspace names: nothing of another's.
          if (!Object.values(this.#kept.get(ws)?.files ?? {}).some((r) => r.hash === h || r.prev.includes(h))) continue;
          const c = await this.#content(h);
          if (c !== null) (out[h] = c.toString("base64")), (bytes += c.length);
        }
        return { blobs: out };
      }
      case "memory.put": {
        const needAfter = this.#lookTicket;
        return this.#lane(ws, async () => {
          await this.#lookFresh(ws, needAfter);
          const theirs: Record<string, Rec> = {};
          for (const [path, raw] of Object.entries(isObject(request.files) ? request.files : {})) {
            const rec = recOf(raw);
            if (rec === null) throw new Error("a malformed record of the memory");
            // Gracefully skip unknown future extension paths so newer peers do not stall sync.
            if (!memoryPath(path)) continue;
            theirs[path] = rec;
          }
          const given = new Map<string, Buffer>();
          for (const [h, b64] of Object.entries(isObject(request.blobs) ? request.blobs : {})) {
            const bytes = Buffer.from(String(b64), "base64");
            if (sha(bytes) === h) given.set(h, bytes);
          }
          if (await this.#take(ws, theirs, given)) {
            if (await this.#mend(ws)) this.#save(ws);
            // Propagate newly taken records to other peers without queuing a redundant full-disk rescan
            // (any concurrent local edit noticed during `#write` already queued `#again(ws)`).
            queueMicrotask(() => this.#lookAll());
          }
          return { taken: true };
        });
      }
    }
    throw new Error("unknown memory method");
  }

  /// Snapshot what `peer` lacks of this station's records in `ws` and the synced word (called inside `#lane`).
  #snapshotToGive(ws: string, theirs: Record<string, Rec>, peerSupportsProjects: boolean): { give: [string, Rec][]; synced: string } {
    // Only send PROJECTS.jsonl to peers that advertise support (or already carry it) so older stations keep syncing MEMORY.md & skills.
    const files = this.#kept.get(ws)!.files;
    const give: [string, Rec][] = Object.entries(files).filter(([path, r]) => {
      if (r.size > FILE_MOST) return false;
      if (path === PROJECTS_INFO_PATH && !peerSupportsProjects) return false;
      const t = theirs[path];
      return t === undefined || (t.hash !== r.hash && !descends(t, r));
    });
    return { give, synced: this.#word(ws) };
  }

  /// Brings `peer` and this station level in `ws`: what it has that comes after or beside this station's taken here,
  /// then what this station has that it lacks given it.
  /// Answers the word of this station's records it gave from: one looked at while `memory.put` was under way is not
  /// counted as given.
  async #level(peer: string, ws: string): Promise<string> {
    const ask = this.#deps.ask;
    const got: Json = await ask(peer, ws, { method: "memory.get" });
    const theirs: Record<string, Rec> = {};
    for (const [path, raw] of Object.entries(isObject(got?.files) ? got.files : {})) {
      const rec = recOf(raw);
      if (rec !== null && memoryPath(path)) theirs[path] = rec;
    }
    const peerSupportsProjects = (Array.isArray(got?.supports) && got.supports.includes(PROJECTS_INFO_PATH)) || Object.prototype.hasOwnProperty.call(theirs, PROJECTS_INFO_PATH);
    const needAfter1 = this.#lookTicket;
    const phase1 = await this.#lane(ws, async () => {
      await this.#lookFresh(ws, needAfter1);
      const kept = this.#kept.get(ws)!;
      // Their versions this station has not: checked locally before fetching over the mesh outside `#lane`.
      const maybe: Rec[] = [];
      const seenHashes = new Set<string>();
      for (const [path, rec] of Object.entries(theirs)) {
        const mine = kept.files[path];
        if (rec.hash === "" || mine?.hash === rec.hash || (mine !== undefined && descends(mine, rec))) continue;
        if (!seenHashes.has(rec.hash)) {
          seenHashes.add(rec.hash);
          maybe.push(rec);
        }
        // Made beside this station's: the version both came from too, where this station keeps it not (what a merge
        // reads to take only what each changed).
        if (mine !== undefined && mine.hash !== "" && !descends(rec, mine)) {
          const common = history(mine).find((h) => history(rec).includes(h));
          if (common !== undefined && !seenHashes.has(common)) {
            seenHashes.add(common);
            maybe.push({ ...rec, hash: common });
          }
        }
      }
      // (which of them blobs/ keeps, the program says: none of their bytes read here)
      const have = maybe.length === 0 ? [] : (await this.#program.ask<{ have: boolean[] }>("have", { blobs: join(this.#root(), "blobs"), hashes: maybe.map((r) => r.hash) })).have;
      const wanted = maybe.filter((_, i) => have[i] !== true);
      if (wanted.length === 0) {
        await this.#take(ws, theirs, new Map());
        return { wanted: [] as Rec[], ...this.#snapshotToGive(ws, theirs, peerSupportsProjects) };
      }
      return { wanted, give: null as [string, Rec][] | null, synced: "" };
    });
    let give: [string, Rec][];
    let synced: string;
    if (phase1.give !== null) {
      give = phase1.give;
      synced = phase1.synced;
    } else {
      // Fetch missing blobs over the mesh outside `#lane` so one slow/unreachable peer never blocks other peers.
      const given = new Map<string, Buffer>();
      const wanted = phase1.wanted;
      for (let i = 0; i < wanted.length;) {
        const batch: string[] = [];
        let bytes = 0;
        while (i < wanted.length && (batch.length === 0 || bytes + wanted[i]!.size <= BATCH_BYTES)) (bytes += wanted[i]!.size), batch.push(wanted[i++]!.hash);
        const blobs: Json = await ask(peer, ws, { method: "memory.blobs", hashes: batch });
        for (const [h, b64] of Object.entries(isObject(blobs?.blobs) ? blobs.blobs : {})) {
          const b = Buffer.from(String(b64), "base64");
          if (sha(b) === h) given.set(h, b);
        }
      }
      const needAfter2 = this.#lookTicket;
      const phase3 = await this.#lane(ws, async () => {
        await this.#lookFresh(ws, needAfter2);
        await this.#take(ws, theirs, given);
        return this.#snapshotToGive(ws, theirs, peerSupportsProjects);
      });
      give = phase3.give;
      synced = phase3.synced;
    }
    for (let i = 0; i < give.length;) {
      const files: Record<string, Rec> = {};
      const blobs: Record<string, string> = {};
      let bytes = 0;
      while (i < give.length && (Object.keys(files).length === 0 || bytes + give[i]![1].size <= BATCH_BYTES)) {
        const [path, r] = give[i++]!;
        const c = r.hash === "" ? null : await this.#content(r.hash);
        if (r.hash !== "" && c === null) continue;
        files[path] = r;
        if (c !== null) (blobs[r.hash] = c.toString("base64")), (bytes += c.length);
      }
      if (Object.keys(files).length > 0) await ask(peer, ws, { method: "memory.put", files, blobs });
    }
    return synced;
  }

  /// What `ws`'s records are, as a word that changes when any of them does.
  #word(ws: string): string {
    const files = this.#kept.get(ws)?.files ?? {};
    return sha(Buffer.from(JSON.stringify(Object.entries(files).map(([p, r]) => [p, r.hash]).sort())));
  }

  #bring(peer: string, ws: string): void {
    const key = `${ws}|${peer}`;
    const retry = this.#retries.get(key);
    if (this.#going.has(key) || (retry !== undefined && !retry.due)) return;
    const at = this.#word(ws);
    if (this.#levelAt.get(key) === at && this.#kept.has(ws)) return;
    this.#going.add(key);
    this.#level(peer, ws).then(
      (synced) => {
        this.#levelAt.set(key, synced);
        this.#retries.delete(key);
      },
      (e) => {
        if (before(e)) {
          this.#levelAt.set(key, at);
          this.#retries.delete(key);
          return;
        }
        // (the hub kept another station's version written meanwhile, now taken: brought level again at once, merging it)
        if ((e as { code?: unknown })?.code === "cas_mismatch") {
          this.#retries.delete(key);
          return;
        }
        log.info("memory", "the memory was not brought level with a station", { peer: peer.slice(0, 12), workspace: ws, error: (e as Error).message });
        if (this.#stopped) return;
        const wait = retry === undefined ? RETRY_MS : Math.min(retry.wait * 2, RETRY_MOST_MS);
        const next = { wait, due: false, cancel: () => {} };
        next.cancel = this.#time.after(wait, () => { // timer: a retry after a failure, with a backoff
          next.due = true;
          this.#lookAll();
        });
        this.#retries.set(key, next);
      },
    ).finally(() => {
      this.#going.delete(key);
      if (!this.#stopped) this.#lookAll();
    });
  }

  /// Brought level through `mirror` (the hub's state, mesh/hub-sync.ts) in place of each station of a workspace, from
  /// now on (null: with each station again, as the hub is let go). `carries` gates which workspaces use the hub (e.g.
  /// allowlisted, unlocked workspaces); non-hub workspaces continue syncing over the mesh.
  #hubCarries: ((workspace: string) => boolean) | null = null;

  useHub(mirror: HubMirror | null, carries?: (workspace: string) => boolean): void {
    const nextCarries = mirror !== null ? (carries ?? null) : null;
    if (this.#hub === mirror && this.#hubCarries === nextCarries) {
      this.#levelAt.clear();
      this.#lookAll();
      return;
    }
    this.#unhub?.();
    this.#unhub = null;
    this.#hub = mirror;
    this.#hubCarries = nextCarries;
    this.#levelAt.clear();
    if (mirror !== null) {
      this.#unhub = mirror.listen((ws, kind) => {
        if (kind !== "memory") return;
        const key = `${ws}|${HUB_PEER}`;
        this.#levelAt.delete(key);
        this.#retries.get(key)?.cancel();
        this.#retries.delete(key);
        this.#lookAll();
      });
    }
    this.#lookAll();
  }

  /// Each workspace's files looked at, and each station of it brought level where it is not yet.
  #lookAll(): void {
    const cloud = this.#deps.cloud;
    const st = cloud.state;
    // (a station that only runs tasks keeps no memory and asks nothing of the others)
    if (this.#stopped || this.#deps.still || !st || !cloud.peersCurrent || st.rig !== undefined) return;
    this.#follow();
    for (const m of cloud.fullMemberships()) {
      const viaHub = this.#hub !== null && (this.#hubCarries === null || this.#hubCarries(m.workspace));
      const peers = viaHub ? [{ id: HUB_PEER }] : m.peers.filter((p: Json) => typeof p?.id === "string" && HEX64.test(p.id) && p.id !== st.station);
      if (peers.length === 0) continue;
      if (!this.#kept.has(m.workspace)) {
        this.#again(m.workspace);
        continue;
      }
      for (const p of peers) this.#bring(p.id, m.workspace);
    }
  }

  /// `ws`'s files looked at again, then its stations brought level.
  #again(ws: string): void {
    const queued = this.#pendingAgain.has(ws);
    this.#pendingAgain.set(ws, this.#lookTicket);
    if (queued) return;
    void this.#lane(ws, () => {
      const needAfter = this.#pendingAgain.get(ws) ?? this.#lookTicket;
      this.#pendingAgain.delete(ws);
      return this.#lookFresh(ws, needAfter);
    }).then(() => this.#lookAll(), (e) => log.warn("memory", "the memory's files not read", { workspace: ws, error: (e as Error).message }));
  }

  /// The agents' home watched: an edit in a workspace's memory, settled, is looked at. Made once for a home (not again
  /// at each frame of the cloud's): a watch the system would not make is tried again after a while (`#refollow`).
  #follow(): void {
    const root = this.#deps.agentHome();
    if (this.#tree?.root === root) return;
    this.#tree?.close();
    this.#followRetry?.cancel();
    this.#followRetry = null;
    this.#followOver = false;
    this.#tree = new FollowedTree({
      root,
      into: memoryFollowed,
      most: FOLLOW_MOST,
      ...(this.#deps.watch ? { watch: this.#deps.watch } : {}),
      changed: (rel) => this.#changed(rel),
      failed: (e) => {
        log.warn("memory", "the agents' home no longer followed", { error: e.message });
        this.#refollow();
      },
    });
    this.#scanTree();
  }

  /// The directories followed found again (a directory made or gone, a retry).
  #scanTree(): void {
    const tree = this.#tree;
    if (tree === null || this.#stopped) return;
    void tree.scan().then((r) => {
      if (tree !== this.#tree || this.#stopped) return;
      if (r.over && !this.#followOver) log.warn("memory", "the agents' home has more directories than are followed", { most: FOLLOW_MOST });
      this.#followOver = r.over === true;
      if (r.failed === undefined) {
        if (this.#followRetry?.due) this.#followRetry = null;
        return;
      }
      log.warn("memory", "the agents' home cannot be followed", { error: r.failed.message });
      this.#refollow();
    });
  }

  /// A scan again after a watch failed, twice as long each time up to RETRY_MOST_MS.
  #refollow(): void {
    if (this.#stopped) return;
    const was = this.#followRetry;
    if (was !== null && !was.due) return;
    const wait = was === null ? RETRY_MS : Math.min(was.wait * 2, RETRY_MOST_MS);
    const next = { wait, due: false, cancel: () => {} };
    next.cancel = this.#time.after(wait, () => { // timer: a retry after a failure, with a backoff
      next.due = true;
      this.#scanTree();
    });
    this.#followRetry = next;
  }

  /// What changed at `rel` of the agents' home: an edit of a workspace's memory looked at once it settled.
  #changed(rel: string): void {
    const parts = rel.split("/");
    const ws = parts[0] === "workspaces" ? parts[1] : this.#deps.cloud.home();
    const what = parts[0] === "workspaces" ? parts[2] : parts[0];
    // workspaces/<id> made: followed from now on
    if (parts[0] === "workspaces" && parts.length <= 2) return this.#settleScan();
    if (!ws || (what !== "MEMORY.md" && what !== PROJECTS_INFO_PATH && what !== "skills")) return;
    this.#settle.get(ws)?.();
    this.#settle.set(ws, this.#time.after(SETTLE_MS, () => { // timer: a debounce of a burst
      this.#settle.delete(ws);
      this.#scanTree();
      this.#again(ws);
    }));
  }

  #settleScan(): void {
    this.#settle.get("")?.();
    this.#settle.set("", this.#time.after(SETTLE_MS, () => (this.#settle.delete(""), this.#scanTree()))); // timer: a debounce of a burst
  }

  /// Followed from now on: the files, the rosters (a station come, one back).
  start(): void {
    this.#stops.push(this.#deps.cloud.listen(() => this.#lookAll()));
    this.#lookAll();
  }

  #stopping: Promise<void> | null = null;

  async stop(): Promise<void> {
    if (this.#stopping !== null) return this.#stopping;
    this.#stopped = true;
    for (const s of this.#stops.splice(0)) s();
    this.#unhub?.();
    this.#tree?.close();
    this.#followRetry?.cancel();
    for (const r of this.#retries.values()) r.cancel();
    this.#stopping = (async () => {
      await this.#time.close();
      await this.written();
      await this.#program.close();
    })();
    return this.#stopping;
  }

  /// Each workspace's files looked at and each station of it brought level, one after another (tests); a station that
  /// cannot be reached is passed over.
  async levelNow(): Promise<void> {
    const cloud = this.#deps.cloud;
    for (const m of cloud.fullMemberships()) {
      const needAfter = this.#lookTicket;
      await this.#lane(m.workspace, () => this.#lookFresh(m.workspace, needAfter));
      for (const p of m.peers) {
        if (typeof p?.id !== "string" || p.id === this.#me) continue;
        await this.#level(p.id, m.workspace).catch((e) => {
          if (!before(e) && !/unavailable|not reached/.test((e as Error).message)) throw e;
        });
      }
    }
    await this.written();
  }
}

/// A skill's SKILL.md as it is kept aside under `name`, of `station`: its front matter's name that one, its description
/// saying whose it is (the same on every station that makes it).
export function asideSkill(content: Buffer, name: string, station: string): Buffer {
  const text = content.toString("utf8");
  const front = /^---\n([\s\S]*?)\n---/.exec(text);
  if (front === null) return Buffer.from(`---\nname: ${name}\ndescription: [${station}] ${station}'s own, kept apart from another station's skill of the same name\n---\n\n${text}`, "utf8");
  let body = front[1]!;
  body = /^name:.*$/m.test(body) ? body.replace(/^name:.*$/m, `name: ${name}`) : `name: ${name}\n${body}`;
  body = /^description:\s*/m.test(body) ? body.replace(/^description:\s*/m, `description: [${station}] `) : `${body}\ndescription: [${station}] ${station}'s own, kept apart from another station's skill of the same name`;
  return Buffer.from(`---\n${body}\n---${text.slice(front[0].length)}`, "utf8");
}
