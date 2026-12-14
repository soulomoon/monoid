// Each person's own lock this station has heard: every entry the rules take after a parent it keeps, and the active
// chain the rules' fork choice gives of them (cloud/log-keep.ts), the rest kept aside. A device taken off a lock could
// bring the chain from before: as part of the one kept, it changes nothing; where it goes on from there, it is weighed
// at the place it parts from the one kept, and a removal there wins over what it signed. Kept on disk, so a restart does
// not forget a device was taken off.
//
// The station is also where a person's devices find their lock (the root AGENTS.md, The cloud is the account system): a
// device brings the chain as it grows (POST /lock/person) and reads it (GET /lock/person), the person's streams are told
// its head moved (`person`), and the stations of the workspaces it was heard in keep each other level (person-sync.ts). So it
// keeps, by each chain, the workspaces it was heard in, and a few chains a person (each begun anew) at most.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readFile, rename, rm } from "node:fs/promises";
import { type Entry, LockRefusal, asEntry, personChain } from "../../../shared/lock.ts";
import { type Kept, type LogRules, type OffChain, type Took, hashOf, keep, rechoose } from "../../../shared/log-keep.ts";
import { preservesRevocations } from "../../../shared/revocations.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { log } from "../ops/log.ts";

/// At most this many chains of one person (a lock begun anew when all their devices were lost). Past it a new one is
/// refused (`PersonFull`), never one kept let go for it: anyone with a member credential can sign a genesis, of any
/// length, and none of a chain's length, age or workspaces tells theirs from the person's, only that it is kept here.
/// The station's owner grants a person room for one more (`stillfail lock reset --person`): nothing is let go, so no
/// peer brings anything back.
export const CHAINS_A_PERSON = 8;
/// At most this many non-exempt retired personal chains kept per person on a station (never evicted; past it new geneses require `stillfail lock reset --person`).
export const RETIRED_CHAINS_A_PERSON = 32;
/// At most this many entries in a chain: a person's devices, added and removed (as the cloud kept, cloud/src/personal-lock.ts).
export const CHAIN_MOST = 1024;

/// What a station answers a chain at odds with the one kept (it lost its place where it parts from it): as before it
/// kept every branch.
export const AT_ODDS = "this device brought a lock at odds with the one its person has here";

/// The refusal of a chain of a person past `CHAINS_A_PERSON` here: told to their device as `person_full` (their core's
/// words, with the step: `stillfail lock reset --person <sub>` on this station).
export const PERSON_FULL = "this station keeps as many locks of this person's as it keeps; its owner can grant room for one more with `stillfail lock reset --person`";

/// `keep` for a person's log, never over to a branch that brings back a device or web page the chain gone by took off
/// (shared/revocations.ts): such a take is no take, the chain and its aside as they were, whoever brought it (the
/// cloud, a device with `keep`, another station).
function keepRevoked(was: Kept, brought: Entry[], rules: LogRules): Took {
  const t = keep(was, brought, rules);
  if (!t.changed || was.entries.length === 0 || preservesRevocations(was.entries, t.kept.entries, (e) => hashOf(e as Entry))) return t;
  return { kept: was, taken: 0, off: t.off, moved: false, changed: false };
}
export class PersonFull extends LockRefusal {
  readonly sub: string;
  constructor(sub: string) {
    super(PERSON_FULL);
    this.sub = sub;
  }
}

/// Where `stillfail lock reset --person` asks the station for room for one more chain of each person it names, once a
/// name (`{subs: [...]}`), beside the chains' file: the station's own process takes it (`applyResets`), never the command
/// writing the chains.
export const resetsPath = (chainsPath: string) => join(dirname(chainsPath), "person-reset.json");

