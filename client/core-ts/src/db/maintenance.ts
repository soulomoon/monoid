// What an account's database keeps up after its first views (pion/client-core 1:1: store's maint.pion, sync's
// cc_maint.pion): every task whose work grows with what the database holds (an index of a table that held rows as it
// was opened, `chat_agent` and `chat_tag` made again, a backfill, the logs counted, the jobs over let go of, the room
// given back, the Markdown trees read again) is one entry of the database's register, run by its one executor (`Maint`)
// a step a turn: never before the first views (`firstValues`), each step after what pages wait for (`turn`), the burst
// settled first (account.ts `settle`), under a budget the host interrupts it at (host-of.ts `Sql.step`) where it
// gives way to the app's messages. A step out of its budget is rolled back, nothing of it kept, and the next of that
// task takes half as much (no fewer than `MIN`), twice as much again after `GROW_AFTER` that held.
//
// A task of one statement that cannot be cut in parts (`whole`: `CREATE INDEX`, `VACUUM`) goes only while the device
// is idle (`Quiet`: nothing asked for `IDLE_MS`, `IDLE_HIDDEN_MS` while no page is shown), under a budget; after
// `TRIES` interruptions, at the first quiet of `IDLE_HIDDEN_MS` whatever; and one whose readers wait for it
// (`force: "afterFirstValues"`) at the third open it is still left at, right after the first views, as before there
// was a register (`forced`, said in `core.maint`). One no reader waits for (`force: "never"`: `VACUUM`) is never run
// so while a page is shown. What a task has done is the database's own (its table or index, a `meta` cursor, the rows
// a predicate finds): the register keeps only how often a whole task was interrupted and how many opens it is left at
// (`meta` `task <name>`), and a task is registered at an open by what the database is, never by a mark of its own.

import { Deferred, Effect } from "effect";
import type { SqlBudget, SqlPreempted, SqlWithin } from "../host-of.ts";
import { maintaining } from "../work.ts";
import TASKS_JSON from "./maintenance.json" with { type: "json" };

/// How a task is cut: in steps of its own size (`steps`), or one statement (`whole`).
export type Tier = "steps" | "whole";
/// Whether a whole task is ever run with no budget: after the first views at the third open (`afterFirstValues`, its
/// readers waiting on it), or never while a page is shown (`never`).
export type Force = "afterFirstValues" | "never";

export type TaskSpec = {
  /// Its name, and the key of what the register keeps of it (`meta` `task <name>`, where `whole`).
  readonly name: string;
  readonly tier: Tier;
  readonly force: Force;
  /// `recurring`: woken again by what it keeps up (jobs written, room taken); `once`: done for good at its open.
  readonly kind: "once" | "recurring";
  /// Run only once these are done (their names, or a family's: `index` for every `index:…`).
  readonly after: readonly string[];
  /// The step's first size and least (rows, pages, items).
  readonly n: number;
  readonly min: number;
};

/// Every task, in the order they run where none is ahead of another (maintenance.json, which pion/client-core's
/// `maint_gen.pion` is made of: `pion/client-core/scripts/gen-maint.mjs`).
export const TASKS: readonly TaskSpec[] = (TASKS_JSON as { tasks: TaskSpec[] }).tasks;
export const SPEC = new Map(TASKS.map((t) => [t.name, t]));

