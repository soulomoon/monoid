// Files copied (or moved) into this station's drive: from a folder of its
// own, or from another station of the workspace, whose files this station reads over the station transport with what
// that station granted the member who asked (`grants.ts`). Each is a transfer of its own here, on the station the files
// go to, so it goes on whatever becomes of the page that started it: one at a time, in the order asked, each file put
// together beside where it goes as an upload is (drive.ts `upload`) and put there whole, the transfer kept on disk as it
// goes, so a station that restarts takes it up where it was. A move lets the originals go (to their machine's trash)
// once every file is in place.
//
// What is copied is walked first (`walk`): the folders and files under the names given, as the source finds them (the
// station's own data and, for a read-only member, what leads out of a pinned folder left out, as listings leave them
// out); links are not followed. A name already where it goes was answered before the transfer began (the page asks):
// replaced (the one there to the trash first), kept beside under a name of its own (`free`), or skipped.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { platform } from "../platform/index.ts";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";
import { type NoticeCode, code, errorCodeOf, quote } from "../ops/notice-code.ts";
import { type Drive, DriveError, type Entry, MAX_READ } from "./drive.ts";

type Json = any;

/// One thing a transfer copies, relative to the folder its names are in (`/` between components): a folder made, or a
/// file of `size` (as the source found it when walking).
export type Item = { path: string; readonly dir: boolean; size: number };
export type Conflict = "replace" | "keep" | "skip";
export type State = "queued" | "walking" | "copying" | "done" | "failed" | "cancelled";

/// Where the files come from: walked, read a part at a time, and let go of (a move) once all are in place.
export interface Source {
  readonly station: string | null;
  /// The transfer takes ownership of the returned list and may update file sizes.
  walk(names: string[]): Promise<{ items: Item[] }>;
  read(path: string, offset: number, length: number): Promise<{ bytes: Buffer; size: number; mtime: number }>;
  release(names: string[]): Promise<void>;
  /// The most one read gives.
  readonly part: number;
}

/// A transfer as it is kept and as the pages are told it.
export type Transfer = {
  id: string;
  by: string;
  /// The workspace it was asked in, and whether that is the station's own (its drive's pinned folders: driveOf).
  workspace: string;
  home: boolean;
  /// Whether the asker reaches every folder here (a member who may write).
  anywhere: boolean;
  move: boolean;
  /// Where the files are: another station's (its id and what it granted) or this one's (`station` null), the folder the
  /// names are in, and the names.
  from: { station: string | null; stationName?: string; grant?: string; root: string; path: string; names: string[] };
  to: { root: string; path: string };
  /// What each name already there was answered (names not in it are not there).
  conflicts: Record<string, Conflict>;
  state: State;
  /// What is copied, once walked; `done` of them in place, the next one `at` bytes in.
  items: readonly Item[];
  done: number;
  at: number;
  /// Bytes in all, and copied.
  total: number;
  copied: number;
  /// The names as they are where they go (a name kept beside another: its own).
  placed: Record<string, string>;
  error?: string;
  /// The code of `error`, for a client to say it in its own language (none: its words alone).
  errorCode?: NoticeCode;
  createdAt: number;
  endedAt?: number;
};

/// Ended transfers are kept to be shown this long.
const KEPT_MS = 24 * 3600 * 1000;
/// At most this many things in one transfer.
export const MOST_ITEMS = 100_000;
/// Progress is written to disk at most this often while a file goes (every file's end is written).
const SAVE_EVERY_MS = 2000;

const key = (path: string) => platform.paths.key(path);
const join2 = (a: string, b: string) => (a === "" ? b : b === "" ? a : `${a}/${b}`);
const top = (path: string) => path.split("/")[0]!;

/// A name beside those taken, as Finder keeps both: `a 2.txt`, `a 3.txt`; a folder `b 2`.
export function free(name: string, dir: boolean, taken: (name: string) => boolean): string {
  const dot = dir ? -1 : name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 2; ; n++) {
    const next = `${stem} ${n}${ext}`;
    if (!taken(next)) return next;
  }
}

