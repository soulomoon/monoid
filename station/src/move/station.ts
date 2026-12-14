// A station's part in migrations (move/AGENTS.md): the hand-over of one chat (replica/handover.ts), the modules over
// this station's chats, accounts, jobs and connects, the scheduler over them, and what another station asks of them
// (`move.*`: which accounts it has, an item moved back to the station asking, a job started or stopped here). Made by
// the composition root (move/live.ts) and by the tests, given what it needs.
import { createHash } from "node:crypto";
import { Refused, bytesOf } from "../mesh/bus.ts";
import { PeerGone, PeerStopped } from "../mesh/peer.ts";
import type { Fibers } from "../ops/fibers.ts";
import { type CarriedJob, SIZED_TRANSCRIPTS, type Sized, type SizedPlaces, type Sizing, sizesSoon } from "../replica/carry.ts";
import { type AccountOf, Handover, type HandoverDeps, type MovingChat, floorOf, roomHere } from "../replica/handover.ts";
import { HEADROOM } from "../replica/retire.ts";
import { carriedTo, moved } from "../replica/restore.ts";
import { SIZE_MOST, SIZES_BATCH, Sizes } from "./sizes.ts";
import type { Ask } from "../replica/peers.ts";
import type { Store } from "../store/store.ts";
import type { SessionPage } from "../store/store.ts";
import { type ShareMoves, accountItemId, accountsModule } from "./accounts.ts";
import { HISTORY_ASK_BYTES, PLAN_PAGE, chatsModule, giveBack, historyAsked } from "./chats.ts";
import { connectsModule } from "./connects.ts";
import { JobsModule } from "./jobs.ts";
import { AskAgain, Gone, type Module, type PlanReads, Said } from "./module.ts";
import { ReposModule, repoItemId, worktreesOfClones } from "./repos.ts";
import { SettingsModule } from "./settings.ts";
import { type VaultDeps, VaultModule, vaultItemId } from "./vault.ts";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Scheduler } from "./scheduler.ts";
import { KeptSet, replaceFile } from "./kept.ts";
import { Told } from "./told.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import { code, type NoticeCode, render } from "../ops/notice-code.ts";
import { log } from "../ops/log.ts";
import { hold as holdUpdates } from "../updates/holds.ts";
import { profileRuntimes } from "../agents/profiles.ts";
import { allowedIn } from "../sessions/config.ts";

/// A JSON file written whole (beside, then renamed).
async function writeJsonFile(path: string, v: unknown): Promise<void> {
  await replaceFile(path, JSON.stringify(v));
}

type Json = any;

const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

export type MovesDeps = {
  data: string;
  here: () => string | null;
  home: () => string | null;
  roster: HandoverDeps["roster"];
  ask: Ask;
  fibers: Fibers;
  store: Store;
  hub: HandoverDeps["hub"];
  /// The workspace's connects (connects/workspace.ts), and this station's own of a workspace with their kind and mode.
  connects: (HandoverDeps["connects"] & {
    ownIn(ws: string): { id: string; name: string; kind: string; mode: string }[];
    /// This station's connects of `ws` (added here) that run on another station now.
    movedAway?(ws: string): { id: string; name: string; kind: string; mode: string }[];
    move(id: string, to: string, awaiting?: string[]): Promise<void>;
    /// Chats `keys` are here now (connects/workspace.ts `arrived`: what was kept for them taken).
    arrived?(keys: string[]): Promise<void>;
  }) | null;
  /// The jobs (jobs.ts): those up (of sessions `keys`, or of `ws`'s chats), one stopped, one started.
  jobs: { up(keys: string[] | null, ws?: string): (CarriedJob & { id: string })[]; stop(id: string, why: string): Promise<void>; start(job: CarriedJob): Promise<void> | void; stopNamed(session: string, name: string): Promise<void> };
  /// config.json's profiles as written; one's login moved to another station (share/index.ts `moveProfile`).
  profiles: () => Json[];
  /// Whether this machine's own login of `runtime` is signed in (accounts/machine.ts); none: as its profile says (a
  /// test's).
  machineSignedIn?: (runtime: string) => boolean;
  moveProfile: (id: string, to: string) => Promise<unknown>;
  /// A login not shared that can be, shared as it moves and that share undone once it is back (accounts.ts; none: one
  /// not shared moves as it is, a test's).
  shareMoves?: ShareMoves;
  /// The sessions of `ws` here after `after`, at most `limit` (the home one's: those that say none or its id), read as
  /// a page (store `sessionPageOfWs`).
  sessionsIn: (ws: string, after: string, limit: number) => SessionPage;
  reposDir: string;
  room?: HandoverDeps["room"];
  hasGit?: HandoverDeps["hasGit"];
  flush?: HandoverDeps["flush"];
  boot?: HandoverDeps["boot"];
  git?: HandoverDeps["git"];
  lackMost?: number;
  hashMost?: number;
  packMost?: HandoverDeps["packMost"];
  work?: HandoverDeps["work"];
  /// A test's: what takes a directory away here (a clone a move back removes); none: rm.
  remove?: (dir: string) => Promise<void>;
  fail?: HandoverDeps["fail"];
  /// The station process this one took over from gone (handover.ts `previous`), and its pid.
  previous?: Promise<void>;
  previousPid?: number | null;
  changed?: () => void;
  overviewChanged?: () => void;
  /// config.json as written, for the settings that move (settings.ts).
  config?: { raw(): Json; updateSoon(f: (raw: Json) => void): Promise<unknown> };
  /// This station's vault stores and the owners with secrets of a workspace here, the owners whose plain grants
  /// sessions hold (vault.ts).
  vault?: { owners(ws: string): string[]; grantOwners(keys: string[]): Map<string, string[]>; plain: VaultDeps["plain"]; vaults: VaultDeps["vaults"] };
  /// The messages a device's key keeps from being posted twice (api/admin.ts), carried with a chat that goes.
  keptSends?: HandoverDeps["keptSends"];
  keepSends?: HandoverDeps["keepSends"];
  /// Whether moving is switched on here (config.json `move`, a machine's own setting, off unless set; move/AGENTS.md).
  /// None given: on (a test's).
  moveOn?: () => boolean;
  /// Sessions sized as a move would gather them (carry.ts `sizesSoon`, the program's; a test's may count them).
  sizes?: (keys: string[], sizing: Sizing) => Promise<Sized[]>;
  /// The chats a plan reads at a time (chats.ts `PLAN_PAGE`; a test's smaller).
  planPage?: number;
  /// The repositories found on the machine outside the repository cache (sessions/presets.ts `RepoIndex`, as it holds
  /// them: never walked for a plan), whose linked worktrees chats may work in.
  clonesElsewhere?: () => Promise<string[]>;
  /// What keeps the station from updating itself (updates/holds.ts `hold`): held through a turn here, and while
  /// another station's request or a chat coming here is taken. None given: the station's own.
  hold?: () => () => void;
};