/// The budget of a step: VM steps, milliseconds (the web's worker cannot see the page's messages while SQLite runs, so
/// less there), and giving way to the app's messages.
export const STEP_STEPS = (TASKS_JSON as { budget: { steps: number } }).budget.steps;
export const STEP_MS = (TASKS_JSON as { budget: { ms: number } }).budget.ms;
export const STEP_MS_WEB = (TASKS_JSON as { budget: { msWeb: number } }).budget.msWeb;
/// A whole task in a quiet: what it may take before it is interrupted (where it gives way, more often).
export const WHOLE_MS = (TASKS_JSON as { budget: { wholeMs: number } }).budget.wholeMs;
/// Steps that held before a step's size doubles again.
export const GROW_AFTER = 4;
/// A step at its least interrupted this often in a row: its task goes to the back.
export const STUCK = 3;
/// Interruptions of a whole task before it runs at the first short quiet with no budget.
export const TRIES = 3;
/// Opens a whole task with readers waiting on it is left at before it runs after the first views with no budget.
export const OPENS = 3;
/// Nothing asked this long (`Quiet`): the device is idle; while no page is shown, this long.
export const IDLE_MS = 30_000;
export const IDLE_HIDDEN_MS = 5_000;

/// The spec of a task by its name (`index:chat_recent` is `index`'s).
export function specOf(name: string): TaskSpec {
  const at = name.indexOf(":");
  const spec = SPEC.get(at < 0 ? name : name.slice(0, at));
  if (spec === undefined) throw new Error(`no maintenance task ${name}`);
  return spec;
}

/// What one step did: more to do, done, out of its budget (rolled back), or not run (refused: a transaction of
/// another open, no room).
export type Stepped = { more: boolean } | { preempted: SqlPreempted } | { refused: string };

/// What a step is given: how much to take (`n`), and how to run what it writes (`within`: a step of its own under the
/// executor's budget, or none where the host has no budgets or the task is forced).
export interface StepCtx {
  readonly n: number;
  within<T>(fn: () => T): SqlWithin<T>;
  /// One statement alone outside any transaction under the same budget (`VACUUM`, a checkpoint).
  alone(sql: string): SqlWithin<number>;
}

/// A task registered: its name (its spec's, or a family's `index:<name>`), and its step.
export interface Task {
  readonly name: string;
  step(ctx: StepCtx): Stepped;
  /// Told as it is done, refused or let go of with its database.
  ended?(): void;
}

/// Whether the device is idle for a whole task: since when nothing was asked of the core, whether a page is shown,
/// whether a first value is still to be sent (account of `store.ts`). None given: nothing asks (a database alone).
export type Quiet = { since: number; hidden: boolean; firstPending: boolean } | null;

/// What a whole task that is next needs to run now: `no` (wait for a quiet), `budget` (in a quiet, interruptible),
/// `force` (no budget).
export function wholeMay(spec: TaskSpec, tries: number, opens: number, quiet: Quiet, now: number): "no" | "budget" | "force" {
  if (quiet === null) return "budget";
  if (spec.force === "afterFirstValues" && opens >= OPENS) return "force";
  if (quiet.firstPending) return "no";
  const idle = now - quiet.since;
  if (spec.force === "never") {
    // (never forced while a page is shown; while none is, with no budget: put away or killed, SQLite rolls it back)
    if (quiet.hidden && idle >= IDLE_HIDDEN_MS) return "force";
    return idle >= IDLE_MS ? "budget" : "no";
  }
  if (tries >= TRIES && idle >= IDLE_HIDDEN_MS) return "force";
  return idle >= (quiet.hidden ? IDLE_HIDDEN_MS : IDLE_MS) ? "budget" : "no";
}

/// When a whole task next may run (`wholeMay` says `no`): the time a quiet would be long enough.
export function wholeAt(spec: TaskSpec, tries: number, quiet: NonNullable<Quiet>): number {
  if (spec.force === "never") return quiet.since + (quiet.hidden ? IDLE_HIDDEN_MS : IDLE_MS);
  if (tries >= TRIES || quiet.hidden) return quiet.since + IDLE_HIDDEN_MS;
  return quiet.since + IDLE_MS;
}

