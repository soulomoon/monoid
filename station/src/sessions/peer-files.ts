// Files between sessions on different stations of the workspace: an agent reading a chat there (chat_read) gets its
// attachments here, and one writing to a session there (session_send) takes its files along. Both go over the station
// transport, each whole after one request or answer (to and from a station from before, in chunks), as task files do
// (jobs/remote.ts), with no more trust than the chats' pages need: a chat's attachments are what any member of the
// workspace sees on its page.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { anyBaseName, clean, samePath } from "../ops/paths.ts";
import type { Attachment } from "../store/store.ts";
import { CHUNK, hash, Refused } from "../jobs/remote.ts";
import { type Bytes, NoBytes, bytesOf, withBytes } from "../mesh/bus.ts";
import { fileBytes, writeBytes } from "../mesh/files.ts";
import { withLock, workspaceFile } from "./archive.ts";
import { roomOfSoon } from "./footprint.ts";
import type { PackedProgram } from "./packed-mb.ts";
import type { Hub } from "./hub.ts";
import { shownFactsSoon } from "./image-size.ts";
import { assertDeliveryTargetAllowed, type DeliverySender, type DeliveryTarget, fromBefore, named, resolveHandoverDelivery, sessionWorkspace, shareThreadOf, validateWirePeerRequest } from "./others.ts";
import { copyAttachment } from "./attachment-copy.ts";
import { resolveSessionUploadsDir, sessionUploadSearchDirs } from "./uploads-dir.ts";

type Json = any;
type Call = (station: string, request: any) => Promise<Json>;
export type PutCall = DeliverySender;

/// The method a chat's attachment is read by, a chunk at a time (`fileForPeer`).
export const FILE = "session.file";
/// The method a file sent along with a message comes by, a chunk at a time, before the message (`putForPeer`).
export const PUT = "session.put";

/// A `session.put` file-staging request (whole-stream or chunked) sent to another station:
/// `toWorkspace` is required so neither direct nor handover paths can omit the addressed workspace.
export type PeerPutRequest =
  | {
      method: typeof PUT;
      session: string;
      to: string;
      toWorkspace: string;
      id: string;
      name: string;
      size: number;
    }
  | {
      method: typeof PUT;
      session: string;
      to: string;
      toWorkspace: string;
      id: string;
      name: string;
      offset: number;
      data: string;
      final: boolean;
    };

/// Attachments up to this size come with a read of their chat by themselves; larger ones when asked for.
export const FETCHED = 16 * 1024 * 1024;
/// At most this much comes by itself with one read.
const FETCHED_IN_ALL = 64 * 1024 * 1024;
/// As chat_post: at most this many files of at most this size with one message.
const MAX_FILES = 10;
const MAX_SENT = 50 * 1024 * 1024;
/// A file sent along that its message never claimed is removed after this long.
const STAGED_MS = 24 * 3600 * 1000;

/// An attachment as messages keep it: pictures and films measured, so pages hold their place (a film's length and
/// frames with it).
async function attachment(name: string, path: string, size: number): Promise<Attachment> {
  return { name, path, size, ...(await shownFactsSoon(path)) };
}

/// What is at `path`, or null where nothing is.
const statOf = (path: string) => stat(path).catch(() => null);

/// A chunk of the file at `path` from `offset` for a station from before (`whole`: all of it from there, after the
/// answer), of a file `isFile` is asked of first.
async function chunkOf(path: string, flags: number, offset: number, whole: boolean, notFile: () => Error): Promise<Json> {
  const file = await open(path, flags);
  let size: number;
  try {
    const st = await file.stat();
    if (!st.isFile()) throw notFile();
    size = st.size;
    if (offset > size) throw new Error("offset past end");
    if (!whole) {
      const buffer = Buffer.alloc(CHUNK);
      const { bytesRead: n } = await file.read(buffer, 0, CHUNK, offset);
      return { data: buffer.subarray(0, n).toString("base64"), size, eof: offset + n >= size };
    }
  } finally {
    await file.close();
  }
  return withBytes({ size }, fileBytes(path, offset, size));
}

// ── a chat's attachments, read from another station ──────────────────────────────────────────────────────────────

