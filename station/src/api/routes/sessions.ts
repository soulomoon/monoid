// Sessions, threads and jobs as the pages read them (admin/mod.rs `route`): GET /sessions, /sessions/:key and its
// timeline, files, transcript and widget-state; GET /threads, /threads/:id; GET /jobs, /jobs/:id, /jobs/:id/log. As
// the Rust splits a path, its parts are those between slashes that are not empty, each percent-decoded (a `+` stays
// itself), and parts after the third do not count.
import { execFile, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { access, mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Answer, type Request, codedError, error, genericError, json, param, segment, thrownAnswer } from "../request.ts";
import type { Route, Tools } from "../admin.ts";
import { changed } from "./changed.ts";
import { ioMessage, mime } from "../../read/sessions.ts";
import { preview, dir as thumbsDir, thumbnail, wanted as wantedThumb } from "../../drive/thumbs.ts";
import { poster, wanted as wantedPoster } from "../../drive/posters.ts";
import { withLock, workspaceFile } from "../../sessions/archive.ts";
import { roomOfSoon } from "../../sessions/footprint.ts";
import { clean, samePath, within } from "../../ops/paths.ts";
import { sessionUploadSearchDirs } from "../../sessions/uploads-dir.ts";
import { readAt } from "../../drive/fs.ts";
import { runtimeKind } from "../../agents/runtime.ts";
import { skillsForRuntime, skillsForSession } from "../../sessions/skills.ts";

/// admin/mod.rs `segment_decode`.
/// What the Rust answers a path it has no route for.
const noRoute = (r: Request) => genericError(404, `no route ${r.method} ${r.path}`, { method: r.method, path: r.path });

/// A session no row names (a chat that is gone).
const unknownSession = (key: string) => codedError(404, `unknown session ${key}`, "station.refused.chat.gone");
/// A file nobody sent (a lookup miss), and a file that was there at the lookup and is not at the read: both the key of
/// the miss, which the core words in the reader's language.
const fileNotFound = (status = 404) => codedError(status, "station.files.notFound", "station.files.notFound");
/// A read of a file on the disk that failed after its lookup (never a git place: a failed `git` is no vanished file,
/// and a missing `git` binary is `spawn ENOENT`): a file gone meanwhile is a miss the person is told of (its status stays 500);
/// any other fault (no right to read it, a disk error) is the station's, its OS text as the cause.
const ioFailed = (e: unknown): Answer =>
  (e as NodeJS.ErrnoException)?.code === "ENOENT" ? fileNotFound(500) : genericError(500, ioMessage(e as NodeJS.ErrnoException));

/// A file sent in a session's chat: in its workspace's uploads (its path), or packed with its
/// archived workspace.
type Found = { contentType: string; file: string } | { contentType: string; archived: { room: string; path: string; relative: string } };

/// The file `name` of session `key`'s chat, as `Found`; else the answer to give. Found here, as it is asked, with no
/// read in line before it: its session's workspace is the store's (this thread's own connection, the row in its
/// memory), the rest is the disk's, asked off this thread. Asked of the readers, on a station (2026-11-02) an image waited
/// 26 s in line for a lookup of 5 ms.
async function uploaded(tools: Tools, r: Request, key: string, name: string): Promise<Found | Answer> {
  const row = tools.store?.getSession(key) ?? null;
  if (row === null) return unknownSession(key);
  const notFound = () => fileNotFound();
  const base = name.split(/[/\\]/).at(-1) ?? "";
  if (base === "") return notFound();
  const searchDirs = tools.data !== undefined ? sessionUploadSearchDirs(tools.data, key, row.workspace) : [clean(join(row.workspace, "uploads"))];
  for (const uploads of searchDirs) {
    const path = clean(`${uploads}/${base}`);
    if (!within(path, uploads) || samePath(path, uploads)) continue;
    if ((await stat(path).catch(() => null))?.isFile()) return { contentType: mime(path), file: path };
  }
  const uploads = clean(join(row.workspace, "uploads"));
  const path = clean(`${uploads}/${base}`);
  if (!within(path, uploads) || samePath(path, uploads)) return notFound();
  // Packed with its archived workspace: the route reads it out of the archive (sessions/archive.ts), under its lock.
  const room = tools.data === undefined ? null : await roomOfSoon(tools.data, row.workspace);
  if (room === null || !(await stat(join(room, "workspace.tar.zst")).then(() => true, () => false))) return notFound();
  return { contentType: mime(path), archived: { room, path, relative: `uploads/${base}` } };
}

const answered = (contentType: string, body: Answer["body"], extra: Record<string, string> = {}): Answer => ({
  status: 200,
  headers: { "content-type": contentType, "cache-control": "private, max-age=3600", ...extra },
  body,
});

/// A file on the disk as it goes out: read as it is sent once it is big, not taken into memory whole.
async function fromDisk(contentType: string, path: string): Promise<Answer> {
  try {
    const size = (await stat(path)).size;
    if (size <= STREAMED) return answered(contentType, await readFile(path));
    await access(path);
    return answered(contentType, createReadStream(path, { highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>);
  } catch (e) {
    return ioFailed(e);
  }
}
/// Over this a file is sent as it is read.
const STREAMED = 8 * 1024 * 1024;

/// Looks up a deferred platform file belonging to one of session `key`'s threads by its upload basename.
function deferredOf(tools: Tools, key: string, name: string) {
  const base = name.split(/[/\\]/).at(-1) ?? "";
  if (base === "" || tools.agents === undefined) return null;
  return tools.agents.hub.deferredFileForSession(key, base);
}

/// The bytes of a file sent in a chat, answered as files.rs does; an error as it came. With `thumb`, an image's thumbnail
/// (made by the image codecs off this thread when it is not yet: drive/thumbs.ts), or the image itself when it gets none
/// (small already, not an image). With `thumb` 2, its preview for the whole-window viewer, or the image itself where it
/// gets none: a core tells which by the bytes, the image's size (what a station from before answers too). One packed
/// with its archived workspace is read out of the archive here, under the room's lock (sessions/archive.ts).
/// For an unfetched deferred platform file (`deferred_files`): `thumb=1` fetches only the platform thumbnail when
/// available (never downloading the full original file); opening/previewing/downloading fetches the original on demand.
async function file(tools: Tools, r: Request, key: string, name: string, thumb: "1" | "2" | null): Promise<Answer> {
  let found = await uploaded(tools, r, key, name);
  if ("status" in found) {
    if (found.status !== 404) return found;
    const deferred = deferredOf(tools, key, name);
    if (deferred === null) return (await fromCloud(tools, key, name, thumb !== null)) ?? found;
    const hub = tools.agents!.hub;
    if (thumb === "1" && deferred.file.thumbUrl) {
      try {
        const remoteThumb = await hub.downloadDeferredThumb(key, deferred.thread, deferred.connect, deferred.file);
        if (remoteThumb !== null) {
          const small = tools.data !== undefined && wantedThumb(remoteThumb.path) ? await thumbnail(remoteThumb.path, thumbsDir(tools.data)) : null;
          return small !== null ? fromDisk(small.type, small.path) : fromDisk(remoteThumb.type, remoteThumb.path);
        }
      } catch (e) {
        return thrownAnswer(e, 502);
      }
    }
    try {
      await hub.fetchDeferredFile(key, deferred.thread, deferred.connect, deferred.file.id);
    } catch (e) {
      return thrownAnswer(e, 502);
    }
    found = await uploaded(tools, r, key, name);
    if ("status" in found) return found;
  }
  if ("archived" in found) {
    const { room, path, relative } = found.archived;
    // Restored meanwhile: it is back in its upload directory.
    const bytes = await withLock(room, async () => (await readFile(path).catch(() => null)) ?? workspaceFile(room, relative, { program: tools.packed }));
    return bytes === null ? fileNotFound() : answered(found.contentType, bytes);
  }
  const made = thumb === "1" ? thumbnail : thumb === "2" ? preview : null;
  const small = made !== null && tools.data !== undefined ? await made(found.file, thumbsDir(tools.data)) : null;
  return small !== null ? fromDisk(small.type, small.path) : fromDisk(found.contentType, found.file);
}

/// A file of a session on the disk, for a part of it or its poster: one packed with its archived workspace is put back
/// in its upload directory first (as sending it again does), so its parts are read from there. Its path and type, or the
/// answer to give instead. When `allowDeferred` is true (explicit file/part reads), an unfetched deferred platform file
/// is downloaded on demand; video posters pass `false` so viewing a chat never downloads an unplayed video.
async function onDisk(tools: Tools, r: Request, key: string, name: string, allowDeferred = true, part?: { offset: number; length: number }): Promise<{ path: string; type: string } | Answer> {
  let found = await uploaded(tools, r, key, name);
  if ("status" in found) {
    if (!allowDeferred || found.status !== 404) return found;
    const deferred = deferredOf(tools, key, name);
    if (deferred === null) {
      // In its conversation's cloud archive: back in its upload directory first (with the rest of its session's).
      try {
        if (part) {
          const base = name.split(/[/\\]/).at(-1) ?? "";
          const got = base && await tools.agents?.hub.cloudArchive?.attachment(key, base, true);
          if (got && got.display) {
            return answered(got.kind || mime(base), got.display.subarray(part.offset, part.offset + part.length), {
              "stillfail-preview": String(got.version ?? 0), "stillfail-total": String(got.size),
            });
          }
        }
        if (!(await broughtBack(tools, key))) return found;
      } catch (e) {
        return thrownAnswer(e, 502);
      }
    } else {
      try {
        await tools.agents!.hub.fetchDeferredFile(key, deferred.thread, deferred.connect, deferred.file.id);
      } catch (e) {
        return thrownAnswer(e, 502);
      }
    }
    found = await uploaded(tools, r, key, name);
    if ("status" in found) return found;
  }
  if ("file" in found) return { path: found.file, type: found.contentType };
  const { room, path, relative } = found.archived;
  const back = await withLock(room, async () => {
    if (await access(path).then(() => true, () => false)) return true;
    const bytes = await workspaceFile(room, relative, { program: tools.packed });
    if (bytes === null) return false;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    return true;
  });
  return back ? { path, type: found.contentType } : fileNotFound();
}

/// A file sent in session `key`'s chat that its conversation's cloud archive holds (replica/cloud-archive.ts): its bytes
/// as they are read and decrypted, nothing put on the disk; null when the
/// archive holds none of that name; an archive not reached is said as such.
async function fromCloud(tools: Tools, key: string, name: string, preview: boolean): Promise<Answer | null> {
  const cloud = tools.agents?.hub.cloudArchive ?? null;
  if (cloud === null) return null;
  const base = name.split(/[/\\]/).at(-1) ?? "";
  if (base === "") return null;
  try {
    const got = await cloud.attachment(key, base, preview);
    if (got === null) return null;
    return answered(got.kind || mime(base), got.body);
  } catch (e) {
    return thrownAnswer(e, 502);
  }
}

/// Session `key`'s transcripts and files sent brought back from its conversation's cloud archive, when it is there.
async function broughtBack(tools: Tools, key: string): Promise<boolean> {
  const hub = tools.agents?.hub;
  if (hub?.cloudArchive == null || tools.store?.cloudEvictedSession(key) !== true) return false;
  await hub.cloudArchive.transcripts([key]);
  return true;
}

/// The most a part (GET /sessions/:key/parts) takes.
const MAX_PART = 8 * 1024 * 1024;

/// `offset` and `length` as a part asks them (`length` MAX_PART at most); null when they are not numbers or too long.
function rangeOf(r: Request): { offset: number; length: number } | null {
  const num = (name: string, fallback: number) => {
    const v = param(r, name);
    return v === undefined ? fallback : /^[0-9]+$/.test(v) ? Number(v) : -1;
  };
  const offset = num("offset", 0);
  const length = num("length", MAX_PART);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > MAX_PART) return null;
  return { offset, length };
}

/// `length` bytes of the file at `path` from `offset` (fewer at its end), answered as `type` with its whole size
/// (`stillfail-total`) and `extra`.
async function rangeAnswer(path: string, type: string, offset: number, length: number, extra: Record<string, string> = {}): Promise<Answer> {
  let handle;
  try {
    handle = await open(path, "r");
    const total = (await handle.stat()).size;
    const bytes = await readAt(handle, offset, Math.max(0, Math.min(length, total - offset)));
    return answered(type, bytes, { ...extra, "stillfail-total": String(total) });
  } catch (e) {
    return ioFailed(e);
  } finally {
    await handle?.close();
  }
}

/// GET /sessions/:key/parts?name=&offset=&length=: `length` bytes of a file from `offset` (fewer at its end), with its
/// whole size (`stillfail-total`): a big file is fetched a part at a time, onto the disk, never all in memory.
/// With `thumb=2`, a part of its preview for the whole-window viewer (as /files' `thumb=2`), so a read of it stopped
/// short goes on from where it stopped: `stillfail-preview` says which it is, the preview's version (its file's mtime,
/// as it is made again only when gone) or `0` where it gets none and the part is the file's itself.
async function part(tools: Tools, r: Request, key: string): Promise<Answer> {
  const range = rangeOf(r);
  if (range === null) return genericError(400, "invalid offset or length");
  const found = await onDisk(tools, r, key, param(r, "name") ?? "", true, param(r, "thumb") === "2" ? range : undefined);
  if ("status" in found) return found;
  if (param(r, "thumb") !== "2") return rangeAnswer(found.path, found.type, range.offset, range.length);
  const made = tools.data === undefined ? null : await preview(found.path, thumbsDir(tools.data));
  const version = made === null ? null : await stat(made.path).then((s) => Math.max(1, Math.trunc(s.mtimeMs)), () => null);
  if (made === null || version === null) return rangeAnswer(found.path, found.type, range.offset, range.length, { "stillfail-preview": "0" });
  return rangeAnswer(made.path, made.type, range.offset, range.length, { "stillfail-preview": String(version) });
}

/// GET /sessions/:key/poster?name=: a video's poster (drive/posters.ts), a JPEG; 404 when none can be made.
/// For an unfetched deferred platform video, fetches only the platform cover (`thumbUrl`, e.g. Slack `thumb_video` or
/// Feishu `image_key`) when available, and returns 404 otherwise without ever downloading the video itself.
async function posterOf(tools: Tools, r: Request, key: string, dataDir: string | undefined): Promise<Answer> {
  const name = param(r, "name") ?? "";
  if (dataDir === undefined || !wantedPoster(name)) return genericError(404, "no poster");
  const found = await onDisk(tools, r, key, name, false);
  if ("status" in found) {
    if (found.status !== 404) return found;
    const deferred = deferredOf(tools, key, name);
    if (deferred?.file.thumbUrl) {
      try {
        const cover = await tools.agents!.hub.downloadDeferredThumb(key, deferred.thread, deferred.connect, deferred.file);
        if (cover !== null) {
          const small = wantedThumb(cover.path) ? await thumbnail(cover.path, thumbsDir(dataDir)) : null;
          return small !== null ? fromDisk(small.type, small.path) : fromDisk(cover.type, cover.path);
        }
      } catch {
        return genericError(404, "no poster");
      }
    }
    return genericError(404, "no poster");
  }
  const made = await poster(found.path, thumbsDir(dataDir));
  return made === null ? genericError(404, "no poster") : fromDisk("image/jpeg", made);
}

/// What a file read (`sessionPlace`) found. When `git` is set, the file lives in a shared
/// repository cache's latest fetched commit (`<data>/repos`) whose working tree is absent (bare)
/// or behind the fetched remote ref, so bytes and directory entries are read directly from git.
type GitPlace = { repo: string; ref: string; file: string };
type Place = { path: string; name: string; dir: boolean; size: number; mtime: number; contentType: string; git?: GitPlace };

const GIT_READ_TIMEOUT_MS = 15_000;

/// Read a byte slice `[offset, offset + length)` from a git blob without writing to disk,
/// stopping the child process as soon as the requested window has been collected.
function gitBlobSlice(git: GitPlace, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", git.repo, "cat-file", "blob", `${git.ref}:${git.file}`], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_READ_TIMEOUT_MS,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    const end = offset + length;
    const chunks: Buffer[] = [];
    let seen = 0;
    let settled = false;
    let early = false;
    let errText = "";
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    child.stdout.on("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || early) return;
      const chunkStart = seen;
      const chunkEnd = seen + chunk.length;
      seen = chunkEnd;
      if (chunkEnd > offset && chunkStart < end) {
        const from = Math.max(0, offset - chunkStart);
        const to = Math.min(chunk.length, end - chunkStart);
        if (to > from) chunks.push(chunk.subarray(from, to));
      }
      if (seen >= end) {
        early = true;
        child.stdout.destroy();
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errText.length < 512) errText += chunk.toString("utf8");
    });
    child.on("error", (err) => done(() => reject(err)));
    child.on("close", (code) => {
      if (early || code === 0) return done(() => resolve(Buffer.concat(chunks)));
      done(() => reject(new Error(errText.trim() || `git cat-file exited with ${code}`)));
    });
  });
}