/// Only lists taken over from a walk or read from disk have fixed membership and file kinds.
/// Keep this off the record and out of the JSON. A caller's own mutable list is counted at each call.
const fileCounts = new WeakMap<readonly Item[], number>();

// A damaged record may have no list or contain null. Counting must not change which records load.
function countRestoredFiles(items: readonly Item[]): void {
  if (!Array.isArray(items)) return;
  let files = 0;
  for (const item of items) {
    if (item == null) return;
    if (!item.dir) files++;
  }
  fileCounts.set(items, files);
}

/// A transfer as the pages are told it: without its list of what it copies.
export function shown(t: Transfer): Json {
  const { items, placed: _placed, ...rest } = t;
  const files = fileCounts.get(items) ?? items.filter((i) => !i.dir).length;
  return { ...rest, count: items.length, files, ...(t.state === "copying" && items[t.done] ? { current: items[t.done]!.path } : {}) };
}

/// The folders and files under `names` of `path` in a drive, as the asker reaches them: folders before what is in them,
/// links left out (a listing follows them; a copy does not go where one leads), at most MOST_ITEMS.
export async function walkDrive(drive: Drive, root: string, path: string, names: string[], anywhere: boolean): Promise<Item[]> {
  const items: Item[] = [];
  const add = (item: Item) => {
    if (items.length >= MOST_ITEMS) throw new DriveError("too_large", `more than ${MOST_ITEMS} files and folders`, undefined, code("station.refused.drive.tooManyItems", { limit: MOST_ITEMS }));
    items.push(item);
  };
  const into = async (rel: string): Promise<void> => {
    const listed = await drive.list(root, join2(path, rel), anywhere);
    if (listed.truncated) throw new DriveError("too_large", `${rel}: too many entries to list; select fewer files or smaller folders`, undefined, code("station.refused.drive.tooManyEntries", { path: quote(rel) }));
    for (const e of listed.entries) await one(join2(rel, e.name), e);
  };
  const one = async (rel: string, e: Entry): Promise<void> => {
    if (e.dir) {
      add({ path: rel, dir: true, size: 0 });
      await into(rel);
    } else add({ path: rel, dir: false, size: e.size });
  };
  for (const name of names) {
    if (name === "" || name.includes("/") || name === "." || name === "..") throw new DriveError("invalid_request", "a name, not a path");
    const e = await drive.stat(root, join2(path, name), anywhere);
    // A link is listed as what it leads to; the walk does not go through one (`lstat` would say), so a folder's own
    // links are left out by `drive.list` already for a read-only member and followed for one who reaches everything:
    // the names given are taken as they are.
    await one(name, { ...e, name });
  }
  return items;
}

/// This station's own drive as a source, as the asker reaches it.
export function localSource(drive: Drive, root: string, path: string, anywhere: boolean): Source {
  return {
    station: null,
    part: MAX_READ,
    walk: async (names) => ({ items: await walkDrive(drive, root, path, names, anywhere) }),
    read: async (rel, offset, length) => {
      const got = await drive.read(root, join2(path, rel), offset, length, anywhere);
      return { bytes: got.bytes, size: got.total, mtime: got.mtime };
    },
    release: async (names) => {
      for (const name of names) await removeOrTrash(drive, root, join2(path, name), anywhere);
    },
  };
}

/// To the machine's trash; where none takes it, removed (the copy is in place: a move ends with one).
export async function removeOrTrash(drive: Drive, root: string, path: string, anywhere: boolean): Promise<void> {
  await drive.remove(root, path, anywhere).catch((e) => {
    if (e instanceof DriveError && e.code === "no_trash") return drive.remove(root, path, anywhere, true);
    throw e;
  });
}

