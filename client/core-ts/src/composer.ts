// What is being written in a chat, as the core keeps it (the `composer` topic, by the draft's key: `<station>:<chat>`,
// `new:<workspace>` the workspace's new chat, whichever station it is to run on, `decision:…` a reply to one): its
// words, the passages quoted, the files going up to the station (the core uploads them, and says how far; a new
// chat's wait here and go up with its first message, to the station it goes to), whether it can be sent, and what went
// wrong. Each chat has its own while the page shows another; what is in it is kept on the device as the chat's draft
// (the `draft` topic), and read back from there the first time it is asked for. The pages only draw it and say what was
// done.
//
// The words are typed in the page, which has them at once: what it sends (`composer.text`) comes back in the topic's
// `text` without the page taking it again; the core's own words for it (read back, taken to send, put back, carried
// on) come with a new `rev`, which the page shows.
import { Deferred, Effect } from "effect";
import type { Inner } from "./core.ts";
import type { AccountDb } from "./db/account.ts";
import type { Call } from "./core/calls.ts";
import { handlers } from "./core/execute.ts";
import { asCoreError, CoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { Beside, type Topic } from "./protocol.ts";
import { draftAt, expand as expandRefs } from "./refs.ts";
import { StationAddr } from "./station/addr.ts";
import { isObject } from "./util.ts";
import { FileSource, isBlob } from "./file-source.ts";
import { outboxKeptId, sentKeptId } from "./drive-kept.ts";
import { shownSize } from "./imageSize.ts";
import { localId } from "./ids.ts";

type J = any;

/// A passage quoted, with what is said about it; `id` names it while it is written. Its picture, if it has one, is the
/// file that says it goes with it (`ComposerFile.quote`).
/// `mark`: where in a file shown in the preview a note of it is (its viewer's own words, read back only by it: a PDF's
/// page and words or area), kept with the draft so the file opened again shows its notes; never sent.
export type ComposerQuote = { id: string; author: string; text: string; comment: string; ts?: string; role?: string; mark?: string };

/// A file in what is written: going up (`sent` of `size`), up (`done`, as the station keeps it) or failed (`error`);
/// a new chat's waiting (`waits`) to go up with its message, to the station the message goes to (`take`). `pasted`:
/// long words pasted, kept as a file (what the page says of them). `ref`: one dragged in from where it is.
/// `link`: a link shared into the chat (share-in.ts), drawn as a file is and sent as words: nothing goes up.
/// `quote`: the quote it is the picture of (an image of a message quoted, a mark's screenshot): shown in its card, not
/// among the files, and out of the draft with it; the message names it in that quote (`file`).
export type ComposerFile = { id: string; name: string; size: number; sent?: number; width?: number; height?: number; done: J | null; error: string | null; waits?: true; pasted?: J; ref?: ComposerRef; link?: ComposerLink; quote?: string };

/// A link in what is written, as a file is: where it goes, what the app that shared it called it, and its site.
export type ComposerLink = { url: string; title?: string; site?: string };

/// What a link in what is written goes as: its title on a line, then where it goes.
const linkWords = (link: ComposerLink) => (link.title ? `${link.title}\n${link.url}` : link.url);

/// A quote as the page says it, its picture said apart (`attachment`, `composer.add`'s `quote`).
const quoteOf = (q: J, id: string): ComposerQuote => ({
  id, author: String(q.author ?? ""), text: String(q.text ?? ""), comment: typeof q.comment === "string" ? q.comment : "",
  ...(typeof q.ts === "string" && q.ts ? { ts: q.ts } : {}), ...(typeof q.role === "string" && q.role ? { role: q.role } : {}),
  ...(typeof q.mark === "string" && q.mark && q.mark.length <= 2000 ? { mark: q.mark } : {}),
});

/// A quote as a message has it: its picture named by the name its file goes as (`file`), among the message's files.
function sentQuote({ id, ...q }: ComposerQuote, files: ComposerFile[]): J {
  const own = files.find((f) => f.quote === id);
  return { ...q, ...(own ? { file: String(own.done?.name ?? own.name) } : {}) };
}

/// The files up, each once (the same image quoted twice is one file of the message).
function upOnce(files: ComposerFile[]): J[] {
  const up = new Map<string, J>();
  for (const f of files) if (f.done && !up.has(f.done.path)) up.set(f.done.path, f.done);
  return [...up.values()];
}

/// Nothing of it goes up: named by its path, or a link.
const named = (f: ComposerFile) => f.ref?.mode === "path" || f.link !== undefined;

/// A new chat's draft: where it runs is known only as its first message goes, so its files wait for that.
const fresh = (key: string) => key.startsWith("new:");

/// Whether an upload failed because its station was not reached, not for what it sent.
const unreachedCode = (error: CoreError) => error.status === undefined && (error.code === "host" || error.code === "mesh" || error.code === "timeout");

/// Not waiting any more: going up.
const going = ({ waits: _, ...f }: ComposerFile): ComposerFile => f;

/// A file or folder dragged in from where it is (a station's files, or Finder on a machine that is a station): named by
/// its path (`mode: "path"`: the message says which station has it and where, nothing goes up), or sent (`file`: it goes
/// up to the chat's station as a picked one would; a folder of the chat's own station zipped there first).
export type ComposerRef = { station: string; stationName: string; path: string; dir: boolean; mode: "path" | "file" };

/// A file handed to the core to send up: the page's id for it, and the file itself (`blob`), or where it is in a
/// station's drive (`drive`: the chat's station copies it among its uploads; another station's is read from there and
/// sent up as a picked one would be). A folder named by its path has neither.
/// `kept`: its bytes are those kept on the device as it went up before (`outbox`, drive-kept.ts), not kept again.
/// `quote`: the quote it is the picture of (a mark's screenshot), when that quote is in the draft.
export type FileIn = { id: string; name: string; size: number; blob?: Blob | FileSource; pasted?: J; drive?: { station?: string; root: string; path: string }; ref?: ComposerRef; kept?: boolean; quote?: string };

type State = {
  /// Cached only for the account database it was read from.
  db: AccountDb | undefined;
  /// The last content edit, excluding upload progress and focus/status changes.
  edited: number;
  /// The station key already joined to this original key.
  joined: string | null;
  /// The words as typed (what the page last said, or the core's own).
  text: string;
  /// How many times the core has set the words itself.
  rev: number;
  /// Content revision: advances only on changes to sent content (text/quotes/files/take/restore/carry), never upload progress or focus/status.
  contentRev: number;
  /// Draft encoding version (`0` legacy / absent, `1` serialized Markdown links).
  encoding: number;
  quotes: ComposerQuote[];
  /// The quote just added, whose comment takes the focus.
  focus: string | null;
  files: ComposerFile[];
  starting: boolean;
  error: string | null;
  /// Every change, counted: a page waits for the one it made before taking the topic's value again.
  version: number;
  /// What was taken to send, until it is sent or put back. `kept`: taken with words of their own (a message said
  /// before, sent again from the composer's history: `take`'s `text`), the draft's own words left where they were;
  /// put back, only its quotes and files come back.
  taken: { text: string; quotes: ComposerQuote[]; files: ComposerFile[]; id: string; encoding: number; kept?: true } | null;
  /// What was said before in the chat, changed in the composer's history (↑, the page's) and not sent yet, by the
  /// message it was changed from (the page's key for it: `s:<seq>`, or `o:<outbox id>`): kept with the draft on the
  /// device, never sent anywhere, so the change is there again after a restart.
  recall: Record<string, string>;
  /// The draft's own name ("" until asked for: `#id`), kept with it on the device: what is written to a chat between
  /// two sends is one draft, and the next is another (taken to send, or put back empty). What goes up from it is named
  /// by it (the station gives back an upload it finished within the hour by its id), so the same file in the next
  /// message, or in another new chat, is another upload.
  id: string;
};

/// Bigger files are not sent: the station would refuse them.
export const MAX_FILE = 1024 * 1024 * 1024;
/// How much of a file goes up in one part.
const PART = 4 * 1024 * 1024;
/// How much more of a file has gone before it is said again, at the least.
const SENT_STEP = 64 * 1024;
/// The biggest file kept on the device as it goes up with a message (`outbox`, drive-kept.ts), and once it is up
/// (`keepSent`): a bigger one whose source the app no longer has (it ended meanwhile) fails, to be added again, and its
/// chat reads it from its station.
const KEEP_OUTBOX_MOST = 256 * 1024 * 1024;

/// A file sent up from here, kept on the device as it is, a part at a time, under the name its station keeps it by
/// (drive-kept.ts `sent`): its chat shows it, and opens it, from here, not read back from the station it went to. One
/// that could not be read again whole is not kept (its chat reads it from its station).
function keepSent(inner: Inner, station: string, path: string, blob: Blob | FileSource, size: number): Effect.Effect<void> {
  const name = path.split("/").at(-1)!;
  const id = sentKeptId(station, name);
  const keep = Effect.gen(function* () {
    for (let at = 0; at < size; at += PART) {
      const bytes = new Uint8Array(yield* Effect.tryPromise({ try: () => blob.slice(at, at + PART).arrayBuffer(), catch: asCoreError }));
      if (bytes.length !== Math.min(PART, size - at)) return yield* Effect.fail(new CoreError("upload", t("core-misc.composer.upload_missing", { name })));
      yield* inner.driveKept.keep(id, "sent", 0, size, blob.type, at, bytes);
    }
  });
  return Effect.flatMap(Effect.result(keep), (kept) => (kept._tag === "Failure" ? inner.driveKept.forget(id) : Effect.void));
}

const topicOf = (key: string): Topic => ({ topic: "composer", key });
const empty = (db?: AccountDb): State => ({ db, edited: 0, joined: null, text: "", rev: 0, contentRev: 0, encoding: 0, quotes: [], focus: null, files: [], starting: false, error: null, version: 0, taken: null, id: "", recall: {} });

/// The most messages of the history changed and kept with a draft (`recall`), and the longest key: more are not kept.
const RECALL_MOST = 50;
const RECALL_KEY_MOST = 64;

/// What the page says was changed in the composer's history, as kept: each a key and the words, none empty.
function recallOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(v)) return out;
  let n = 0;
  for (const [k, w] of Object.entries(v)) {
    if (n >= RECALL_MOST) break;
    if (k === "" || k.length > RECALL_KEY_MOST || typeof w !== "string" || w.trim() === "") continue;
    out[k] = w;
    n++;
  }
  return out;
}
const draftKey = (station: string, chat: string) => chat === "new" ? `new:${station}` : `${station}:${chat}`;