/// What the register keeps of a whole task (`meta` `task <name>`): its interruptions, the opens it was left at.
export type Kept = { n: number; o: number };
export function keptOf(value: unknown): Kept {
  if (typeof value !== "string") return { n: 0, o: 0 };
  try {
    const v = JSON.parse(value) as { n?: unknown; o?: unknown };
    return { n: typeof v.n === "number" ? v.n : 0, o: typeof v.o === "number" ? v.o : 0 };
  } catch {
    return { n: 0, o: 0 };
  }
}
export const keptKey = (name: string) => `task ${name}`;

/// A step's size as it goes: halved as it runs out (to its least), doubled after `GROW_AFTER` that held (to its first).
export class Size {
  n: number;
  #held = 0;
  #stuck = 0;
  readonly spec: TaskSpec;
  constructor(spec: TaskSpec) {
    this.spec = spec;
    this.n = spec.n;
  }
  held(): void {
    this.#stuck = 0;
    if (++this.#held >= GROW_AFTER) {
      this.#held = 0;
      this.n = Math.min(this.n * 2, this.spec.n);
    }
  }
  /// Out of its budget: whether it is stuck at its least (its task goes to the back).
  ranOut(): boolean {
    this.#held = 0;
    if (this.n > this.spec.min) {
      this.n = Math.max(Math.floor(this.n / 2), this.spec.min);
      this.#stuck = 0;
      return false;
    }
    return ++this.#stuck >= STUCK;
  }
}

/// The task to run next of `pending` (in order): the first whose `after` are none of those pending.
export function nextOf(pending: readonly Task[], skip: ReadonlySet<string> = new Set()): Task | undefined {
  const family = (n: string) => {
    const at = n.indexOf(":");
    return at < 0 ? n : n.slice(0, at);
  };
  const waiting = new Set<string>();
  for (const t of pending) {
    waiting.add(t.name);
    waiting.add(family(t.name));
  }
  for (const t of pending) {
    if (skip.has(t.name)) continue;
    const spec = specOf(t.name);
    if (spec.after.some((a) => waiting.has(a) && a !== t.name && a !== family(t.name))) continue;
    return t;
  }
  return undefined;
}

/// What an error a step threw is, without its words: SQLite's kind (`SqlError.kind`: `full`, `busy`, `corrupt`,
/// `other`), else its name.
export function errorKind(e: Error): string {
  const kind = (e as { kind?: unknown }).kind;
  return typeof kind === "string" ? kind : e.name;
}

/// A budget for a step: none where `force`. A whole task, where the host's budget gives way (`yields`: host-of.ts
/// `sqlYields`), gives way alone: nobody asking, it runs to its end, and anything asked stops it at once; where it does
/// not (the web's worker), a time stops it. None where the host runs no budget at all.
export function budgetOf(yields: boolean, force: boolean, whole: boolean): SqlBudget | null {
  if (force) return null;
  if (whole) return yields ? { yield: true } : { ms: WHOLE_MS };
  return { steps: STEP_STEPS, ms: yields ? STEP_MS : STEP_MS_WEB, yield: yields };
}

/// What the executor asks of its database (account.ts `AccountDb`): whether it is still the one open, its burst
/// settled, whether a write can be written now, a step's context, what the register keeps of a whole task.
export interface MaintDb {
  readonly readOnly: boolean;
  open(): boolean;
  settle(): "clean" | "committed" | "rolledBack";
  writable(): boolean;
  ctx(n: number, budget: SqlBudget | null): StepCtx;
  kept(name: string): Kept;
  /// Written and committed: false where it could not be (no room), and then nothing of that step runs.
  keep(name: string, kept: Kept | null): boolean;
}

/// What the executor asks of the core: the first views sent (`firstValues`: store.ts `turn` once), what pages wait
/// for sent (`turn`), whether the device is idle (`quiet`), the time (`now`, as `quiet` counts it), whether the host is
/// the web's, and a whole task's end told (`told`: `core.maint`).
export interface MaintEnv {
  firstValues(): Effect.Effect<void>;
  turn(): Effect.Effect<void>;
  quiet(): Quiet;
  now(): number;
  /// Whether a budget that gives way does on this host (host-of.ts `sqlYields`).
  readonly yields: boolean;
  told(event: MaintEvent): void;
  /// A step that threw (its task let go of for this open), told to the host's error tracking: its kind alone.
  failed(task: string, error: Error): void;
}