export type TransfersDeps = {
  /// Where transfers are kept (one file each).
  dir: string;
  /// The drive as a transfer's asker has it (their workspace's pinned folders).
  driveFor: (t: Pick<Transfer, "workspace" | "home">) => Drive;
  /// Where another station's files are read from, with what it granted.
  remote: (t: Transfer) => Source;
  now: () => number;
  /// Told as one changes.
  changed: (t: Transfer) => void;
};

/// A transfer has one entry for its lifetime. Retries keep its first registration order, even on a clock tie.
type TransferEntry = { transfer: Transfer; order: number; slot: number };
type History = { times: number[]; groups: Map<number, Transfer[]> };

const earlier = (a: TransferEntry, b: TransferEntry) => a.transfer.createdAt - b.transfer.createdAt || a.order - b.order;

/// One slot per waiting transfer. Claiming or cancelling it removes its slot immediately.
class Ready {
  readonly #heap: TransferEntry[] = [];

  constructor(entries: Iterable<TransferEntry>) {
    for (const entry of entries) {
      if (!ended(entry.transfer) && entry.transfer.state !== "failed") this.#put(this.#heap.length, entry);
    }
    for (let i = Math.floor(this.#heap.length / 2) - 1; i >= 0; i--) this.#sink(i, this.#heap[i]!);
  }

  add(entry: TransferEntry): void {
    this.#sift(this.#heap.length, entry);
  }

  remove(entry: TransferEntry): void {
    const i = entry.slot;
    if (i < 0) return;
    entry.slot = -1;
    const last = this.#heap.pop()!;
    if (i < this.#heap.length) this.#sift(i, last);
  }

  take(): Transfer | undefined {
    const entry = this.#heap[0];
    if (entry) this.remove(entry);
    return entry?.transfer;
  }

  #put(i: number, entry: TransferEntry): void {
    this.#heap[i] = entry;
    entry.slot = i;
  }

  #sift(start: number, entry: TransferEntry): void {
    let i = start;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (earlier(entry, this.#heap[parent]!) >= 0) break;
      this.#put(i, this.#heap[parent]!);
      i = parent;
    }
    if (i === start) this.#sink(i, entry);
    else this.#put(i, entry);
  }

  #sink(i: number, entry: TransferEntry): void {
    const heap = this.#heap;
    while (2 * i + 1 < heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && earlier(heap[child + 1]!, heap[child]!) < 0) child++;
      if (earlier(heap[child]!, entry) >= 0) break;
      this.#put(i, heap[child]!);
      i = child;
    }
    this.#put(i, entry);
  }
}

/// The transfers into this station, run one at a time in the order asked.
export class Transfers {
  readonly #deps: TransfersDeps;
  readonly #all = new Map<string, TransferEntry>();
  readonly #members = new Map<string, History>();
  readonly #ready: Ready;
  /// The one running, and what ends it early (cancelled): checked between parts.
  #running: string | null = null;
  #stop = new Set<string>();
  /// Told once nothing is left to run (`idle`).
  #waiting: (() => void)[] = [];
  #lastSave = 0;
  #closed = false;
  /// Each transfer's file, written off the station's thread (the latest of it), by id.
  readonly #files = new Map<string, PrivateFile>();
  /// The expired records' removals the constructor set going, waited for with what is written (`idle`, `close`).
  #cleaning: Promise<unknown>[] = [];