export class Composers {
  #inner: Inner;
  #all = new Map<string, State>();
  #edits = 0;
  #uploads = new Map<string, { station: string; file: FileIn | null; done: Deferred.Deferred<J, CoreError>; error: boolean }>();
  /// Files named by their path, kept to send up should they be switched to files (`mode`), by id.
  #held = new Map<string, { station: string; file: FileIn }>();
  /// A new chat's files as they were handed over, by id, until they leave its draft: each goes up from here to the
  /// station its message goes to (`take`), again should that change once it has (the draft put back).
  #sources = new Map<string, FileIn>();
  /// Images' and films' sizes as read here, by upload id, until the upload is let go: a message the page sent before
  /// it heard of one is given it all the same (`sizeOf`).
  #sizes = new Map<string, { width: number; height: number }>();
  /// In-flight size reads, by upload id, so a waiting file taken to upload does not read its headers twice.
  #measuring = new Map<string, Promise<{ width: number; height: number } | null>>();
  /// How much of each the station has, by upload id, while it goes up: a message sent part way through starts from there
  /// (`sentOf`).
  #sent = new Map<string, number>();
  /// Files of a board draft this device has no bytes of, kept by the draft's station (views/board-drafts.ts), by id:
  /// a message that takes them is given each as that station copies it among its uploads (`uploaded`).
  #board = new Map<string, { key: string; station: string; name: string }>();

  constructor(inner: Inner) {
    this.#inner = inner;
  }

  #shownText(key: string, s: State): string {
    if (s.encoding >= 1 || !s.text.includes("@[")) return s.text;
    const at = draftAt(key);
    return at ? expandRefs(this.#inner.data, at[0], s.text) : s.text;
  }

  /// The topic's value: what is written in `key`, read from the chat's draft the first time.
  value(key: string): unknown {
    const s = this.#state(key);
    const shownText = this.#shownText(key, s);
    const uploading = s.files.some((f) => !f.done && !f.error && !f.waits && !named(f));
    // Not while a file of it failed: sent so, the message went without it and nothing said so. It is sent up again
    // (`retryable`) or taken out first.
    const ready = (shownText.trim() !== "" || s.files.length > 0 || s.quotes.length > 0) && !s.starting && !s.files.some((f) => f.error);
    // Nothing said for what is not (yet): a file not up has no `done`, one not failed no `error`.
    const shown = ({ done, error, quote: _, ...f }: ComposerFile) => ({ ...f, ...(done !== null ? { done } : {}), ...(error !== null ? { error, ...(this.#retryable(f.id) ? { retryable: true } : {}) } : {}) });
    return {
      text: shownText, rev: s.rev, ...(s.focus !== null ? { focus: s.focus } : {}),
      // A quote's picture in it, not among the files.
      quotes: s.quotes.map((q) => {
        const own = s.files.find((f) => f.quote === q.id);
        return own ? { ...q, own: shown(own) } : q;
      }),
      files: s.files.filter((f) => f.quote === undefined).map(shown),
      uploading, ready, starting: s.starting, ...(s.error !== null ? { error: s.error } : {}), version: s.version,
      draftId: this.#id(s), contentRev: s.contentRev, encoding: s.encoding,
    };
  }

  /// A chat made here keeps one composer under its original key. Its page uses that key until reload, then the
  /// station's session key; the persisted creation record connects them even before the station is reached again.
  #keys(key: string): string[] {
    const at = draftAt(key);
    if (!at) return [key];
    const [station, session] = at;
    const local = this.#inner.views.local;
    const original = local.pendingKey(station, session);
    if (!original) return [key];
    const pending = local.pending(original);
    if (pending?.station !== station || !pending.made) return [key];
    return [`${station}:${original}`, `${station}:${pending.made[0]}`];
  }

  #state(key: string): State {
    const keys = this.#keys(key);
    key = keys[0]!;
    const before = this.#cached(key);
    const alias = keys[1];
    if (!alias) {
      if (before) return before;
      const s = this.#read(key);
      this.#all.set(key, s);
      return s;
    }
    const other = this.#cached(alias);
    if (before?.joined === alias && !other) return before;
    // Both names may have been opened before the creation reply connected them. Keep the latest actual edit,
    // including a send that emptied it; an empty subscription or a file's progress must not displace that edit.
    const savedAlias = this.#kept(alias);
    const s = before && before.edited > (other?.edited ?? 0) ? before
      : other && other.edited > 0 ? other
      // Older clients left later drafts under the station key after reload. With no live edits, that copy wins.
      : isObject(savedAlias) ? (other ?? this.#from(savedAlias, this.#db(key)))
      : (before ?? this.#read(key));
    s.rev = Math.max(s.rev, before?.rev ?? 0, other?.rev ?? 0) + 1;
    s.version = Math.max(s.version, before?.version ?? 0, other?.version ?? 0) + 1;
    s.joined = alias;
    this.#all.set(key, s);
    this.#all.delete(alias);
    // Consolidate in one database burst. Also cancel either delayed write, so it cannot resurrect the old copy.
    this.#forget(key);
    this.#save(key, s, true);
    this.#forget(alias);
    this.#tell(keys);
    return s;
  }

  /// Where a draft is kept (refs.ts draftAt): a chat's by its session, on the station it is on now where its station
  /// said it went to another (views/moved.ts), so it follows it there.
  #at(key: string): [string, string] | null {
    const at = draftAt(key);
    if (at === null || at[1] === "new") return at;
    const now = this.#inner.data.chatNow(at[0], { session: at[1] });
    return now === null ? at : [now.station, at[1]];
  }

  #db(key: string): AccountDb | undefined {
    const at = this.#at(key);
    return at ? this.#inner.data.verifiedOf(at[0]) : undefined;
  }

  #cached(key: string): State | undefined {
    const s = this.#all.get(key);
    if (s && s.db !== this.#db(key)) {
      this.#all.delete(key);
      return undefined;
    }
    return s;
  }

  #kept(key: string): unknown {
    const at = this.#at(key);
    return at ? this.#inner.data.get({ topic: "draft", station: at[0], chat: at[1] }) : undefined;
  }

  #read(key: string): State {
    return this.#from(this.#kept(key) ?? this.#before(key), this.#db(key));
  }