/// List visible (non-dot) entries of a git tree object for `/sessions/:key/peek`.
function gitTreeEntries(git: GitPlace): Promise<{ name: string; dir: boolean }[]> {
  const spec = git.file === "" ? git.ref : `${git.ref}:${git.file}`;
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["--literal-pathspecs", "-C", git.repo, "ls-tree", "-z", spec],
      { encoding: "utf8", maxBuffer: 16 << 20, timeout: GIT_READ_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true },
      (err, stdout) => {
        if (err !== null) return reject(err);
        const entries: { name: string; dir: boolean }[] = [];
        for (const raw of stdout.split("\0")) {
          if (raw === "") continue;
          const tab = raw.indexOf("\t");
          if (tab < 0) continue;
          const header = raw.slice(0, tab);
          const name = raw.slice(tab + 1);
          if (name === "" || name.startsWith(".")) continue;
          const toks = header.split(" ").filter(Boolean);
          if (toks.length < 2) continue;
          entries.push({ name, dir: toks[1] === "tree" });
        }
        resolve(entries);
      },
    );
  });
}

/// How much of a file a peek reads, at most: its lines are looked for in this.
const PEEK_BYTES = 64 * 1024;
/// The lines a peek gives: around the one asked for, else the first.
const PEEK_LINES = 12;
/// A line of a peek is cut to this many characters.
const PEEK_LINE = 240;
/// The most an image a peek gives as itself (else its thumbnail).
const PEEK_IMAGE = 256 * 1024;
/// The most a file opened whole (GET /sessions/:key/open) takes.
const OPEN_MAX = 16 * 1024 * 1024;

