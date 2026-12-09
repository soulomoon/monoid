// How the drive (drive.ts) reaches the machine's files: directly, or, for the folders macOS keeps from a station launchd
// runs, through still.fail Helper (helper/files.ts), which holds the grants. The same few operations either way, on
// paths the drive has already checked (the helper checks them again against the roots it is told).
import { constants, createReadStream } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cloneFile } from "../ops/clone.ts";
import { wall } from "../ops/fibers.ts";
import { platform } from "../platform/index.ts";
import { toTrash } from "./trash.ts";

/// Up to `length` bytes of an open file from `at`, as many reads as it takes (fewer at its end).
export async function readAt(handle: FileHandle, at: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await handle.read(bytes, got, length - got, at + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return bytes.subarray(0, got);
}

export type Stat = { dir: boolean; file: boolean; link: boolean; size: number; mtimeMs: number };
/// A folder's entry: whether it is a link, where it leads (links followed; itself when not a link), and what is there
/// (null: a link to nothing, one gone meanwhile, one leading where it may not).
export type Listed = { name: string; link: boolean; real: string; stat: Stat | null };
/// A part written: the file's size after (`short`: it was smaller than `atLeast`, so nothing was written).
export type Written = { size: number; short?: boolean };
export type Write = { create: boolean; offset: number; data: Buffer; atLeast?: number; truncate?: number; sync?: boolean };

export interface Fs {
  /// Whether it goes through still.fail Helper.
  readonly helper: boolean;
  /// A folder's entries, at most `most` of them stated (`more`: there were more).
  list(dir: string, most: number): Promise<{ entries: Listed[]; more: boolean }>;
  names(dir: string): Promise<string[]>;
  stat(path: string): Promise<Stat>;
  lstat(path: string): Promise<Stat>;
  /// Links followed, as far as the path exists (what is not there yet is under its nearest parent that is).
  real(path: string): Promise<string>;
  /// `length` bytes from `offset` (fewer at the end, none past it), with the file's size and time; EISDIR for a folder.
  read(path: string, offset: number, length: number): Promise<{ bytes: Buffer; size: number; mtimeMs: number }>;
  readAll(path: string): Promise<Buffer>;
  /// The file's bytes in order, `chunk` at most at a time, read off the station's thread (none where it reads by
  /// parts: `read`).
  readStream?(path: string, chunk: number): AsyncIterable<Buffer>;
  /// The file copied to `to`, a new file of the station's own (a clone where the disk can).
  copyTo(path: string, to: string): Promise<void>;
  /// `data` written at `offset` (the file made anew with `create`, else it must be there), then truncated to
  /// `truncate` and synced, as asked.
  write(path: string, w: Write): Promise<Written>;
  rename(from: string, to: string): Promise<void>;
  /// Move `from` to `to` without overwriting an existing destination (`EEXIST` if `to` already exists).
  renameNoReplace?(from: string, to: string): Promise<void>;
  mkdir(path: string, recursive: boolean): Promise<void>;
  /// A folder with all it holds; anything else (a link too) itself.
  remove(path: string): Promise<void>;
  /// Put in the machine's trash, as its own file browser does: where it is there now, null where no trash takes it.
  /// `now`: when (the freedesktop trash notes it); `home`: whose trash (the machine's when none).
  trash(path: string, now: number, home?: string): Promise<string | null>;
  unlink(path: string): Promise<void>;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const statOf = (s: import("node:fs").Stats): Stat => ({ dir: s.isDirectory(), file: s.isFile(), link: s.isSymbolicLink(), size: s.isDirectory() ? 0 : s.size, mtimeMs: s.mtimeMs });

/// Entries stated at once while listing.
const AT_ONCE = 64;

/// Links followed, as far as the path exists.
export async function realOf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await realOf(parent), basename(path));
  }
}

