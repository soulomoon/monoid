import { modelSpeed } from "../../../../shared/model-speed.ts";
// What the pages ask of the hub, the jobs and the files (admin/mod.rs `route`): new chats and sessions,
// uploads, messages, adding a session to a chat, archiving, deleting, stopping, evicting, warming, a session's settings,
// clearing a chat's ended jobs, stopping a job. What is only written to the store is routes/marks.ts's; the reads are
// routes/chats.ts's and routes/sessions.ts's (GET /sessions/:key/files among them).
import { presetCopyInput } from "../../sessions/presets.ts";
import { createHash, randomBytes, type Hash } from "node:crypto";
import { appendFile, mkdir, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cloneFile } from "../../ops/clone.ts";
import { clean, fileName as nameOf, inside } from "../../ops/paths.ts";
import { type Answer, type Request, error, json, param, segment, ok, Refused, input, thrownAnswer, thrownRefusal, codedError, codedRefusal, saidRefusal, genericError } from "../request.ts";
import { errorCodeOf, validCode } from "../../ops/notice-code.ts";
import type { Route, Tools } from "../admin.ts";
import { stationLang, tr } from "../../ops/i18n.ts";
import { moveFile } from "../../ops/files.ts";
import { log } from "../../ops/log.ts";
import { agyMachineRoot, type MachineSession, roots as machineRoots } from "../../read/machine.ts";
import { STILLFAIL_SURFACE, handedWs, normalizeProject } from "../../store/rows.ts";
import type { Attachment, Quote, SessionRow } from "../../store/rows.ts";
import type { Store } from "../../store/store.ts";
import type { AgentsParts } from "../../sessions/agents.ts";
import type { SessionChange } from "../../sessions/accounts.ts";
import {
  addToThread,
  archive,
  archiveChat,
  configure,
  continueMachineSession,
  deleteSession,
  newSession,
  ensureConversationChat,
  openChat,
  say,
} from "../../sessions/lifecycle.ts";
import { deleteCascade, listSubchats } from "../../sessions/delete-tree.ts";
import { relay, relayPeople, relayPlaces } from "../../sessions/relay.ts";
import { cc } from "../../sessions/cc.ts";
import { shown } from "../../jobs/jobs.ts";
import { withLock, workspaceFile } from "../../sessions/archive.ts";
import { roomOfSoon } from "../../sessions/footprint.ts";
import { resolveSessionUploadsDir, sessionUploadSearchDirs } from "../../sessions/uploads-dir.ts";
import { dir as thumbsDir, keep } from "../../drive/thumbs.ts";
import { keepPosters } from "../../drive/posters.ts";
import { shownFactsSoon } from "../../sessions/image-size.ts";
import { wall } from "../../ops/fibers.ts";
import { checkWrite, members, sessionSeen } from "../seen.ts";
import { runtimeKind } from "../../agents/runtime.ts";
import { contextAsked } from "../../sessions/context-cap.ts";
import { regenerateTitle, TitleError } from "../../sessions/regenerate-title.ts";
import { inferSelectionIntent, IntentError } from "../../sessions/selection-intent.ts";

/// A hub error the Rust maps to a status (`map_err(|e| http_error(status, e.to_string()))`).
async function as<T>(status: number, f: () => T | Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw thrownRefusal(e, status);
  }
}

/// files.rs: the most an upload in one request takes; how long a staged upload waits for a message to take it.
const MAX_UPLOAD = 50 * 1024 * 1024;
/// An upload in parts (POST /uploads/parts): the most the whole file takes, and one part.
export const MAX_PARTS_UPLOAD = 1024 * 1024 * 1024;
const MAX_PART = 16 * 1024 * 1024;
/// Room left on the disk after an upload in parts.
const DISK_SPARE = 1024 * 1024 * 1024;
/// A part file's name in the uploads: never a file a message can send.
const PART_PREFIX = ".part-";
const STAGED_FOR_MS = 24 * 3600 * 1000;
const MAX_QUOTES = 20;


/// `Input::text`: JavaScript's String(x ?? "") as serde writes it.
const text = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const chars = (s: string, max: number) => [...s].slice(0, max).join(""); // cap: code-point length bound for names/fields

/// What is at `path`, or null where nothing is.
const statOf = (path: string) => stat(path).catch(() => null);
const exists = async (path: string) => (await statOf(path)) !== null;
/// Path::file_name.
const fileName = (path: string) => nameOf(path) ?? "";

/// files.rs `sweep_staged`: drops uploads that waited a day without a message taking them.
export async function sweepStaged(dir: string, now = wall.now()): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const st = await statOf(join(dir, name));
    if (st?.isFile() && now - st.mtimeMs > STAGED_FOR_MS) await rm(join(dir, name), { force: true });
  }
}

/// Where an upload named `name` is kept in `dir`: its name made safe, and a path of its own.
export async function uploadPath(dir: string, name: string): Promise<{ safe: string; path: string }> {
  const base = name.replace(/\\/g, "/").split("/").at(-1) ?? "";
  const safe = chars([...base].map((c) => (c.codePointAt(0)! < 0x20 ? "_" : c)).join("").replace(/^\.+/, ""), 120) || "file";
  await mkdir(dir, { recursive: true });
  const stamp = new Date(wall.now()).toISOString().slice(0, 19).replace(/[:.]/g, "-"); // cap: ISO-8601 seconds prefix for upload filename
  const random = randomBytes(3).toString("hex");
  return { safe, path: join(dir, `${stamp}-${random}-${safe}`) };
}

/// files.rs `save_upload`: a request's body kept in `dir` under its name, made safe and unique.
async function saveUpload(body: Buffer, dir: string, name: string, lang: Request["lang"]): Promise<Attachment> {
  const { safe, path } = await uploadPath(dir, name);
  if (body.length > MAX_UPLOAD) throw saidRefusal(lang, 413, "station.files.tooLarge");
  await writeFile(path, body, { flag: "wx" });
  await known(dir, createHash("sha256").update(body).digest("hex"), path);
  return { name: safe, path, size: body.length };
}