/// A task ended this open (`core.maint`, at most one a task an open, and one a whole task's run): its steps, how often
/// it was interrupted, the opens it was left at, whether it ran with no budget, how long its steps took in all, and how
/// it ended (`failed`: a step threw, `kind` the error's kind alone).
export type MaintEvent = {
  task: string;
  steps: number;
  tries: number;
  opens: number;
  forced: boolean;
  ms: number;
  outcome: "done" | "preempted" | "refused" | "failed";
  kind?: string;
};

type Waiter = { until: (pending: readonly Task[]) => boolean; done: Deferred.Deferred<void> };

/// One database's executor: its register (`pending`, in order) run a step at a time (see the head of this file). One
/// fiber (`run`), woken as a task is added, a write can be written again or a quiet may have come (`wake`).
export class Maint {
  readonly #db: MaintDb;
  readonly #env: MaintEnv;
  #pending: Task[] = [];
  readonly #sizes = new Map<string, Size>();
  /// What each task's steps came to this open: how many, how often out of their budget, their time in all.
  readonly #spent = new Map<string, { steps: number; outs: number; ms: number }>();
  /// What the register keeps of each whole task pending, as read once at its first look this run (`saved`: this open
  /// counted in the database, as its first step began).
  readonly #kept = new Map<string, Kept & { saved: boolean }>();
  /// A whole task interrupted in a quiet: the quiet it was in (its `since`, whether a page was shown). It is not tried
  /// again in that quiet: only once someone came back (`since` moved) and it is quiet again, or a page shows or hides.
  readonly #cooled = new Map<string, { since: number; hidden: boolean }>();
  #wake: Deferred.Deferred<void> | null = null;
  #waiters: Waiter[] = [];
  /// A call waits on a task (`until`): the executor begins without waiting for the first views.
  readonly #asked = Deferred.makeUnsafe<void>();
  #stopped = false;

  constructor(db: MaintDb, env: MaintEnv) {
    this.#db = db;
    this.#env = env;
  }

  /// A task registered (one of a name at a time: one pending already of it stays).
  add(task: Task | null): void {
    if (task === null || this.#stopped) return;
    // (one that comes again goes first as it is woken)
    if (!this.#pending.some((t) => t.name === task.name)) {
      if (specOf(task.name).kind === "recurring") this.#pending.unshift(task);
      else this.#pending.push(task);
    }
    this.wake();
  }

  has(name: string): boolean {
    return this.#pending.some((t) => t.name === name || t.name.startsWith(`${name}:`));
  }

  /// Something the executor waits on may have changed.
  wake(): void {
    const w = this.#wake;
    this.#wake = null;
    if (w !== null) Deferred.doneUnsafe(w, Effect.void);
  }

  /// The database closed: the executor ends, its waiters let go.
  stop(): void {
    this.#stopped = true;
    this.#pending = [];
    this.#settleWaiters();
    this.wake();
  }

  /// Resolves once no task pending is one `until` names (none given: once none is pending).
  until(names?: readonly string[]): Effect.Effect<void> {
    const until = (pending: readonly Task[]) => names === undefined ? pending.length === 0 : !pending.some((t) => names.some((n) => t.name === n || t.name.startsWith(`${n}:`)));
    return Effect.suspend(() => {
      if (this.#stopped || until(this.#pending)) return Effect.void;
      // (a call waits on it: the person asked, so it goes without waiting for a page's first value, `run`)
      Deferred.doneUnsafe(this.#asked, Effect.void);
      return Effect.flatMap(Deferred.make<void>(), (done) => {
        this.#waiters.push({ until, done });
        return Deferred.await(done);
      });
    });
  }

  #settleWaiters(): void {
    const left: Waiter[] = [];
    for (const w of this.#waiters) {
      if (this.#stopped || w.until(this.#pending)) Deferred.doneUnsafe(w.done, Effect.void);
      else left.push(w);
    }
    this.#waiters = left;
  }

  #drop(task: Task): void {
    this.#pending = this.#pending.filter((t) => t !== task);
    this.#sizes.delete(task.name);
    task.ended?.();
    this.#settleWaiters();
  }

  #size(task: Task): Size {
    let s = this.#sizes.get(task.name);
    if (s === undefined) this.#sizes.set(task.name, (s = new Size(specOf(task.name))));
    return s;
  }

  /// What the register keeps of a whole task, one open more than the database says (read only: written as its step
  /// is looked at, after what pages wait for and the burst settled: `run`).
  #keptOf(task: Task): Kept {
    let k = this.#kept.get(task.name);
    if (k === undefined) {
      // (nothing kept of one never forced while a page is shown, which nothing of it decides)
      if (specOf(task.name).force === "never") k = { n: 0, o: 0, saved: true };
      else {
        const was = this.#db.kept(task.name);
        k = { n: was.n, o: was.o + 1, saved: false };
      }
      this.#kept.set(task.name, k);
    }
    return k;
  }