/// What another station's session reads of a chat's attachment here (`fetchAttachments` there): a file in the uploads of one of its sessions, the files its page shows (GET /sessions/:key/files), maybe packed with its
/// archived workspace, all of it from `offset` after the answer (`whole`; a station from before asks for a chunk at a
/// time). `ws`: the workspace it was asked in, whose chats it reads (null: any, as xshare/index.ts checked).
export async function fileForPeer(hub: Hub, request: Json, ws: string | null = null, packed?: PackedProgram): Promise<Json> {
  const chat = typeof request?.chat === "string" ? request.chat : "";
  const given = typeof request?.path === "string" ? request.path : "";
  const offset = typeof request?.offset === "number" && Number.isSafeInteger(request.offset) && request.offset >= 0 ? request.offset : 0;
  if (chat.trim() === "" || given === "") throw new Error("chat and path are required");
  const what = named(hub, chat, ws);
  // One of another workspace fetches only what is attached in the chat a share gives it (shareThreadOf), never the
  // other files of the sessions of that chat.
  const shared = what.type === "session" && ws !== null && !hub.inWorkspace(what.key, ws) ? shareThreadOf(hub, what.key) : undefined;
  if (shared === null) throw new Error(`${given} is not a file of that chat`);
  const sessions = shared !== undefined ? hub.store.threadSessions(shared.id).map((m) => m.session) : what.type === "session" ? [what.key] : hub.store.threadSessions(what.thread.id).map((m) => m.session);
  const path = clean(given);
  const base = basename(path);
  const dataDir = hub.config().dataDir;
  const row = sessions.map((k) => hub.store.getSession(k)).find((s) => s !== null && sessionUploadSearchDirs(dataDir, s.key, s.workspace).some((d) => samePath(d, dirname(path))));
  if (!row || base === "" || base === "." || base === "..") throw new Error(`${given} is not a file of that chat`);
  if (shared !== undefined && !hub.store.threadHasAttachment(shared.id, given) && !hub.store.threadHasAttachment(shared.id, path)) throw new Error(`${given} is not a file of that chat`);
  const whole = request?.whole === true;
  if ((await statOf(path)) !== null) return chunkOf(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, offset, whole, () => new Error(`${given} is not a file of that chat`));
  // Packed with its archived workspace: read out of the archive once, under its lock (as the pages read it), and kept
  // a while for the chunks after the first, which would each go through the archive again.
  const dir = join(hub.config().dataDir, "remote", "served");
  const kept = join(dir, hash([path]));
  if (offset === 0 || (await statOf(kept)) === null) {
    const room = await roomOfSoon(hub.config().dataDir, row.workspace);
    const bytes = room === null ? null : await withLock(room, async () => workspaceFile(room, `uploads/${base}`, { program: packed }));
    if (bytes === null) throw new Error(`${given} is gone from that chat`);
    await mkdir(dir, { recursive: true });
    await sweep(hub, dir);
    const part = `${kept}.part-${randomUUID().slice(0, 8)}`;
    await writeFile(part, bytes);
    await rename(part, kept);
  }
  return chunkOf(kept, constants.O_RDONLY, offset, whole, () => new Error(`${given} is gone from that chat`));
}

/// A chat's attachment as another station lists it (chat_read's answer there).
export type Listed = { path: string; name: string; size: number };

/// Reads `files` of a chat on station `station` into session `key`'s uploads (uploads/<station>/), each once: the ones
/// up to FETCHED by themselves, the ones in `wanted` whatever their size. Where each landed by its path there, and what
/// was not fetched and why.
export async function fetchAttachments(hub: Hub, key: string, call: Call, station: string, chat: string, files: Listed[], wanted: string[]): Promise<{ here: Map<string, string>; left: string[] }> {
  const row = hub.store.getSession(key);
  if (!row) throw new Error("unknown session");
  const dir = join(await resolveSessionUploadsDir(hub.config().dataDir, key, row.workspace), station.slice(0, 12));
  const here = new Map<string, string>();
  const left: string[] = [];
  let budget = FETCHED_IN_ALL;
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    const asked = wanted.includes(file.path);
    // Another station's path, Unix's or Windows'.
    const local = join(dir, anyBaseName(file.path));
    if ((await statOf(local))?.size === file.size) {
      here.set(file.path, local);
      continue;
    }
    if (!asked && (file.size > FETCHED || file.size > budget)) {
      left.push(`${file.path} (${file.size} bytes)`);
      continue;
    }
    try {
      await download(call, station, chat, file.path, local);
      here.set(file.path, local);
      if (!asked) budget -= file.size;
    } catch (error) {
      left.push(`${file.path} (${why(error)})`);
    }
  }
  // Asked for by its path, from messages read before.
  for (const path of wanted) {
    if (seen.has(path)) continue;
    seen.add(path);
    const local = join(dir, anyBaseName(path));
    try {
      if ((await statOf(local)) === null) await download(call, station, chat, path, local);
      here.set(path, local);
    } catch (error) {
      left.push(`${path} (${why(error)})`);
    }
  }
  return { here, left };
}