/// What a profile of config.json is known by across the workspace (handover.ts `AccountOf`): the share it is or is a
/// copy of; the key it runs with; one moved here keeps its id (`own`); this machine's login: none.
export function accountOf(p: Json, station: string): AccountOf | null {
  if (p === undefined || p === null || p.machine === true) return null;
  const name = typeof p.name === "string" && p.name !== "" ? p.name : String(p.id);
  if (p.share !== null && typeof p.share === "object" && typeof p.share.id === "string") return { share: p.share.id, name };
  if (p.access?.kind !== "subscription" && p.env !== null && typeof p.env === "object" && Object.keys(p.env).length > 0) {
    const env = Object.fromEntries(Object.entries(p.env).sort(([a], [b]) => a.localeCompare(b)));
    return { key: createHash("sha256").update(JSON.stringify([p.runtime ?? "", env])).digest("hex").slice(0, 32), name };
  }
  return { own: `${p.id}@${station}`, name };
}

export class Moves {
  readonly handover: Handover;
  readonly jobs: JobsModule;
  readonly scheduler: Scheduler;
  readonly modules: Module[];
  readonly #accounts: ReturnType<typeof accountsModule>;
  readonly repos: ReposModule;
  readonly vault: VaultModule;
  readonly settings: SettingsModule;
  /// What a move would send of each chat (sizes.ts).
  readonly sizes: Sizes;
  /// The steps that grow with a chat or a repository, asked of another station and told back, and those it asks here.
  readonly told: Told;
  readonly #d: MovesDeps;
  /// Whether a busy chat's turn is waited for as it moves (station_move `wait`, for the request under way).
  wait = true;
  /// What a chat's history may weigh before station_move asks the person (move/chats.ts `HISTORY_ASK_BYTES`; a test's
  /// less).
  historyAskBytes = HISTORY_ASK_BYTES;
  /// What each profile here was known by, kept as it moves away (`move/accounts-known.json`, with the accounts
  /// module's state): a chat stopped for one names it so after a start too.
  readonly #known: Map<string, AccountOf>;
  /// The last write of `#known`, each after the one before; `close` waits for it.
  #knownWrite: Promise<void> = Promise.resolve();
  readonly #unsub: (() => void) | null;
  #closed = false;

  /// In a turn, the stations it found gone (by id: what each later ask of one fails with at once) and those whose
  /// connection was found gone once (`PeerGone`: the next ask dials anew). Out of a turn, asks go as they are.
  readonly #gone = new Map<string, Error>();
  readonly #suspect = new Set<string>();
  /// The stations a request was sent again to in this turn, after the first that met their connection gone: once a
  /// turn a station, not once a request.
  readonly #sentAgain = new Set<string>();
  /// The stations found gone in this turn asked a drop all the same (once a turn a station).
  readonly #dropAsked = new Set<string>();
  #inTurn = false;

  /// What this station's moves ask of another: in a turn, a station found gone is asked nothing more until it ends,
  /// every step toward it failing at once with the same words (drill 23's 185 s of asks of a station killed).
  readonly #ask: Ask = (station, request) => this.#asked(station, request, false);