/// What the uploads hold, by their content (SHA-256, hex), for each station's uploads folder: a file sent again (the
/// same picture to another chat) is copied from where it is kept now, and nothing of it comes again. Each where it is
/// now (a message takes it into its chat's uploads: `moved`), with its size and when it last changed, so one changed or
/// gone since is not taken for it. In memory only: one sent before the station started comes again.
const contents = new Map<string, Map<string, { path: string; size: number; mtimeMs: number }>>();
const CONTENTS_KEEP = 1000;
/// Uploads in parts named as their parts come, by id (one whose first part came before the station started is not).
const naming = new Map<string, Hash>();
const NAMING_KEEP = 100;

/// `path`, a whole upload in the uploads folder `dir`, is `sha256`.
async function known(dir: string, sha256: string, path: string): Promise<void> {
  const st = await statOf(path);
  if (!st) return;
  const key = clean(dir);
  let held = contents.get(key);
  if (!held) contents.set(key, (held = new Map()));
  held.delete(sha256);
  held.set(sha256, { path, size: st.size, mtimeMs: st.mtimeMs });
  for (const old of held.keys()) {
    if (held.size <= CONTENTS_KEEP) break;
    held.delete(old);
  }
}

/// An upload of `dir` moved (into a chat's uploads, as a message takes it): known there now.
export function movedUpload(dir: string, from: string, to: string): void {
  for (const e of contents.get(clean(dir))?.values() ?? []) if (e.path === from) e.path = to;
}

/// Where `dir`'s uploads keep a file of `size` bytes that is `sha256`, unchanged since: null when none is.
async function kept(dir: string, sha256: string, size: number): Promise<string | null> {
  const held = contents.get(clean(dir));
  const e = held?.get(sha256);
  if (!held || !e) return null;
  const st = await statOf(e.path);
  if (!st?.isFile() || st.size !== size || e.size !== size || st.mtimeMs !== e.mtimeMs) {
    held.delete(sha256);
    return null;
  }
  return e.path;
}

/// Uploads in parts that are whole, by their id: a part asked again after its file was put together gets the file.
const assembled = new Map<string, { at: number; file: Attachment }>();
const ASSEMBLED_KEEP_MS = 3600_000;

/// POST /uploads/parts?id=&name=&size=&offset=: a part of a file at `offset`, added to what came of it before (kept as
/// `.part-<id>` in the uploads). The answer is how much of it is here (`have`), and the file once it is whole. A part
/// that does not start where the file ends adds nothing: the caller goes on from `have` (one asked again after a lost
/// answer, or after a broken connection, is answered as the first was). With `sha256` and no bytes, before its first
/// part: a file the uploads hold already (sent before) is copied from there and answered whole, and nothing comes.
export function savePart(body: Buffer, dir: string, q: PartAsked, lang: Request["lang"]): Promise<{ have: number; file?: Attachment }> {
  // One upload's parts in turn (a part asked again while the first try still writes reads what that one wrote); those
  // of other uploads alongside.
  const before = partTurns.get(q.id) ?? Promise.resolve();
  const turn = before.then(() => savePartNow(body, dir, q, lang));
  const held: Promise<void> = turn.then(() => {}, () => {});
  partTurns.set(q.id, held);
  void held.then(() => {
    if (partTurns.get(q.id) === held) partTurns.delete(q.id);
  });
  return turn;
}

type PartAsked = { id: string; name: string; size: number; offset: number; sha256?: string | undefined };
/// The last part asked of each upload in parts still under way: the next waits for it.
const partTurns = new Map<string, Promise<void>>();

async function savePartNow(body: Buffer, dir: string, q: PartAsked, lang: Request["lang"]): Promise<{ have: number; file?: Attachment }> {
  const now = wall.now();
  for (const [k, v] of assembled) if (now - v.at > ASSEMBLED_KEEP_MS) assembled.delete(k);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(q.id)) throw new Refused(400, "invalid upload id");
  if (!Number.isSafeInteger(q.size) || q.size < 0 || !Number.isSafeInteger(q.offset) || q.offset < 0 || q.offset > q.size) throw new Refused(400, "invalid upload size or offset");
  if (q.size > MAX_PARTS_UPLOAD) throw saidRefusal(lang, 413, "station.files.tooLargeParts");
  if (body.length > MAX_PART || q.offset + body.length > q.size) throw new Refused(413, "upload part too large");
  if (q.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(q.sha256)) throw new Refused(400, "invalid sha256");
  const done = assembled.get(q.id);
  if (done !== undefined) return { have: q.size, file: done.file };
  await mkdir(dir, { recursive: true });
  const part = join(dir, `${PART_PREFIX}${q.id}`);
  const have = (await statOf(part))?.size ?? 0;
  if (q.sha256 !== undefined && q.offset === 0 && body.length === 0 && have === 0) {
    const from = await kept(dir, q.sha256, q.size);
    if (from !== null) {
      const { safe, path } = await uploadPath(dir, q.name);
      // A copy of its own (a clone where the disk makes one): the chat it goes to may change it, the other not.
      await cloneFile(from, path);
      await known(dir, q.sha256, path);
      const file = { name: safe, path, size: q.size };
      assembled.set(q.id, { at: now, file });
      return { have: q.size, file };
    }
  }
  if (have > q.size) {
    await rm(part, { force: true });
    throw new Refused(400, "invalid upload size");
  }
  if (have === 0 && q.offset === 0) {
    // A new file: refused at once when the disk cannot take it.
    try {
      const fs = await statfs(dir);
      if (fs.bavail * fs.bsize < q.size + DISK_SPARE) throw saidRefusal(lang, 507, "station.files.noRoom");
    } catch (e) {
      if (e instanceof Refused) throw e;
    }
  }
  // Only what follows the file's end is added: none of a part asked again, the rest of one that overlaps it.
  if (q.offset <= have && q.offset + body.length > have) {
    const added = body.subarray(have - q.offset);
    if (have === 0) {
      naming.set(q.id, createHash("sha256"));
      for (const old of naming.keys()) {
        if (naming.size <= NAMING_KEEP) break;
        naming.delete(old);
      }
    }
    await appendFile(part, added);
    naming.get(q.id)?.update(added);
  }
  const got = (await statOf(part))?.size ?? 0;
  if (got < q.size) return { have: got };
  const { safe, path } = await uploadPath(dir, q.name);
  await rename(part, path);
  const named = naming.get(q.id);
  naming.delete(q.id);
  if (named) await known(dir, named.digest("hex"), path);
  const file = { name: safe, path, size: q.size };
  assembled.set(q.id, { at: now, file });
  return { have: q.size, file };
}