/// The file a request names (`path`), as `sessionPlace` finds it; else the answer to give.
async function placeOf(read: Tools["read"], r: Request, key: string): Promise<Place | Answer> {
  const answer = await read(r, "sessionPlace", { key, path: param(r, "path") ?? "", lang: r.lang });
  if (answer.status !== 200 || !Buffer.isBuffer(answer.body)) return answer;
  return JSON.parse(answer.body.toString("utf8")) as Place;
}

const jsonAnswer = (value: unknown): Answer => json(200, JSON.stringify(value));

/// GET /sessions/:key/peek?path=&line=: what a file a message names is, for its preview card: its path, size and when
/// it changed, and a glimpse: a few of its lines (around `line`), an image (its thumbnail), a directory's first
/// entries; nothing of a binary file.
async function peek(read: Tools["read"], r: Request, key: string, dataDir: string | undefined): Promise<Answer> {
  const found = await placeOf(read, r, key);
  if ("status" in found) return found;
  const { path, name, dir, size, mtime, contentType } = found;
  const base = { path, name, size, mtime, type: contentType };
  try {
    if (dir) {
      if (found.git !== undefined) {
        const entries = await gitTreeEntries(found.git);
        entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
        return jsonAnswer({ ...base, kind: "dir", entries: entries.slice(0, 12).map((e) => (e.dir ? `${e.name}/` : e.name)), count: entries.length });
      }
      const entries = (await readdir(path, { withFileTypes: true })).filter((e) => !e.name.startsWith("."));
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      return jsonAnswer({ ...base, kind: "dir", entries: entries.slice(0, 12).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)), count: entries.length });
    }
    if (contentType.startsWith("image/")) {
      if (found.git !== undefined) {
        const bytes = size <= PEEK_IMAGE ? await gitBlobSlice(found.git, 0, size) : null;
        return jsonAnswer({ ...base, kind: "image", ...(bytes ? { image: { type: contentType, data: bytes.toString("base64") } } : {}) });
      }
      const small = wantedThumb(name) && size > PEEK_IMAGE && dataDir !== undefined ? await thumbnail(path, thumbsDir(dataDir)) : null;
      const [file, type] = small !== null ? [small.path, small.type] : [path, contentType];
      const bytes = small !== null || size <= PEEK_IMAGE ? await readFile(file) : null;
      return jsonAnswer({ ...base, kind: "image", ...(bytes ? { image: { type, data: bytes.toString("base64") } } : {}) });
    }
    let head: Buffer;
    if (found.git !== undefined) {
      head = await gitBlobSlice(found.git, 0, Math.min(size, PEEK_BYTES));
    } else {
      const handle = await open(path, "r");
      try {
        head = Buffer.alloc(Math.min(size, PEEK_BYTES));
        const { bytesRead } = await handle.read(head, 0, head.length, 0);
        head = head.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    }
    if (head.includes(0)) return jsonAnswer({ ...base, kind: "binary" });
    const lines = head.toString("utf8").split(/\r?\n/);
    // The last line of a cut read may be cut itself.
    if (size > head.length) lines.pop();
    const asked = Number(param(r, "line") ?? "");
    const at = Number.isSafeInteger(asked) && asked > 0 && asked <= lines.length ? asked : null;
    const start = at === null ? 1 : Math.max(1, at - 3);
    const shown = lines.slice(start - 1, start - 1 + PEEK_LINES).map((l) => (Array.from(l).length > PEEK_LINE ? `${Array.from(l).slice(0, PEEK_LINE).join("")}…` : l));
    return jsonAnswer({ ...base, kind: "text", lines: { start, text: shown, ...(at === null ? {} : { at }) } });
  } catch (e) {
    return found.git === undefined ? ioFailed(e) : error(500, ioMessage(e as NodeJS.ErrnoException));
  }
}