  constructor(deps: TransfersDeps) {
    this.#deps = deps;
    mkdirSync(deps.dir, { recursive: true, mode: 0o700 }); // sync: once, before the station serves (drive/module.ts)
    for (const name of readdirSync(deps.dir)) { // sync: read once, before the station serves
      if (!name.endsWith(".json")) continue;
      try {
        const t = JSON.parse(readFileSync(join(deps.dir, name), "utf8")) as Transfer; // sync: read once, before the station serves
        if (typeof t?.id !== "string") continue;
        if (t.endedAt !== undefined && deps.now() - t.endedAt > KEPT_MS) {
          this.#cleaning.push(rm(join(deps.dir, name), { force: true }).catch(() => {}));
          continue;
        }
        // A duplicate replaces the value, retaining the id's original position in directory order.
        this.#all.set(t.id, { transfer: t, order: this.#all.get(t.id)?.order ?? this.#all.size, slot: -1 });
      } catch (e) {
        log.warn("drive", "a kept transfer could not be read", { name, error: (e as Error).message });
      }
    }
    for (const { transfer } of this.#all.values()) {
      this.#index(transfer, true);
      countRestoredFiles(transfer.items);
    }
    for (const h of this.#members.values()) h.times.sort((a, b) => a - b);
    this.#ready = new Ready(this.#all.values());
    // What was under way when the station stopped goes on (a file from where it was).
    this.#kick();
  }

  /// The asker's transfers, newest first.
  list(by: string): Transfer[] {
    const out: Transfer[] = [];
    const h = this.#members.get(by);
    if (h) {
      for (let i = h.times.length - 1; i >= 0; i--) {
        for (const t of h.groups.get(h.times[i]!)!) out.push(t);
      }
    }
    return out;
  }

  /// Milliseconds usually append. A new one behind the clock shifts only later groups of this member.
  /// Appending to a tie is constant time, even there. At startup sort once after all files are read.
  #index(t: Transfer, loading: boolean): void {
    let h = this.#members.get(t.by);
    if (!h) this.#members.set(t.by, (h = { times: [], groups: new Map() }));
    const group = h.groups.get(t.createdAt);
    if (group) {
      group.push(t);
      return;
    }
    h.groups.set(t.createdAt, [t]);
    let i = h.times.length;
    while (!loading && i > 0 && h.times[i - 1]! > t.createdAt) {
      h.times[i] = h.times[i - 1]!;
      i--;
    }
    h.times[i] = t.createdAt;
  }

  get(id: string): Transfer | undefined {
    return this.#all.get(id)?.transfer;
  }