export const direct: Fs = {
  helper: false,
  async list(dir, most) {
    // The first by the order shown (folders first, then by name) when there are more than are listed, not the disk's.
    const dirents = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.isDirectory() !== b.isDirectory() ? (a.isDirectory() ? -1 : 1) : collator.compare(a.name, b.name)));
    const shown = dirents.slice(0, most);
    const entries: Listed[] = [];
    for (let i = 0; i < shown.length; i += AT_ONCE) {
      entries.push(
        ...(await Promise.all(
          shown.slice(i, i + AT_ONCE).map(async (d): Promise<Listed> => {
            const path = join(dir, d.name);
            const link = d.isSymbolicLink();
            const real = link ? await realOf(path) : path;
            return { name: d.name, link, real, stat: await stat(real).then(statOf, () => null) };
          }),
        )),
      );
    }
    return { entries, more: dirents.length > shown.length };
  },
  names: (dir) => readdir(dir),
  stat: async (path) => statOf(await stat(path)),
  lstat: async (path) => statOf(await lstat(path)),
  real: realOf,
  async read(path, offset, length) {
    const handle = await open(path, constants.O_RDONLY);
    try {
      const s = await handle.stat();
      if (s.isDirectory()) throw Object.assign(new Error("that is a folder"), { code: "EISDIR" });
      return { bytes: await readAt(handle, offset, Math.max(0, Math.min(length, s.size - offset))), size: s.size, mtimeMs: s.mtimeMs };
    } finally {
      await handle.close();
    }
  },
  readAll: (path) => readFile(path),
  readStream: (path, chunk) => createReadStream(path, { highWaterMark: chunk }),
  copyTo: (path, to) => cloneFile(path, to, { excl: true }),
  async write(path, w) {
    const handle = await open(path, w.create ? "w" : "r+");
    try {
      const before = (await handle.stat()).size;
      if (w.atLeast !== undefined && before < w.atLeast) return { size: before, short: true };
      let written = 0;
      while (written < w.data.length) written += (await handle.write(w.data, written, w.data.length - written, w.offset + written)).bytesWritten;
      if (w.truncate !== undefined) await handle.truncate(w.truncate);
      if (w.sync) await handle.sync();
      return { size: (await handle.stat()).size };
    } finally {
      await handle.close();
    }
  },
  rename: (from, to) => rename(from, to),
  async renameNoReplace(from, to) {
    const s = await lstat(from);
    if (s.isFile()) {
      let linked = false;
      try {
        await link(from, to);
        linked = true;
        await unlink(from);
        return;
      } catch (e) {
        if (linked) {
          await unlink(to).catch(() => {});
          throw e;
        }
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EEXIST") throw e;
        if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOSYS" && code !== "ENOTSUP" && code !== "EINVAL") throw e;
      }
    }
    if (await lstat(to).then(() => true, () => false)) {
      throw Object.assign(new Error("there is already one by that name"), { code: "EEXIST" });
    }
    await rename(from, to);
  },
  mkdir: async (path, recursive) => void (await mkdir(path, { recursive })),
  async remove(path) {
    await lstat(path);
    await rm(path, { recursive: true });
  },
  trash: (path, now, home) => toTrash(path, platform.trash, now, home),
  unlink: (path) => unlink(path),
};

/// The folders macOS keeps from a process nobody gave access to (and so from a station launchd runs): the home's
/// Documents, Desktop and Downloads, and the disks mounted, in /Volumes other than the system's own (a link to / there)
/// or wherever else one is (`mounts`: OrbStack's NFS in the home). The one `path` is (or is under), by name, case aside
/// as macOS's disks have it; null for any other path.
export function protectedTop(path: string, home = homedir(), mounts = platform.mounts()): string | null {
  const place = protectedPlace(path, home, mounts);
  return place?.helper ? place.top : null;
}

/// The folders macOS protects, by name (nothing under them touched): those still.fail Helper opens (`helper`, as
/// `protectedTop`), and iCloud Drive and the other file providers' folders (~/Library/Mobile Documents,
/// ~/Library/CloudStorage), which macOS protects too but the helper has no grant for. The one `path` is (or is under);
/// null for any other path. The drive reaches the first through the helper; a directory the station is to work in
/// (ops/places.ts) is never looked at by the station's own thread in any of them. A disk is one by where it is mounted
/// (`mounts`, the platform's), not by its path's name alone: opening one mounted elsewhere waits on macOS asking the
/// person as one in /Volumes does. What is in /Volumes is a disk unless it is the system's own (a link to / there) or
/// nothing: as last looked at off the thread (`volumes`), a disk while that is not known or may have changed
/// (`protectedPlaceSoon` looks first). The mounts are as last read off the thread too: none known before the first read.
export function protectedPlace(path: string, home = homedir(), mounts = platform.mounts()): Where | null {
  const named = byName(path, home, mounts);
  return named !== null && "volume" in named ? volumeKept(named.volume) : named;
}

/// `protectedPlace`, the mounts and what is in /Volumes looked at first (off the thread).
export async function protectedPlaceSoon(path: string, home = homedir(), mounts?: string[]): Promise<Where | null> {
  const named = byName(path, home, mounts ?? (await platform.mountsSoon()));
  return named !== null && "volume" in named ? volumeAt(named.volume, await lookVolume(named.volume)) : named;
}