/// Why a file did not come: a station from before files are read takes the request for a task.
const why = (error: unknown) => (error instanceof Refused && fromBefore((error as Error).message) ? "that station is not updated yet to give files" : (error as Error).message);

/// One file of a chat there into `local`, which appears only once all of it came: whole after one answer (a station from
/// before answers a chunk, and is asked for each).
async function download(call: Call, station: string, chat: string, path: string, local: string): Promise<void> {
  await mkdir(dirname(local), { recursive: true });
  const part = `${local}.part-${randomUUID().slice(0, 8)}`;
  const file = await open(part, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    let offset = 0;
    for (;;) {
      const got = await call(station, { method: FILE, chat, path, offset, whole: true });
      const bytes = bytesOf(got);
      if (bytes !== null) {
        const size = typeof got?.size === "number" ? got.size : 0;
        offset += await writeBytes(file, bytes, offset, size);
        if (offset !== size) throw new Error("the file stopped coming");
        break;
      }
      const data = Buffer.from(typeof got?.data === "string" ? got.data : "", "base64");
      for (let at = 0; at < data.length; ) at += (await file.write(data, at, data.length - at, offset + at)).bytesWritten;
      offset += data.length;
      if (got?.eof === true) break;
      if (data.length === 0) throw new Error("the file stopped coming");
    }
    await file.close();
    await rename(part, local);
  } catch (error) {
    await file.close().catch(() => {});
    await rm(part, { force: true });
    throw error;
  }
}

// ── files sent along with a message to another station ──────────────────────────────────────────────────────────

/// Files a message takes along, checked as chat_post checks them: absolute or in session `key`'s workspace.
export async function sendable(hub: Hub, key: string, given: string[]): Promise<{ path: string; name: string; size: number }[]> {
  const row = hub.store.getSession(key);
  if (!row) throw new Error("unknown session");
  if (given.length > MAX_FILES) throw new Error(`at most ${MAX_FILES} files per message`);
  const out: { path: string; name: string; size: number }[] = [];
  for (const g of given) {
    const path = isAbsolute(g) ? g : join(row.workspace, g);
    const meta = await statOf(path);
    if (meta === null) throw new Error(`no such file: ${g}`);
    if (!meta.isFile()) throw new Error(`not a file: ${g}`);
    if (meta.size > MAX_SENT) throw new Error(`too large (over 50 MB): ${g}`);
    out.push({ path, name: basename(path), size: meta.size });
  }
  return out;
}

/// Sends `files` ahead of a message from session `key` to `target` (carrying its required `toWorkspace`), each whole
/// after one request (to a station from before, in chunks): what the message names them by.
export async function sendAlong(call: PutCall, target: DeliveryTarget, key: string, files: { path: string; name: string }[]): Promise<{ id: string; name: string }[]> {
  if (target.toWorkspace === "") throw new Error("target workspace is required");
  const sent: { id: string; name: string }[] = [];
  let after = true;
  for (const file of files) {
    const id = randomUUID();
    if (after) {
      try {
        const size = (await stat(file.path)).size;
        const req: PeerPutRequest = { method: PUT, session: key, to: target.session, toWorkspace: target.toWorkspace, id, name: file.name, size };
        await call(target.station, withBytes(req, fileBytes(file.path, 0, size)));
        sent.push({ id, name: file.name });
        continue;
      } catch (error) {
        if (!(error instanceof NoBytes)) throw error;
        after = false;
      }
    }
    const fd = await open(file.path, constants.O_RDONLY);
    try {
      const size = (await fd.stat()).size;
      const buffer = Buffer.alloc(CHUNK);
      for (let offset = 0; ; ) {
        const { bytesRead: n } = await fd.read(buffer, 0, CHUNK, offset);
        const final = n === 0 || offset + n >= size;
        const req: PeerPutRequest = { method: PUT, session: key, to: target.session, toWorkspace: target.toWorkspace, id, name: file.name, offset, data: buffer.subarray(0, n).toString("base64"), final };
        await call(target.station, req);
        offset += n;
        if (final) break;
      }
    } finally {
      await fd.close();
    }
    sent.push({ id, name: file.name });
  }
  return sent;
}