  /// Whether a whole task waits out the quiet it was interrupted in (`#cooled`).
  #cooling(task: Task, quiet: Quiet): boolean {
    const c = this.#cooled.get(task.name);
    if (c === undefined || quiet === null) return false;
    if (c.since === quiet.since && c.hidden === quiet.hidden) return true;
    this.#cooled.delete(task.name);
    return false;
  }

  /// Sleeps until woken, or until `at` where one is given (a quiet long enough for a whole task).
  #sleep(at: number | null): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.#stopped) return Effect.void;
      const wake = (this.#wake ??= Deferred.makeUnsafe<void>());
      const woken = Deferred.await(wake);
      if (at === null) return woken;
      // timer: deadline — a whole task waits for the device to be idle that long (nothing tells the end of a quiet)
      return Effect.raceFirst(woken, Effect.sleep(Math.max(0, at - this.#env.now())));
    });
  }

  /// The executor: after the first views, a step a turn while anything is pending; asleep otherwise.
  run(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.yieldNow;
      // (never before the first views, but where a call waits on a task: `until`)
      yield* Effect.raceFirst(this.#env.firstValues(), Deferred.await(this.#asked));
      while (!this.#stopped && this.#db.open()) {
        const now = this.#env.now();
        const quiet = this.#env.quiet();
        const skip = new Set<string>();
        let at: number | null = null;
        let task: Task | undefined;
        let force = false;
        for (;;) {
          task = nextOf(this.#pending, skip);
          if (task === undefined) break;
          const spec = specOf(task.name);
          if (spec.tier === "steps") break;
          const k = this.#keptOf(task);
          const may = wholeMay(spec, k.n, k.o, quiet, now);
          if (may === "force" || (may === "budget" && !this.#cooling(task, quiet))) {
            force = may === "force";
            break;
          }
          skip.add(task.name);
          // (waiting out the quiet it was interrupted in: woken as someone asks or a page shows or hides)
          if (may !== "no") continue;
          const when = wholeAt(spec, k.n, quiet!);
          at = at === null ? when : Math.min(at, when);
        }
        // (each whole task looked at this open counted in the database once: after what pages wait for, the burst
        // settled; where that cannot be written, nothing runs this turn)
        if ([...this.#kept.values()].some((k) => !k.saved)) {
          yield* this.#env.turn();
          if (this.#stopped || !this.#db.open()) break;
          let saved = this.#db.writable() && this.#db.settle() !== "rolledBack";
          for (const [name, k] of this.#kept) {
            if (!saved || k.saved) continue;
            if (this.#db.keep(name, { n: k.n, o: k.o })) k.saved = true;
            else saved = false;
          }
          if (!saved) yield* this.#sleep(null);
          continue;
        }
        if (task === undefined) {
          yield* this.#sleep(at);
          continue;
        }
        yield* this.#env.turn();
        if (this.#stopped || !this.#db.open()) break;
        if (!this.#db.writable() || this.#db.settle() === "rolledBack") {
          // (no room, or a write of the burst failed: woken once one is written again)
          yield* this.#sleep(null);
          continue;
        }
        const spec = specOf(task.name);
        const whole = spec.tier === "whole";
        const size = this.#size(task);
        const began = this.#env.now();
        let stepped: Stepped;
        let thrown: Error | null = null;
        maintaining.now = true;
        maintaining.steps++;
        try {
          stepped = task.step(this.#db.ctx(size.n, budgetOf(this.#env.yields, force, whole)));
        } catch (e) {
          // (the database refused it, no room: let go of for this open, said and told, as before the register)
          thrown = e instanceof Error ? e : new Error(String(e));
          stepped = { refused: "failed" };
        } finally {
          maintaining.now = false;
        }
        const spent = this.#spentOf(task);
        spent.steps++;
        spent.ms += this.#env.now() - began;
        if (thrown !== null) {
          // (an error, reported, only where it is not what the device is in: no room, the database busy are told alone)
          const kind = errorKind(thrown);
          if (kind !== "full" && kind !== "busy") this.#env.failed(task.name, thrown);
          this.#ended(task, force, "failed", kind);
          this.#drop(task);
        } else if ("more" in stepped) {
          size.held();
          if (!stepped.more) {
            this.#ended(task, force, "done");
            this.#drop(task);
          }
        } else if ("preempted" in stepped) {
          spent.outs++;
          if (whole) {
            // (once a quiet: not tried again in it, `#cooled`)
            const k = this.#keptOf(task);
            k.n++;
            if (spec.force !== "never") this.#db.keep(task.name, { n: k.n, o: k.o });
            const q = this.#env.quiet();
            if (q !== null) this.#cooled.set(task.name, { since: q.since, hidden: q.hidden });
            this.#told(task, force, "preempted");
          } else if (size.ranOut()) {
            // (stuck at its least: the others go first)
            this.#pending = [...this.#pending.filter((t) => t !== task), task];
          }
        } else {
          this.#ended(task, force, "refused");
          this.#drop(task);
        }
        // (a step interrupted gives the thread back first: what waits for it is taken before anything is looked at again)
        if ("preempted" in stepped) yield* Effect.yieldNow;
      }
      this.#stopped = true;
      this.#settleWaiters();
    });
  }

  #spentOf(task: Task): { steps: number; outs: number; ms: number } {
    let s = this.#spent.get(task.name);
    if (s === undefined) this.#spent.set(task.name, (s = { steps: 0, outs: 0, ms: 0 }));
    return s;
  }

  /// A task ended this open: what the register keeps of it let go of where it is done (one refused or failed keeps
  /// its interruptions and opens: the third open still forces it), and told.
  #ended(task: Task, forced: boolean, outcome: MaintEvent["outcome"], kind?: string): void {
    if (outcome === "done" && specOf(task.name).force !== "never") this.#db.keep(task.name, null);
    this.#told(task, forced, outcome, kind);
    this.#spent.delete(task.name);
  }

  #told(task: Task, forced: boolean, outcome: MaintEvent["outcome"], kind?: string): void {
    const k = this.#kept.get(task.name) ?? { n: 0, o: 0 };
    const s = this.#spentOf(task);
    this.#env.told({ task: task.name, steps: s.steps, tries: Math.max(k.n, s.outs), opens: k.o, forced, ms: Math.round(s.ms), outcome, ...(kind === undefined ? {} : { kind }) });
  }
}