/// files.rs `quotes_of`: quotes as the page sends them, bounded (at most MAX_QUOTES, else 400).
export function quotesOf(given: unknown, lang: Request["lang"] = stationLang()): Quote[] {
  if (!Array.isArray(given)) return [];
  if (given.length > MAX_QUOTES) throw saidRefusal(lang, 400, "station.admin.tooManyQuotes");
  const field = (q: any, k: string, fallback: string, max: number) => {
    const v = q !== null && typeof q === "object" ? q[k] : undefined;
    return v === undefined || v === null ? fallback : chars(typeof v === "string" ? v : JSON.stringify(v), max);
  };
  const out: Quote[] = [];
  for (const q of given) {
    const o = q !== null && typeof q === "object" && !Array.isArray(q) ? (q as Record<string, unknown>) : {};
    const quote: Quote = { author: field(o, "author", tr(stationLang(), "station.quote.author"), 100), text: field(o, "text", "", 4000), comment: field(o, "comment", "", 4000) };
    if (typeof o.ts === "string" && /^[0-9]+\.[0-9]+$/.test(o.ts)) quote.ts = o.ts;
    if (typeof o.role === "string" && ["agent", "person", "page", "image", "pdf", "file"].includes(o.role)) quote.role = o.role;
    if (typeof o.file === "string" && o.file !== "") quote.file = chars(o.file, 200);
    if (quote.text.trim() !== "") out.push(quote);
  }
  return out;
}

/// A whole dimension (`as_f64`, no fraction, 0 < v < 100000).
const dimension = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 && v < 100_000 ? v : undefined);

/// A chat handed to another station (replica/handover.ts): what a device asking of it here is answered (409, with
/// `moved`: {session, station, thread, there}): it drops its row here and asks that station, its thread there `there`.
class Moved extends Refused {
  readonly moved: { session: string; station: string; thread: number | null; there: number | null };
  constructor(message: string, moved: Moved["moved"]) {
    super(409, message);
    this.moved = moved;
  }
}

/// Thrown where one of `keys` was handed to another station.
function movedOf(s: Store, keys: readonly string[], r: Request): void {
  for (const key of keys) {
    const h = s.handedTo(key);
    // (gone and not shown there yet, it is read here as it went: a device is pointed there once it is there to be read)
    if (h === null || s.sessionWs(key)?.startsWith(handedWs("")) !== true) continue;
    throw new Moved(tr(r.lang, "station.move.movedThere"), { session: key, station: h.station, thread: h.thread, there: h.there });
  }
}