/// Where files sent along wait for their message, bound to `(peer, from, to, destWs, id)` so a staged file
/// can never be claimed by another destination session or after the session moves to another workspace.
const stagedDir = (hub: Hub) => join(hub.config().dataDir, "remote", "staged");
const staged = (hub: Hub, peer: string, from: string, to: string, destWs: string, id: string) =>
  join(stagedDir(hub), hash([peer, from, to, destWs, id]));

type DecodedPeerPut =
  | {
      kind: "stream";
      from: string;
      to: string;
      id: string;
      name: string;
      toWorkspace: string | null;
      as: string | null;
      size: number;
      incoming: Bytes;
    }
  | {
      kind: "chunk";
      from: string;
      to: string;
      id: string;
      name: string;
      toWorkspace: string | null;
      as: string | null;
      offset: number;
      data: string;
      bytes: Buffer;
      final: boolean;
    };

function decodeWirePutRequest(raw: unknown): DecodedPeerPut {
  const request = validateWirePeerRequest(raw);
  const from = typeof request.session === "string" ? request.session : "";
  const to = typeof request.to === "string" ? request.to : "";
  const id = typeof request.id === "string" ? request.id : "";
  const name = typeof request.name === "string" && request.name.trim() !== "" ? request.name : "file";
  const toWorkspace = typeof request.toWorkspace === "string" && request.toWorkspace !== "" ? request.toWorkspace : null;
  const callerAs = typeof request.as === "string" && request.as !== "" ? request.as : null;
  const incoming = bytesOf(request);
  if (incoming !== null) {
    const size = typeof request.size === "number" && Number.isSafeInteger(request.size) && request.size >= 0 ? request.size : null;
    if (from === "" || id === "" || id.length > 64 || size === null) throw new Error("a file needs session, id and size");
    if (size > MAX_SENT) throw new Error("too large (over 50 MB)");
    return { kind: "stream", from, to, id, name, toWorkspace, as: callerAs, size, incoming };
  }
  const offset = typeof request.offset === "number" && Number.isSafeInteger(request.offset) && request.offset >= 0 ? request.offset : null;
  if (from === "" || id === "" || id.length > 64 || offset === null) throw new Error("a file needs session, id and offset");
  const rawData = typeof request.data === "string" ? request.data : "";
  const bytes = Buffer.from(rawData, "base64");
  if (bytes.length > CHUNK || offset + bytes.length > MAX_SENT) throw new Error("too large (over 50 MB)");
  return { kind: "chunk", from, to, id, name, toWorkspace, as: callerAs, offset, data: rawData, bytes, final: request.final === true };
}