  /// A workspace's new chat's draft as it was kept before it had one whatever its station (by `new:<station>`): the
  /// one of the station it was to start on, moved under its own key.
  #before(key: string): unknown {
    const at = draftAt(key);
    if (!at || at[1] !== "new" || at[0].includes("/")) return undefined;
    const id = this.#inner.choose.keptStation(at[0]);
    const old = { topic: "draft", station: `${at[0]}/${id}`, chat: "new" };
    const kept = id !== "" ? this.#inner.data.get(old) : undefined;
    if (!isObject(kept)) return undefined;
    this.#inner.data.set({ topic: "draft", station: at[0], chat: "new" }, kept, false);
    this.#inner.data.forgetTopic(old);
    return kept;
  }

  #from(kept: unknown, db: AccountDb | undefined): State {
    const s = empty(db);
    if (!isObject(kept)) return s;
    s.text = typeof kept.text === "string" ? kept.text : "";
    if (s.text) s.rev = 1;
    s.files = (Array.isArray(kept.files) ? kept.files : []).filter(isObject).map((f: J) => ({ id: localId("kept"), name: String(f.name ?? ""), size: Number(f.size ?? 0), done: f, error: null }));
    // A new chat's waiting, by the id its bytes are kept on the device under (`#wait`).
    for (const w of Array.isArray(kept.waiting) ? kept.waiting : []) {
      if (!isObject(w) || typeof w.id !== "string") continue;
      const size = typeof w.width === "number" && typeof w.height === "number" ? { width: w.width, height: w.height } : {};
      s.files.push({ id: w.id, name: String(w.name ?? ""), size: Number(w.size ?? 0), ...size, done: null, error: null, waits: true, ...(isObject(w.pasted) ? { pasted: w.pasted } : {}) });
    }
    s.quotes = (Array.isArray(kept.quotes) ? kept.quotes : []).filter(isObject).map((q: J) => {
      const quote = quoteOf(q, localId("kept"));
      // Its picture: the file it names, each quote its own (the same image quoted twice is a file each).
      const named = typeof q.file === "string" && q.file ? s.files.find((f) => f.name === q.file) : undefined;
      if (named && named.quote === undefined) named.quote = quote.id;
      else if (named) s.files.push({ ...named, id: localId("kept"), quote: quote.id });
      return quote;
    });
    if (typeof kept.id === "string") s.id = kept.id;
    s.encoding = typeof kept.encoding === "number" && kept.encoding >= 1 ? 1 : 0;
    s.recall = recallOf(kept.recallEdits);
    for (const l of Array.isArray(kept.links) ? kept.links : []) {
      if (isObject(l) && typeof l.url === "string") s.files.push(linkFile(localId("kept"), l as ComposerLink));
    }
    // Named paths need no uploaded attachment, but are part of the draft all the same. Keep the drive location too,
    // so one restored can still be switched to a file without holding a page's Blob or FileSource across a restart.
    for (const p of Array.isArray(kept.paths) ? kept.paths : []) {
      if (!isObject(p) || !isObject(p.ref) || typeof p.ref.station !== "string" || typeof p.ref.path !== "string") continue;
      const ref: ComposerRef = { station: p.ref.station, stationName: typeof p.ref.stationName === "string" ? p.ref.stationName : p.ref.station, path: p.ref.path, dir: p.ref.dir === true, mode: "path" };
      const id = localId("kept"), name = String(p.name ?? ""), size = Number(p.size ?? 0);
      const done = isObject(p.done) ? p.done : null;
      s.files.push({ id, name, size, ref, done, error: null });
      if (typeof p.station !== "string") continue;
      const drive = isObject(p.drive) && typeof p.drive.root === "string" && typeof p.drive.path === "string"
        ? { station: typeof p.drive.station === "string" ? p.drive.station : p.station, root: p.drive.root, path: p.drive.path } : undefined;
      const file: FileIn = { id, name, size, ref, ...(drive ? { drive } : {}) };
      this.#held.set(id, { station: p.station, file });
      if (drive) this.#sources.set(id, file);
      if (done) {
        const ready = Deferred.makeUnsafe<J, CoreError>();
        Deferred.doneUnsafe(ready, Effect.succeed(done));
        this.#uploads.set(id, { station: p.station, file: null, done: ready, error: false });
      }
    }
    return s;
  }

  #draft(s: State) {
    const links = s.files.flatMap((f) => (f.link ? [f.link] : []));
    const waiting = s.files.filter((f) => f.waits).map(({ id, name, size, width, height, pasted }) => ({ id, name, size, ...(width && height ? { width, height } : {}), ...(pasted ? { pasted } : {}) }));
    const paths = s.files.filter((f) => f.ref?.mode === "path").map(({ id, name, size, ref, done }) => {
      const held = this.#held.get(id);
      const upload = this.#uploads.get(id);
      const drive = (held?.file ?? this.#sources.get(id) ?? upload?.file)?.drive;
      return { name, size, ref, station: upload?.station ?? held?.station ?? ref!.station, ...(done ? { done } : {}), ...(drive ? { drive } : {}) };
    });
    return { text: s.text, quotes: s.quotes.map((q) => sentQuote(q, s.files)), files: upOnce(s.files.filter((f) => f.ref?.mode !== "path")), ...(waiting.length ? { waiting } : {}), ...(links.length ? { links } : {}), ...(paths.length ? { paths } : {}), ...(s.id ? { id: s.id } : {}), ...(s.encoding >= 1 ? { encoding: s.encoding } : {}), ...(Object.keys(s.recall).length ? { recallEdits: s.recall } : {}) };
  }

  /// The draft's name, given the first time it is asked for (`State.id`): the core's, as its other names are (random:
  /// a count would name another draft the same after a restart), and said with the draft, so a replay has it as it was.
  #id(s: State): string {
    if (s.id === "") s.id = localId("draft");
    return s.id;
  }

  #forget(key: string): void {
    const at = this.#at(key);
    if (at) this.#inner.data.forgetTopic({ topic: "draft", station: at[0], chat: at[1] });
  }

  #save(key: string, s: State, immediate = false): void {
    const at = this.#at(key);
    if (!at) return;
    const curDb = this.#db(key);
    // If a draft was edited while its owning account was still deferred (`s.db === undefined`), bind to the owning DB
    // as soon as it becomes available so subsequent edits persist normally.
    if (s.db === undefined && curDb !== undefined) s.db = curDb;
    if (s.db !== curDb) return;
    const topic = { topic: "draft", station: at[0], chat: at[1] };
    const draft = this.#draft(s);
    // (kept while a message of the history is changed and not sent, its words empty or not)
    if (!draft.text.trim() && draft.quotes.length === 0 && draft.files.length === 0 && !draft.waiting && !draft.links && !draft.paths && !draft.recallEdits) this.#inner.data.forgetTopic(topic);
    else if (immediate) this.#inner.data.set(topic, draft, false);
    else this.#inner.data.setSoon(topic, draft);
  }

  /// Commit this draft before a caller can close the window that owns it.
  persistDraft(key: string): Effect.Effect<void, CoreError> {
    key = this.#keys(key)[0]!;
    const at = this.#at(key);
    if (at === null) return Effect.void;
    const data = this.#inner.data;
    const db = data.verifiedOf(at[0]);
    if (!data.isPersistentDb(db)) return Effect.fail(new CoreError("storage", "workspace account database is not on disk"));
    // Save the current draft even when a retry added no new text or links.
    this.#save(key, this.#state(key), true);
    return Effect.mapError(db.writtenDurable, (error) => new CoreError("storage", error.message));
  }

  /// The creation reply arrived: join any live composers before their next edit or upload update.
  made(station: string, key: string): void {
    this.#state(`${station}:${key}`);
  }

  /// The draft API (including native clients) reads and replaces the same state as the web composer.
  readDraft(station: string, chat: string) {
    const s = this.#state(draftKey(station, chat));
    this.#id(s);
    const draft = this.#draft(s);
    if (!draft.text.trim() && draft.quotes.length === 0 && draft.files.length === 0 && !draft.waiting) draft.text = "";
    return draft;
  }

  /// The draft as the page has it now; its name kept (whatever the page says of it), or, put back empty (sent, or all of
  /// it taken out), a new one for what is written next. Answers the name.
  putDraft(station: string, chat: string, value: unknown): { id: string } {
    const key = this.#keys(draftKey(station, chat))[0]!;
    const was = this.#state(key);
    const s = this.#from(value, was.db);
    const blank = !s.text.trim() && s.quotes.length === 0 && s.files.length === 0 && !s.files.some((f) => f.link);
    if (blank) s.text = "";
    s.id = blank ? "" : this.#id(was);
    this.#id(s);
    s.rev = was.rev + 1;
    s.contentRev = was.contentRev;
    s.version = was.version;
    s.joined = was.joined;
    // (what the history has changed is the page's, not the draft API's: kept as it was where it says none)
    if (!isObject(value) || !isObject((value as J).recallEdits)) s.recall = was.recall;
    this.release(was.files);
    this.#all.set(key, s);
    this.#changed(key, s);
    return { id: s.id };
  }

  /// A change made: the topic told, the chat's draft kept (written a moment after its last change).
  #changed(key: string, s: State, count = true, edited = true, content = true): number {
    if (edited) {
      s.edited = ++this.#edits;
      if (content) s.contentRev++;
    }
    if (count) s.version++;
    const keys = this.#keys(key);
    this.#tell(keys);
    this.#save(keys[0]!, s);
    return s.version;
  }

  #tell(keys: string[]): void {
    for (const key of keys) {
      this.#inner.store.invalidate(topicOf(key));
      const at = draftAt(key);
      if (at) this.#inner.store.invalidate({ topic: "draft", station: at[0], chat: at[1] });
    }
  }

  /// The core's own words for it: shown in place of what was typed.
  #say(s: State, text: string): void {
    s.text = text;
    s.rev++;
  }

  checkRevision(key: string, expectedDraftId: string | null = null, expectedContentRev: number | null = null): void {
    const s = this.#state(key);
    const idMismatch = expectedDraftId !== null && this.#id(s) !== expectedDraftId;
    const revMismatch = expectedContentRev !== null && s.contentRev !== expectedContentRev;
    if (idMismatch || revMismatch) {
      this.#tell(this.#keys(key));
      throw new CoreError("draft_changed", "draft changed");
    }
  }

  text(key: string, text: string): number {
    const s = this.#state(key);
    if (s.text === text) return s.version;
    s.text = text;
    // Not counted: the page has the words already (and waits for no answer to them).
    return this.#changed(key, s, false);
  }

  textChecked(
    key: string,
    text: string,
    opts: { encoding?: number | null; ifDraftId?: string | null; ifContentRev?: number | null; ifLegacy?: boolean },
  ): { version: number; draftId: string; contentRev: number; encoding: number } {
    const s = this.#state(key);
    const hasCond = opts.ifDraftId != null || opts.ifContentRev != null || opts.ifLegacy === true;
    if (hasCond) {
      if (opts.ifDraftId != null && this.#id(s) !== opts.ifDraftId) throw new CoreError("draft_changed", "draft changed");
      if (opts.ifContentRev != null && s.contentRev !== opts.ifContentRev) throw new CoreError("draft_changed", "draft changed");
      if (opts.ifLegacy === true && s.encoding >= 1) throw new CoreError("draft_changed", "draft changed");
    }
    const nextEnc = opts.encoding != null ? (opts.encoding >= 1 ? 1 : s.encoding) : (hasCond && opts.ifLegacy === true ? 1 : s.encoding);
    if (s.text === text && s.encoding === nextEnc) {
      return { version: s.version, draftId: this.#id(s), contentRev: s.contentRev, encoding: s.encoding };
    }
    s.text = text;
    s.encoding = nextEnc;
    const version = this.#changed(key, s, false);
    return { version, draftId: this.#id(s), contentRev: s.contentRev, encoding: s.encoding };
  }

  /// What was said before and changed in the composer's history (`recall`), as the page has it now: kept with the
  /// draft (`edits`: the whole of it; none: only read). Answers it, as kept.
  recall(key: string, edits: Record<string, string> | null): { version: number; edits: Record<string, string> } {
    const s = this.#state(key);
    if (edits !== null) {
      const next = recallOf(edits);
      if (JSON.stringify(next) !== JSON.stringify(s.recall)) {
        s.recall = next;
        // Not counted: the page has it (and the topic says nothing of it).
        this.#changed(key, s, false, true, false);
      }
    }
    return { version: s.version, edits: s.recall };
  }

  /// Words added after what is written (a visualization's, a pasted text put back), on a line of their own.
  append(key: string, words: string): number {
    const s = this.#state(key);
    this.#say(s, s.text.trim() ? `${s.text.trimEnd()}\n${words}` : words);
    return this.#changed(key, s);
  }

  /// A link shared into it (share-in.ts), after the files it has, unless it has that link already: drawn as a file is,
  /// sent as words after what is written.
  link(key: string, link: ComposerLink): number {
    const s = this.#state(key);
    if (s.files.some((f) => f.link?.url === link.url)) return s.version;
    s.files = [...s.files, linkFile(localId("link"), link)];
    return this.#changed(key, s);
  }

  /// Words put after what is written, as `append`, unless it has them already (shared into the chat once more).
  offer(key: string, words: string): number {
    const s = this.#state(key);
    if (s.text.includes(words.trim())) return s.version;
    return this.append(key, words);
  }

  /// A passage quoted; or a file of a message (`attachment`, already on the station: it goes again with the message,
  /// nothing goes up; `fileId`, the page's id for it), its picture.
  quote(key: string, quote: ComposerQuote, focus: boolean, attachment?: J, fileId?: string): number {
    const s = this.#state(key);
    s.quotes = [...s.quotes, quote];
    if (attachment) {
      s.files = [...s.files, { id: fileId ?? localId("quoted"), name: String(attachment.name ?? ""), size: Number(attachment.size ?? 0), done: attachment, error: null, quote: quote.id }];
    }
    if (focus) s.focus = quote.id;
    return this.#changed(key, s);
  }

  comment(key: string, id: string, comment: string): number {
    const s = this.#state(key);
    s.quotes = s.quotes.map((q) => (q.id === id ? { ...q, comment } : q));
    return this.#changed(key, s);
  }

  /// A quote taken out, its picture with it.
  unquote(key: string, id: string): number {
    const s = this.#state(key);
    const own = s.files.filter((f) => f.quote === id);
    s.quotes = s.quotes.filter((q) => q.id !== id);
    s.files = s.files.filter((f) => f.quote !== id);
    this.release(own);
    if (s.focus === id) s.focus = null;
    return this.#changed(key, s);
  }

  /// Files of a message that did not go, back in what is written as it is taken back to be written again (编辑 under
  /// it): each as the station keeps it already (its `path` there), so nothing goes up; one what is written holds
  /// already is not put twice. One the station does not have yet (`upload:<id>`) is not put: the page says so.
  attach(key: string, files: J[]): number {
    const s = this.#state(key);
    const held = new Set(s.files.map((f) => (isObject(f.done) ? f.done.path : undefined)));
    const back: ComposerFile[] = [];
    for (const f of files) {
      if (!isObject(f) || typeof f.path !== "string" || f.path === "" || f.path.startsWith("upload:") || held.has(f.path)) continue;
      held.add(f.path);
      // (a picture's size, as the station keeps it: its place is held from the first)
      const [fw, fh] = [f.width, f.height];
      const sized = typeof fw === "number" && typeof fh === "number" && Number.isInteger(fw) && Number.isInteger(fh) && fw > 0 && fh > 0 ? { width: fw, height: fh } : {};
      back.push({ id: localId("back"), name: String(f.name ?? ""), size: Number(f.size ?? 0), ...sized, done: f, error: null });
    }
    if (back.length === 0) return s.version;
    s.files = [...s.files, ...back];
    return this.#changed(key, s);
  }

  focused(key: string): number {
    const s = this.#state(key);
    if (s.focus === null) return s.version;
    s.focus = null;
    return this.#changed(key, s, true, false);
  }

  error(key: string, error: string | null): number {
    const s = this.#state(key);
    if (s.error === error) return s.version;
    s.error = error;
    return this.#changed(key, s, true, false);
  }

  starting(key: string, starting: boolean): number {
    const s = this.#state(key);
    if (s.starting === starting) return s.version;
    s.starting = starting;
    return this.#changed(key, s, true, false);
  }

  /// Whether files added to `key` for `station` wait locally instead of uploading immediately: new chats wait until
  /// sent (the target station may still change), and existing chats wait while their station is down (offline or
  /// updating) so they upload once it reconnects.
  #waitsFor(key: string, station: string): boolean {
    return fresh(key) || this.#inner.stations.down(station);
  }

  /// Files picked, pasted or dropped: each goes up to `station` at once, and waits there in no chat until a message
  /// takes it; a new chat's or a down station's waits here, to go up once the station is reached or with its message
  /// (`#wait`). Too big, it says so and does not go.
  add(key: string, station: string, files: FileIn[]): number {
    const s = this.#state(key);
    const wait = this.#waitsFor(key, station);
    for (let f of files) {
      if (wait) {
        // (one of a station's drive: of the one it was dragged from, whichever the message goes to)
        if (f.drive && f.drive.station === undefined) f = { ...f, drive: { ...f.drive, station } };
        this.#sources.set(f.id, f);
      }
      const ref = f.ref ? { ...f.ref, mode: f.ref.dir && !zippable(f, station) ? "path" as const : f.ref.mode } : undefined;
      if (ref?.mode === "path") {
        // Named by its path: nothing goes up unless it is switched to a file.
        s.files = [...s.files, { id: f.id, name: f.name, size: f.size, done: null, error: null, ref }];
        this.#held.set(f.id, { station, file: f });
        continue;
      }
      const tooBig = f.size > MAX_FILE;
      const quote = f.quote !== undefined && s.quotes.some((q) => q.id === f.quote) ? { quote: f.quote } : {};
      const waits = !tooBig && wait ? { waits: true as const } : {};
      s.files = [...s.files, { id: f.id, name: f.name, size: f.size, done: null, error: tooBig ? t("core-misc.composer.too_big") : null, ...waits, ...(f.pasted ? { pasted: f.pasted } : {}), ...(ref ? { ref } : {}), ...quote }];
      if (tooBig) { if (f.blob instanceof FileSource) f.blob.close(); }
      else if (wait) this.#wait(f, fresh(key) ? "" : station);
      else this.#upload(key, station, f);
    }
    return this.#changed(key, s);
  }

  /// A file dragged in, named by its path or sent: switched to a file, it goes up (once: back to a path and to a file
  /// again, what went up is taken); a new chat's or a down station's waits here until sent or reconnected.
  mode(key: string, id: string, mode: "path" | "file"): number {
    const s = this.#state(key);
    const f = s.files.find((x) => x.id === id);
    const held = this.#held.get(id);
    if (!f?.ref || f.ref.mode === mode || (mode === "file" && f.ref.dir && !(held && zippable(held.file, held.station)))) return s.version;
    const ref = { ...f.ref, mode };
    s.files = s.files.map((x) => (x.id === id ? (mode === "path" ? going({ ...x, ref }) : { ...x, ref }) : x));
    if (mode === "file" && !this.#uploads.has(id)) {
      if (!held) s.files = s.files.map((x) => (x.id === id ? { ...x, error: t("core-misc.composer.upload_missing", { name: x.name }) } : x));
      else if (f.size > MAX_FILE) s.files = s.files.map((x) => (x.id === id ? { ...x, error: t("core-misc.composer.too_big") } : x));
      else if (this.#waitsFor(key, held.station)) {
        const source = this.#sources.get(id) ?? held.file;
        this.#sources.set(id, source);
        s.files = s.files.map((x) => (x.id === id ? { ...x, waits: true } : x));
        this.#wait(source, fresh(key) ? "" : held.station);
      } else this.#upload(key, held.station, held.file);
    }
    return this.#changed(key, s);
  }

  /// A failed file can be sent up again (`retry`): its upload failed and what it is read of is still held. One that
  /// never went (too big, its source gone with a restart) cannot: it is only taken out.
  #retryable(id: string): boolean {
    const upload = this.#uploads.get(id);
    return Boolean(upload?.error && upload.file);
  }

  /// A file that failed to go up, sent up again from what was kept of it (a failed upload keeps its source). One that
  /// never went (too big, its source gone) stays as it is.
  retry(key: string, id: string): number {
    const s = this.#state(key);
    const upload = this.#uploads.get(id);
    if (!upload?.error || !upload.file || !s.files.some((x) => x.id === id && x.error !== null)) return s.version;
    s.files = s.files.map((x) => {
      if (x.id !== id) return x;
      const { sent: _, ...rest } = x;
      return { ...rest, error: null };
    });
    this.#upload(key, upload.station, upload.file);
    return this.#changed(key, s);
  }

  remove(key: string, id: string): number {
    const s = this.#state(key);
    s.files = s.files.filter((f) => f.id !== id);
    this.release([{ id }]);
    return this.#changed(key, s);
  }

  /// One file going up, a part at a time (the station goes on from what it has); its place in whichever composer it
  /// is in by then said as it goes.
  #upload(key: string, station: string, f: FileIn): void {
    const inner = this.#inner;
    const upload = { station, file: f as FileIn | null, done: Deferred.makeUnsafe<J, CoreError>(), error: false };
    this.#uploads.set(f.id, upload);
    const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
    // Gone up again to another station since (a new chat's, `take`): what this one does says nothing of the file.
    const replaced = () => this.#uploads.has(f.id) && this.#uploads.get(f.id) !== upload;
    const change = (patch: Partial<ComposerFile>) => { if (!replaced()) this.#patch(f.id, patch); };
    // How far it has gone: in the composer, and in a message sent before it is up (one sent later starts from here). Said
    // as the bytes go, a step at a time (a big file's at most some 200 times: a waiting message is kept on each).
    const step = Math.max(SENT_STEP, Math.ceil(f.size / 200));
    let said = -1;
    const went = (sent: number) => {
      if (replaced() || (sent !== f.size && said >= 0 && Math.abs(sent - said) < step)) return;
      said = sent;
      if (this.#uploads.get(f.id) === upload) this.#sent.set(f.id, sent);
      change({ sent });
      inner.views.local.uploadChanged(f.id, { sent });
    };
    const onFailure = (e: CoreError) => {
      upload.error = true;
      if (!replaced() && unreachedCode(e) && inner.stations.down(station)) {
        if (!this.#sources.has(f.id)) this.#sources.set(f.id, f);
        this.#sent.delete(f.id);
        this.#defer(f.id);
        Deferred.doneUnsafe(upload.done, Effect.fail(e));
        if (this.#uploads.get(f.id) === upload) this.#uploads.delete(f.id);
        return;
      }
      change({ error: e.message || t("core-misc.composer.upload_failed") });
      Deferred.doneUnsafe(upload.done, Effect.fail(e));
    };
    // An image's or a film's size, read while it goes up: every page holds its place from the first (the outbox's row
    // too, before it is up, even when it was sent before its size was read), and it travels with the file.
    // Another station's file: read from there a part at a time, as a picked one is read from the page.
    const elsewhere = f.drive?.station !== undefined && f.drive.station !== station ? f.drive : null;
    const blob = f.blob ?? (elsewhere ? remoteSource(inner, elsewhere as { station: string; root: string; path: string }, f.size, f.name) : undefined);
    if (f.drive && !elsewhere) {
      const drive = f.drive;
      inner.runner.fork(
        Effect.flatMap(Effect.try({ try: () => StationAddr.parse(station), catch: asCoreError }), (addr) => inner.stations.requests.driveStage(addr, drive.root, drive.path, null, f.ref?.dir === true)).pipe(
          Effect.match({
            onSuccess: (done) => {
              upload.file = null;
              const s = sizeOfDone(done);
              if (s) {
                this.#sizes.set(f.id, s);
                inner.views.local.uploadChanged(f.id, s);
              }
              change({ sent: f.size, ...(s ?? {}), done });
              Deferred.doneUnsafe(upload.done, Effect.succeed(done));
            },
            onFailure,
          }),
        ),
      );
      return;
    }
    // A file from here kept whole on the device, with what it is, read through beside its going up (not as it goes: the
    // app ended part way up, what had gone was all there was, and its message failed all the same, pengxiao
    // 2026-10-25): its message goes on from it should the app end before it is sent (`fromKept`). Kept already when it
    // is that; no more once it is up or let go.
    const noted = { station, name: f.name, size: f.size, type: f.blob?.type ?? "" };
    const keeping = f.blob !== undefined && f.kept !== true && f.size > 0 && f.size <= KEEP_OUTBOX_MOST;
    const keepStill = () => (this.#uploads.get(f.id) === upload && upload.file !== null) || this.#sources.get(f.id)?.blob === f.blob;
    const startKeep = () => { if (keeping && keepStill()) this.#keepWhole(f, noted, keepStill); };
    const kept = keeping || f.kept === true;
    // Measure first (deduped across `#wait` -> `#upload`). For a media `FileSource` (backed by a single-threaded host
    // queue on Android/desktop), wait for header probing before `#keepWhole` or `uploadName`/`uploadPart` enqueue
    // full-file reads or hashes that would starve a moov-at-end read.
    const measureSource = !this.#sizes.has(f.id) && (isBlob(blob) || blob instanceof FileSource) && isMeasurable(blob, f.name);
    const waitSize = blob instanceof FileSource && measureSource;
    const decodeLocal = f.blob !== undefined;
    const sizing: Promise<{ width: number; height: number } | null> = this.#sizes.has(f.id) ? Promise.resolve(this.#sizes.get(f.id)!)
      : measureSource ? this.#measureOnce(f.id, blob!, f.name, decodeLocal) : Promise.resolve(null);
    if (!waitSize) startKeep();
    const run = Effect.gen(function* () {
      const addr = yield* Effect.try({ try: () => StationAddr.parse(station), catch: asCoreError });
      let have = 0;
      let saved: J;
      // Nothing yet, out of its size: said at once.
      went(0);
      if (waitSize) yield* Effect.promise(() => sizing);
      if (waitSize) startKeep();
      // Named first: a station that has it already (sent before) copies its own, and nothing more goes. Only one here
      // (another station's would be read across for it).
      const local = f.blob;
      const named = local && f.size > 0 ? yield* Effect.promise(() => inner.stations.requests.uploadName(local, f.size)) : null;
      if (named) {
        const had = yield* Effect.orElseSucceed(inner.stations.requests.uploadHave(addr, { id, name: f.name, size: f.size, sha256: named }, null), () => null);
        if (had !== null) { saved = had; went(f.size); }
      }
      while (saved === undefined) {
        if (!blob) return yield* Effect.fail(new CoreError("upload", t("core-misc.composer.upload_missing", { name: f.name })));
        // Its source not read (gone with the page or app that held it, or unreadable): said as that, what the reader said kept.
        const bytes = new Uint8Array(yield* Effect.tryPromise({ try: () => blob.slice(have, have + PART).arrayBuffer(), catch: (e) => CoreError.plainly("upload", e, t("core-misc.composer.upload_missing", { name: f.name })) }));
        const from = have;
        const told = yield* inner.stations.requests.uploadPart(addr, { id, name: f.name, size: f.size, offset: have }, bytes, null, (n) => went(from + n));
        if (told.file !== undefined) saved = told.file;
        else if (told.have === have) return yield* Effect.fail(new CoreError("upload", t("core-misc.composer.upload_failed")));
        else have = told.have;
        went(told.file !== undefined ? f.size : have);
      }
      const path = isObject(saved) ? saved.path : undefined;
      const size = yield* Effect.promise(() => sizing);
      if (size) saved = { ...saved, ...size };
      // What its station said written down for its message (before the message can take it and let it go).
      const ours = kept && !replaced();
      if (ours) yield* inner.driveKept.noteUpload(f.id, { ...noted, done: saved });
      // Kept on the device as it went, whatever it is, before its message can name it, so its chat neither reads it back
      // nor waits for it: the bytes kept for its message, kept on as that once they are all there, else read again.
      const sent = typeof path === "string" && f.size > 0 && f.size <= KEEP_OUTBOX_MOST ? path : null;
      const moved = sent !== null && ours && (yield* inner.driveKept.rename(outboxKeptId(f.id), sentKeptId(station, sent.split("/").at(-1)!), "sent", f.size));
      if (!moved) {
        if (ours) yield* inner.driveKept.forget(outboxKeptId(f.id));
        if (sent !== null && local) yield* keepSent(inner, station, sent, local, f.size);
      }
      return saved;
    });
    inner.runner.fork(
      run.pipe(
        Effect.match({
          onSuccess: (done) => {
            upload.file = null;
            // Put up from here: every message it goes with says which upload it was, the same file to the pages before
            // it was up and after, whenever it was sent.
            if (f.blob) inner.views.local.uploadedHere(station, isObject(done) ? done.path : undefined, f.id);
            change({ done });
            Deferred.doneUnsafe(upload.done, Effect.succeed(done));
          },
          onFailure,
        }),
        // A failed upload retains its source for the outbox's retry; a new chat's file, until it leaves the draft.
        // Success or interruption releases it.
        Effect.ensuring(Effect.sync(() => { if (!upload.error && f.blob instanceof FileSource && this.#sources.get(f.id)?.blob !== f.blob) f.blob.close(); })),
      ),
    );
    void key;
  }

  /// Words sent as a file of their own (agy-file-input.ts), set going up to `station` as a picked file is: kept whole on
  /// the device until its message is sent (a restart goes on from there), its message's upload.
  stageInlineText(station: string, name: string, bytes: Uint8Array): { id: string; name: string; size: number } {
    const id = localId("agi");
    const blob = new FileSource(bytes.length, "text/plain", (start, end) => Promise.resolve(bytes.slice(start, end).buffer as ArrayBuffer), () => {});
    this.#upload("", station, { id, name, size: bytes.length, blob });
    return { id, name, size: bytes.length };
  }

  /// Puts a file whose upload failed because its station went down back into `waits` so it stays sendable and
  /// resumes automatically on `stationBack`.
  #defer(id: string): void {
    const clear = (x: ComposerFile): ComposerFile => {
      if (x.id !== id) return x;
      const { sent: _, ...rest } = x;
      return { ...rest, error: null, waits: true };
    };
    for (const [k, s] of this.#all) {
      if (s.db !== this.#db(k)) continue;
      if (s.taken?.files.some((x) => x.id === id)) s.taken.files = s.taken.files.map(clear);
      if (!s.files.some((x) => x.id === id)) continue;
      s.files = s.files.map(clear);
      this.#changed(k, s, true, false);
    }
  }

  /// The station is reached again: files waiting in its existing chats' drafts begin uploading now.
  stationBack(station: string): void {
    for (const [key, s] of this.#all) {
      if (fresh(key) || s.db !== this.#db(key)) continue;
      const at = this.#at(key);
      if (!at || at[0] !== station) continue;
      if (!s.files.some((f) => f.waits && !f.done && !f.error && !named(f))) continue;
      s.files = s.files.map((f) => {
        if (!f.waits || f.done || f.error || named(f)) return f;
        const existing = this.#uploads.get(f.id);
        if (!existing || existing.error) {
          const source = this.#sources.get(f.id);
          if (source) this.#upload(key, station, { ...source, kept: source.blob !== undefined && source.size > 0 && source.size <= KEEP_OUTBOX_MOST });
          else this.#inner.runner.fork(Effect.ignore(this.#fromKept(station, f), { log: "Unhandled", message: "draft file read back" }));
        }
        return going(f);
      });
      this.#changed(key, s, true, false);
    }
  }

  /// What is said of a file, in whichever composer it is in by then (and in what was taken of it, to be put back).
  #patch(id: string, patch: Partial<ComposerFile>): void {
    for (const [k, s] of this.#all) {
      if (s.db !== this.#db(k)) continue;
      if (s.taken?.files.some((x) => x.id === id)) s.taken.files = s.taken.files.map((x) => x.id === id ? { ...x, ...patch } : x);
      if (!s.files.some((x) => x.id === id)) continue;
      s.files = s.files.map((x) => (x.id === id ? { ...x, ...patch } : x));
      this.#changed(k, s, true, false);
    }
  }

  #measureOnce(id: string, b: Blob | FileSource, name: string, decodeLocal: boolean): Promise<{ width: number; height: number } | null> {
    const known = this.#sizes.get(id);
    if (known) return Promise.resolve(known);
    const pending = this.#measuring.get(id);
    if (pending) return pending;
    const p = this.#measure(id, b, name, decodeLocal).finally(() => {
      if (this.#measuring.get(id) === p) this.#measuring.delete(id);
    });
    this.#measuring.set(id, p);
    return p;
  }

  /// An image's or a film's size, read from what its bytes say first (a few of them, at once: imageSize.ts), decoded
  /// only when they do not say, and only for local files where this can (Hermes cannot, and remote drive sources stay
  /// bounded to header reads): every page holds its place from the first (the outbox's row too, before it is up, even
  /// when it was sent before its size was read), and it travels with the file.
  #measure(id: string, b: Blob | FileSource, name: string, decodeLocal: boolean): Promise<{ width: number; height: number } | null> {
    const type = b.type || mediaMime(name);
    if (!type.startsWith("image/") && !type.startsWith("video/")) return Promise.resolve(null);
    const decoded = () => decodeLocal && typeof createImageBitmap === "function" && type.startsWith("image/")
      ? (isBlob(b) ? Promise.resolve(b) : Promise.all(Array.from({ length: Math.ceil(b.size / PART) }, (_, i) => b.slice(i * PART, (i + 1) * PART).arrayBuffer()))
        .then((parts) => new Blob(parts, { type })))
        .then((whole) => createImageBitmap(whole)).then((m) => { const s = { width: m.width, height: m.height }; m.close(); return s; })
      : null;
    return shownSize((start, end) => b.slice(start, end).arrayBuffer().then((part) => new Uint8Array(part)), b.size).then((s) => s ?? decoded()).then((s) => {
      // (not for one let go meanwhile)
      if (s && (this.#uploads.has(id) || this.#sources.has(id))) {
        this.#sizes.set(id, s);
        this.#patch(id, s);
        this.#inner.views.local.uploadChanged(id, s);
      }
      return s;
    }, () => null);
  }

  /// A file's bytes kept whole on the device, a part at a time while `still`, with what it is (`noted`): what its
  /// message goes up from should the app end first (`#fromKept`).
  #keepWhole(f: FileIn, noted: { station: string; name: string; size: number; type: string }, still: () => boolean): void {
    const inner = this.#inner;
    const source = f.blob!;
    inner.runner.fork(Effect.gen(function* () {
      yield* inner.driveKept.noteUpload(f.id, noted);
      for (let at = 0; at < f.size && still(); at += PART) {
        const bytes = yield* Effect.orElseSucceed(Effect.tryPromise({ try: () => source.slice(at, at + PART).arrayBuffer(), catch: asCoreError }), () => null);
        if (bytes === null || !still()) return;
        yield* inner.driveKept.keep(outboxKeptId(f.id), "outbox", 0, f.size, noted.type, at, new Uint8Array(bytes));
      }
    }));
  }

  /// A file waiting for its station or message: kept whole on the device while it is in the draft (its draft comes back
  /// with it should the app end; one too big to keep is added again), its size read.
  #wait(f: FileIn, station = ""): void {
    const blob = f.blob;
    if (!blob) return;
    const measureSource = !this.#sizes.has(f.id) && isMeasurable(blob, f.name);
    const sizing = measureSource ? this.#measureOnce(f.id, blob, f.name, true) : null;
    const startKeep = () => {
      if (f.size > 0 && f.size <= KEEP_OUTBOX_MOST && this.#sources.get(f.id)?.blob === blob) {
        this.#keepWhole(f, { station, name: f.name, size: f.size, type: blob.type }, () => this.#sources.get(f.id)?.blob === blob);
      }
    };
    if (sizing !== null && blob instanceof FileSource) void sizing.then(startKeep);
    else startKeep();
  }

  /// Outgoing messages hold file ids, independently of the composer or the page that submitted them: one a new chat's
  /// draft holds still goes up now, to the message's station. After a core restart the source Blob is gone: fail visibly
  /// rather than sending an incomplete message.
  uploaded(station: string, files: { id: string; name: string }[], retry = false): Effect.Effect<J[], CoreError> {
    return Effect.forEach(files, (f) => Effect.suspend(() => {
      let upload = this.#uploads.get(f.id);
      const source = this.#sources.get(f.id);
      const board = this.#board.get(f.id);
      if (!upload && !source && board !== undefined && board.station === station && this.#inner.boardDrafts) return this.#inner.boardDrafts.stage(board.key, station, { id: f.id, name: board.name });
      if (!upload && source) {
        this.#upload("", station, { ...source, kept: true });
        upload = this.#uploads.get(f.id)!;
      }
      if (!upload || upload.station !== station) return this.#fromKept(station, f);
      if (retry && upload.error && upload.file) {
        this.#upload("", station, upload.file);
        upload = this.#uploads.get(f.id)!;
      }
      return Deferred.await(upload.done);
    }));
  }

  /// A message's file this core did not set going (the app ended since), from what was kept of it as it went: what its
  /// station said once it was up, else sent up again from its bytes kept whole; else it fails, to be added again.
  #fromKept(station: string, f: { id: string; name: string }): Effect.Effect<J, CoreError> {
    const inner = this.#inner;
    const missing = new CoreError("upload", t("core-misc.composer.upload_missing", { name: f.name }));
    return Effect.gen({ self: this }, function* () {
      const noted = yield* inner.driveKept.uploadNoted(f.id);
      // (a new chat's kept as it waited: for whichever station its message goes to)
      if (!isObject(noted) || (noted.station !== station && noted.station !== "") || typeof noted.size !== "number") return yield* Effect.fail(missing);
      if (noted.done !== undefined && noted.done !== null && noted.station === station) return noted.done as J;
      const id = outboxKeptId(f.id);
      const size = noted.size;
      const type = typeof noted.type === "string" ? noted.type : "";
      if (!(yield* inner.driveKept.whole(id, size))) return yield* Effect.fail(missing);
      const read = (start: number, end: number) => Effect.runPromise(inner.driveKept.read(id, 0, size, start, end - start)).then((got) => {
        if (got === null) throw missing;
        return got.bytes.buffer.slice(got.bytes.byteOffset, got.bytes.byteOffset + got.bytes.byteLength) as ArrayBuffer;
      });
      // (another call for it meanwhile: the one it set going)
      if (!this.#uploads.has(f.id)) this.#upload("", station, { id: f.id, name: f.name, size, blob: new FileSource(size, type, read, () => {}), kept: true });
      return yield* Deferred.await(this.#uploads.get(f.id)!.done);
    });
  }

  /// The bytes of a file added here, read from what it was handed over as, else as kept on the device while it waits for
  /// its message: for a board draft's station to keep (views/board-drafts.ts); null where neither is here.
  async bytesOf(id: string): Promise<Uint8Array | null> {
    const blob = this.#sources.get(id)?.blob;
    if (blob) {
      try {
        return new Uint8Array(await blob.slice(0, blob.size).arrayBuffer());
      } catch {
        // (gone with the page that held it: as kept)
      }
    }
    const kept = await Effect.runPromise(this.#inner.driveKept.held(outboxKeptId(id)));
    return kept?.bytes ?? null;
  }

  /// How big a file added here is, 0 where it is not here.
  sizeHeld(id: string): number {
    return this.#sources.get(id)?.size ?? 0;
  }

  /// An image's or a film's size as read here (`{}` while it is not), for a message that takes it.
  sizeOf(id: string): { width?: number; height?: number } {
    return this.#sizes.get(id) ?? {};
  }

  /// How much of a file the station has so far (`{}` before its first part), for a message that takes it.
  sentOf(id: string): { sent?: number } {
    const sent = this.#sent.get(id);
    return sent !== undefined ? { sent } : {};
  }

  /// A picture of the draft the page holds no bytes of (a draft kept, read again as the app starts): as this device
  /// keeps it, up as it went (`keepSent`), else one waiting or going up as it is kept for its message
  /// (`#keepWhole`); null where none is kept here (drawn as any other file).
  picture(key: string, id: string): Effect.Effect<Beside | null> {
    const s = this.#state(key);
    const f = [...s.files, ...(s.taken?.files ?? [])].find((x) => x.id === id);
    // (a board draft's written on another device: as its station keeps it)
    const elsewhere = () => Effect.map(this.#inner.boardDrafts?.picture(key, id) ?? Effect.succeed(null), (got) => (got !== null && got.type.startsWith("image/") ? new Beside({ type: got.type }, got.bytes) : null));
    if (!f && !this.#sources.has(id)) return elsewhere();
    if (!f || f.pasted || f.link) return Effect.succeed(null);
    const inner = this.#inner;
    const station = draftAt(key)?.[0];
    const path = isObject(f.done) && typeof f.done.path === "string" ? f.done.path : "";
    const sent = station && path ? inner.driveKept.held(sentKeptId(station, path.split("/").at(-1)!)) : Effect.succeed(null);
    return Effect.map(
      Effect.flatMap(sent, (got) => (got !== null ? Effect.succeed(got) : inner.driveKept.held(outboxKeptId(id)))),
      (got) => (got !== null && got.type.startsWith("image/") ? new Beside({ type: got.type }, got.bytes) : null),
    );
  }

  release(files: { id: string }[]): void {
    for (const f of files) {
      this.#unkeep(f.id);
      this.#sizes.delete(f.id);
      this.#measuring.delete(f.id);
      this.#sent.delete(f.id);
      const held = this.#held.get(f.id)?.file.blob;
      if (held instanceof FileSource && this.#uploads.get(f.id)?.file?.blob !== held) held.close();
      this.#held.delete(f.id);
      const source = this.#uploads.get(f.id)?.file?.blob;
      if (source instanceof FileSource) source.close();
      this.#uploads.delete(f.id);
      this.#inner.runner.fork(this.#inner.driveKept.dropUpload(f.id));
    }
  }

  /// A new chat's file out of its draft: what it was read from let go, unless what sends it up reads from it still.
  #unkeep(id: string): void {
    const kept = this.#sources.get(id)?.blob;
    this.#sources.delete(id);
    if (kept instanceof FileSource && kept !== this.#uploads.get(id)?.file?.blob && kept !== this.#held.get(id)?.file.blob) kept.close();
  }

  /// What is written, taken to be sent (the words trimmed), the composer left empty; `restore` puts it back. Its files
  /// as they are at this moment, each one way: up, as the station keeps it (`attachments`), or still going up
  /// (`uploads`: its message waits for it). The page sends them as said here, not as it last drew them: one up in
  /// between went as both, and twice. `station`, the one the message goes to: a new chat's files go up there now, each a
  /// file still going up.
  /// `text`: words of their own sent in place of the draft's (a message said before, sent again from the composer's
  /// history, as it shows): the draft's words stay as they are, and only its quotes and files are taken with them.
  take(
    key: string,
    station: string | null = null,
    text: string | null = null,
    expectedDraftId: string | null = null,
    expectedContentRev: number | null = null,
  ): { text: string; attachments: J[]; quotes: J[]; uploads: { id: string; name: string; size: number; width?: number; height?: number }[]; version: number } {
    if (expectedDraftId !== null || expectedContentRev !== null) {
      this.checkRevision(key, expectedDraftId, expectedContentRev);
    }
    const s = this.#state(key);
    // A board draft's files this device has none of (written on another of the person's): sent as its station keeps
    // them, each still to go up.
    const board = this.#inner.boardDrafts?.held(key);
    if (board) {
      for (const f of board.files) {
        if (s.files.some((x) => x.id === f.id)) continue;
        this.#board.set(f.id, { key, station: board.station, name: f.name });
        s.files = [...s.files, { id: f.id, name: f.name, size: f.size, done: null, error: null }];
      }
    }
    if (station !== null) s.files = s.files.map((f) => this.#toward(f, station));
    const taken = { text: text ?? s.text, quotes: s.quotes, files: s.files, id: this.#id(s), encoding: s.encoding, ...(text !== null ? { kept: true as const } : {}) };
    s.taken = taken;
    // what is written next is another draft
    s.id = "";
    if (text === null) {
      this.#say(s, "");
      s.encoding = 0;
    }
    s.quotes = [];
    s.files = [];
    s.error = null;
    s.focus = null;
    const version = this.#changed(key, s);
    // Links and those named by their path go as words, after what is written: each link, then where each file is.
    const links = taken.files.flatMap((f) => (f.link ? [f.link] : []));
    const paths = taken.files.filter((f) => f.ref?.mode === "path");
    const sent = taken.files.filter((f) => !named(f));
    // (one up goes as the station has it: nothing more is read of it)
    for (const f of sent) if (f.done) this.#unkeep(f.id);
    return {
      text: [taken.text.trim(), ...links.map(linkWords), ...paths.map((f) => pathWords(f.ref!))].filter((w) => w !== "").join("\n"),
      attachments: upOnce(sent),
      quotes: taken.quotes.map(({ mark: _, ...q }) => sentQuote({ ...q, comment: q.comment.trim() }, sent)),
      uploads: sent.filter((f) => !f.done && !f.error).map(({ id, name, size, width, height }) => {
        const s = width !== undefined && height !== undefined ? { width, height } : this.sizeOf(id);
        return { id, name, size, ...(s.width !== undefined && s.height !== undefined ? { width: s.width, height: s.height } : {}) };
      }),
      version,
    };
  }

  /// A new chat's file as its message goes to `station`: one waiting goes up there now (after a restart, from its bytes
  /// kept here); one up, or going up, to another (its station changed as the draft was put back) up there again.
  #toward(f: ComposerFile, station: string): ComposerFile {
    if (named(f)) return f;
    const kept = this.#sources.get(f.id);
    if (f.waits) {
      if (this.#inner.stations.down(station)) return f;
      if (kept) this.#upload("", station, { ...kept, kept: true });
      else this.#inner.runner.fork(Effect.ignore(this.#fromKept(station, f), { log: "Unhandled", message: "draft file read back" }));
      return going(f);
    }
    const upload = this.#uploads.get(f.id);
    if (!kept || !upload || upload.station === station) return f;
    this.#upload("", station, { ...kept, kept: true });
    const { sent: _, ...rest } = f;
    return { ...rest, done: null, error: null };
  }

  /// What was taken comes back (a chat that could not be made, a message never sent), saying why; with `unlessWritten`,
  /// only while nothing new is written there. Whether it came back (`back`): where it did not, the page says why it did
  /// not go some other way, for what is written there now is decided here, not as the page last drew it.
  restore(key: string, error: string | null, unlessWritten: boolean): { version: number; back: boolean } {
    const s = this.#state(key);
    const back = s.taken;
    if (!back) return { version: s.version, back: false };
    // Taken with words of their own (`take`'s `text`): its quotes and files come back after what is there now, the
    // words written there left as they are, whatever was written since.
    if (back.kept) {
      s.taken = null;
      const quotes = new Set(s.quotes.map((q) => q.id));
      const files = new Set(s.files.map((f) => f.id));
      s.quotes = [...s.quotes, ...back.quotes.filter((q) => !quotes.has(q.id))];
      s.files = [...s.files, ...back.files.filter((f) => !files.has(f.id))];
      if (s.id === "") s.id = back.id;
      s.error = error;
      return { version: this.#changed(key, s), back: true };
    }
    // Something new written there: it stays, and what was taken is let go (the page says why it did not go).
    if (unlessWritten && (s.text.trim() || s.files.length || s.quotes.length)) {
      s.taken = null;
      return { version: s.version, back: false };
    }
    s.taken = null;
    this.#say(s, back.text);
    s.encoding = back.encoding;
    s.quotes = back.quotes;
    s.files = back.files;
    s.id = back.id;
    s.error = error;
    return { version: this.#changed(key, s), back: true };
  }

  /// What is written in `from` goes on into `to` (a new chat becoming the chat it made, and back where it could not be
  /// made), `from` left empty. What was taken of `from` to be sent goes with it, so that it is put back where the
  /// words now are: into the chat's composer as its first message is refused, into the new chat's as the chat could
  /// not be made after all (carried there and back).
  carry(from: string, to: string): number {
    from = this.#keys(from)[0]!;
    to = this.#keys(to)[0]!;
    const s = this.#state(from);
    if (from === to) return s.version;
    // Counted on from where `to` was: what was shown of it before is older than this.
    const was = this.#state(to);
    const next = { ...empty(was.db), joined: was.joined, text: s.text, rev: was.rev + 1, contentRev: was.contentRev, encoding: s.encoding, quotes: s.quotes, files: s.files, version: was.version, id: s.id, taken: s.taken ?? was.taken, recall: s.recall };
    this.#all.set(to, next);
    this.#all.set(from, { ...empty(s.db), joined: s.joined, rev: s.rev + 1, contentRev: s.contentRev, encoding: 0, version: s.version });
    this.#changed(from, this.#all.get(from)!);
    return this.#changed(to, next);
  }
}

/// Whether a folder dragged in can be sent as a file: one of the chat's own station's drive, zipped there.
const zippable = (f: FileIn, station: string) => !!f.drive && (f.drive.station === undefined || f.drive.station === station);

/// Where a file named by its path is, as the message says it: its station's name and its path there.
/// A link as a file of what is written.
function linkFile(id: string, link: ComposerLink): ComposerFile {
  return { id, name: link.title || link.url, size: 0, done: null, error: null, link };
}

export const pathWords = (ref: ComposerRef) => t(ref.dir ? "common.folderOn" : "common.pathOn", { station: ref.stationName, path: ref.path });

/// Positive integer dimensions carried back by a staged upload or drive file.
function sizeOfDone(done: unknown): { width: number; height: number } | null {
  if (!isObject(done)) return null;
  const w = (done as Record<string, unknown>).width;
  const h = (done as Record<string, unknown>).height;
  return typeof w === "number" && typeof h === "number" && Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0
    ? { width: w, height: h }
    : null;
}

/// MIME type inferred from a filename when a source (`FileSource` from drive or host) carries no `type`.
function mediaMime(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "";
  switch (name.slice(dot + 1).toLowerCase()) {
    case "png": return "image/png";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "avif": return "image/avif";
    case "bmp": return "image/bmp";
    case "heic": return "image/heic";
    case "heif": return "image/heif";
    case "mp4":
    case "m4v": return "video/mp4";
    case "mov": return "video/quicktime";
    case "webm": return "video/webm";
    case "mkv": return "video/x-matroska";
    case "avi": return "video/x-msvideo";
    default: return "";
  }
}

/// Whether a file's MIME type (or filename fallback) is an image or video whose dimensions should be probed.
function isMeasurable(b: Blob | FileSource, name: string): boolean {
  const type = b.type || mediaMime(name);
  return type.startsWith("image/") || type.startsWith("video/");
}

/// Another station's file read from its drive a part at a time (`drive.read`), to be sent up to the chat's station.
/// Caches an initial `<= 64 KiB` prefix read so probing headers before upload never duplicates the first RPC on small files.
function remoteSource(inner: Inner, at: { station: string; root: string; path: string }, size: number, name: string): FileSource {
  const addr = StationAddr.parse(at.station);
  let head: Uint8Array | null = null;
  return new FileSource(size, mediaMime(name || at.path), (start, end) => {
    if (head !== null && start >= 0 && end <= head.length) {
      return Promise.resolve(head.buffer.slice(head.byteOffset + start, head.byteOffset + end) as ArrayBuffer);
    }
    return Effect.runPromise(inner.stations.requests.driveRead(addr, at.root, at.path, start, end - start, null)).then((got) => {
      const bytes = got.bytes;
      if (start === 0 && head === null && bytes.length <= 64 * 1024) head = bytes;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    });
  }, () => { head = null; });
}

// ── the calls ──

const str = (p: unknown, k: string): string => {
  const v = isObject(p) ? (p as Record<string, unknown>)[k] : undefined;
  if (typeof v !== "string" || v === "") throw CoreError.invalid(t("core-misc.params.missing", { field: k }));
  return v;
};
const strOr = (p: unknown, k: string): string | null => {
  const v = isObject(p) ? (p as Record<string, unknown>)[k] : undefined;
  return typeof v === "string" ? v : null;
};

/// `composer.*`: parsed here, run by `install`'s handler.
export function parseComposer(name: string, params: unknown): Call | null {
  if (!name.startsWith("composer.")) return null;
  const what = name.slice("composer.".length);
  const p = isObject(params) ? (params as Record<string, unknown>) : {};
  const key = str(p, "key");
  switch (what) {
    case "text": {
      const encoding = typeof p.encoding === "number" && Number.isInteger(p.encoding) ? p.encoding : null;
      const ifDraftId = strOr(p, "ifDraftId");
      const ifContentRev = typeof p.ifContentRev === "number" && Number.isInteger(p.ifContentRev) ? p.ifContentRev : null;
      const ifLegacy = p.ifLegacy === true;
      return { kind: "composer", key, act: { text: strOr(p, "text") ?? "", ...(encoding !== null ? { encoding } : {}), ...(ifDraftId !== null ? { ifDraftId } : {}), ...(ifContentRev !== null ? { ifContentRev } : {}), ...(ifLegacy ? { ifLegacy: true } : {}) } };
    }
    case "append":
      return { kind: "composer", key, act: { append: str(p, "words") } };
    case "quote": {
      const q = p.quote;
      if (!isObject(q) || typeof q.author !== "string" || typeof q.text !== "string") throw CoreError.invalid(t("core-misc.params.missing", { field: "quote" }));
      const quote = quoteOf(q, str(p, "id"));
      const attachment = isObject(p.attachment) && typeof (p.attachment as J).path === "string" ? p.attachment as J : undefined;
      const fileId = typeof p.fileId === "string" && p.fileId !== "" ? p.fileId : undefined;
      return { kind: "composer", key, act: { quote, focus: p.focus === true, ...(attachment ? { attachment, ...(fileId ? { fileId } : {}) } : {}) } };
    }
    case "comment":
      return { kind: "composer", key, act: { comment: str(p, "id"), words: strOr(p, "comment") ?? "" } };
    case "unquote":
      return { kind: "composer", key, act: { unquote: str(p, "id") } };
    case "attach":
      return { kind: "composer", key, act: { attach: Array.isArray(p.files) ? p.files : [] } };
    case "focused":
      return { kind: "composer", key, act: { focused: true } };
    case "error":
      return { kind: "composer", key, act: { error: strOr(p, "error") } };
    case "starting":
      return { kind: "composer", key, act: { starting: p.starting === true } };
    case "add": {
      const files = Array.isArray(p.files) ? p.files : [];
      const list = files.map((f: J) => {
        const x = f as J;
        if (!isObject(f) || typeof x.id !== "string") throw CoreError.invalid(t("core-misc.params.missing", { field: "files" }));
        // Dragged in from where it is: named by its path, or sent.
        const r = x.ref;
        const ref = isObject(r) && typeof r.station === "string" && typeof r.path === "string"
          ? { ref: { station: r.station, stationName: typeof r.stationName === "string" ? r.stationName : r.station, path: r.path, dir: r.dir === true, mode: r.mode === "file" ? "file" as const : "path" as const } }
          : {};
        const known = sizeOfDone(x);
        // A file of a station's drive: where it is (its station, when not the chat's).
        if (isObject(x.drive) && typeof x.drive.root === "string" && typeof x.drive.path === "string") {
          const drive = { ...(typeof x.drive.station === "string" ? { station: x.drive.station } : {}), root: x.drive.root, path: x.drive.path };
          // The file itself too, when the page has it (one from Finder): sent up from there to another station.
          const blob = isBlob(x.blob) || x.blob instanceof FileSource ? { blob: x.blob } : {};
          return { id: x.id, name: typeof x.name === "string" ? x.name : x.drive.path.split("/").at(-1) ?? "", size: typeof x.size === "number" ? x.size : 0, ...(known ?? {}), drive, ...blob, ...ref } as FileIn;
        }
        // A folder named by its path, with no drive to zip it from: nothing to send.
        if (ref.ref?.dir) return { id: x.id, name: typeof x.name === "string" ? x.name : "", size: 0, ...ref } as FileIn;
        if (!(isBlob(x.blob) || x.blob instanceof FileSource)) throw CoreError.invalid(t("core-misc.params.missing", { field: "files" }));
        return { id: x.id, name: typeof x.name === "string" ? x.name : x.blob.name ?? "", size: typeof x.size === "number" ? x.size : x.blob.size, ...(known ?? {}), blob: x.blob, ...(isObject(x.pasted) ? { pasted: x.pasted } : {}), ...(typeof x.quote === "string" ? { quote: x.quote } : {}), ...ref } as FileIn;
      });
      return { kind: "composer", key, act: { add: list, station: str(p, "station") } };
    }
    case "remove":
      return { kind: "composer", key, act: { remove: str(p, "id") } };
    case "retry":
      return { kind: "composer", key, act: { retry: str(p, "id") } };
    case "mode":
      return { kind: "composer", key, act: { mode: str(p, "mode") === "file" ? "file" : "path", file: str(p, "id") } };
    case "take": {
      const draftId = strOr(p, "draftId");
      const contentRev = typeof p.contentRev === "number" && Number.isInteger(p.contentRev) ? p.contentRev : null;
      return { kind: "composer", key, act: { take: true, station: strOr(p, "station") || null, words: strOr(p, "text"), ...(draftId !== null ? { draftId } : {}), ...(contentRev !== null ? { contentRev } : {}) } };
    }
    case "recall":
      return { kind: "composer", key, act: { recall: isObject(p.edits) ? recallOf(p.edits) : null } };
    case "restore":
      return { kind: "composer", key, act: { restore: true, error: strOr(p, "error"), unlessWritten: p.unlessWritten === true } };
    case "carry":
      return { kind: "composer", key, act: { carry: str(p, "to") } };
    case "picture":
      return { kind: "composer", key, act: { picture: str(p, "id") } };
  }
  throw CoreError.invalid(`unknown call: ${name}`);
}

/// What a `composer.*` call does.
export type ComposerAct =
  | { text: string; encoding?: number; ifDraftId?: string; ifContentRev?: number; ifLegacy?: boolean } | { append: string } | { quote: ComposerQuote; focus: boolean; attachment?: J; fileId?: string } | { comment: string; words: string }
  | { unquote: string } | { focused: true } | { error: string | null } | { starting: boolean } | { add: FileIn[]; station: string }
  | { remove: string } | { retry: string } | { mode: "path" | "file"; file: string } | { take: true; station: string | null; words: string | null; draftId?: string; contentRev?: number } | { recall: Record<string, string> | null } | { restore: true; error: string | null; unlessWritten: boolean } | { carry: string }
  | { picture: string } | { attach: J[] };

export function install(): void {
  handlers.composer = (inner, call) => {
    const c = call as Extract<Call, { kind: "composer" }>;
    const all = inner.composers;
    const a = c.act;
    // (its bytes beside the answer, read from what the device keeps)
    if ("picture" in a) return all.picture(c.key, a.picture);
    const runAct = () => {
      if ("text" in a) {
        if (a.encoding !== undefined || a.ifDraftId !== undefined || a.ifContentRev !== undefined || a.ifLegacy === true) {
          return all.textChecked(c.key, a.text, { encoding: a.encoding ?? null, ifDraftId: a.ifDraftId ?? null, ifContentRev: a.ifContentRev ?? null, ifLegacy: a.ifLegacy === true });
        }
        return { version: all.text(c.key, a.text) };
      }
      if ("append" in a) return { version: all.append(c.key, a.append) };
      if ("quote" in a) return { version: all.quote(c.key, a.quote, a.focus, a.attachment, a.fileId) };
      if ("comment" in a) return { version: all.comment(c.key, a.comment, a.words) };
      if ("unquote" in a) return { version: all.unquote(c.key, a.unquote) };
      if ("attach" in a) return { version: all.attach(c.key, a.attach) };
      if ("focused" in a) return { version: all.focused(c.key) };
      if ("error" in a && !("restore" in a)) return { version: all.error(c.key, a.error) };
      if ("starting" in a) return { version: all.starting(c.key, a.starting) };
      if ("add" in a) return { version: all.add(c.key, a.station, a.add) };
      if ("remove" in a) return { version: all.remove(c.key, a.remove) };
      if ("retry" in a) return { version: all.retry(c.key, a.retry) };
      if ("mode" in a) return { version: all.mode(c.key, a.file, a.mode) };
      if ("take" in a) return all.take(c.key, a.station, a.words, a.draftId ?? null, a.contentRev ?? null);
      if ("recall" in a) return all.recall(c.key, a.recall);
      if ("restore" in a) return all.restore(c.key, a.error, a.unlessWritten);
      if ("carry" in a) return { version: all.carry(c.key, a.carry) };
      return null;
    };
    if (inner.cloudSync.needsWriteVerification()) {
      const workspaces = new Set<string>();
      const addWs = (stationOrWs: string) => {
        const at = stationOrWs.indexOf("/");
        const ws = at >= 0 ? stationOrWs.slice(0, at) : stationOrWs;
        if (ws) workspaces.add(ws);
      };
      const addKeyWs = (k: string) => {
        const at = draftAt(k);
        if (at) addWs(at[0]);
      };
      addKeyWs(c.key);
      if ("carry" in a) addKeyWs(a.carry);
      if ("add" in a && a.station) addWs(a.station);
      if ("take" in a && a.station) addWs(a.station);
      if (workspaces.size > 0) {
        return Effect.gen(function* () {
          yield* inner.cloudSync.ensureVerifiedOwners(workspaces);
          return runAct();
        });
      }
    }
    return Effect.sync(runAct);
  };
}