/// GET /sessions/:key/open?path=: a file a message names, whole (at most OPEN_MAX), for the preview over the window:
/// `{name, type, size, bytes}` (base64); with `raw=1`, its bytes as they are, its name and path in `stillfail-name` and
/// `stillfail-path` (URI-encoded), as a client from now asks it (base64 made it a third bigger, and slow to read back).
/// With `raw=1` and `offset` or `length`: only that part of it (as /parts gives one, its whole size in
/// `stillfail-total`), however big it is: a text shown as it comes, read on as it is read.
/// With `raw=1` it says what version of the file it is (`stillfail-mtime`, beside its size), so a device keeps what it
/// read of it; asked with `have=<mtime>:<size>` of the version it keeps, the file not changed since is answered 304
/// with no bytes (whole or a part: they are the device's already).
async function openFile(read: Tools["read"], r: Request, key: string): Promise<Answer> {
  const found = await placeOf(read, r, key);
  if ("status" in found) return found;
  if (found.dir) return codedError(400, "a directory", "station.refused.file.isFolder");
  const named = { "stillfail-name": encodeURIComponent(found.name), "stillfail-path": encodeURIComponent(found.path), "stillfail-mtime": String(found.mtime) };
  if (param(r, "raw") === "1" && param(r, "have") === `${found.mtime}:${found.size}`) {
    return { status: 304, headers: { "content-type": found.contentType, "cache-control": "no-store", ...named, "stillfail-total": String(found.size) }, body: Buffer.alloc(0) };
  }
  if (param(r, "raw") === "1" && (param(r, "offset") !== undefined || param(r, "length") !== undefined)) {
    const range = rangeOf(r);
    if (range === null) return genericError(400, "invalid offset or length");
    if (found.git !== undefined) {
      try {
        const take = Math.max(0, Math.min(range.length, found.size - range.offset));
        const bytes = await gitBlobSlice(found.git, range.offset, take);
        return answered(found.contentType, bytes, { ...named, "stillfail-total": String(found.size) });
      } catch (e) {
        return error(500, ioMessage(e as NodeJS.ErrnoException));
      }
    }
    return rangeAnswer(found.path, found.contentType, range.offset, range.length, named);
  }
  if (found.size > OPEN_MAX) return codedError(413, "too big to open here", "station.refused.file.tooBigToOpen");
  try {
    const bytes = found.git !== undefined ? await gitBlobSlice(found.git, 0, found.size) : await readFile(found.path);
    if (param(r, "raw") === "1") return answered(found.contentType, bytes, named);
    return jsonAnswer({ name: found.name, path: found.path, type: found.contentType, size: bytes.length, bytes: bytes.toString("base64") });
  } catch (e) {
    return found.git === undefined ? ioFailed(e) : error(500, ioMessage(e as NodeJS.ErrnoException));
  }
}