  async #asked(station: string, request: Json, again: boolean): Promise<Json> {
    if (!this.#inTurn) return await this.#d.ask(station, request);
    const gone = this.#gone.get(station);
    // (what undoes a hand-over there is asked all the same, once a turn a station: a station only slow to answer, not
    // gone, takes it (drill rr34: a chat's files there left 502 MB as the turn asked nothing more); a gone one costs that
    // one ask, the rest owed and told as it is heard from, or at their retry)
    if (gone !== undefined && !(request?.method === "handover.drop" && !this.#dropAsked.has(station) && this.#dropAsked.add(station))) throw gone;
    try {
      const answer = await this.#d.ask(station, request);
      this.#suspect.delete(station);
      return answer;
    } catch (e) {
      if (e instanceof Refused) {
        this.#suspect.delete(station);
        throw e;
      }
      // (the other station's process stopped or handed over to its next as it was asked, closing its connection with no
      // answer: the station is there. Each request is asked again once, on a connection dialed anew, whatever the turn
      // asked before (not the once a turn a station of a connection found gone, below): every move request's handler
      // takes a repeat as the same (by its ids, its versions, what is there already), as whether the process that
      // stopped took it is not known; one with bytes by its caller from its start (`AskAgain`))
      if (e instanceof PeerStopped && !again) {
        log.info("move", "a request met the other station's process stopping or handing over: asked again once, dialed anew", { station: station.slice(0, 12), method: String(request?.method ?? "") });
        if (bytesOf(request) !== null) throw new AskAgain(code("station.move.noAnswer", { station: this.#d.roster(this.#d.home() ?? "")?.find((r) => r.id === station)?.name || station.slice(0, 12) }));
        return await this.#asked(station, request, true);
      }
      // (its connection found gone: a stream ended with no answer is that too, mesh/peer.ts having let the connection go,
      // so the next request dials anew. Once a turn a station the request is sent again on it: one with no bytes here,
      // one with bytes by its caller from its start (`AskAgain`); that failing too, or no answer in time, it is gone)
      const timedOut = e instanceof Error && e.message.startsWith("peer request timed out");
      const unanswered = e instanceof PeerGone || (e instanceof Error && e.message === "the other station answered nothing");
      const name = this.#d.roster(this.#d.home() ?? "")?.find((r) => r.id === station)?.name || station.slice(0, 12);
      if (unanswered && !this.#sentAgain.has(station)) {
        this.#sentAgain.add(station);
        this.#suspect.add(station);
        log.info("move", "a request met the other station's connection gone: sent again once, dialed anew", { station: station.slice(0, 12), error: (e as Error).message });
        if (bytesOf(request) !== null) throw new AskAgain(code("station.move.noAnswer", { station: name }));
        return await this.#asked(station, request, again);
      }
      if (unanswered || timedOut || this.#suspect.has(station)) {
        const gone = new Gone(code("station.move.gone", { station: name }));
        this.#gone.set(station, gone);
        log.warn("move", "a station found gone in a turn: asked nothing more of it till it ends", { station: station.slice(0, 12), error: (e as Error).message });
        throw gone;
      }
      throw e;
    }
  }

  constructor(d: MovesDeps) {
    this.#d = d;
    this.#unusedOwed = new KeptSet(join(d.data, "move", "unused-owed.json"));
    // (a borrowed login's last use here may end with any change of a session: tracked per changed session key via PK
    // seek + witness key so routine message/turn/job updates never scan `sessions_live`)
    this.#unsub = d.store.subscribe?.((c) => {
      if (c.type === "session") {
        // Only Store.markDelivered emits `pending` (updates deliveries/letter_deliveries only, never archived_at/profile/handed_over).
        if (c.pending !== undefined) return;
        this.#usesMayEnd(c.key);
      } else if (c.type === "sessionRemoved" || c.type === "moved") {
        this.#usesMayEnd(c.key);
      }
    }) ?? null;
    this.sizes = new Sizes({ data: d.data, measure: (keys) => this.#sized(keys, { most: SIZE_MOST }), gone: (key) => d.store.handedTo(key) !== null });
    let known: Record<string, AccountOf> = {};
    try {
      known = JSON.parse(readFileSync(join(d.data, "move", "accounts-known.json"), "utf8")) as Record<string, AccountOf>; // sync: read once, before the station serves
    } catch {}
    this.#known = new Map(Object.entries(known));
    const here = () => d.here() ?? "";
    const ask = this.#ask;
    this.told = new Told({ fibers: d.fibers, ask, hold: () => this.#hold() });
    this.repos = new ReposModule({
      data: d.data, reposDir: d.reposDir, ask, here, told: this.told, remove: d.remove,
      after: (ms, f) => d.fibers.after(ms, f), name: (station) => d.roster(d.home() ?? "")?.find((r) => r.id === station)?.name ?? station.slice(0, 12),
      workspaces: async (ws) => {
        const out: string[] = [];
        for await (const page of this.reads(ws).pages()) for (const r of page.rows()) out.push(r.workspace);
        return out;
      },
      git: d.git ?? (async () => { throw new Error("no git here"); }),
    });
    const none = { owners: () => [], grantOwners: () => new Map<string, string[]>(), plain: { items: () => [], item: () => null, put: () => {}, forget: () => {} }, vaults: { vaults: () => [], vault: () => null, items: () => [], item: () => null, putVault: () => {}, putItem: () => {}, forgetItem: () => {}, forgetVault: () => {} } };
    const v = d.vault ?? none;
    this.vault = new VaultModule({ data: d.data, owners: (ws) => v.owners(ws), plain: v.plain, vaults: v.vaults, ask });
    this.settings = new SettingsModule({ data: d.data, ask, config: d.config ?? { raw: () => ({}), updateSoon: async () => {} } });
    this.jobs = new JobsModule({
      data: d.data, up: d.jobs.up, stop: d.jobs.stop, start: d.jobs.start, ask: (s, r) => this.#ask(s, { ...r, fromData: d.data }), here,
      chatOf: (session) => this.handover.chatOf(session),
    });
    this.handover = new Handover({
      data: d.data, here: d.here, home: d.home, roster: d.roster, ask: this.#ask, fibers: d.fibers, store: d.store, hub: d.hub, connects: d.connects,
      overviewChanged: () => d.overviewChanged?.(),
      // (the one chat a turn was asked to move is its hand-over now: said by it alone, never back at `begin` after it)
      begun: (ws, to, keys) => {
        const of = new Set(keys);
        for (const a of this.#preparing) if (a.ws === ws && a.to === to && a.sessions.some((k) => of.has(k))) this.#preparing.delete(a);
      },
      jobs: {
        of: (keys) => d.jobs.up(keys).map(({ id: _, ...j }) => j),
        stop: async (keys, why) => void (await this.jobs.keep(keys, why)),
        start: (job) => this.jobs.startKept([job.session]),
      },
      accounts: {
        of: (id) => {
          // (one moved away is still known by what it was: what the chats here that need it wait for)
          const p = d.profiles().find((x) => x?.id === id);
          if (p === undefined) return this.#known.get(id) ?? null;
          const a = accountOf(p, here());
          if (a !== null && JSON.stringify(this.#known.get(id)) !== JSON.stringify(a)) {
            this.#known.set(id, a);
            const known = Object.fromEntries(this.#known);
            this.#knownWrite = this.#knownWrite.then(() => writeJsonFile(join(d.data, "move", "accounts-known.json"), known)).catch(() => {});
          }
          return a;
        },
        here: (a) => this.accountHere(a),
        present: (id) => d.profiles().some((p) => p?.id === id),
        machineOf: (id) => {
          const p = d.profiles().find((x) => x?.id === id);
          return p?.machine === true && typeof p.runtime === "string" ? p.runtime : null;
        },
        machineHere: (runtime) => this.machineHere(runtime),
      },
      reposDir: d.reposDir, room: d.room, hasGit: d.hasGit, flush: d.flush, boot: d.boot, git: d.git, lackMost: d.lackMost, hashMost: d.hashMost, packMost: d.packMost, work: d.work, told: this.told, fail: d.fail, previous: d.previous, previousPid: d.previousPid,
      changed: () => d.changed?.(),
      arrivedStopped: (keys, need, ws) => this.scheduler.noteStopped({ module: "chats", id: keys[0]! }, need, ws),
      // (a chat here again by any route: what was lent for it alone is taken back)
      shown: async (keys, from) => {
        await d.connects?.arrived?.(keys);
        await this.#accounts.left?.(keys.map((id) => ({ module: "chats", id }))).catch((e) => log.warn("move", "what was lent for a chat back here not taken back", { error: (e as Error).message }));
        // (a chat from a station a login is lent to: that login looked at, where it is lent there for nothing of ours)
        if (from !== undefined) await this.#accounts.lookAt(from).catch((e) => log.warn("move", "a login lent not looked at as a chat came", { error: (e as Error).message }));
      },
      went: (keys) => this.scheduler.forget(keys.map((id) => ({ module: "chats", id }))),
      keptSends: d.keptSends, keepSends: d.keepSends,
      hold: () => (d.hold ?? holdUpdates)(),
      bindingsOf: (keys) => {
        const out: Record<string, string> = {};
        // (by session, the connects bound to it: as many as a station has single-session connects)
        for (const [session, connects] of d.store.listBindings()) if (keys.includes(session)) for (const c of connects) out[c] = session;
        return out;
      },
    });
    this.#accounts = accountsModule({
      // (the accounts module plans without waiting: the pages the plan under way read before its modules, `#planning`)
      used: (ws) => {
        const out = new Map<string, AccountOf | null>();
        const reads = this.#planning.get(ws);
        const pages = reads !== undefined && reads.loaded().length > 0 ? reads.loaded() : this.#pagesNow(ws);
        for (const page of pages) for (const k of page.keys) for (const [id, a] of this.handover.accountsOf([k], page)) out.set(id, a);
        const home = d.home();
        for (const p of d.profiles()) {
          if (typeof p?.id !== "string" || out.has(p.id)) continue;
          if (p.machine === true || p.share?.borrowed === true) continue;
          if (profileRuntimes(p).length > 0) continue;
          if (!allowedIn(p, ws === home ? null : ws, home)) continue;
          out.set(p.id, accountOf(p, here()));
        }
        return out;
      },
      shared: (id) => {
        const p = d.profiles().find((x) => x?.id === id);
        return p?.share !== null && typeof p?.share === "object";
      },
      moveProfile: d.moveProfile, ask: this.#ask, here,
      data: d.data,
      shareMoves: d.shareMoves === undefined ? undefined : {
        ...d.shareMoves,
        usesThere: async (to, share) => {
          const answer = await this.#ask(to, { method: "move.uses", share });
          return typeof answer?.uses === "number" ? answer.uses : null;
        },
        handedOn: (to, pid) => this.#handedOn(to, pid),
      },
      profile: (id) => d.profiles().find((x) => x?.id === id),
      present: (id) => {
        // (one moved here is known by the id it had there: an own login by its profile's id)
        const own = id.startsWith("own:") ? id.slice(4, id.lastIndexOf("@")) : null;
        return d.profiles().find((p) => typeof p?.id === "string" && (p.id === own || accountItemId(p.id, accountOf(p, here())) === id))?.id;
      },
    });
    this.modules = [
      this.#accounts,
      chatsModule({
        store: d.store, handover: this.handover, hub: d.hub, ask: this.#ask, told: this.told, here, reads: (ws) => this.reads(ws),
        kindOf: (id) => d.connects?.kindOf(id) ?? null, wait: () => this.wait, sizes: this.sizes, historyAskBytes: () => this.historyAskBytes,
        name: (id) => d.roster(d.home() ?? "")?.find((r) => r.id === id)?.name || id.slice(0, 12),
        vaultsOf: (keys, ws) => new Map([...v.grantOwners(keys)].map(([k, owners]) => [k, owners.map((o) => `${vaultItemId(o)}@${ws}`)])),
        jobs: { keep: async (keys, why) => void (await this.jobs.keep(keys, why)), startKept: (keys) => this.jobs.startKept(keys) },
      }),
      this.jobs,
      connectsModule({
        own: (ws) => [...(d.connects?.ownIn(ws) ?? []), ...(d.connects?.movedAway?.(ws) ?? [])],
        chatsOf: (id) => this.#chatsOfConnect(id),
        runsOn: (id) => d.connects?.runsOn(id) ?? null,
        kindOf: (id) => d.connects?.kindOf(id) ?? null,
        keysOf: async (id) => (await this.#ofConnect(id)).filter((k) => d.store.handedTo(k) === null),
        move: async (id, to, awaiting) => {
          if (d.connects === null) throw new Error("the connects are not up yet");
          await d.connects.move(id, to, awaiting);
        },
        ask: this.#ask, here,
      }),
      this.repos,
      this.vault,
      this.settings,
    ];
    this.scheduler = new Scheduler({
      preparing: (ws, to, id) => this.#prepareChat(ws, to, id),
      data: d.data, modules: this.modules, changed: () => d.changed?.(), overviewChanged: () => d.overviewChanged?.(), progress: () => d.changed?.(),
      tellArrived: async (to, item) => void (await this.#ask(to, { method: "move.arrived", item })),
      now: () => d.fibers.now(),
      refusal: async (ws, station) => (await this.refusalCode(ws, station))?.code ?? null,
      roomForAll: (ws, station, plan) => this.roomForAll(ws, station, plan),
      hold: () => this.#hold(),
      restarted: () => tr(stationLang(), "station.move.restarted"),
      // (a turn's stations found gone are its own: forgotten as it begins and ends)
      turn: (on) => {
        this.#dropAsked.clear();
        this.#inTurn = on;
        this.sizes.quiet = on;
        this.#gone.clear();
        this.#suspect.clear();
        this.#sentAgain.clear();
      },
      reads: (ws) => {
        const r = this.reads(ws);
        this.#planning.set(ws, r);
        return r;
      },
    });
  }

  /// The logins this station borrows (lent it for what moved here) whose last chat here ended (handed away, archived,
  /// moved to another login, deleted) and whose lender is not told yet: `share\nhost`, kept until it answers (it may be
  /// down: told as it is heard from), and those told since their last use ended (told once).
  readonly #unusedOwed: KeptSet;
  readonly #unusedTold = new Set<string>();
  /// Owed `share\nhost` notifications currently in flight so repeated `bus.heard` callbacks never stack or recurse.
  readonly #unusedTelling = new Set<string>();
  /// Per borrowed profile id, one known live (unarchived, non-handed-over) witness session key, or null when none.
  /// Seeded once per borrowed profile via a single batched scan, then maintained in O(1) via `liveProfileOf(key)`;
  /// only a profile whose witness session actually leaves triggers a re-query.
  readonly #borrowedWitness = new Map<string, string | null>();
  readonly #dirtyUseKeys = new Set<string>();
  #lookingUses = false;

  #borrowedProfiles(): Map<string, { shareId: string; host: string; key: string }> {
    const out = new Map<string, { shareId: string; host: string; key: string }>();
    for (const p of this.#d.profiles()) {
      const s = p?.share;
      if (s?.borrowed !== true || typeof s.id !== "string" || typeof s.host !== "string" || typeof p.id !== "string") continue;
      out.set(p.id, { shareId: s.id, host: s.host, key: `${s.id}\n${s.host}` });
    }
    return out;
  }

  /// A session changed here: the borrowed logins looked at, once a turn of the loop, where there are any.
  #usesMayEnd(sessionKey: string): void {
    if (this.#closed) return;
    const borrowedNow = this.#borrowedProfiles();
    if (borrowedNow.size === 0) {
      this.#borrowedWitness.clear();
      return;
    }
    this.#dirtyUseKeys.add(sessionKey);
    if (this.#lookingUses) return;
    this.#lookingUses = true;
    setImmediate(() => {
      this.#lookingUses = false;
      if (this.#closed) return;
      const dirty = [...this.#dirtyUseKeys];
      this.#dirtyUseKeys.clear();
      const borrowed = this.#borrowedProfiles();
      for (const pid of [...this.#borrowedWitness.keys()]) if (!borrowed.has(pid)) this.#borrowedWitness.delete(pid);
      if (borrowed.size === 0) return;

      const store = this.#d.store;
      if (typeof store.liveProfileOf === "function" && typeof store.liveWitnessesOnProfiles === "function") {
        const recheck = new Set<string>();
        const checked = new Set<string>();
        for (const pid of borrowed.keys()) if (!this.#borrowedWitness.has(pid)) recheck.add(pid);
        for (const k of dirty) {
          checked.add(k);
          const nowPid = store.liveProfileOf(k);
          if (nowPid !== null && borrowed.has(nowPid)) {
            this.#borrowedWitness.set(nowPid, k);
            recheck.delete(nowPid);
          }
          for (const [pid, witness] of this.#borrowedWitness) {
            if (witness === k && nowPid !== pid) recheck.add(pid);
          }
        }
        // Self-heal: verify each tracked witness via O(1) PK seek so a session archived/moved/deleted without emitting
        // a store event (e.g. direct SQL, bulk archive, backfill, or future write path) still releases its borrowed login.
        for (const [pid, witness] of this.#borrowedWitness) {
          if (witness === null || recheck.has(pid) || checked.has(witness)) continue;
          if (store.liveProfileOf(witness) !== pid) recheck.add(pid);
        }
        if (recheck.size > 0) {
          const pids = [...recheck];
          const found = store.liveWitnessesOnProfiles(pids);
          for (const pid of pids) this.#borrowedWitness.set(pid, found.get(pid) ?? null);
        }
        for (const [pid, { host, key }] of borrowed) {
          if (this.#borrowedWitness.get(pid) !== null) {
            this.#unusedTold.delete(key);
            if (this.#unusedOwed.has(key)) void this.#unusedOwed.delete(key).catch((e: Error) => log.warn("move", "unused login state not saved", { error: e.message }));
            continue;
          }
          if (this.#unusedTold.has(key) || this.#unusedOwed.has(key)) continue;
          void this.#unusedOwed.add(key)
            .then(() => this.#tellUnused(host))
            .catch((e: Error) => log.warn("move", "unused login state not saved", { error: e.message }));
        }
        return;
      }

      for (const [pid, { host, key }] of borrowed) {
        if (store.liveSessionsOn(pid, 1).length > 0) {
          this.#unusedTold.delete(key);
          if (this.#unusedOwed.has(key)) void this.#unusedOwed.delete(key).catch((e: Error) => log.warn("move", "unused login state not saved", { error: e.message }));
          continue;
        }
        if (this.#unusedTold.has(key) || this.#unusedOwed.has(key)) continue;
        void this.#unusedOwed.add(key)
          .then(() => this.#tellUnused(host))
          .catch((e: Error) => log.warn("move", "unused login state not saved", { error: e.message }));
      }
    });
  }

  /// What is owed to `host` of the borrowed logins' last uses told.
  #tellUnused(host: string): void {
    if (this.#closed) return;
    for (const key of this.#unusedOwed.values()) {
      const [share, to] = key.split("\n");
      if (to !== host || this.#unusedTelling.has(key)) continue;
      this.#unusedTelling.add(key);
      void this.#ask(host, { method: "move.unused", share })
        .then(async () => {
          if (!this.#unusedOwed.has(key)) return;
          this.#unusedTold.add(key);
          await this.#unusedOwed.delete(key);
        })
        .catch(() => {})
        .finally(() => void this.#unusedTelling.delete(key));
    }
  }

  /// The plan under way of each workspace's reads (`reads`), for what plans without being given them.
  readonly #planning = new Map<string, PlanReads>();

  /// What one plan of `ws` reads once for its modules (module.ts `PlanReads`): the workspace's chats a page at a time,
  /// each page read as the first module asks for it and given to the others as it was, the main thread given back
  /// between pages; the linked worktrees as the clones say them, read once.
  reads(ws: string): PlanReads {
    const size = this.#d.planPage ?? PLAN_PAGE;
    const pages: SessionPage[] = [];
    let done = false;
    let clones: Promise<Map<string, { repo: string; url: string }[]>> | null = null;
    const d = this.#d;
    const iterate = async function* () {
      for (let i = 0; ; i++) {
        if (i > 0) await giveBack();
        if (i >= pages.length) {
          if (done) return;
          const page = d.sessionsIn(ws, pages.at(-1)?.keys.at(-1) ?? "", size);
          pages.push(page);
          if (page.keys.length < size) done = true;
        }
        yield pages[i]!;
      }
    };
    return {
      pages: iterate,
      load: async () => {
        for await (const _ of iterate()) void _;
      },
      loaded: () => pages,
      worktrees: async (dir) => (await (clones ??= (async () => worktreesOfClones(d.reposDir, (await d.clonesElsewhere?.()) ?? [], d.data))())).get(dir) ?? [],
    };
  }

  /// Every page of `ws`'s chats at once, for what plans outside a plan's reads (none of the scheduler's does).
  #pagesNow(ws: string): SessionPage[] {
    const size = this.#d.planPage ?? PLAN_PAGE;
    const out: SessionPage[] = [];
    for (let after = ""; ; ) {
      const page = this.#d.sessionsIn(ws, after, size);
      out.push(page);
      if (page.keys.length < size) return out;
      after = page.keys.at(-1)!;
    }
  }

  /// The sessions that came through connect `id`, every one, a page at a time.
  async #ofConnect(id: string, each?: (keys: string[]) => void): Promise<string[]> {
    const out: string[] = [];
    for (let after = ""; ; ) {
      const keys = this.#d.store.sessionsOfConnect(id, PLAN_PAGE, after);
      out.push(...keys);
      each?.(keys);
      if (keys.length < PLAN_PAGE) return out;
      after = keys.at(-1)!;
      await giveBack();
    }
  }

  async #chatsOfConnect(id: string): Promise<string[]> {
    const out = new Set<string>();
    await this.#ofConnect(id, (keys) => {
      const reads = this.#d.store.sessionPage(keys);
      for (const r of keys) out.add(this.handover.together(r, reads)[0] ?? r);
    });
    return [...out];
  }

  /// This station's own login of `runtime` (a profile on this machine's login, signed in): its profile's id; null: none.
  machineHere(runtime: string): string | null {
    const p = this.#d.profiles().find((x) => x?.machine === true && x.runtime === runtime && typeof x.id === "string");
    if (p === undefined || this.#d.machineSignedIn?.(runtime) === false) return null;
    return p.id;
  }

  /// The profile here of an account known so (handover.ts `AccountOf`; null: none).
  accountHere(a: AccountOf): string | null {
    for (const p of this.#d.profiles()) {
      if (typeof p?.id !== "string" || p.machine === true) continue;
      const it = accountOf(p, this.#d.here() ?? "");
      if (it === null) continue;
      if (a.share !== undefined && (it.share === a.share || p.id === a.share)) return p.id;
      if (a.key !== undefined && it.key === a.key) return p.id;
      if (a.own !== undefined && a.own.split("@")[0] === p.id) return p.id;
    }
    return null;
  }

  async start(): Promise<void> {
    await this.handover.start();
    await this.scheduler.start();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#unsub?.();
    this.told.close();
    await this.handover.close();
    await this.#knownWrite;
  }

  /// Share `share` hosted here again, from `from`: what a trip of this station's shared for it undone (accounts.ts).
  shareCameHome(share: string, from: string): Promise<void> {
    return this.#accounts.cameHome(share, from);
  }

  /// What another station asks of this one's migrations (`move.*`).
  /// Whether moving is switched on here.
  on(): boolean {
    return this.#d.moveOn?.() ?? true;
  }

  readonly #preparing = new Set<MovingChat>();

  /// A single chat is moving as soon as its turn is accepted, including the time to move its dependencies.
  #prepareChat(ws: string, to: string, id: string): () => void {
    if (this.#d.hub.wsOf(id) !== ws) return () => {};
    const sessions = this.handover.together(id);
    const toName = this.#d.roster(ws)?.find((r) => r.id === to)?.name || to.slice(0, 12);
    const chat: MovingChat = { ws, sessions, to, toName, held: false, stage: "begin" };
    const release = this.#d.store.chatWrites.movingOut(sessions, (k) => {
      if (!this.#d.store.handedTo(k) && !this.#d.hub.busy(k)) this.#d.hub.wakeChat(k);
    });
    this.#preparing.add(chat);
    this.#d.overviewChanged?.();
    return () => {
      this.#preparing.delete(chat);
      release();
      // A refusal or failure may have been recorded since the hand-over ended.
      this.#d.overviewChanged?.();
    };
  }

  movingChats(ws: string): Omit<MovingChat, "ws">[] {
    const stopping = this.scheduler.stopping();
    const out: Omit<MovingChat, "ws">[] = [];
    const seen = new Set<string>();
    for (const { ws: of, ...c } of [...this.handover.moving(), ...this.#preparing]) {
      if (of !== ws || c.sessions.some((k) => seen.has(k))) continue;
      for (const k of c.sessions) seen.add(k);
      out.push(stopping && c.stage !== "show" ? { ...c, stopping: true } : c);
    }
    return out;
  }

  /// Recent single-chat migration failures/refusals in `ws` (excluding any currently moving or already handed over),
  /// capped at 20 entries, for `overview.move.failed`.
  failedChats(ws: string): { sessions: string[]; to: string; toName: string; error: string; at: number }[] {
    const failures = this.scheduler.chatFailures(ws);
    if (failures.length === 0) return [];
    const moving = new Set(this.movingChats(ws).flatMap((c) => c.sessions));
    const roster = this.#d.roster(ws);
    const out: { sessions: string[]; to: string; toName: string; error: string; at: number }[] = [];
    for (const f of failures) {
      if (this.#d.hub.wsOf(f.id) !== ws || this.#d.store.handedTo(f.id) !== null) continue;
      const sessions = this.handover.together(f.id);
      if (sessions.some((s) => moving.has(s) || this.#d.store.handedTo(s) !== null)) continue;
      const toName = roster?.find((r) => r.id === f.to)?.name || f.to.slice(0, 12);
      out.push({ sessions, to: f.to, toName, error: f.error, at: f.at });
      if (out.length >= 20) break;
    }
    return out;
  }

  /// The chats handed from here to station `to` whose login is profile `pid` (read a page at a time, once, as a start
  /// mends what it kept lent).
  #handedOn(to: string, pid: string): string[] {
    const out: string[] = [];
    for (let after = "", page = this.#d.store.handedChats("", 500); page.length > 0; after = page.at(-1)!.session, page = this.#d.store.handedChats(after, 500)) {
      for (const h of page) if (h.station === to && this.#d.store.getSession(h.session)?.profile === pid) out.push(h.session);
    }
    return out;
  }

  /// Sessions sized as a move would gather them (in the sizing's thread, unless a test's).
  #sized(keys: string[], sizing: Sizing): Promise<Sized[]> {
    return (this.#d.sizes ?? ((k, z) => sizesSoon(this.#d.data, join(this.#d.data, "stillfail.db"), k, z)))(keys, sizing);
  }

  /// What station `to` says of its disk (`move.open`: its free bytes and its volume's): null where it says none (one
  /// from before) or does not answer.
  async roomThere(ws: string, to: string): Promise<{ free: number; total: number | null } | null> {
    const open = await this.#ask(to, { method: "move.open", workspace: ws }).catch(() => null);
    return typeof open?.free === "number" ? { free: open.free, total: typeof open.total === "number" ? open.total : null } : null;
  }

  /// What moving all of `plan`'s chats would add to station `to`'s disk: of each chat, what it sends less what that
  /// station has where it would go (`move.sizes`, sized there by the same walk), never under nothing. A room there
  /// already (a copy left by a retirement, the same paths) mostly takes what arrives in its place, so its own bytes are
  /// not added again. Null where it cannot be known (the other does not size, or does not answer): a move is then
  /// refused by no sum, each chat checked as it goes (handover.ts).
  async addsThere(ws: string, to: string, ids: string[]): Promise<{ adds: number; chats: number } | null> {
    await this.sizes.settled();
    let adds = 0;
    let chats = 0;
    for (let i = 0; i < ids.length; i += SIZES_BATCH) {
      const places = ids.slice(i, i + SIZES_BATCH).flatMap((id) => this.sizes.placesOf(id));
      if (places.length === 0) continue;
      let answer: Json;
      try {
        answer = await this.#ask(to, { method: "move.sizes", workspace: ws, places, fromData: this.#d.data });
      } catch (e) {
        log.warn("move", "what the other station has of the chats' rooms not known: no whole move refused by their sum", { station: to.slice(0, 12), error: (e as Error).message });
        return null;
      }
      const there = new Map<string, number>((Array.isArray(answer?.sized) ? answer.sized : []).filter((x: Json) => typeof x?.key === "string" && typeof x?.bytes === "number").map((x: Json) => [x.key, x.bytes]));
      for (const p of places) {
        const here = this.sizes.line(p.key)?.bytes ?? 0;
        // (one it did not size is taken as there: the sum never says more than is added)
        adds += Math.max(0, here - (there.get(p.key) ?? here));
        chats++;
      }
    }
    return { adds, chats };
  }

  /// Why moving all of `plan` to `to` does not fit there (null: it fits, or it cannot be known): what it adds there and
  /// a twentieth more, leaving less than HEADROOM that disk free (a full disk). Leaving less than `floorOf` is only a
  /// reminder (handover.ts `floorOf`): logged, and said by `room`. Asked before anything is held.
  async roomForAll(ws: string, to: string, plan: { items: { module: string; id: string; state: string; cannot?: string }[] }): Promise<NoticeCode | null> {
    const ids = plan.items.filter((x) => x.module === "chats" && x.state !== "there" && x.cannot === undefined).map((x) => x.id);
    if (ids.length === 0) return null;
    const there = await this.roomThere(ws, to);
    if (there === null) return null;
    const sum = await this.addsThere(ws, to, ids);
    if (sum === null) return null;
    const need = sum.adds + Math.ceil(sum.adds / 20);
    const floor = floorOf(there.total);
    const left = there.free - need;
    log.info("move", "a whole move's room there", { station: to.slice(0, 12), chats: sum.chats, adds: sum.adds, free: there.free, floor });
    if (left >= HEADROOM) {
      if (left < floor) log.warn("move", "a whole move goes below the room kept free there: a reminder, not a limit", { station: to.slice(0, 12), left, floor });
      return null;
    }
    const name = this.#d.roster(ws)?.find((r) => r.id === to)?.name || to.slice(0, 12);
    return code("station.move.why.allNoRoom", { station: name, free: gb(there.free), adds: gb(need), floor: gb(HEADROOM), short: gb(HEADROOM - left), n: ids.length });
  }

  /// What a move to `to` would send of chats `ids` here and what is free there, as far as it is known (the tool's
  /// summary).
  async room(ws: string, to: string, ids: string[]): Promise<Json> {
    const sum = this.sizes.sum(ids);
    const there = to === "" ? null : await this.roomThere(ws, to);
    return {
      sends: `${sum.atLeast ? "at least " : ""}${gb(sum.bytes)}`, sendsBytes: sum.bytes, known: sum.known, of: sum.of, measuring: sum.measuring,
      ...(there !== null ? { freeThere: gb(there.free), floorThere: gb(floorOf(there.total)), ...(there.free - sum.bytes < floorOf(there.total) ? { belowFloor: true } : {}) } : {}),
    };
  }

  /// Why a move or a move back with `station` of `ws` cannot begin now (null: it can): the switch here, then there (a
  /// station that answers `move.open` with a refusal is from before moving, and is taken as off); one that does not
  /// answer at all is said to be out of reach, which is what is known of it. Nothing is held either way.
  async refusal(ws: string, station: string, lang: Lang = stationLang()): Promise<string | null> {
    return (await this.refusalCode(ws, station, lang))?.text ?? null;
  }

  /// `refusal`, with its code (ops/notice-code.ts): what a turn refused for it says.
  async refusalCode(ws: string, station: string, lang: Lang = stationLang()): Promise<{ text: string; code: NoticeCode } | null> {
    const said = (c: NoticeCode) => ({ text: render(c, lang), code: c });
    if (!this.on()) return said(code("station.move.off"));
    // (every turn asks this first: begun only once the station process before this one is gone, so that two processes
    // of this station never act on one move; meanwhile it waits the seconds that takes)
    // (refused in words past PREVIOUS_LIMIT_MS: the station still switching to its new process, ask again)
    try {
      await this.handover.loadedWithin();
    } catch (e) {
      // (handover.ts `loadedWithin`'s only refusal, in the station's language as it said it)
      if (e instanceof Refused) return { text: e.message, code: code("station.move.previousStill") };
      throw e;
    }
    const name = () => this.#d.roster(ws)?.find((r) => r.id === station)?.name || station.slice(0, 12);
    let open: Json;
    // (a connection found gone fails its request, the next is dialed anew: asked once more before it is said to be out
    // of reach, as the stations' other asks are; a station just started again answers then, and so does the next process
    // of one whose process stopped or handed over as it was asked, `PeerStopped`)
    const ask = () => this.#d.ask(station, { method: "move.open", workspace: ws });
    try {
      open = await ask().catch((e) => (e instanceof PeerGone ? ask() : Promise.reject(e)));
    } catch (e) {
      if (!(e instanceof Refused)) return said(code("station.move.unreachable", { station: name() }));
      open = null;
    }
    if (open?.on === true) return null;
    return said(code("station.move.offThere", { station: name() }));
  }

  answers(inWorkspace: (peer: string) => boolean) {
    const each = this.#answers(inWorkspace);
    return async (peer: string, request: Json, workspace?: string): Promise<Json> => {
      // (answered once the station process before this one is gone, refused in words past PREVIOUS_LIMIT_MS)
      await this.handover.loadedWithin();
      // (another station's request taken whole before this station updates itself)
      const letGo = this.#hold();
      try {
        return await each(peer, request, workspace);
      } finally {
        letGo();
      }
    };
  }

  /// A station heard from: what is stopped here for what may have come from it meanwhile (a tell of its coming lost) is
  /// looked at (scheduler `settleStopped`), a burst of requests heard as one: while one look goes on, one more after it.
  heard(peer: string): void {
    // (a step of it waited on with no word for a while: asked again now, its link open again)
    this.told.reached(peer);
    // (what this station owes it of a borrowed login's last use told now; nothing owed: a size check)
    if (this.#unusedOwed.size > 0) this.#tellUnused(peer);
    // (only what waits for what is at that station: each need it waits for looked at once)
    if (!this.scheduler.hasStopped(peer)) return;
    this.#heardFrom.add(peer);
    if (this.#looking) return;
    this.#looking = true;
    void (async () => {
      try {
        for (let next = this.#heardFrom.values().next(); !next.done; next = this.#heardFrom.values().next()) {
          this.#heardFrom.delete(next.value);
          await this.scheduler.settleStopped(next.value).catch(() => {});
        }
      } finally {
        this.#looking = false;
      }
    })();
  }
  #looking = false;
  /// This station's logins changed (config.json's profiles, as live.ts hears it): what is stopped here for a login is
  /// looked at again, as one may have come by no move of the other's (a third station sharing it with this one too), a
  /// burst as one: while one look goes on, one more after it.
  loginsChanged(): void {
    if (!this.scheduler.waitsOn("accounts")) return;
    this.#loginsAgain = true;
    if (this.#loginsLooking) return;
    this.#loginsLooking = true;
    void (async () => {
      try {
        while (this.#loginsAgain) {
          this.#loginsAgain = false;
          await this.scheduler.settleStopped(undefined, "accounts").catch(() => {});
        }
      } finally {
        this.#loginsLooking = false;
      }
    })();
  }
  #loginsLooking = false;
  #loginsAgain = false;
  /// The stations heard from while a look went on: each looked at once more after it.
  readonly #heardFrom = new Set<string>();

  /// The hold of updates (`hold`).
  get #hold(): () => () => void {
    return this.#d.hold ?? holdUpdates;
  }

  #answers(inWorkspace: (peer: string) => boolean) {
    const handed = this.handover.answers((peer, ws) => inWorkspace(peer) && (this.#d.roster(ws)?.some((s) => s.id === peer) ?? true));
    return async (peer: string, request: Json, workspace?: string): Promise<Json> => {
      // (switched off here: nothing is taken, before anything is held there)
      if (request?.method === "handover.begin" && !this.on()) throw new Refused(tr(stationLang(), "station.move.offThere", { station: this.#d.roster(String(workspace ?? ""))?.find((r) => r.id === this.#d.here())?.name || (this.#d.here() ?? "").slice(0, 12) }));
      if (typeof request?.method === "string" && request.method.startsWith("handover.")) return handed(peer, request, workspace);
      if (!inWorkspace(peer)) throw new Refused("not a station of this workspace");
      const method = typeof request?.method === "string" ? request.method : "";
      const bytes = bytesOf(request);
      if (method.startsWith("move.repo.")) return this.repos.answer(peer, request, bytes);
      if (method.startsWith("move.setting.")) return this.settings.answer(peer, request);
      if (method.startsWith("move.vault.")) return this.vault.answer(request);
      switch (request?.method) {
        case "move.told":
          // (how a step this station asked of the one telling goes, or its end)
          return this.told.heard(peer, request);
        case "move.open":
          return { on: this.on(), ...(await (this.#d.room ?? roomHere(this.#d.data))().catch(() => ({}))) };
        case "move.unused": {
          // (the station a login is lent to says its last chat on it ended: taken back where nothing here is lent for)
          if (typeof request.share !== "string") throw new Refused("move.unused: which share");
          await this.#accounts.lookAt(peer, { share: request.share, uses: 0 });
          return { ok: true };
        }
        case "move.uses": {
          // (how many chats here run on a login another station lends this one: kept lent while any do)
          const share = typeof request.share === "string" ? request.share : "";
          const pids = this.#d.profiles().filter((p) => p?.share?.id === share && typeof p.id === "string").map((p) => p.id as string);
          if (pids.length === 0) return { uses: 0 };
          if (typeof this.#d.store.liveWitnessesOnProfiles === "function") return { uses: this.#d.store.liveWitnessesOnProfiles(pids).size };
          return { uses: pids.reduce((n, pid) => n + this.#d.store.liveSessionsOn(pid, 1).length, 0) };
        }
        case "move.sizes": {
          // (what this station has where another's chats would go, sized as a move would gather them: a batch at most)
          const from = typeof request.fromData === "string" ? request.fromData : "";
          const asked = (Array.isArray(request.places) ? request.places : []) as SizedPlaces[];
          if (from === "" || asked.length > SIZES_BATCH) throw new Refused("move.sizes: at most a batch of places, and where they are there");
          const places = asked.filter((p) => typeof p?.key === "string").map((p) => {
            const room = typeof p.room === "string" ? moved(p.room, from, this.#d.data) : null;
            const transcripts = (Array.isArray(p.transcripts) ? p.transcripts : []).slice(0, SIZED_TRANSCRIPTS).filter((t): t is string => typeof t === "string").map((t) => carriedTo(t, from, this.#d.data, room));
            return { key: p.key, room, transcripts };
          });
          const sized = await this.#sized([], { most: SIZE_MOST, places });
          return { sized: sized.map((x) => ({ key: x.key, bytes: x.bytes, complete: x.complete })) };
        }
        case "move.accounts": {
          // (`hosts`: whether the login is this station's, its own or a share it hosts; else it borrows it)
          const out: Record<string, string | null> = {};
          const hosts: Record<string, boolean> = {};
          for (const [id, a] of Object.entries((request.accounts ?? {}) as Record<string, AccountOf>)) {
            const pid = (out[id] = this.accountHere(a));
            if (pid !== null) hosts[id] = this.#d.profiles().find((p) => p?.id === pid)?.share?.borrowed !== true;
          }
          // (the asker's own machine logins, by their tool: this station's own login of it, which a chat on one goes on)
          const machines: Record<string, string> = {};
          for (const [id, runtime] of Object.entries((request.machines ?? {}) as Record<string, unknown>)) {
            const pid = typeof runtime === "string" ? this.machineHere(runtime) : null;
            if (pid !== null) machines[id] = pid;
          }
          return { here: out, hosts, machines };
        }
        case "move.back": {
          // (an item moved here from the station asking, moved back to it)
          if (request.to !== peer) throw new Refused("an item goes back only to the station asking");
          if (!this.on()) throw new Refused(tr(stationLang(), "station.move.offThere", { station: this.#d.roster(String(workspace ?? ""))?.find((r) => r.id === this.#d.here())?.name || (this.#d.here() ?? "").slice(0, 12) }));
          const id = String(request.id ?? "");
          if (request.module === "chats") {
            const stoppedFor = typeof request.stoppedFor?.module === "string" && typeof request.stoppedFor?.id === "string" ? { module: request.stoppedFor.module, id: request.stoppedFor.id, ...(typeof request.stoppedFor.label === "string" ? { label: request.stoppedFor.label } : {}) } : undefined;
            const back = async () => {
              // (asked again after this station's process was replaced as it went: one that went already went)
              const o = this.handover.outOf(id);
              if (o !== null && o.to === peer && o.ended !== true && (o.step === "gone" || o.step === "done")) return { ok: true };
              const prepared = this.#prepareChat(workspace ?? this.#d.home() ?? "", peer, id);
              try {
                const history = request.history === "with" || request.history === "without" ? request.history : undefined;
                const asked = await historyAsked(this.sizes, this.handover.together(id), this.#d.store.getSession(id)?.title ?? id.replace(/^chat:/, ""), this.historyAskBytes, { history, askHistory: request.askHistory === true }, true);
                if (asked !== null) throw new Refused(render(asked));
                await this.handover.handOver(id, peer, { wait: true, stoppedFor, ...(history === "without" ? { noHistory: true } : {}) });
                return { ok: true };
              } finally {
                prepared();
              }
            };
            // (a told step: the hand-over back is the whole chat's, told back as it goes and as it ends; an asker from
            // before told steps is answered by its end, as before)
            const told = typeof request.told === "string" && request.told.length <= 300 ? request.told : null;
            return told === null ? await back() : this.told.run(peer, told, back);
          }
          if (request.module === "accounts") {
            const pid = this.#d.profiles().find((p) => typeof p?.id === "string" && accountItemId(p.id, accountOf(p, this.#d.here() ?? "")) === id)?.id ?? this.accountHere(id.startsWith("own:") ? { own: id.slice(4), name: id } : { name: id });
            if (pid === undefined) throw new Refused(`no account ${id} here`);
            // (one this station only borrows is not here to go back: its login is with its host)
            const p = this.#d.profiles().find((x) => x?.id === pid);
            if (p?.share?.borrowed === true) {
              const host = String(p.share.host ?? "");
              const name = this.#d.roster(String(workspace ?? ""))?.find((r) => r.id === host)?.name || host.slice(0, 12);
              throw new Refused(`account ${id} is not on this station to move back: this station only borrows it, its login is on ${name}${host === peer ? " (the station asking)" : ""}`);
            }
            return { ok: true, ...((await this.#d.moveProfile(pid, peer)) as object) };
          }
          if (request.module === "connects") {
            const local = id.endsWith(`@${this.#d.here()}`) ? id.slice(0, -(this.#d.here() ?? "").length - 1) : id;
            if (this.#d.connects === null) throw new Refused("the connects are not up yet");
            await this.#d.connects.move(local, peer);
            return { ok: true };
          }
          throw new Refused(`module ${String(request.module)} moves nothing back this way`);
        }
        case "move.job.start": {
          const j = request.job as CarriedJob;
          if (typeof j?.session !== "string" || typeof j.name !== "string" || typeof j.command !== "string") throw new Refused("not a job");
          const row = this.#d.store.getSession(j.session);
          if (row === null) throw new Refused("its chat is not here");
          // (in its chat's directory as it is here: what was under the other's data directory is under this one's)
          const cwd = typeof j.cwd === "string" ? moved(j.cwd, String(request.fromData ?? ""), this.#d.data) : row.workspace;
          if (this.#d.store.jobsUpOf([j.session]).some((x) => x.name === j.name && x.command === j.command)) return { ok: true };
          await this.#d.jobs.start({ ...j, cwd });
          return { ok: true };
        }
        case "move.arrived": {
          // (an item the asking station moved here: what waited here for it goes on)
          const item = request.item;
          if (typeof item?.module !== "string" || typeof item?.id !== "string") throw new Refused("no item named");
          return { ok: true, resumed: await this.scheduler.arrived({ module: item.module, id: item.id }) };
        }
        case "move.chats.live": {
          // (of the chats a plan toward here names, those of a key live here already: never merged into)
          const keys = Array.isArray(request.keys) ? request.keys.filter((k: unknown): k is string => typeof k === "string").slice(0, PLAN_PAGE * 4) : [];
          return { live: this.#d.store.liveOf(keys), name: this.#d.roster(String(workspace ?? ""))?.find((r) => r.id === this.#d.here())?.name || "" };
        }
        case "move.job.stop":
          await this.#d.jobs.stopNamed(String(request.session ?? ""), String(request.name ?? ""));
          return { ok: true };
      }
      throw new Refused("no such move request");
    };
  }
}
