// What a station tells everyone as it changes (a message said, a session's summary, a sidebar row, the overview, a job),
// as a log: each event its number in it, kept a while. A client's stream is this log from some number on, in order; the
// last id a client heard (`<run>.<n>`) is where its next stream goes on from (`since`): what came after it is told again,
// or, when that is not all kept any more (or the id is another run's), the client is told it missed something and reads
// the station again. A run is a log, not a process: at a handover what it keeps goes on in the next one (`kept`, `from`),
// the same run numbered on; a crash ends it.
//
// Only what is appended here has a number. What a stream is given because it asked for it (a session's steps as it
// runs, a job's log, host samples) is not of the log, is never told again (the next stream asks for it anew), and has
// no id: nothing a client goes on from can be ahead of what it was told of the log.
//
// It knows no client, stream or timer: events.ts says who follows and tells them; this says what was told, and what of
// it one who comes back is yet to hear.
import { randomBytes } from "node:crypto";

/// What was told is kept this long, at most this many and this much: four hours, as a phone comes back to a chat after
/// a while in a pocket or a desktop after a meeting (ten minutes, half of its streams could not be told what they
/// missed; an hour, or a busy station's 20,000 events, and a desktop away read its station again whole, 2026-12-02).
export const KEPT_MS = 4 * 3_600_000;
export const KEPT_MOST = 50_000;
export const KEPT_BYTES = 32 * 1024 * 1024;

/// How long, how many and how much a log keeps. The station's is the three above; another program's log says its own.
export type Keeps = { ms: number; most: number; bytes: number };

/// An event of the log: its number, whom it was for (`to`, as the teller says it), as it goes out ("": it said a thing
/// whole, and the thing was said again since), and the thing it says whole (`of`).
export type Logged<To> = { n: number; to: To; text: string; at: number; of?: string };

/// What a log keeps, as it goes over to the next process: its run, its last number and the last let go, and what is kept
/// that is told again (what was said again since is not).
export type Kept<To> = { run: string; seq: number; forgotten: number; events: Logged<To>[] };

export class EventLog<To> {
  /// This run of the log, in each event's id: a number of another run says nothing here.
  readonly run: string;
  #seq = 0;
  /// What is kept, oldest first, from `#head` on, how much it is, and the number of the last let go (nothing before it
  /// can be gone on from). Before `#head`, what was let go and not yet cut off the array (`#letGo`).
  #kept: Logged<To>[] = [];
  #head = 0;
  #bytes = 0;
  #forgotten = 0;
  /// What is kept that says a thing whole, by the thing.
  #latest = new Map<string, Logged<To>>();

  /// What it keeps at most: what is not said is the station's (KEPT_MS, KEPT_MOST, KEPT_BYTES).
  readonly keeps: Keeps;

  constructor(run = randomBytes(4).toString("hex"), keeps: Partial<Keeps> = {}) {
    this.run = run;
    this.keeps = { ms: keeps.ms ?? KEPT_MS, most: keeps.most ?? KEPT_MOST, bytes: keeps.bytes ?? KEPT_BYTES };
  }

  /// The log `kept` says (another process's, handed over), at `now`: the same run, numbered on from where it was, what it
  /// keeps bounded as by `append`, by `keeps` as a new log's is. Throws on what is no log.
  static from<To>(kept: Kept<To>, now: number, keeps: Partial<Keeps> = {}): EventLog<To> {
    const { run, seq, forgotten, events } = kept;
    if (typeof run !== "string" || !/^[0-9a-f]+$/.test(run) || !Number.isSafeInteger(seq) || !Number.isSafeInteger(forgotten) || forgotten > seq || !Array.isArray(events)) throw new Error("not a log");
    const log = new EventLog<To>(run, keeps);
    log.#seq = seq;
    log.#forgotten = forgotten;
    let last = forgotten;
    for (const e of events) {
      if (!Number.isSafeInteger(e?.n) || e.n <= last || e.n > seq || typeof e.text !== "string" || typeof e.at !== "number") throw new Error("not a log");
      last = e.n;
      log.#kept.push(e);
      log.#bytes += e.text.length;
      if (e.of !== undefined) log.#latest.set(e.of, e);
    }
    log.#letGo(now);
    return log;
  }

