// Where this device is in a station's log of what it tells everyone (station/src/api/event-log.ts): the last id heard
// of it (`<run>.<n>`), which the next stream to that station goes on from (`since`), so what came after is told again
// rather than the station read again. Only what is of the log has an id; what a stream is given because it asked (a
// session's steps, a job's log, host samples) has none, and moves nothing here.
//
// The id is written down with what its events changed (`toKeep`), so a core started again goes on from it too
// (`restored`), as long as what it wrote down is still held. Not while the station is being read afresh (`reading`):
// the station tells a stream that is not resumed nothing of what came before it, so what the device holds stands on the
// id only once that reading is done; a core started again before then (a phone letting the app's process go while a
// slow link reads the lists) would go on from the id and never read what the lists missed.
//
// A list of the reading that could not be read (`owe`: a 5xx, a timeout, the link dropping) holds the id back until a
// read of it begun since the reading began brings it (`paid`: the read tried again a little later), not until another
// reading: a list that failed once in passing left every later start reading the station whole.

type At = { run: string; n: number };

function parse(id: string): At | null {
  const m = /^([0-9a-f]+)\.(\d+)$/.exec(id);
  return m ? { run: m[1]!, n: Number(m[2]) } : null;
}

/// Whether `id` is at or before `head` in the same run of a station's log: told again by a stream resumed at `head`.
export function upTo(id: string, head: string): boolean {
  const at = parse(id);
  const to = parse(head);
  return at !== null && to !== null && at.run === to.run && at.n <= to.n;
}

export class Cursor {
  #at: At | null = null;
  /// As last written down.
  #kept: At | null = null;
  /// Whether where it is was written down by a core before this one, and no stream has opened since.
  restored = false;
  /// Readings of the station afresh not done yet; the lists of the latest not read yet, and which that is.
  #reading = 0;
  readonly #owed = new Set<string>();
  #epoch = 0;

  /// `kept`: the id a core before this one wrote down, where what it wrote down with it is still held.
  constructor(kept: string | null = null) {
    this.#at = kept === null ? null : parse(kept);
    this.#kept = this.#at;
    this.restored = this.#at !== null;
  }

  /// An id heard on a stream. Streams overlap as one takes over from another, each the log in order from where it was
  /// asked: the furthest heard of a run is where the device is. Another run's is a station started anew.
  heard(id: string): void {
    const at = parse(id);
    if (at === null) return;
    if (this.#at === null || this.#at.run !== at.run || at.n > this.#at.n) this.#at = at;
  }

  /// What the next stream asks to go on from; null: nothing heard yet (it reads the station).
  get since(): string | null {
    return this.#at === null ? null : `${this.#at.run}.${this.#at.n}`;
  }

  /// The id to write down now, with what its events changed: null when it is as last written, or not to be yet.
  toKeep(): string | null {
    if (this.#reading > 0 || this.#owed.size > 0 || this.#at === null || this.#at === this.#kept) return null;
    this.#kept = this.#at;
    return this.since;
  }

  /// The station is read afresh: nothing is written down until it is (`read`), and what was is to be forgotten.
  reading(): void {
    this.#reading++;
    this.#epoch++;
    this.#owed.clear();
    this.#kept = null;
  }

  /// Which reading afresh a read begun now is of (`paid`).
  get epoch(): number {
    return this.#epoch;
  }

  /// Whether a reading of the station afresh is not done yet.
  get busy(): boolean {
    return this.#reading > 0;
  }

  /// A list of reading `epoch` could not be read: nothing is written down until a read of it brings it (`paid`), or
  /// another reading reads it all.
  owe(list: string, epoch: number): void {
    // (a failure of an earlier reading, landing late, says nothing of this one)
    if (epoch === this.#epoch) this.#owed.add(list);
  }

  /// A list read, by a read begun in reading `epoch`: one owed of that reading no longer is. The id to write down now,
  /// where that was the last owed and none is still reading.
  paid(list: string, epoch: number): string | null {
    if (epoch !== this.#epoch || !this.#owed.delete(list)) return null;
    return this.toKeep();
  }

  /// A reading of the station is done: the id to write down now, once none is still reading and all was read.
  read(): string | null {
    this.#reading = Math.max(this.#reading - 1, 0);
    return this.toKeep();
  }
}