  /// A transfer asked: kept, and run once those before it are.
  start(spec: Omit<Transfer, "id" | "state" | "items" | "done" | "at" | "total" | "copied" | "placed" | "createdAt">): Transfer {
    if (spec.from.names.length === 0) throw new DriveError("invalid_request", "nothing to copy");
    const t: Transfer = { ...spec, id: randomUUID().replaceAll("-", ""), state: "queued", items: [], done: 0, at: 0, total: 0, copied: 0, placed: {}, createdAt: this.#deps.now() };
    this.#save(t);
    this.#kick();
    return t;
  }

  /// Stopped (what is in place stays; the file under way is let go with its upload).
  cancel(by: string, id: string): Transfer {
    const t = this.#mine(by, id);
    if (ended(t)) return t;
    if (this.#running === id) this.#stop.add(id);
    this.#end(t, "cancelled");
    return t;
  }

  /// One that failed (its station away, say) taken up again where it was.
  retry(by: string, id: string): Transfer {
    const t = this.#mine(by, id);
    if (t.state !== "failed") return t;
    t.state = t.items.length > 0 ? "copying" : "queued";
    delete t.error;
    delete t.errorCode;
    delete t.endedAt;
    this.#save(t, "retry");
    this.#kick();
    return t;
  }

  /// Settled when none is left to run and what was kept of each is on disk.
  async idle(): Promise<void> {
    if (this.#running !== null) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    await this.#written();
  }

  /// Nothing more run; settled once what was kept of each is on disk.
  async close(): Promise<void> {
    this.#closed = true;
    for (const resolve of this.#waiting.splice(0)) resolve();
    await this.#written();
  }

  async #written(): Promise<void> {
    const cleaning = this.#cleaning;
    this.#cleaning = [];
    await Promise.all([...cleaning, ...[...this.#files.values()].map((f) => f.written())]);
  }

  #mine(by: string, id: string): Transfer {
    const t = this.get(id);
    if (!t || t.by !== by) throw new DriveError("not_found", "no such transfer");
    return t;
  }

  #save(t: Transfer, reason?: "retry"): void {
    // Publish before changed(), which may cancel or retry synchronously while the previous run unwinds.
    let entry = this.#all.get(t.id);
    if (!entry) {
      entry = { transfer: t, order: this.#all.size, slot: -1 };
      this.#all.set(t.id, entry);
      this.#index(t, false);
      this.#ready.add(entry);
    } else if (reason === "retry") this.#ready.add(entry);
    else if (ended(t)) this.#ready.remove(entry);
    let file = this.#files.get(t.id);
    if (file === undefined) this.#files.set(t.id, (file = new PrivateFile(join(this.#deps.dir, `${t.id}.json`))));
    file.write(JSON.stringify(t)).catch((e) => log.warn("drive", "a transfer was not kept", { id: t.id, error: (e as Error).message }));
    this.#lastSave = this.#deps.now();
    this.#deps.changed(t);
  }

  #end(t: Transfer, state: "done" | "failed" | "cancelled", error?: string, errorCode?: NoticeCode): void {
    t.state = state;
    if (error !== undefined) t.error = error;
    if (errorCode !== undefined) t.errorCode = errorCode;
    t.endedAt = this.#deps.now();
    this.#save(t);
  }

  /// The next one run, unless one runs.
  #kick(): void {
    if (this.#running !== null || this.#closed) return;
    const next = this.#ready.take();
    if (!next) {
      for (const resolve of this.#waiting.splice(0)) resolve();
      return;
    }
    this.#running = next.id;
    void this.#run(next).finally(() => {
      this.#running = null;
      this.#stop.delete(next.id);
      this.#kick();
    });
  }

  async #run(t: Transfer): Promise<void> {
    const drive = this.#deps.driveFor(t);
    const source = t.from.station === null ? localSource(drive, t.from.root, t.from.path, t.anywhere) : this.#deps.remote(t);
    const stopped = () => this.#stop.has(t.id) || this.#closed;
    try {
      await this.#separate(t, drive);
      if (stopped()) return;
      if (t.items.length === 0) {
        t.state = "walking";
        this.#save(t);
        const names = t.from.names.filter((n) => t.conflicts[n] !== "skip");
        const { items } = await source.walk(names);
        if (stopped()) return;
        await this.#place(t, drive, items, stopped);
        if (stopped()) return;
        t.items = items;
        let files = 0;
        t.total = items.reduce((n, i) => {
          if (!i.dir) files++;
          return n + i.size;
        }, 0);
        fileCounts.set(items, files);
        t.state = "copying";
        this.#save(t);
      }
      while (t.done < t.items.length) {
        if (stopped()) return;
        await this.#copy(t, drive, source, t.items[t.done]!, stopped);
        if (stopped()) return;
        t.done++;
        t.at = 0;
        this.#save(t);
      }
      if (t.move) await source.release(Object.keys(t.placed));
      this.#end(t, "done");
    } catch (e) {
      if (stopped()) return;
      const message = e instanceof Error ? e.message : String(e);
      log.warn("drive", "a transfer failed", { id: t.id, error: message });
      this.#end(t, "failed", message, errorCodeOf(e));
    }
  }

  /// A local copy must not replace what it still reads; a move must not put its result inside what it later removes.
  /// Check every selected source before any destination is changed, by their real paths (roots may be aliases).
  async #separate(t: Transfer, drive: Drive): Promise<void> {
    if (t.from.station !== null) return;
    const inside = (path: string, dir: string) => platform.paths.within(key(path), key(dir));
    const into = await drive.locate(t.to.root, t.to.path, t.anywhere);
    const names = t.from.names.filter((name) => t.conflicts[name] !== "skip");
    const sources = await Promise.all(names.map((name) => drive.locate(t.from.root, join2(t.from.path, name), t.anywhere)));
    if (sources.some((from) => inside(into.found, from.found))) {
      throw new DriveError("invalid_request", "choose a different destination folder: a folder cannot go into itself", undefined, code("station.refused.drive.intoItself"));
    }
    for (const name of names) {
      // Keeping both chooses a fresh name in #place; a resumed copy already knows that name.
      if (t.conflicts[name] === "keep" && t.placed[name] === undefined) continue;
      const to = await drive.locate(t.to.root, join2(t.to.path, t.placed[name] ?? name), t.anywhere);
      if (sources.some((from) => inside(from.entry, to.entry) || inside(from.found, to.entry))) {
        throw new DriveError("invalid_request", "choose a different destination or keep both: replacing it would remove a source", undefined, code("station.refused.drive.wouldRemoveSource"));
      }
    }
  }

  /// Where each name goes: its own name, one kept beside (`keep`), or the one there let go first (`replace`).
  async #place(t: Transfer, drive: Drive, items: Item[], stopped: () => boolean): Promise<void> {
    const listed = await drive.list(t.to.root, t.to.path, t.anywhere);
    const there = new Set(listed.entries.map((e) => key(e.name)));
    for (const name of t.from.names) {
      if (stopped()) return;
      const answer = t.conflicts[name];
      if (answer === "skip") continue;
      const dir = items.find((i) => i.path === name)?.dir ?? false;
      if (there.has(key(name)) && answer === "keep") {
        t.placed[name] = free(name, dir, (n) => there.has(key(n)));
        there.add(key(t.placed[name]!));
        continue;
      }
      if (there.has(key(name)) && answer === "replace") await removeOrTrash(drive, t.to.root, join2(t.to.path, name), t.anywhere);
      else if (there.has(key(name))) throw new DriveError("exists", `${name}: there is already one by that name`, undefined, code("station.refused.drive.nameTaken", { name: quote(name) }));
      t.placed[name] = name;
    }
  }

