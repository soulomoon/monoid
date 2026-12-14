// Persistent state of the Telegram connects, <data>/telegram-state.json, the same file and bytes as the Pion station's:
//   {"v":1,"bots":{"<workspace>|<botId>|<connectId>":{"offset":731000042}},"pairings":[{"connect":…,"workspace":…,"code":…,"by":…,"byName":…,"expiresAt":…}]}
// compact JSON, no trailing newline, the keys in this order.
// - `offset`: the next update to ask for; Telegram drops what is before it once it is asked for
// - `pairings`: pairing codes handed out and not used yet (ten minutes each), by the member who asked for them
// - `tails` (after `pairings`, left out when none): how a card's message was sent where that was not as usual, by connect and
//   `<chat>:<message>`, so a card that ends later (after a restart too) is changed as it was sent; at most 200, the oldest go
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { PrivateFile } from "../ops/files.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";

export type Pairing = {
  connect: string;
  workspace: string | null;
  code: string;
  by: string;
  byName: string;
  expiresAt: number;
};

/// A pairing code that could not be kept: the file cannot be read, so none is made (the routes say what to do next).
export class PairingNotKept extends Error {
  constructor() {
    super("the pairing code could not be kept");
  }
}

/// Where the file is written: `PrivateFile`, or a stand-in a test fails or holds.
export type StateFile = { write(text: string): Promise<void>; written(): Promise<void> };

/// How a card's message was sent where it was not as MarkdownV2 with its keyboard: `plain` (Telegram could not read the
/// markup, the keyboard stayed), `fallback` (the keyboard was refused, the options sent as numbered words), both.
export type TailHow = "plain" | "fallback" | "fallback-plain";
export type Tail = { connect: string; message: string; how: TailHow };
const TAILS_MOST = 200;
const HOWS: readonly string[] = ["plain", "fallback", "fallback-plain"];
const tailShaped = (t: any): t is Tail => t !== null && typeof t === "object" && typeof t.connect === "string" && typeof t.message === "string" && HOWS.includes(t.how);

type Kept = { v: 1; bots: Record<string, { offset: number }>; pairings: Pairing[]; tails: Tail[] };

export class TelegramState {
  readonly path: string;
  private readonly file: StateFile;
  private kept: Kept = { v: 1, bots: {}, pairings: [], tails: [] };
  /// The file is there but cannot be read, parsed or is not this version's: it is never written over, and what is kept
  /// (offsets) stays in memory (the Pion station's `tg_kept_read` / `TgOffsetMem`).
  #blocked = false;
  /// The last write failed.
  #writeFailed = false;
  readonly #now: () => number;
  #looking: Promise<void> | null = null;

  /// `now`: the wall clock a write drops expired codes by.
  constructor(path: string, now: () => number = wall.now, file?: StateFile) {
    this.path = path;
    this.file = file ?? new PrivateFile(path);
    this.#now = now;
    this.#load();
  }