  /// What it keeps, for the log that goes on from it in the next process (`from`).
  kept(): Kept<To> {
    const events: Logged<To>[] = [];
    for (let i = this.#head; i < this.#kept.length; i++) if (this.#kept[i]!.text !== "") events.push(this.#kept[i]!);
    return { run: this.run, seq: this.#seq, forgotten: this.#forgotten, events };
  }

  /// Appends an event, at `now`: the event as it goes out, with its id. `of`: the thing it says whole (a session, a
  /// viewer's overview or sidebar row, a job): it takes the place of what is kept of that thing, as told again the
  /// latest alone says how the thing is. Kept every time, a viewer's overview (some 20 KB at each change of a process)
  /// was most of what is kept: a busy station kept a few minutes of events, and told a phone coming back megabytes.
  append(event: string, data: unknown, to: To, now: number, of?: string): Logged<To> {
    return this.appendSerialized(event, JSON.stringify(data), to, now, of);
  }

  /// Appends an event whose `data` is already JSON-serialized, avoiding a redundant `JSON.stringify`.
  appendSerialized(event: string, dataJson: string, to: To, now: number, of?: string): Logged<To> {
    const n = ++this.#seq;
    const logged: Logged<To> = { n, to, text: `id: ${this.run}.${n}\nevent: ${event}\ndata: ${dataJson}\n\n`, at: now, of };
    if (of !== undefined) {
      const before = this.#latest.get(of);
      if (before !== undefined) {
        this.#bytes -= before.text.length;
        before.text = "";
      }
      this.#latest.set(of, logged);
    }
    this.#kept.push(logged);
    this.#bytes += logged.text.length;
    this.#letGo(now);
    return logged;
  }

  /// Advances the log sequence for an event kept outside `#kept` (such as per-device overviews rebuilt on resume),
  /// keeping event ids strictly monotonic without pinning megabytes of snapshots against `KEPT_BYTES`.
  nextSeq(): number {
    return ++this.#seq;
  }

  /// The sequence number of a resumable `since` id, or null when it cannot be resumed from.
  seqOf(since: string): number | null {
    return this.#from(since);
  }

  /// Lets go of the oldest kept, while it keeps more than it may or they are older than it keeps them at `now`.
  ///
  /// A full log lets go of one at nearly every append: cutting the array (and looking through `#latest`) each time
  /// copied its 20,000 and made an append 100 times slower (0.5 µs to 53 µs). What is let go is passed by `#head`, its
  /// text dropped, and the array cut once that is half of it; of `#latest`, only what is let go is looked at (what it
  /// holds is always kept: the last that said its thing).
  #letGo(now: number) {
    const { ms, most, bytes } = this.keeps;
    let gone = this.#head;
    while (gone < this.#kept.length && (this.#kept.length - gone > most || this.#bytes > bytes || now - this.#kept[gone]!.at > ms)) {
      const e = this.#kept[gone]!;
      this.#bytes -= e.text.length;
      if (e.of !== undefined && this.#latest.get(e.of) === e) this.#latest.delete(e.of);
      e.text = "";
      gone++;
    }
    if (gone > this.#head) {
      this.#forgotten = this.#kept[gone - 1]!.n;
      this.#head = gone;
      if (this.#head * 2 >= this.#kept.length) {
        this.#kept = this.#kept.slice(this.#head);
        this.#head = 0;
      }
    }
  }

  /// The number `since` (`<run>.<n>`) says, where all that was appended after it is kept: this run's, and not before
  /// what was let go. Null: it cannot be gone on from.
  #from(since: string): number | null {
    const m = /^([0-9a-f]+)\.(\d+)$/.exec(since);
    return m !== null && m[1] === this.run && Number(m[2]) >= this.#forgotten ? Number(m[2]) : null;
  }

  /// Whether a stream can go on from `since`: all that was appended after it is kept.
  has(since: string): boolean {
    return this.#from(since) !== null;
  }

  /// What was appended after `since`, in order, as it went out (of a thing said whole, what was said last); none
  /// when `since` cannot be gone on from.
  after(since: string): Logged<To>[] {
    const n = this.#from(since);
    if (n === null) return [];
    const after: Logged<To>[] = [];
    for (let i = this.#head; i < this.#kept.length; i++) {
      const e = this.#kept[i]!;
      if (e.n > n && e.text !== "") after.push(e);
    }
    return after;
  }

  /// Where the log is now (`<run>.<n>`): a stream told all that is appended from now on can go on from it.
  at(): string {
    return `${this.run}.${this.#seq}`;
  }

  /// Lets go of all that is kept (nobody followed for long): nothing before now can be gone on from.
  clear(): void {
    this.#kept = [];
    this.#head = 0;
    this.#bytes = 0;
    this.#latest.clear();
    this.#forgotten = ++this.#seq;
  }

  /// How it stands, for the log line of a stream that could not go on.
  state(): { run: string; forgotten: number; told: number; kept: number; bytes: number } {
    return { run: this.run, forgotten: this.#forgotten, told: this.#seq, kept: this.#kept.length - this.#head, bytes: this.#bytes };
  }
}