const sessionsOf = (r: Request) => ({ connect: param(r, "connect") ?? null, archived: param(r, "archived") === "1", lang: r.lang, viewer: r.viewer });
// `archived=0`: only the threads a live chat is in (what a device lists first; it reads an archived one by its session).
const threadsOf = (r: Request) => ({
  viewer: r.viewer,
  session: param(r, "session") ?? null,
  lang: r.lang,
  ...(param(r, "archived") === "0" ? { archived: false } : {}),
});

/// GET /sessions/:key/skills: slash-invocable skills available for session `key`'s attached runtime and workspace.
async function sessionSkillsRoute(tools: Tools, _r: Request, key: string): Promise<Answer> {
  const row = tools.store?.getSession(key) ?? null;
  if (row === null) return unknownSession(key);
  if (tools.agents === undefined) return jsonAnswer({ runtime: runtimeKind(row.runtime) ?? null, skills: [] });
  const { runtime, skills } = await skillsForSession(tools.agents.hub, key);
  return jsonAnswer({ runtime, skills });
}

/// GET /skills?runtime=&preset=&profile=: slash-invocable skills for a new chat before a session exists.
async function runtimeSkillsRoute(tools: Tools, r: Request): Promise<Answer> {
  const runtime = param(r, "runtime") ?? null;
  if (tools.agents === undefined) return jsonAnswer({ runtime: runtime ? (runtimeKind(runtime) ?? null) : null, skills: [] });
  const listed = await skillsForRuntime(tools.agents.hub, r.viewer.workspace ?? null, {
    runtime,
    preset: param(r, "preset") ?? null,
    profile: param(r, "profile") ?? null,
  });
  return jsonAnswer(listed);
}