/// What a reset request asks: room for one more of `sub`'s, once an `id` (a request granted is never granted again:
/// a run cut short after the room was written, or a request read again by a command adding to it).
export type ResetAsk = { sub: string; id: string };
export function resetsOf(text: string): ResetAsk[] {
  try {
    const said = JSON.parse(text)?.asks;
    return Array.isArray(said) ? said.filter((a: any): a is ResetAsk => typeof a?.sub === "string" && a.sub.length > 0 && typeof a?.id === "string" && a.id.length > 0) : [];
  } catch {
    return [];
  }
}

/// How many requests granted are remembered, so none is granted twice.
const GRANTED_KEPT = 256;

/// Whose a chain is: its entries name the person's lock (`person:<sub>`).
export function subOf(chain: readonly unknown[]): string | null {
  const ws = (chain[0] as { ws?: unknown } | undefined)?.ws;
  return typeof ws === "string" && ws.startsWith("person:") ? ws.slice("person:".length) : null;
}

/// Whether a valid active personal-lock chain is terminally retired (`chain.retire` is strictly terminal in `person_step`).
export function isRetiredChain(chain: readonly unknown[]): boolean {
  if (chain.length === 0) return false;
  return (chain[chain.length - 1] as { kind?: unknown } | undefined)?.kind === "chain.retire";
}

/// A person log's rules for keeping, of the log of genesis hash `genesis` named `person:<sub>`. A workspace's statement
/// in the clear (round three's `ws.member` and the rest) is no kind of the rules (rules/src/lock/person.mbt
/// `fold_person`: a statement is a commitment, `ws {t, h}`, its body kept apart): they refuse it themselves.
function personRules(genesis: string, ws: string): LogRules {
  return {
    chain: (all) => personChain(all, genesis),
    pre: (e) => (e.ws !== ws ? "an entry of another lock" : null),
  };
}

/// What taking a person's entries did: the chain gone by now, how many were kept that were not, each brought that is
/// not on the chain and why, and whether the last brought is on it.
export type PersonTook = { chain: Entry[]; taken: number; off: OffChain[]; on: boolean };

export class PersonChains {
  /// Each log's active chain, by its genesis.
  readonly #kept = new Map<string, Entry[]>();
  /// Each log's entries kept off it.
  readonly #aside = new Map<string, Entry[]>();
  /// The workspaces each chain was heard in (`""`: none said).
  readonly #heard = new Map<string, Set<string>>();
  readonly #path: string | null;
  /// What is to be written next (the latest only), and the writes on their way, which end once the latest asked of them
  /// is written: a write that failed with a newer one after it is made good by that one.
  #latest: string | null = null;
  #writing: Promise<void> | null = null;
  /// Serialized durable-before-publish commit queue used by cloud presence sync (`takeDurable`).
  #durable: Promise<void> = Promise.resolve();
  readonly #told = new Set<(genesis: string) => void>();
  readonly #changed = new Set<(genesis: string) => void>();
  /// Moves on with every change of a chain kept (`version`).
  #version = 0;
  /// Room granted past `CHAINS_A_PERSON` (`stillfail lock reset --person`), by person: each new chain of theirs taken
  /// past it, from a device or a peer alike, uses one.
  readonly #room = new Map<string, number>();
  /// The requests granted (their ids, the latest `GRANTED_KEPT`), kept with the room.
  #granted: string[] = [];
  /// The request being taken (`applyResets`, one at a time).
  #applying: Promise<number> = Promise.resolve(0);

  constructor(path: string | null = null) {
    this.#path = path;
    if (path === null) return;
    this.#load(path);
  }

  /// The room `stillfail lock reset --person` asked for at the machine (`resetsPath`), granted: taken by rename so two
  /// runs (a watch's events, the start) never take one request twice, nor one written meanwhile not at all; kept with
  /// the chains, written by this process alone. Run by the station (`personChainsOf`), never a command at the machine.
  /// How much room it granted.
  applyResets(): Promise<number> {
    const run = this.#applying.then(() => this.#applyResets());
    this.#applying = run.catch(() => 0);
    return run;
  }