  /// One folder made, or one file put together beside where it goes and put there whole.
  async #copy(t: Transfer, drive: Drive, source: Source, item: Item, stopped: () => boolean): Promise<void> {
    const name = top(item.path);
    const placed = t.placed[name] ?? name;
    const to = join2(t.to.path, placed + item.path.slice(name.length));
    if (item.dir) {
      await drive.mkdir(t.to.root, to, t.anywhere).catch((e) => {
        if (!(e instanceof DriveError && e.code === "exists")) throw e;
      });
      return;
    }
    const id = `${t.id.slice(0, 32)}-${t.done}`;
    let mtime: number | null = null;
    for (;;) {
      const got = await source.read(item.path, t.at, source.part);
      // Changed meanwhile: from its start again, at its size now.
      if (mtime !== null && got.mtime !== mtime) {
        t.copied -= t.at;
        t.at = 0;
        mtime = null;
        continue;
      }
      mtime = got.mtime;
      if (got.size !== item.size) {
        t.total += got.size - item.size;
        item.size = got.size;
      }
      const put = await drive.upload(t.to.root, to, id, t.at, got.size, got.bytes, false, t.anywhere).catch((e) => {
        // The station has less of it than this transfer thought (restarted before its last part was synced): from there.
        if (e instanceof DriveError && e.code === "upload_lost" && e.have !== undefined) return { have: e.have, entry: null, lost: true };
        throw e;
      });
      if ("lost" in put) {
        t.copied -= t.at - put.have;
        t.at = put.have;
        continue;
      }
      t.copied += put.have - t.at;
      t.at = put.have;
      if (put.entry !== null || t.at >= got.size) return;
      if (stopped()) return;
      if (this.#deps.now() - this.#lastSave >= SAVE_EVERY_MS) this.#save(t);
    }
  }
}

const ended = (t: Transfer) => t.state === "done" || t.state === "cancelled";