export const routes = (tools: Tools): Route[] => {
  // The agents' side as it is when asked (made after the admin API: services.ts AgentsSide).
  const { read } = tools;
  return [
    { method: "GET", pattern: /^\/skills$/, handle: (r) => runtimeSkillsRoute(tools, r) },
    { method: "GET", pattern: /^\/sessions$/, handle: (r) => read(r, "sessions", sessionsOf(r)) },
    { method: "POST", pattern: /^\/changed\/sessions$/, handle: (r) => changed(read, r, "sessions", sessionsOf(r), "key") },
    { method: "POST", pattern: /^\/changed\/threads$/, handle: (r) => changed(read, r, "threads", threadsOf(r), "id") },
    {
      method: "GET",
      pattern: /^\/*sessions\/+([^/]+)(?:\/+([^/]+))?(?:\/.*)?$/,
      handle: async (r, [rawKey, rawAction]) => {
        const key = segment(rawKey!);
        const action = rawAction === undefined ? undefined : segment(rawAction);
        if (action === undefined) return read(r, "session", { key, viewer: r.viewer, lang: r.lang, turns: param(r, "turns"), jobs: param(r, "jobs") });
        // `brief=1`: in brief (what a history shows unopened); `from`, `to`: those entries whole, as one is opened.
        if (action === "timeline") return read(r, "timeline", { key, before: param(r, "before"), limit: param(r, "limit"), lang: r.lang, from: param(r, "from"), to: param(r, "to"), brief: param(r, "brief"), after: param(r, "after") });
        if (action === "files") {
          const thumb = param(r, "thumb");
          return file(tools, r, key, param(r, "name") ?? "", thumb === "1" || thumb === "2" ? thumb : null);
        }
        if (action === "parts") return part(tools, r, key);
        if (action === "poster") return posterOf(tools, r, key, tools.agents?.hub.config().dataDir);
        if (action === "transcript") return read(r, "transcriptFile", { key, lang: r.lang });
        if (action === "widget-state") return read(r, "widgetState", { key, path: param(r, "path"), lang: r.lang });
        if (action === "peek") return peek(tools.read, r, key, tools.agents?.hub.config().dataDir);
        if (action === "open") return openFile(read, r, key);
        if (action === "skills") return sessionSkillsRoute(tools, r, key);
        return noRoute(r);
      },
    },
    { method: "GET", pattern: /^\/threads$/, handle: (r) => read(r, "threads", threadsOf(r)) },
    {
      // GET /threads/:id/entries is the chats' (routes/chats.ts), …/relay the hub's (routes/hub.ts: where it can be
      // relayed); any other action is none, once the thread is there.
      method: "GET",
      pattern: /^\/*threads\/+([^/]+)(?:\/+(?!(?:entries|relay)(?:\/|$))([^/]+)(?:\/.*)?|\/*)$/,
      handle: async (r, [rawId, rawAction]) => {
        const id = segment(rawId!);
        const answer = await read(r, "thread", { id, viewer: r.viewer, lang: r.lang });
        if (rawAction === undefined || answer.status !== 200) return answer;
        if (segment(rawAction) === "entries") return read(r, "entries", { viewer: r.viewer, thread: Number(id), params: r.query });
        return noRoute(r);
      },
    },
    // `chats=0`: without the chat each is in, for a device that names it from the sidebar it holds.
    { method: "GET", pattern: /^\/jobs$/, handle: (r) => read(r, "openJobs", { viewer: r.viewer, lang: r.lang, chats: param(r, "chats") !== "0" }) },
    {
      method: "GET",
      pattern: /^\/*jobs\/+([^/]+)(?:\/+([^/]+))?(?:\/.*)?$/,
      handle: async (r, [rawId, rawAction]) => {
        const id = segment(rawId!);
        const action = rawAction === undefined ? undefined : segment(rawAction);
        if (action === undefined) return read(r, "job", { id });
        if (action === "log") return read(r, "jobLog", { id, lines: param(r, "lines") });
        return noRoute(r);
      },
    },
  ];
};