  async #applyResets(): Promise<number> {
    if (this.#path === null) return 0;
    const at = resetsPath(this.#path);
    const taking = `${at}.taking`;
    let n = 0;
    // (one left taking by a run cut short first, then the one asked now: never one renamed over the other)
    for (const first of [true, false]) {
      if (!first) {
        try {
          await rename(at, taking);
        } catch {
          return n;
        }
      }
      let text: string;
      try {
        text = await readFile(taking, "utf8");
      } catch {
        continue;
      }
      const asks = resetsOf(text).filter((a) => !this.#granted.includes(a.id));
      if (asks.length > 0) {
        const granted = this.#granted;
        for (const a of asks) this.#room.set(a.sub, (this.#room.get(a.sub) ?? 0) + 1);
        this.#granted = [...granted, ...asks.map((a) => a.id)].slice(-GRANTED_KEPT);
        this.#persist();
        try {
          await this.written();
        } catch {
          // (not written: not granted, the request kept to take again; room a chain used meanwhile stays used)
          for (const a of asks) {
            const left = (this.#room.get(a.sub) ?? 0) - 1;
            if (left > 0) this.#room.set(a.sub, left);
            else this.#room.delete(a.sub);
          }
          this.#granted = granted;
          return n;
        }
        n += asks.length;
        // (a peer's chain refused for want of room is brought again: what the stations are brought level by changed)
        this.#version++;
        // (each told apart: one that throws is said, the rest told, and the room granted stays granted; never a
        // rejection nobody handles, which ended the process)
        for (const f of [...this.#changed]) {
          try {
            f("");
          } catch (error) {
            log.error("lock", "what follows persons' logs failed as it was told of room granted", { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      await rm(taking, { force: true }).catch(() => {});
    }
    return n;
  }

  /// The room granted, as a word that changes when it does (person-sync.ts `headsIn`).
  roomWord(): string {
    return [...this.#room].map(([sub, n]) => `${sub}=${n}`).sort().join(",");
  }


  /// The room `sub` has past `CHAINS_A_PERSON` here.
  roomOf(sub: string): number {
    return this.#room.get(sub) ?? 0;
  }

  #load(path: string): void {
    try {
      const read = JSON.parse(readFileSync(path, "utf8")); // sync: read once, before the station serves
      // Written before the workspaces were kept: the chains alone.
      const chains = read?.chains !== undefined && typeof read.chains === "object" ? read.chains : read;
      for (const [genesis, chain] of Object.entries(chains ?? {})) if (Array.isArray(chain)) this.#kept.set(genesis, chain);
      for (const [genesis, ws] of Object.entries(read?.heard ?? {})) if (Array.isArray(ws)) this.#heard.set(genesis, new Set(ws.filter((w): w is string => typeof w === "string")));
      for (const [sub, n] of Object.entries(read?.room ?? {})) if (typeof n === "number" && Number.isInteger(n) && n > 0) this.#room.set(sub, n);
      if (Array.isArray(read?.granted)) this.#granted = read.granted.filter((g: unknown): g is string => typeof g === "string").slice(-GRANTED_KEPT);
      // Absent from files of before 2026-11-12 and while none is: the entries kept off each chain, the chain chosen
      // again among all as it is read.
      for (const [genesis, aside] of Object.entries(read?.aside ?? {})) {
        const chain = this.#kept.get(genesis);
        const entries = Array.isArray(aside) ? aside.map(asEntry).filter((e): e is Entry => e !== null) : [];
        if (chain === undefined || entries.length === 0) continue;
        try {
          const { kept } = rechoose({ entries: chain, aside: entries }, personRules(genesis, chain[0]!.ws));
          this.#kept.set(genesis, kept.entries);
          if (kept.aside.length > 0) this.#aside.set(genesis, kept.aside);
        } catch {}
      }
    } catch {}
  }

  /// Which of what is kept and what is `brought` to judge by: the chain the rules choose among both, where the last
  /// entry brought is on it (nothing is kept: `take` keeps). Throws a LockRefusal where it is not (it lost its place).
  newest(genesis: string, sub: string, brought: unknown[]): unknown[] {
    const had = this.#kept.get(genesis);
    if (had === undefined) return brought;
    const entries = entriesOf(brought);
    if (entries === null) throw new LockRefusal(AT_ODDS);
    const { line } = this.#onHead(genesis, entries);
    const t = keepRevoked({ entries: had, aside: this.#aside.get(genesis) ?? [] }, line, personRules(genesis, `person:${sub}`));
    if (!onChain(t.kept.entries, entries)) throw new LockRefusal(AT_ODDS);
    return t.kept.entries;
  }

  /// Of `entries` brought by a device itself: those kept already, and of the rest those that go on from the chain gone
  /// by's head, in order (none kept: from the genesis); the first that does not, not kept (cloud/state.ts `keepLock`).
  #onHead(genesis: string, entries: Entry[]): { line: Entry[]; stop: OffChain | null } {
    const kept = this.#kept.get(genesis) ?? [];
    const known = new Set([...kept, ...(this.#aside.get(genesis) ?? [])].map(hashOf));
    let head = kept.length === 0 ? null : hashOf(kept.at(-1)!);
    const line: Entry[] = [];
    for (const e of entries) {
      const h = hashOf(e);
      if (known.has(h)) {
        line.push(e);
        continue;
      }
      if (e.prev !== head) return { line, stop: { why: "not on the head", hash: h, seq: e.seq, kept: false } };
      known.add(h);
      line.push(e);
      head = h;
    }
    return { line, stop: null };
  }

  /// The chain the rules choose among what is kept and `brought`, nothing kept (none: the rules find none).
  chosen(genesis: string, sub: string, brought: unknown[]): Entry[] {
    const { line } = this.#onHead(genesis, entriesOf(brought) ?? []);
    return keepRevoked({ entries: this.#kept.get(genesis) ?? [], aside: this.#aside.get(genesis) ?? [] }, line, personRules(genesis, `person:${sub}`)).kept.entries;
  }

  /// `brought` (a chain, or entries in any order of the log of genesis `genesis`) taken, as heard in `ws` when said:
  /// with `fork` (a station's, or a device's saying another keeper took it) each entry the rules take after a parent
  /// kept, also off the chain gone by; else, brought by a device itself, only what goes on from the chain gone by's head
  /// (#onHead), as cloud/state.ts `keepLock` says why. Whoever listens told when the chain gone by moved (a device taken
  /// off it may be connected still). Throws why where the rules find no chain (its genesis not among them).
  /// `uncapped`: a log a state checked whole is made of (a moved chain pinned with its logs and bodies, moved-pin.ts),
  /// taken past `CHAINS_A_PERSON` too.
  /// `spendRoom` false: past the cap refused whatever room is granted (a log taken before what decides whether it counts
  /// is known, moved-pin.ts `keep`).
  /// Pure evaluation shared by `take` and `takeDurable` so rules, head-only filtering, and cap checks never diverge.
  #evalTake(genesis: string, sub: string, brought: unknown[], ws: string | null, fork: boolean, uncapped: boolean) {
    const had = this.#kept.get(genesis);
    // (a new chain past the cap: refused, unless room was granted, which it uses as it is kept; judged once the rules
    // took it, so what does not hold is told so. Short-circuit on `#keptCountFor(sub) >= CHAINS_A_PERSON` /
    // `#retiredCountFor(sub) >= RETIRED_CHAINS_A_PERSON` first, and evaluate `isExempt()` lazily so `needs(ws)` /
    // `boundIn` are never invoked on normal takes below the cap.)
    let exemptMemo: boolean | undefined;
    const isExempt = (): boolean => (exemptMemo ??= uncapped || this.#needed(genesis) || (ws !== null && this.needs(ws).has(genesis)) || this.boundIn(ws, genesis, sub));
    const overActive = had === undefined && this.#keptCountFor(sub) >= CHAINS_A_PERSON;
    const overRetired = had === undefined && this.#retiredCountFor(sub) >= RETIRED_CHAINS_A_PERSON;
    const past =
      (overActive || overRetired) &&
      !isExempt() &&
      ((overActive && this.#countable(sub).length >= CHAINS_A_PERSON) ||
        (overRetired && this.#countableRetired(sub).length >= RETIRED_CHAINS_A_PERSON));
    const was: Kept = { entries: had ?? [], aside: this.#aside.get(genesis) ?? [] };
    const all = entriesOf(brought) ?? brought.map(asEntry).filter((e): e is Entry => e !== null);
    const { line, stop } = fork ? { line: all, stop: null } : this.#onHead(genesis, all);
    const t = keepRevoked(was, line, personRules(genesis, `person:${sub}`));
    if (stop !== null) t.off.push(stop);
    // Ignore unseen already-retired chains unless a workspace lock or rig explicitly requires/binds them (blocks tombstone disk-spam DoS).
    const ignore = had === undefined && t.kept.entries.length > 0 && isRetiredChain(t.kept.entries) && !isExempt();
    return { had, past, ignore, t, on: onChain(t.kept.entries, all) && all.length === brought.length };
  }

  take(genesis: string, sub: string, brought: unknown[], ws: string | null = null, fork = false, uncapped = false, spendRoom = true): PersonTook {
    const { had, past, ignore, t, on } = this.#evalTake(genesis, sub, brought, ws, fork, uncapped);
    if (t.kept.entries.length === 0) return { chain: had ?? [], taken: 0, off: t.off, on: false };
    if (ignore) return { chain: [], taken: 0, off: t.off, on: true };
    if (past && (!spendRoom || this.roomOf(sub) === 0)) throw new PersonFull(sub);
    if (past) {
      const left = this.roomOf(sub) - 1;
      if (left > 0) this.#room.set(sub, left);
      else this.#room.delete(sub);
    }
    this.#store(genesis, t.kept, ws, t.changed, t.moved);
    return { chain: t.kept.entries, taken: t.taken, off: t.off, on };
  }

  /// Serialized durable-before-publish commit for cloud presence sync: shares `#evalTake` and the single `#writing`
  /// serialization slot with `#flush`, so a candidate write NEVER races with or overwrites a newer acknowledged `take`,
  /// and a disk failure leaves memory and listeners untouched at the durable head. `fork` as `take`'s: what the cloud's
  /// CAS ordered is another keeper's (cloud/person-sync.ts), chosen among with all kept, so nothing kept is lost.
  takeDurable(
    genesis: string,
    sub: string,
    brought: unknown[],
    ws: string | null = null,
    write: (path: string, data: string) => Promise<void> = writePrivateSoon,
    fork = false,
  ): Promise<{ took: PersonTook; changed: boolean }> {
    const run = async (): Promise<{ took: PersonTook; changed: boolean }> => {
      for (;;) {
        if (this.#writing !== null) await this.#writing.catch(() => {});
        const versionBefore = this.#version;
        const { had, past, ignore, t, on } = this.#evalTake(genesis, sub, brought, ws, fork, false);
        if (t.kept.entries.length === 0) return { took: { chain: had ?? [], taken: 0, off: t.off, on: false }, changed: false };
        if (ignore) return { took: { chain: [], taken: 0, off: t.off, on: true }, changed: false };
        if (past) throw new PersonFull(sub);
        const heardSet = new Set(this.#heard.get(genesis) ?? []);
        const newlyHeard = ws !== null && !heardSet.has(ws);
        if (newlyHeard) heardSet.add(ws);
        const took: PersonTook = { chain: t.kept.entries, taken: t.taken, off: t.off, on };
        if (!t.changed && !newlyHeard) return { took, changed: false };

        if (this.#path !== null) {
          const nextKept = new Map(this.#kept);
          const nextAside = new Map(this.#aside);
          const nextHeard = new Map(this.#heard);
          if (t.changed) {
            nextKept.set(genesis, t.kept.entries);
            if (t.kept.aside.length > 0) nextAside.set(genesis, t.kept.aside);
            else nextAside.delete(genesis);
          }
          if (newlyHeard) nextHeard.set(genesis, heardSet);
          const snapshot = this.#serialize(nextKept, nextHeard, nextAside);
          const path = this.#path;
          let candidateErr: unknown = null;
          let flushErr: unknown = null;
          let flushedConcurrent = false;
          const slot = (async () => {
            try {
              try {
                await write(path, snapshot);
              } catch (e) {
                candidateErr = e;
              }
              if (this.#latest !== null) {
                flushedConcurrent = true;
                try {
                  await this.#flushBody(path);
                } catch (e) {
                  flushErr = e;
                }
              }
            } finally {
              this.#writing = null;
            }
            if (flushErr !== null) throw flushErr;
          })();
          this.#writing = slot;
          await slot;
          if (candidateErr !== null) throw candidateErr;
          if (flushedConcurrent) continue;
        }
        if (this.#version !== versionBefore) continue;

        this.#version++;
        if (t.changed) {
          this.#kept.set(genesis, t.kept.entries);
          if (t.kept.aside.length > 0) this.#aside.set(genesis, t.kept.aside);
          else this.#aside.delete(genesis);
        }
        if (newlyHeard) this.#heard.set(genesis, heardSet);
        if (t.moved) for (const f of [...this.#told]) f(genesis);
        for (const f of [...this.#changed]) f(genesis);
        return { took, changed: true };
      }
    };
    const next = this.#durable.then(run, run);
    this.#durable = next.then(() => undefined, () => undefined);
    return next;
  }

  /// Wait for all queued durable commits (used in tests and shutdown).
  durableWritten(): Promise<void> {
    return this.#durable;
  }

  /// The chain gone by of the lock: none, none heard.
  kept(genesis: string): unknown[] | null {
    return this.#kept.get(genesis) ?? null;
  }

  /// Every entry kept of the lock: its chain, then those off it.
  all(genesis: string): Entry[] {
    return [...(this.#kept.get(genesis) ?? []), ...(this.#aside.get(genesis) ?? [])];
  }

  /// How many entries are kept off the lock's chain.
  asideOf(genesis: string): number {
    return this.#aside.get(genesis)?.length ?? 0;
  }

  /// Every chain kept of `sub`'s, by its genesis.
  of(sub: string): [string, unknown[]][] {
    return [...this.#kept].filter(([, chain]) => subOf(chain) === sub);
  }

  /// The logs a workspace's state is made of where its chain moved (the root's, each a statement in force binds a
  /// member by, each holding an entry of its tag: Cloud's `needs`), which count as heard there.
  needs: (ws: string) => ReadonlySet<string> = () => new Set();

  /// Whether the lock workspace `ws` keeps binds person `sub` by the log of `genesis` (a moved chain or not): that log
  /// is never counted against `CHAINS_A_PERSON` as it is brought there.
  boundIn: (ws: string | null, genesis: string, sub: string) => boolean = () => false;

  /// The chains heard in workspace `ws`, or that its state is made of, by their genesis.
  heardIn(ws: string): [string, unknown[]][] {
    const needed = this.needs(ws);
    return [...this.#kept].filter(([genesis]) => this.#heard.get(genesis)?.has(ws) === true || needed.has(genesis));
  }

  /// Moves on as any chain kept or the workspaces it was heard in changes: what is made of them is made again only then (cloud/vault-lock.ts).
  version(): number {
    return this.#version;
  }

  /// Every log kept, its active chain, by its genesis.
  every(): [string, Entry[]][] {
    return [...this.#kept] as [string, Entry[]][];
  }

  /// Every `ws` entry kept (on a chain or off it) that commits to the body of hash `h`, with its log from the genesis to
  /// it: what the rules take a body against (cloud/lock.ts `bodyRefusal`).
  commitsTo(h: string): { genesis: string; chain: Entry[] }[] {
    const out: { genesis: string; chain: Entry[] }[] = [];
    for (const genesis of this.#kept.keys()) {
      const all = this.all(genesis);
      const by = new Map(all.map((e) => [hashOf(e), e]));
      for (const e of all) {
        if (e.kind !== "ws" || (e.body as { h?: unknown } | null)?.h !== h) continue;
        const chain: Entry[] = [];
        for (let at: Entry | undefined = e; at !== undefined && chain.length <= CHAIN_MOST; at = at.prev === null ? undefined : by.get(at.prev)) chain.unshift(at);
        if (chain.length > 0 && chain[0]!.prev === null) out.push({ genesis, chain });
      }
    }
    return out;
  }

  /// Checked and let in on it: its entries kept (as heard in `ws`, when said); then whoever listens told when the chain
  /// gone by moved.
  keep(genesis: string, chain: unknown[], ws: string | null = null, fork = false, uncapped = false): void {
    const sub = subOf(chain);
    if (sub === null) return;
    try {
      this.take(genesis, sub, chain, ws, fork, uncapped);
    } catch {
      // (no chain of that genesis among them: nothing kept)
    }
  }

  /// Whether a log a workspace's state is made of where it was heard (its root's for good, one it binds someone by:
  /// `needs`), which it would wait for again: such a log is never counted against `CHAINS_A_PERSON`.
  #needed(genesis: string): boolean {
    return [...(this.#heard.get(genesis) ?? [])].some((w) => this.needs(w).has(genesis));
  }

  /// Upper bound on `#countable(sub).length`: total active (non-retired) chains currently kept for `sub`.
  #keptCountFor(sub: string): number {
    let n = 0;
    for (const es of this.#kept.values()) if (subOf(es) === sub && !isRetiredChain(es)) n++;
    return n;
  }

  /// The chains of `sub`'s kept that count against `CHAINS_A_PERSON` (retired chains do not consume quota).
  #countable(sub: string): string[] {
    // (nor one a workspace's lock binds the person by, moved or not: the home's, or one where it was heard)
    return [...this.#kept.keys()].filter((g) => {
      const es = this.#kept.get(g)!;
      return subOf(es) === sub && !isRetiredChain(es) && !this.#needed(g) && ![null, ...(this.#heard.get(g) ?? [])].some((w) => this.boundIn(w, g, sub));
    });
  }

  /// Upper bound on `#countableRetired(sub).length`: total retired chains currently kept for `sub`.
  #retiredCountFor(sub: string): number {
    let n = 0;
    for (const es of this.#kept.values()) if (subOf(es) === sub && isRetiredChain(es)) n++;
    return n;
  }

  /// Non-exempt retired chains of `sub` kept on disk (never evicted, bounded by `RETIRED_CHAINS_A_PERSON`).
  #countableRetired(sub: string): string[] {
    return [...this.#kept.keys()].filter((g) => {
      const es = this.#kept.get(g)!;
      return subOf(es) === sub && isRetiredChain(es) && !this.#needed(g) && ![null, ...(this.#heard.get(g) ?? [])].some((w) => this.boundIn(w, g, sub));
    });
  }

  #store(genesis: string, kept: Kept, ws: string | null, changed: boolean, moved: boolean) {
    const heard = this.#heard.get(genesis) ?? new Set<string>();
    const newly = ws !== null && !heard.has(ws);
    if (!changed && !newly) return;
    this.#version++;
    if (changed) {
      this.#kept.set(genesis, kept.entries);
      if (kept.aside.length > 0) this.#aside.set(genesis, kept.aside);
      else this.#aside.delete(genesis);
    }
    if (newly) this.#heard.set(genesis, heard.add(ws));
    this.#persist();
    if (moved) for (const f of [...this.#told]) f(genesis);
    for (const f of [...this.#changed]) f(genesis);
  }

  #serialize(
    kept: ReadonlyMap<string, Entry[]>,
    heard: ReadonlyMap<string, Set<string>>,
    aside: ReadonlyMap<string, Entry[]>,
  ): string {
    const heardOut = Object.fromEntries([...heard].filter(([g]) => kept.has(g)).map(([g, s]) => [g, [...s]]));
    const asideOut = aside.size === 0 ? {} : { aside: Object.fromEntries([...aside].filter(([g]) => kept.has(g))) };
    const roomOut = { ...(this.#room.size === 0 ? {} : { room: Object.fromEntries(this.#room) }), ...(this.#granted.length === 0 ? {} : { granted: this.#granted }) };
    return JSON.stringify({ chains: Object.fromEntries(kept), heard: heardOut, ...asideOut, ...roomOut });
  }

  /// Kept in memory at once, so what is taken next is judged by it; written off the main thread, the latest only after
  /// a write on its way. What answers that it was kept waits for it first (`written`).
  #persist(): void {
    if (this.#path !== null) {
      this.#latest = this.#serialize(this.#kept, this.#heard, this.#aside);
      if (this.#writing === null) {
        const writing = this.#flush(this.#path);
        this.#writing = writing;
        // (what answers nobody, a hello's chain, does not wait for it: said here)
        writing.catch((error) => log.warn("mesh", "person chains not written", { error: (error as Error).message }));
      }
    }
  }

  /// Once what was kept so far is on disk; rejects where it could not be written. What answers a device or a station
  /// that it was kept waits for it, so a restart does not forget what it was told was kept.
  written(): Promise<void> {
    return this.#writing ?? Promise.resolve();
  }

  /// Drains pending `#latest` snapshots to `path` sequentially; shared by `#flush` and `takeDurable`.
  async #flushBody(path: string): Promise<void> {
    let failed: unknown = null;
    while (this.#latest !== null) {
      const data = this.#latest;
      this.#latest = null;
      try {
        await writePrivateSoon(path, data);
        failed = null;
      } catch (error) {
        failed = error;
      }
    }
    if (failed !== null) throw failed;
  }

  /// Writes the latest asked until none is left; fails only where the last written failed (as `writeFileSync` threw
  /// here before: nobody is told what is not on disk was kept).
  async #flush(path: string): Promise<void> {
    try {
      await this.#flushBody(path);
    } finally {
      this.#writing = null;
    }
  }

  /// Told each time the chain gone by of a lock moves, on or to another branch (its genesis); returns what stops it.
  listen(f: (genesis: string) => void): () => void {
    this.#told.add(f);
    return () => void this.#told.delete(f);
  }

  /// Told each time anything kept of a lock changes, its chain or what is off it, or a workspace it was heard in; returns
  /// what stops it.
  watch(f: (genesis: string) => void): () => void {
    this.#changed.add(f);
    return () => void this.#changed.delete(f);
  }
}

/// Whether the last of `brought` is on `chain`.
function onChain(chain: Entry[], brought: Entry[]): boolean {
  const last = brought.at(-1);
  if (last === undefined) return true;
  const h = hashOf(last);
  return chain.some((e) => hashOf(e) === h);
}

/// Entries as they came over the wire, their shape checked (not their signature); null where one is malformed.
function entriesOf(raw: unknown[]): Entry[] | null {
  const out = raw.map(asEntry);
  return out.some((e) => e === null) ? null : (out as Entry[]);
}
