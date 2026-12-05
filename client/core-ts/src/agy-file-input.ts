// An Antigravity chat's messages sent as a file it reads (experimental `agyFileInput`): what the person wrote goes up as
// a text attachment named as a pasted text (the station tells the agent to read those, station/src/agents/instructions.ts),
// the message's own words empty, and every device shows the words again in place of that file. Its name says which it
// is (`a9f10000-` first: a paste of the app's own is named by its hash and is shown as the file it is).
import type { AccountDb } from "./db/account.ts";
import { Marks } from "./reactive.ts";
import { arr, get } from "./util.ts";

/// A name the station reads as a pasted text (`/^pasted-text-[0-9a-f-]{36}\.txt$/`), of a message's words sent as one.
export const AGY_FILE_INPUT_NAME = /^pasted-text-a9f10000-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.txt$/;

const hex = (bytes: Uint8Array, from: number, to: number) => Array.from(bytes.subarray(from, to), (b) => b.toString(16).padStart(2, "0")).join("");

/// A new such name, a version 4 UUID of 16 random bytes whose first four are fixed.
export function makeAgyFileInputName(random: Uint8Array): string {
  const b = random.slice(0, 16);
  b[0] = 0xa9; b[1] = 0xf1; b[2] = 0x00; b[3] = 0x00;
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  return `pasted-text-${hex(b, 0, 4)}-${hex(b, 4, 6)}-${hex(b, 6, 8)}-${hex(b, 8, 10)}-${hex(b, 10, 16)}.txt`;
}

/// Matches station's `threadCommand` (`station/src/sessions/args.ts`): `-stop`, `-compact`, `-clear` (optionally
/// preceded by `<@id>` mentions). These control commands must remain plain `text` so `hub.deliver` executes them
/// instead of waking the agent to read a file.
export function isThreadCommand(text: string): boolean {
  let rest = text.trim();
  while (rest.startsWith("<@")) {
    const after = rest.slice(2);
    const end = after.indexOf(">");
    if (end < 0) return false;
    const id = after.slice(0, end);
    if (id === "" || !/^[A-Za-z0-9]+$/.test(id)) return false;
    rest = after.slice(end + 1).trimStart();
  }
  const word = rest.toLowerCase();
  return word === "-stop" || word === "-compact" || word === "-clear";
}

/// The file among a message's that carries its words, if any.
export function findAgyFileInputAttachment(attachments: unknown): Record<string, unknown> | null {
  for (const a of arr(attachments) ?? []) {
    const name = get(a, "name");
    if (typeof name === "string" && AGY_FILE_INPUT_NAME.test(name) && typeof get(a, "path") === "string") return a as Record<string, unknown>;
  }
  return null;
}

/// The name a station keeps an upload under: the last part of its path, wherever it is moved.
const keptName = (path: string) => path.split(/[/\\]/).at(-1)!;
const keyOf = (station: string, path: string) => `${station}\u0000${keptName(path)}`;

/// How many bytes `text` takes as UTF-8, read without encoding it.
function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < text.length) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

const META = "agyFileTexts";
/// What is kept in the account's database, so a chat opens with the words at once: the latest, up to so many and so much.
const META_MOST = 200;
const META_BYTES = 256 * 1024;
/// Words longer than this are kept in memory alone (the device has the file itself: drive-kept.ts `sent`, or reads it).
const META_ONE = 16 * 1024;
const MEMORY_MOST = 500;

/// The words of the files carrying messages' words, by station and the name it keeps each under: as sent from here, or
/// read once of the device or the station. Reads are tracked: a chat that read one not here yet is made again as it comes.
export class AgyFileTexts {
  readonly #texts = new Map<string, string>();
  readonly #marks = new Marks();
  /// Being read, or not to be read again this run (it could not be).
  readonly #asked = new Set<string>();
  /// Which database keeps which of them.
  readonly #dbOf = new Map<string, AccountDb>();
  /// Databases with pending coalesced meta writes (`queueMicrotask`, zero timers).
  readonly #dirtyDbs = new Set<AccountDb>();
  #flushScheduled = false;

  get(station: string, path: string): string | undefined {
    const key = keyOf(station, path);
    this.#marks.read(key);
    return this.#texts.get(key);
  }

  put(station: string, path: string, text: string, db?: AccountDb): void {
    const key = keyOf(station, path);
    if (this.#texts.get(key) === text) return;
    this.#texts.delete(key);
    this.#texts.set(key, text);
    while (this.#texts.size > MEMORY_MOST) {
      const oldest = this.#texts.keys().next().value!;
      this.#texts.delete(oldest);
      this.#dbOf.delete(oldest);
    }
    if (db !== undefined) {
      this.#dbOf.set(key, db);
      this.#scheduleSave(db);
    }
    this.#marks.touch(key);
  }

  #scheduleSave(db: AccountDb): void {
    this.#dirtyDbs.add(db);
    if (this.#flushScheduled) return;
    this.#flushScheduled = true;
    queueMicrotask(() => {
      this.#flushScheduled = false;
      const dbs = [...this.#dirtyDbs];
      this.#dirtyDbs.clear();
      for (const target of dbs) this.#save(target);
    });
  }

  /// Whether to read it now: once a run, not while it is read.
  begin(station: string, path: string): boolean {
    const key = keyOf(station, path);
    if (this.#asked.has(key) || this.#texts.has(key)) return false;
    this.#asked.add(key);
    return true;
  }

  /// Read again as it is next shown (it could not be read this time, not for its station not having it).
  again(station: string, path: string): void {
    this.#asked.delete(keyOf(station, path));
  }

  /// A database opened: what it keeps is here at once.
  opened(db: AccountDb): void {
    const raw = db.meta(META);
    if (raw === null) return;
    try {
      const kept = JSON.parse(raw) as unknown;
      if (!Array.isArray(kept)) return;
      for (const item of kept) {
        if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "string") continue;
        if (this.#texts.has(item[0])) continue;
        this.#texts.set(item[0], item[1]);
        this.#dbOf.set(item[0], db);
        this.#marks.touch(item[0]);
      }
    } catch {
      // (written by no core of these: begun again)
    }
  }

  #save(db: AccountDb): void {
    const out: [string, string][] = [];
    let bytes = 0;
    const keys = [...this.#texts.keys()].reverse();
    for (const key of keys) {
      if (this.#dbOf.get(key) !== db) continue;
      const text = this.#texts.get(key)!;
      const size = utf8Length(text) + utf8Length(key);
      if (size > META_ONE) continue;
      if (out.length >= META_MOST || bytes + size > META_BYTES) break;
      bytes += size;
      out.push([key, text]);
    }
    try {
      db.setMeta(META, JSON.stringify(out.reverse()));
    } catch {
      // (a database that took no write: the words stay here this run, and the device reads them again on the next)
    }
  }
}