/// A file another station's session sends along with a message to a session here (`sendAlong` there), in workspace
/// `ws` (null: any, as xshare/index.ts checked): whole after the request, or (from a station from before) a chunk of it.
/// `targetWs`: when given (or present as `request.toWorkspace`), the destination session must actually belong to it.
export async function putForPeer(hub: Hub, peer: string, rawRequest: unknown, ws: string | null = null, targetWs: string | null = null, outside = false): Promise<Json> {
  const decoded = decodeWirePutRequest(rawRequest);
  const { from, to, id, toWorkspace: reqTargetWs, as: callerAs } = decoded;
  if (reqTargetWs !== null && targetWs !== null && reqTargetWs !== targetWs) {
    throw new Error(`no session ${to} on this station (it may have been deleted)`);
  }
  const wantWs = reqTargetWs ?? targetWs;
  // Same-workspace uploads to a handed-over chat forward to the new owner (matching `fromPeer` in messages.ts);
  // cross-workspace uploads are never forwarded across a handover and never staged locally.
  const handed = typeof hub.store.handedTo === "function" ? hub.store.handedTo(to) : null;
  if (handed !== null) {
    const forwardWs = resolveHandoverDelivery(hub, peer, to, handed, ws, wantWs, callerAs, outside);
    if (decoded.kind === "stream") {
      const forwarded: PeerPutRequest & { workspace?: string } = {
        method: PUT,
        session: from,
        to,
        toWorkspace: forwardWs,
        id,
        name: decoded.name,
        size: decoded.size,
        ...(ws !== null ? { workspace: ws } : {}),
      };
      return await hub.sendDelivery(handed.station, withBytes(forwarded, decoded.incoming));
    }
    const forwarded: PeerPutRequest & { workspace?: string } = {
      method: PUT,
      session: from,
      to,
      toWorkspace: forwardWs,
      id,
      name: decoded.name,
      offset: decoded.offset,
      data: decoded.data,
      final: decoded.final,
      ...(ws !== null ? { workspace: ws } : {}),
    };
    return await hub.sendDelivery(handed.station, forwarded);
  }
  const destWs = assertDeliveryTargetAllowed(hub, to, ws, wantWs, callerAs);
  if (decoded.kind === "stream") {
    const dir = stagedDir(hub);
    await mkdir(dir, { recursive: true });
    await sweep(hub, dir);
    const path = staged(hub, peer, from, to, destWs, id);
    const file = await open(`${path}.part`, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
    try {
      if ((await writeBytes(file, decoded.incoming, 0, decoded.size)) !== decoded.size) throw new Error("the file did not all come");
    } finally {
      await file.close();
    }
    await rename(`${path}.part`, path);
    return { bytes: decoded.size };
  }
  const dir = stagedDir(hub);
  await mkdir(dir, { recursive: true });
  if (decoded.offset === 0) await sweep(hub, dir);
  const path = staged(hub, peer, from, to, destWs, id);
  const fd = await open(`${path}.part`, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
  try {
    if (decoded.offset > (await fd.stat()).size) throw new Error("file offset leaves a gap");
    for (let at = 0; at < decoded.bytes.length; ) at += (await fd.write(decoded.bytes, at, decoded.bytes.length - at, decoded.offset + at)).bytesWritten;
  } finally {
    await fd.close();
  }
  if (decoded.final) await rename(`${path}.part`, path);
  return { bytes: decoded.bytes.length };
}

/// Files sent along that no message claimed in a day; archived attachments read out a day ago.
async function sweep(hub: Hub, dir: string) {
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    try {
      if (hub.now() - (await stat(path)).mtimeMs > STAGED_MS) await rm(path, { force: true });
    } catch {}
  }
}

/// The files a message from another station's session `from` names (`sendAlong` there), moved into session `to`'s
/// uploads. Staging lookup is bound to `(peer, from, addressedTo, destWs, id)`.
export async function claim(
  hub: Hub,
  peer: string,
  from: string,
  to: string,
  given: unknown,
  addressedTo: string = to,
  destWs?: string | null,
): Promise<Attachment[]> {
  if (given === undefined || given === null) return [];
  if (!Array.isArray(given) || given.length > MAX_FILES) throw new Error(`files: at most ${MAX_FILES}, each {id, name}`);
  const row = hub.store.getSession(to);
  if (!row) throw new Error(`no session ${to} on this station (it may have been deleted)`);
  const resolvedWs = destWs ?? sessionWorkspace(hub, addressedTo);
  const found: { path: string; name: string }[] = [];
  for (const f of given as Json[]) {
    const id = typeof f?.id === "string" ? f.id : "";
    const name = typeof f?.name === "string" && f.name.trim() !== "" ? f.name : "file";
    const path = staged(hub, peer, from, addressedTo, resolvedWs, id);
    if (id === "" || (await statOf(path)) === null) throw new Error(`file ${name} did not all arrive: send it again`);
    found.push({ path, name });
  }
  const dir = await resolveSessionUploadsDir(hub.config().dataDir, to, row.workspace);
  await mkdir(dir, { recursive: true });
  const out: Attachment[] = [];
  for (const { path, name } of found) {
    // Copied, not moved: a workspace may be on another disk than the station's data.
    const into = await copyAttachment(path, dir, name, hub.now());
    await rm(path, { force: true });
    out.push(await attachment(name, into, (await stat(into)).size));
  }
  return out;
}