/// `protectedTop`, the mounts and what is in /Volumes looked at first (off the thread).
export async function protectedTopSoon(path: string, home = homedir(), mounts?: string[]): Promise<string | null> {
  const place = await protectedPlaceSoon(path, home, mounts);
  return place?.helper ? place.top : null;
}

type Where = { top: string; helper: boolean };

/// The protected folder `path` is in by its name alone, or the place in /Volumes it is in (`volume`), which only what
/// is there says.
function byName(path: string, home: string, mounts: string[]): Where | { volume: string } | null {
  const lower = path.toLowerCase();
  const under = (top: string) => lower === top.toLowerCase() || lower.startsWith(`${top.toLowerCase()}/`);
  for (const name of ["Documents", "Desktop", "Downloads"]) {
    const top = join(home, name);
    if (under(top)) return { top, helper: true };
  }
  for (const name of ["Library/Mobile Documents", "Library/CloudStorage"]) {
    const top = join(home, name);
    if (under(top)) return { top, helper: false };
  }
  // (mounted elsewhere: the deepest mount it is under)
  let mount: string | null = null;
  for (const m of mounts) if (!lower.startsWith("/volumes/") && under(m) && m.length > (mount?.length ?? 0)) mount = m;
  if (mount !== null) return { top: mount, helper: true };
  const disk = /^\/volumes\/([^/]+)/.exec(lower);
  if (disk === null) return null;
  return { volume: `/Volumes/${path.split("/")[2]}` };
}

/// What each place in /Volumes was when last looked at (lstat, off the thread), and when: a link (the system's own
/// disk), a disk, or nothing. Kept for those named since; looked at again once `VOLUME_FRESH_MS` old.
const volumes = new Map<string, { at: number; is: Volume }>();
const lookingAt = new Map<string, Promise<Volume>>();
type Volume = "link" | "disk" | "none";
const VOLUME_FRESH_MS = 2_000;

/// What is at `top` in /Volumes, looked at off the thread (one look at a time for a place).
function lookVolume(top: string): Promise<Volume> {
  const going = lookingAt.get(top);
  if (going) return going;
  const look = lstat(top)
    .then((s): Volume => (s.isSymbolicLink() ? "link" : "disk"), (): Volume => "none")
    .then((is) => {
      volumes.delete(top);
      volumes.set(top, { at: wall.now(), is });
      if (volumes.size > 256) volumes.delete(volumes.keys().next().value!);
      return is;
    })
    .finally(() => lookingAt.delete(top));
  lookingAt.set(top, look);
  return look;
}

const volumeAt = (top: string, is: Volume): Where | null => (is === "disk" ? { top, helper: true } : null);

/// A place in /Volumes as last looked at, looked at again in the background when not known or no longer fresh: a disk
/// until it is known not to be (one could have been mounted there since nothing was), so the station never steps into
/// one; the system's own link stays one.
function volumeKept(top: string): Where | null {
  const kept = volumes.get(top);
  const fresh = kept !== undefined && wall.now() - kept.at <= VOLUME_FRESH_MS;
  if (!fresh) void lookVolume(top);
  if (kept?.is === "link" || (fresh && kept.is === "none")) return null;
  return { top, helper: true };
}

/// What still.fail Helper says of a protected folder: the grant that opens it, and whether macOS gave it (`unknown`:
/// never asked; `denied`: refused).
export type Grant = "documents" | "desktop" | "downloads" | "removable" | "network";
export type Access = { grant: Grant; state: "granted" | "denied" | "unknown" };

/// The drive's way to still.fail Helper's side (helper/files.ts).
export interface Protected {
  /// The helper's operations, for a request that may reach `roots` and none of `protect`.
  fs(scope: { roots: string[]; protect: string[] }): Fs;
  /// What is known of a protected folder (its top), without asking; undefined before it is known.
  known(top: string): Access | undefined;
  /// Looked at in the background (the helper started for it), told (`changed`) when it is not what was known.
  check(tops: string[]): void;
  /// Looked at now when not known or not yet granted (the folder picker's own look).
  refresh?(tops: string[]): Promise<void>;
  /// The helper's window asking for `grant`, on this Mac, unless it is up or was shown for it a moment ago: `up`,
  /// `closed` (shown a moment ago, closed since, not shown again yet) or `none` (it could not be shown).
  ask(grant: Grant, top: string): Promise<"up" | "closed" | "none">;
}