export const routes = (tools: Tools): Route[] => {
  const { read, store } = tools;
  /// One of the machine's own sessions with where its transcript is, as the readers find it; none where there is none.
  const foundMachineSession = async (r: Request, runtime: MachineSession["runtime"], id: string): Promise<MachineSession | null> => {
    const a = await read(r, "machineSession", { ...agyMachineRoot(r.viewer), lang: r.lang, runtime, id, found: true });
    if (a.status === 404) return null;
    const said = JSON.parse(String(a.body));
    if (a.status !== 200) throw new Refused(a.status, said.error ?? "machine session not read", { errorCode: validCode(said.errorCode) ? said.errorCode : undefined });
    return said.session as MachineSession;
  };
  /// Answered with the hub, its refusals as `{error}`; 503 while there is none (a station starting). The agents' side as it
  /// is when asked (made after the admin API: services.ts AgentsSide).
  const write = async (f: (s: Store, a: AgentsParts) => Promise<Answer> | Answer): Promise<Answer> => {
    const agents = tools.agents;
    if (store === undefined || agents === undefined) return codedError(503, "station starting", "station.refused.station.starting");
    try {
      return await f(store, agents);
    } catch (e) {
      if (e instanceof Moved) return json(409, JSON.stringify({ error: e.message, moved: e.moved }));
      return thrownAnswer(e, 500);
    }
  };
  // Only the admitted warm call, not the lifetime of the process it starts.
  const warm = (a: AgentsParts, key: string) => {
    const done = a.hub.store.chatWrites.writing([key]);
    void a.hub.warm(key).catch((e) => log.warn("admin", "warming failed", { session: key, error: (e as Error).message })).finally(done);
  };
  /// Refused while this station hands the asker's workspace's chats to another (replica/retire.ts): the device keeps
  /// the message as one not sent (the core's outbox sends again by itself only what found no station), and its words
  /// say to send it again in the chat on the station they go to.
  const retiring = (r: Request, a: AgentsParts) => {
    if (r.viewer.workspace !== null && a.hub.quietIn(r.viewer.workspace)) throw new Refused(503, tr(r.lang, "station.retire.moving"));
  };
  /// A session there, and in the asker's workspace (one of another is none for them: api/seen.ts); one handed to
  /// another station is said where it went (`Moved`).
  const session = (s: Store, key: string, r: Request) => {
    movedOf(s, [key], r);
    if (s.getSession(key) === null || !sessionSeen(s, r.viewer, key)) throw codedRefusal(404, `unknown session ${key}`, "station.refused.chat.gone");
  };
  const thread = (s: Store, id: string) => {
    const n = /^[+-]?\d+$/.test(id) ? Number(id) : NaN;
    const found = Number.isSafeInteger(n) ? s.getThread(n) : null;
    if (found === null) throw codedRefusal(404, `unknown thread ${id}`, "station.refused.chat.gone");
    return found;
  };
  const threadView = (r: Request, id: number) => read(r, "thread", { id: String(id), viewer: r.viewer, lang: r.lang });
  /// `{key, thread}`: a session made with its chat, the chat as GET /threads/:id has it.
  const made = async (r: Request, key: string, id: number) => {
    const view = await threadView(r, id);
    if (view.status !== 200) return view;
    return json(200, `{"key":${JSON.stringify(key)},"thread":${view.body.toString()}}`);
  };
  const runtime = (r: Request, i: Record<string, unknown>) => {
    const named = runtimeKind(text(i.runtime));
    if (named === undefined) throw saidRefusal(r.lang, 400, "station.admin.badRuntime");
    return named;
  };
  /// Where uploaded files wait for the message that sends them.
  const staged = (a: AgentsParts) => join(a.hub.config().dataDir, "uploads");

  /// files.rs `attachments`: files named in a message: ones waiting in the uploads (they move into the upload
  /// directory of the chat's first session, where its agents read them), or ones already in the upload directory of
  /// one of its sessions (taken out of its archive when it was packed).
  const attachments = async (r: Request, s: Store, a: AgentsParts, id: number, given: unknown): Promise<Attachment[]> => {
    const dataDir = a.hub.config().dataDir;
    const dirs = await Promise.all(
      s
        .threadSessions(id)
        .map((m) => s.getSession(m.session))
        .filter((row) => row !== null)
        .map(async (row) => ({
          key: row.key,
          workspace: row.workspace,
          dir: await resolveSessionUploadsDir(dataDir, row.key, row.workspace),
          searchDirs: sessionUploadSearchDirs(dataDir, row.key, row.workspace),
        })),
    );
    const stagedDir = clean(staged(a));
    const out: Attachment[] = [];
    for (const item of Array.isArray(given) ? given : []) {
      const o = item !== null && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
      let path = clean(str(o.path) ?? "");
      const first = dirs[0];
      if (inside(path, stagedDir) && fileName(path).startsWith(PART_PREFIX)) throw saidRefusal(r.lang, 400, "station.files.notUploaded");
      if (inside(path, stagedDir) && first !== undefined) {
        const into = join(first.dir, fileName(path));
        // Sent again (a retry after the first try got here): it has moved already.
        if (await exists(path)) {
          await mkdir(first.dir, { recursive: true });
          await moveFile(path, into);
          movedUpload(stagedDir, path, into);
        }
        path = into;
      }
      const owner = dirs.find((d) => d.searchDirs.some((sd) => inside(path, sd)));
      if (owner !== undefined && !(await exists(path))) {
        // Packed with its archived workspace: read back out of its archive, under its lock.
        const room = await roomOfSoon(dataDir, owner.workspace);
        if (room !== null && inside(path, clean(join(owner.workspace, "uploads")))) {
          const bytes = await withLock(room, () => workspaceFile(room, path.slice(clean(owner.workspace).length + 1), { program: tools.packed })); // cap: strip verified workspace prefix
          if (bytes !== null) {
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, bytes);
          }
        }
      }
      if (owner === undefined || !(await exists(path))) throw saidRefusal(r.lang, 400, "station.files.notUploaded");
      // Its size as the sender read it; else, for a picture or a film, as its header says (a sender that could not read
      // it: the desktop's could not, nor a phone's core a JPEG's or any film's, image-size.ts); a film's length and
      // frames as its header says.
      const read = [dimension(o.width), dimension(o.height)];
      const facts = await shownFactsSoon(path);
      const [width, height] = read[0] !== undefined && read[1] !== undefined ? read : (facts ? [facts.width, facts.height] : read);
      const name = str(o.name) ?? path.slice(owner.dir.length + 1); // cap: strip verified uploads dir prefix
      const size = typeof o.size === "number" && o.size > 0 ? Math.min(Math.trunc(o.size), Number.MAX_SAFE_INTEGER) : 0;
      const attachment: Attachment = { name: chars(name, 200), path, size };
      if (width !== undefined && height !== undefined) Object.assign(attachment, { width, height });
      if (facts?.duration !== undefined) attachment.duration = facts.duration;
      if (facts?.frames !== undefined) attachment.frames = facts.frames;
      out.push(attachment);
    }
    return out;
  };

  /// admin/mod.rs Input::text: JavaScript's String(x ?? "").
  const said = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));
  /// A development station's (STILLFAIL_DEV=1): only there is /dev/inject a route.
  const dev = process.env.STILLFAIL_DEV === "1";
  return [
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+regenerate-title\/*$/,
      handle: (r, [raw]) => write(async (s, a) => {
        const t = thread(s, segment(raw!));
        if (t.surface !== STILLFAIL_SURFACE) throw saidRefusal(r.lang, 400, "station.admin.renameOnlyStillfail");
        const members = s.threadSessions(t.id).map((m) => s.getSession(m.session))
          .filter((row): row is SessionRow => row !== null && sessionSeen(s, r.viewer, row.key));
        try {
          await regenerateTitle(a.hub, t.id, members);
        } catch (e) {
          if (e instanceof TitleError) throw saidRefusal(r.lang, e.problem === "changed" ? 409 : 400, `station.title.${e.problem}`);
          throw e;
        }
        return threadView(r, t.id);
      }),
    },
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+selection-intent\/*$/,
      handle: (r, [raw]) => write(async (s, a) => {
        const t = thread(s, segment(raw!));
        const i = input(r);
        const selection = said(i.selection).trim();
        if (selection === "") throw saidRefusal(r.lang, 400, "station.intent.empty");
        const members = s.threadSessions(t.id).map((m) => s.getSession(m.session))
          .filter((row): row is SessionRow => row !== null && sessionSeen(s, r.viewer, row.key));
        try {
          const result = await inferSelectionIntent(a.hub, t.id, members, {
            selection,
            messageTs: str(i.messageTs),
            author: str(i.author),
            model: str(i.model),
            runtime: str(i.runtime),
            lang: r.lang,
          });
          return ok(result);
        } catch (e) {
          if (e instanceof IntentError) throw saidRefusal(r.lang, 400, `station.intent.${e.problem}`);
          throw e;
        }
      }),
    },
    // Hands the station a chat message as if the connect had received it (development stations, for those who manage
    // them; anyone else finds no such route).
    ...(dev
      ? [
          {
            method: "POST",
            pattern: /^\/dev\/inject$/,
            handle: (r: Request) =>
              r.viewer.role !== "owner" && r.viewer.role !== "admin"
                ? Promise.resolve(genericError(404, `no route ${r.method} ${r.path}`, { method: r.method, path: r.path }))
                : write(async (_s, a) => {
                    const i = input(r);
                    const ts = said(i.ts);
                    await a.hub.accept(said(i.connect), {
                      channel: said(i.channel),
                      threadTs: typeof i.threadTs === "string" ? i.threadTs : ts,
                      ts,
                      user: said(i.user),
                      text: said(i.text),
                      addressed: i.addressed !== false,
                    });
                    return ok({ ok: true });
                  }),
          },
        ]
      : []),
    // A new chat: its session and its thread are made first, so files can be uploaded into it before the first message.
    {
      method: "POST",
      pattern: /^\/sessions$/,
      handle: (r) =>
        write(async (_s, a) => {
          retiring(r, a);
          const i = input(r);
          const given = (k: string) => (typeof i[k] === "string" && i[k] !== "" ? (i[k] as string) : null);
          const profiles = i.profiles === undefined
            ? undefined
            : i.profiles === null
              ? null
              : Array.isArray(i.profiles) && i.profiles.every((x) => typeof x === "string")
                ? i.profiles
                : (() => { throw new Refused(400, "profiles must be a list of profile ids or null"); })();
          const [key, chat] = await as(400, () =>
            newSession(
              a.hub,
              {
                runtime: runtime(r, i),
                profile: given("profile"),
                profiles,
                model: given("model"),
                effort: given("effort"),
                fast: typeof i.fast === "boolean" ? i.fast : null,
                tui: i.tui === true,
                speed: speedAsked(i.speed),
                context: contextAsked(i.context, r.lang),
                title: typeof i.title === "string" ? chars(i.title, 120) : null,
                createdBy: r.viewer.email,
                createdBySub: r.viewer.sub || null,
                ...("project" in i
                  ? {
                      project:
                        i.project === null
                          ? null
                          : typeof i.project === "string"
                            ? (() => {
                                try {
                                  return normalizeProject(i.project);
                                } catch (e) {
                                  throw new Refused(400, (e as Error).message, { errorCode: errorCodeOf(e) });
                                }
                              })()
                            : (() => { throw new Refused(400, "project must be a string or null"); })(),
                    }
                  : {}),
                clientKey: given("clientKey"),
                ws: r.viewer.workspace || null,
                preset: given("preset"),
                presetCopy: i.presetCopy !== undefined && i.presetCopy !== null ? presetCopyInput(i.presetCopy) : null,
              },
              r.lang,
            ),
          );
          // An app makes a chat as its first message is sent (`clientKey`): its runtime starts now, beside that message's
          // way here, rather than after it.
          if (given("clientKey") !== null) warm(a, key);
          return made(r, key, chat.id);
        }),
    },
    // Going on in a chat with a session this machine's own Claude Code or Codex kept.
    {
      method: "POST",
      pattern: /^\/machine-sessions$/,
      handle: (r) =>
        write(async (_s, a) => {
          const i = input(r);
          const kind = runtime(r, i);
          const id = text(i.id);
          const roots = machineRoots();
          const found = kind === "claude" || kind === "codex" || (kind === "agy" && agyMachineRoot(r.viewer).agyRoot) ? await foundMachineSession(r, kind, id) : null;
          if (found === null) throw saidRefusal(r.lang, 404, "station.admin.noLocalSession", { id });
          const [key, chat] = await as(400, () => continueMachineSession(a.hub, roots, found, r.viewer.email, r.lang, r.viewer.home === false ? r.viewer.workspace : null));
          log.info("admin", "machine session continued from the admin page", { session: key, from: id, by: r.viewer.email });
          return made(r, key, chat.id);
        }),
    },
    // The chats handed from here to other stations, a page at a time by session (`after`), each with where it went.
    {
      method: "GET",
      pattern: /^\/moved$/,
      handle: (r) =>
        write((s) => {
          const after = param(r, "after") ?? "";
          const limit = Math.min(Math.max(Number(param(r, "limit") ?? 200) || 200, 1), 500);
          const moved = s.handedChats(after, limit, r.viewer.workspace);
          return ok({ moved: moved.map((h) => ({ session: h.session, station: h.station, thread: h.thread, there: h.there, at: h.at })), complete: moved.length < limit });
        }),
    },
    // Another chat on the pages with a session in it.
    {
      method: "POST",
      pattern: /^\/threads$/,
      handle: (r) =>
        write((s, a) => {
          const i = input(r);
          const key = text(i.session);
          session(s, key, r);
          const t = typeof i.title === "string" ? i.title.trim() : "";
          const chat = ensureConversationChat(a.hub, key, r.viewer.email, t === "" ? null : chars(t, 80));
          return threadView(r, chat.id);
        }),
    },
    // Files wait here, in no chat, until a message takes them into its chat: choosing a file for a new chat makes nothing.
    {
      method: "POST",
      pattern: /^\/uploads$/,
      handle: (r) =>
        write(async (_s, a) => {
          const dir = staged(a);
          await sweepStaged(dir);
          return ok(await saveUpload(r.body, dir, param(r, "name") ?? "file", r.lang));
        }),
    },
    // A file in parts (savePart): a big one goes up a piece at a time, and on from where it was after a broken connection.
    {
      method: "POST",
      pattern: /^\/uploads\/parts$/,
      handle: (r) =>
        write(async (_s, a) => {
          const dir = staged(a);
          await sweepStaged(dir);
          const num = (name: string) => {
            const v = param(r, name);
            return v === undefined || !/^[0-9]+$/.test(v) ? -1 : Number(v);
          };
          return ok(await savePart(r.body, dir, { id: param(r, "id") ?? "", name: param(r, "name") ?? "file", size: num("size"), offset: num("offset"), sha256: param(r, "sha256") }, r.lang));
        }),
    },
    // Preview led subchats for cascade delete (read-only POST, marked with `stillfail-reads: 1` by clients).
    {
      method: "POST",
      pattern: /^\/*sessions\/+subchats\/*$/,
      handle: (r) =>
        write(async (_s, a) => {
          const body = input(r);
          const raw = body.keys;
          if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string" || x === "")) {
            throw new Refused(400, "keys must be an array of non-empty strings");
          }
          if (body.subchats !== undefined && typeof body.subchats !== "boolean") {
            throw new Refused(400, "subchats must be a boolean when provided");
          }
          if (body.maxDepth !== undefined && (typeof body.maxDepth !== "number" || !Number.isInteger(body.maxDepth) || body.maxDepth < 1)) {
            throw new Refused(400, "maxDepth must be a positive integer when provided");
          }
          if (body.maxNodes !== undefined && (typeof body.maxNodes !== "number" || !Number.isInteger(body.maxNodes) || body.maxNodes < 1)) {
            throw new Refused(400, "maxNodes must be a positive integer when provided");
          }
          return ok(listSubchats(a.hub, r.viewer, raw, {
            subchats: body.subchats === true,
            ...(typeof body.maxDepth === "number" ? { maxDepth: body.maxDepth } : {}),
            ...(typeof body.maxNodes === "number" ? { maxNodes: body.maxNodes } : {}),
          }));
        }),
    },
    // Cascade delete subchats (and optionally root if no subchat was skipped/failed).
    {
      method: "POST",
      pattern: /^\/*sessions\/+delete\/*$/,
      handle: (r) =>
        write(async (_s, a) => {
          const body = input(r);
          if (body.root !== undefined && (typeof body.root !== "string" || body.root === "")) {
            throw new Refused(400, "root must be a non-empty string when provided");
          }
          if (body.keepRoot !== undefined && typeof body.keepRoot !== "boolean") {
            throw new Refused(400, "keepRoot must be a boolean when provided");
          }
          if (!Array.isArray(body.subchats)) {
            throw new Refused(400, "subchats must be an array");
          }
          const targets: (string | { key: string; expectedParentStation?: string; expectedParent?: string; createdAt?: number })[] = [];
          for (const entry of body.subchats) {
            if (typeof entry === "string") {
              targets.push(entry);
            } else if (entry !== null && typeof entry === "object" && typeof (entry as { key?: unknown }).key === "string") {
              const e = entry as Record<string, unknown>;
              targets.push({
                key: e.key as string,
                ...(typeof e.expectedParentStation === "string" ? { expectedParentStation: e.expectedParentStation } : {}),
                ...(typeof e.expectedParent === "string" ? { expectedParent: e.expectedParent } : {}),
                ...(typeof e.createdAt === "number" && Number.isFinite(e.createdAt) ? { createdAt: e.createdAt } : {}),
              });
            } else {
              throw new Refused(400, "subchats items must be strings or target objects with key");
            }
          }
          const result = await deleteCascade(a.hub, r.viewer, {
            ...(body.root !== undefined ? { root: body.root as string } : {}),
            ...(body.keepRoot === true ? { keepRoot: true } : {}),
            subchats: targets,
          });
          log.info("admin", "cascade deleted sessions", { root: body.root ?? null, deleted: result.deleted.length, skipped: result.skipped.length, rootKept: result.rootKept, by: r.viewer.email });
          return ok(result);
        }),
    },
    // A session: deleted (DELETE); its ended jobs cleared.
    {
      method: "DELETE",
      pattern: /^\/*sessions\/+([^/]+)\/*$/,
      handle: (r, [k]) =>
        write(async (s, a) => {
          const key = segment(k!);
          session(s, key, r);
          await deleteSession(a.hub, key);
          log.info("admin", "session deleted from the admin page", { session: key, by: r.viewer.email });
          return ok({ ok: true });
        }),
    },
    {
      method: "DELETE",
      pattern: /^\/*sessions\/+([^/]+)\/+jobs(?:\/.*)?$/,
      handle: (r, [k]) =>
        write(async (s, a) => {
          const key = segment(k!);
          session(s, key, r);
          const removed = await a.jobs.clearEnded(key);
          log.info("admin", "ended jobs cleared from the admin page", { session: key, by: r.viewer.email, count: removed.length });
          return ok({ removed });
        }),
    },
    // A session archived (POST) or shown again (DELETE): answered with its summary.
    ...["POST", "DELETE"].map(
      (method): Route => ({
        method,
        pattern: /^\/*sessions\/+([^/]+)\/+archive(?:\/.*)?$/,
        handle: (r, [k]) =>
          write(async (s, a) => {
            const key = segment(k!);
            session(s, key, r);
            await archive(a.hub, key, method === "POST");
            return read(r, "summary", { key, lang: r.lang });
          }),
      }),
    ),
    // Those a non-update station restart cut off in the viewer's workspace, all of them (the overview says the first
    // `INTERRUPTED_SHOWN`), read only while their card is open.
    {
      method: "GET",
      pattern: /^\/*interrupted\/*$/,
      handle: (r) => write(async (_s, a) => ok(a.hub.interruptedIn(r.viewer, Infinity))),
    },
    // Batch resume or dismiss sessions cut off by a non-update station restart in the viewer's workspace.
    {
      method: "POST",
      pattern: /^\/*sessions\/+resume-interrupted\/*$/,
      handle: (r) =>
        write(async (s, a) => {
          const raw = input(r).keys;
          const keys = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x !== "") : undefined;
          checkWrite(s, a.hub.interruptedTargets(r.viewer, keys));
          const resumed = a.hub.resumeInterrupted(r.viewer, keys);
          log.info("admin", "resumed sessions interrupted by restart", { resumed, by: r.viewer.email });
          return ok({ ok: true, resumed });
        }),
    },
    {
      method: "POST",
      pattern: /^\/*sessions\/+dismiss-interrupted\/*$/,
      handle: (r) =>
        write(async (s, a) => {
          const raw = input(r).keys;
          const keys = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x !== "") : undefined;
          checkWrite(s, a.hub.interruptedTargets(r.viewer, keys));
          const dismissed = a.hub.dismissInterrupted(r.viewer, keys);
          log.info("admin", "dismissed sessions interrupted by restart", { dismissed, by: r.viewer.email });
          return ok({ ok: true, dismissed });
        }),
    },
    {
      method: "POST",
      pattern: /^\/*sessions\/+([^/]+)\/+(stop|cancel-retry|retry|reassign|evict|warm|compact|clear|settings)(?:\/.*)?$/,
      handle: (r, [k, action]) =>
        write(async (s, a) => {
          const key = segment(k!);
          switch (action) {
            case "stop":
              await a.hub.stop(key);
              return ok({ ok: true });
            case "cancel-retry": {
              session(s, key, r);
              const { thread, seq } = input(r);
              if (!Number.isSafeInteger(thread) || !Number.isSafeInteger(seq) || (thread as number) <= 0 || (seq as number) <= 0) throw new Refused(400, "invalid retry notice");
              await a.hub.cancelRetry(key, thread as number, seq as number);
              return ok({ ok: true });
            }
            // A failed turn's notice pressed (重试): taken up again where it stopped.
            case "retry": {
              session(s, key, r);
              const { thread, seq } = input(r);
              if (!Number.isSafeInteger(thread) || !Number.isSafeInteger(seq) || (thread as number) <= 0 || (seq as number) <= 0) throw new Refused(400, "invalid failure notice");
              await a.hub.retryFailed(key, thread as number, seq as number);
              return ok({ ok: true });
            }
            // A failure's notice where its allowance showed a limit pressed (重新分配账号): moved to another account.
            case "reassign": {
              session(s, key, r);
              const { thread, seq } = input(r);
              if (!Number.isSafeInteger(thread) || !Number.isSafeInteger(seq) || (thread as number) <= 0 || (seq as number) <= 0) throw new Refused(400, "invalid failure notice");
              await a.hub.reassign(key, thread as number, seq as number);
              return ok({ ok: true });
            }
            case "evict":
              await a.hub.evict(key);
              return ok({ ok: true });
            // Its context compacted (begun: its end is said in its chat), or cleared (`readBack`: to go on afresh, its
            // cache over); refused while it runs.
            case "compact":
            case "clear": {
              session(s, key, r);
              const refused = await (action === "compact" ? a.hub.compact(key) : a.hub.clear(key, input(r).readBack === true));
              if (refused !== null) throw new Refused(409, refused);
              log.info("admin", `session ${action === "compact" ? "compacted" : "cleared"} from the admin page`, { session: key, by: r.viewer.email });
              return ok({ ok: true });
            }
            case "warm":
              session(s, key, r);
              warm(a, key);
              return ok({ ok: true }, 202);
            // How the session runs from its next turn on: its profile, model, effort (configure); a person's change of
            // its runtime, model, effort or speed takes at once, a turn under way going on on the new one.
            default: {
              const i = input(r);
              const pick = (name: string): string | null | undefined => (!(name in i) ? undefined : i[name] === null ? null : text(i[name]));
              const change: SessionChange = {};
              if ("runtime" in i) {
                if (typeof i.runtime !== "string" || i.runtime === "") throw new Refused(400, "runtime must be a name");
                change.runtime = i.runtime;
              }
              const model = pick("model");
              const effort = pick("effort");
              if (model !== undefined) change.model = model;
              if (effort !== undefined) change.effort = effort;
              // A profile's id keeps the session to it; `profiles` keeps it to a chosen set; null gives the choice back to the station.
              if (typeof i.profile === "string" || i.profile === null) change.profile = i.profile;
              if ("profiles" in i) {
                if (i.profiles !== null && (!Array.isArray(i.profiles) || i.profiles.some((x) => typeof x !== "string"))) {
                  throw new Refused(400, "profiles must be a list of profile ids or null");
                }
                change.profiles = i.profiles;
              }
              // Given back to the station and its account picked again now.
              if (i.repick === true) change.repick = true;
              // Whether it goes on afresh once its cache is over: null gives it back to the station's setting.
              if ("afresh" in i) {
                if (i.afresh !== null && typeof i.afresh !== "boolean") throw new Refused(400, "afresh is true, false or null");
                change.afresh = i.afresh;
              }
              if ("tui" in i) {
                if (typeof i.tui !== "boolean") throw new Refused(400, "tui must be a boolean");
                change.tui = i.tui;
              }
              if ("speed" in i) change.speed = speedAsked(i.speed);
              if ("fast" in i) {
                if (i.fast !== null && typeof i.fast !== "boolean") throw saidRefusal(r.lang, 400, "station.admin.badFast");
                change.fast = i.fast;
              }
              // The most context it runs with: null gives it the model's whole window.
              if ("context" in i) change.context = await as(400, () => contextAsked(i.context, r.lang));
              await as(400, () => configure(a.hub, key, change, r.lang, true));
              // With the profile it runs on now (picked again: the one picked).
              return ok({ ok: true, profile: a.hub.store.getSession(key)?.profile ?? null });
            }
          }
        }),
    },
    // A background job stopped from the pages, as its agent's job_stop does.
    {
      method: "POST",
      pattern: /^\/*jobs\/+([^/]+)\/+stop(?:\/.*)?$/,
      handle: (r, [id]) =>
        write(async (s, a) => {
          const job = await a.jobs.stopFor(segment(id!), r.viewer.email);
          log.info("admin", "job stopped from the admin page", { job: job.id, by: r.viewer.email });
          return ok(await shown(s, job));
        }),
    },
    // A person's message in a chat on the pages, with its files and quotes.
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+messages(?:\/.*)?$/,
      handle: (r, [rawId]) =>
        write(async (s, a) => {
          const t = thread(s, segment(rawId!));
          if (t.surface !== STILLFAIL_SURFACE) throw saidRefusal(r.lang, 400, "station.admin.postOnlyStillfail");
          retiring(r, a);
          movedOf(s, s.threadSessions(t.id).map((m) => m.session), r);
          const i = input(r);
          const said = text(i.text).trim();
          const files = await attachments(r, s, a, t.id, i.attachments);
          const quotes = quotesOf(i.quotes, r.lang);
          if (said === "" && files.length === 0 && quotes.length === 0) throw saidRefusal(r.lang, 400, "station.admin.emptyMessage");
          let answeredCard: number | null = null;
          // Only a quote naming a message can match a pending card. Use the original input here, as the legacy
          // option check also considers quotes that quotesOf omits (such as empty-text quotes with a ts).
          const originalQuotes: unknown[] = Array.isArray(i.quotes) ? i.quotes : [];
          const named = originalQuotes.some((q: any) => q !== null && typeof q === "object" && typeof q.ts === "string");
          let pending = named ? s.pendingCardHeaderIfReady(t.id) : null;
          while (pending === undefined) {
            if (!a.hub.prepareCardPosts) throw new Refused(503, "card lookup is not ready");
            await a.hub.prepareCardPosts([t.id]);
            if (s.getThread(t.id) === null) throw codedRefusal(404, `unknown thread ${t.id}`, "station.refused.chat.gone");
            pending = s.pendingCardHeaderIfReady(t.id);
          }
          if (pending !== null) {
            const [asked, card] = pending;
            const options: unknown[] = Array.isArray(card?.options) ? card.options : [];
            const selected = options.some((o: any) => o !== null && typeof o === "object" && o.label === said && o.action === "close");
            const quoted = originalQuotes.some((q: any) => q !== null && typeof q === "object" && q.ts === asked.ts);
            if (files.length === 0 && selected && quoted) throw saidRefusal(r.lang, 409, "station.admin.updateClientForOption");
            if (quoted) answeredCard = asked.n;
          }
          // Which app sent it ("android 0.1.1123"): for its agent, never shown. Older apps say nothing.
          const client = typeof i.client === "string" ? chars([...i.client.trim()].filter((c) => !/\p{Cc}/u.test(c)).join(""), 80) : "";
          const thumbs = thumbsDir(a.hub.config().dataDir);
          const kept = await keepPosters(await keep(files, thumbs), thumbs);
          const n = say(a.hub, t.id, r.viewer.email, said, kept, quotes, client === "" ? null : client);
          // Copied to the Slack and Feishu threads of the chat its sender picked: after the answer,
          // not waited on.
          const ccTo = Array.isArray(i.cc) ? i.cc.filter((x: unknown): x is number => typeof x === "number") : [];
          if (ccTo.length > 0) {
            // A copy (or its failure) still appends a row. Keep this POST outstanding for a move only.
            const done = s.chatWrites.writing(members(s, r.viewer, t.id));
            void cc(a.hub, t.id, r.viewer.name.trim() || r.viewer.email, r.viewer.email, said, kept, ccTo).finally(done);
          }
          // Answering from the decisions page means the question was read, even without opening its chat. Stop at that
          // card: later messages may not have been seen.
          if (answeredCard !== null) s.setRead(r.viewer.email, t.id, answeredCard);
          return ok({ n });
        }),
    },
    // Another session brought into a chat.
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+sessions(?:\/.*)?$/,
      handle: (r, [rawId]) =>
        write(async (s, a) => {
          const t = thread(s, segment(rawId!));
          const key = text(input(r).session);
          session(s, key, r);
          await as(400, () => addToThread(a.hub, t.id, key));
          return threadView(r, t.id);
        }),
    },
    // The people of where the chat would be relayed (`?connect=&channel=`, or `?link=` of a Slack message), for its note
    // to mention (「附言里 @ 人」).
    {
      method: "GET",
      pattern: /^\/*threads\/+([^/]+)\/+relay\/+people\/*$/,
      handle: (r, [rawId]) =>
        write(async (s, a) => {
          const t = thread(s, segment(rawId!));
          const q = (name: string) => (r.query.find(([k]) => k === name)?.[1] ?? "").trim();
          const [connect, channel, link] = [q("connect"), q("channel"), q("link")];
          if (link === "" && (connect === "" || channel === "")) throw saidRefusal(r.lang, 400, "station.relay.pick");
          const target = link !== "" ? { link, ...(connect !== "" ? { connect } : {}) } : { connect, channel };
          return ok({ people: await as(400, () => relayPeople(a.hub, t, target)) });
        }),
    },
    // Where the chat can be relayed: each connect's channels and groups its bot is in.
    {
      method: "GET",
      pattern: /^\/*threads\/+([^/]+)\/+relay(?:\/.*)?$/,
      handle: (_r, [rawId]) =>
        write(async (s, a) => {
          const t = thread(s, segment(rawId!));
          return ok({ connects: await as(400, () => relayPlaces(a.hub, t)) });
        }),
    },
    // The chat relayed to one of them (`{connect, channel}`), or to the Slack thread of a message's link (`{link}`), with
    // a `note`: where it went on.
    {
      method: "POST",
      pattern: /^\/*threads\/+([^/]+)\/+relay(?:\/.*)?$/,
      handle: (r, [rawId]) =>
        write(async (s, a) => {
          const t = thread(s, segment(rawId!));
          const i = input(r);
          const connect = text(i.connect).trim();
          const channel = text(i.channel).trim();
          const link = text(i.link).trim();
          if (link === "" && (connect === "" || channel === "")) throw saidRefusal(r.lang, 400, "station.relay.pick");
          const by = { name: r.viewer.name.trim() || r.viewer.email, email: r.viewer.email };
          const join = i.join === true;
          return ok(await as(400, () => relay(a.hub, t, by, link !== "" ? { link, ...(connect !== "" ? { connect } : {}) } : { connect, channel, ...(join ? { join } : {}) }, chars(text(i.note), 2000))));
        }),
    },
    // A chat archived or shown again: with its session when it is that session's own.
    ...["POST", "DELETE"].map(
      (method): Route => ({
        method,
        pattern: /^\/*threads\/+([^/]+)\/+archive(?:\/.*)?$/,
        handle: (r, [rawId]) =>
          write(async (s, a) => {
            const t = thread(s, segment(rawId!));
            await as(400, () => archiveChat(a.hub, t.id, method === "POST"));
            return threadView(r, t.id);
          }),
      }),
    ),
  ];
};

function speedAsked(value: unknown) {
  if (value == null) return null;
  const speed = modelSpeed(value);
  if (speed === null) throw new Refused(400, "speed must be standard, fast, ultrafast or null");
  return speed;
}