  /// Reads the file once, before the station serves.
  #load() {
    try {
      this.#took(JSON.parse(readFileSync(this.path, "utf8"))); // sync: read once at start, before the station serves
    } catch (error) {
      this.#failed(error);
    }
  }

  /// Takes what the file says: what it keeps becomes what is held (offsets held while it could not be read stay over it),
  /// and `#blocked` says whether it is there but cannot be taken (not this version's).
  #took(v: any) {
    if (v !== null && typeof v === "object" && !Array.isArray(v) && v.v === 1) {
      const bots = v.bots !== null && typeof v.bots === "object" ? v.bots : {};
      // (the later offset of each bot, the file's and the one held while it could not be read: an offset is never taken back,
      // as the Pion station's `telegram_ask_offset` takes the larger)
      const merged: Record<string, { offset: number }> = { ...bots };
      for (const [key, held] of Object.entries(this.kept.bots)) {
        const there = merged[key]?.offset;
        if (typeof there !== "number" || held.offset > there) merged[key] = held;
      }
      this.kept = { v: 1, bots: merged, pairings: Array.isArray(v.pairings) ? v.pairings : [], tails: Array.isArray(v.tails) ? v.tails.filter(tailShaped) : [] };
      this.#blocked = false;
    } else {
      if (!this.#blocked) log.warn("telegram", "telegram state file is not this version's; left as it is", { path: this.path });
      this.#blocked = true;
    }
  }

  #failed(error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (!this.#blocked) log.warn("telegram", "telegram state file unreadable; left as it is", { error: (error as Error).message });
      this.#blocked = true;
    } else {
      this.#blocked = false;
    }
  }

  /// A file that could not be read is looked at again as a write comes (never on the main thread): mended, what is held is
  /// written as the Pion station does. One look at a time.
  #look() {
    if (this.#looking !== null) return;
    this.#looking = readFile(this.path, "utf8")
      .then((text) => this.#took(JSON.parse(text)))
      .catch((error) => this.#failed(error))
      .then(() => {
        this.#looking = null;
        if (!this.#blocked) this.save();
      });
  }

  private save(at?: number): Promise<boolean> {
    if (this.#blocked) {
      this.#look();
      return Promise.resolve(false);
    }
    // (a code past its time is not kept: no write leaves one in the file)
    const now = at ?? this.#now();
    this.kept.pairings = this.kept.pairings.filter((p) => typeof p.expiresAt === "number" && p.expiresAt > now);
    // (whether this write was kept: nothing below throws)
    // (`tails` last, and not at all while there are none: the file's bytes for today's files stay as they were)
    const { tails, ...rest } = this.kept;
    return this.file.write(JSON.stringify(tails.length > 0 ? { ...rest, tails } : rest)).then(
      () => {
        this.#writeFailed = false;
        return true;
      },
      (error) => {
        this.#writeFailed = true;
        log.warn("telegram", "telegram state not kept", { error: (error as Error).message });
        return false;
      },
    );
  }

  /// The file cannot be kept (unreadable, or its last write failed): offsets are held in memory, and codes are refused.
  unwritable(): boolean {
    return this.#blocked || this.#writeFailed;
  }

  /// Looks at a file that could not be read once more (a person may have put it right), before a code is asked of it.
  async recheck(): Promise<void> {
    while (this.#looking !== null) await this.#looking; // (a look begun before may have read it before it was mended)
    if (this.#blocked) this.#look();
    while (this.#looking !== null) await this.#looking;
  }

  /// Resolves once all pending writes have completed.
  async written(): Promise<void> {
    while (this.#looking !== null) await this.#looking;
    return this.file.written();
  }

  /// The next update to ask for (null: none kept: Telegram gives what it has not dropped).
  offset(scope: string): number | null {
    const o = this.kept.bots[scope]?.offset;
    return typeof o === "number" ? o : null;
  }

  setOffset(scope: string, offset: number) {
    if (this.kept.bots[scope]?.offset === offset) return;
    this.kept.bots[scope] = { offset };
    this.save();
  }

  /// The pairing codes not expired at `now`.
  pairings(now: number): Pairing[] {
    return this.kept.pairings.filter((p) => p.expiresAt > now);
  }

  /// Keeps `p` as the only code its member has for its connect; the expired ones go. It resolves once the file has it: where
  /// the write fails the code is taken out again (the one it replaced is back) and `PairingNotKept` is thrown, so no code
  /// is given that a restart would lose.
  async addPairing(p: Pairing, now: number): Promise<void> {
    if (this.#blocked) {
      this.#look();
      throw new PairingNotKept();
    }
    const live = this.pairings(now);
    const replaced = live.filter((q) => q.connect === p.connect && q.by === p.by);
    this.kept.pairings = [...live.filter((q) => !replaced.includes(q)), p];
    if (await this.save(now)) return;
    // (a replaced code is back only where its member has no live code for the connect now: a later request may have replaced it since)
    const left = this.kept.pairings.filter((q) => q !== p);
    for (const q of replaced) if (q.expiresAt > now && !left.some((x) => x.connect === q.connect && x.by === q.by)) left.push(q);
    this.kept.pairings = left;
    throw new PairingNotKept();
  }

  /// How the card's message (`<chat>:<message>`) of `connect` was sent, null where as usual or not known.
  tail(connect: string, message: string): TailHow | null {
    return this.kept.tails.find((t) => t.connect === connect && t.message === message)?.how ?? null;
  }

  /// Keeps how a card's message was sent (the oldest of many let go).
  addTail(connect: string, message: string, how: TailHow) {
    this.kept.tails = [...this.kept.tails.filter((t) => !(t.connect === connect && t.message === message)), { connect, message, how }].slice(-TAILS_MOST);
    this.save();
  }

  /// Takes `connect`'s codes away (those of `by` alone when given, the one `code` names when that is); whether any went.
  removePairings(connect: string, by?: string, code?: string): boolean {
    const before = this.kept.pairings.length;
    this.kept.pairings = this.kept.pairings.filter((p) => !(p.connect === connect && (by === undefined || p.by === by) && (code === undefined || p.code === code)));
    if (this.kept.pairings.length === before) return false;
    this.save();
    return true;
  }

  /// Drops what no longer belongs to an active connect (`scopes`: its bot's key; `connects`: its id), and the codes past their time.
  prune(scopes: ReadonlySet<string>, connects: ReadonlySet<string>) {
    let changed = false;
    for (const key of Object.keys(this.kept.bots)) {
      if (!scopes.has(key)) {
        delete this.kept.bots[key];
        changed = true;
      }
    }
    const now = this.#now();
    const kept = this.kept.pairings.filter((p) => connects.has(p.connect) && typeof p.expiresAt === "number" && p.expiresAt > now);
    if (kept.length !== this.kept.pairings.length) {
      this.kept.pairings = kept;
      changed = true;
    }
    const tails = this.kept.tails.filter((t) => connects.has(t.connect));
    if (tails.length !== this.kept.tails.length) {
      this.kept.tails = tails;
      changed = true;
    }
    if (changed) this.save();
  }
}
