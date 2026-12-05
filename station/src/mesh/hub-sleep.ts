// A serverless station (`hub.mode: "serverless"`) asleep while it has nothing to do, woken by its hub when something
// is told it (mesh/hub-protocol.ts `sleep.*`, `wake.*`), losing nothing told meanwhile:
// 1. idle (no turn running, no job, no screen watched, no terminal) for IDLE_MS, the station goes DRAINING and asks the
//    hub to let it sleep with what it took of its mailbox (`sleep.req`);
// 2. the hub lets it (`sleep.ok`: nothing came after that seq, and from now on what comes wakes it) and the station lets
//    its connection go and stops (`onSleep`); or it does not (`sleep.rejected`: a message came, an ask is under way), and
//    the station is awake again and takes what came. Work begun here meanwhile (a job of its own) keeps it: let sleep
//    then, it connects again as a later epoch, which the hub takes as awake;
// 3. the connection lost while it was asking, the answer is not known: the station never goes on as awake by itself.
//    It connects again as a later session of itself (a new epoch, which takes the place of any other), and is awake
//    once the hub welcomed that, reading its mailbox from where it was.
import { log } from "../ops/log.ts";
import { wall } from "../ops/fibers.ts";
import { HubDown, type HubClient } from "./hub-client.ts";

/// Idle this long before a serverless station asks to sleep.
export const IDLE_MS = 5 * 60_000;
/// Whether the station is idle is looked at this often (a sample of this machine, as its load is).
export const SAMPLE_MS = 30_000;

export type SleepState = "awake" | "draining" | "asleep";

export type HubSleepOptions = {
  /// Whether nothing runs here now (no turn, no job, no screen or terminal).
  idle: () => boolean;
  /// Called once the hub let the station sleep: the station stops (its process ends, its machine is let go).
  onSleep: (sleepSeq: number) => void;
  idleMs?: number;
  sampleMs?: number;
  after?: (ms: number, f: () => void) => () => void;
  now?: () => number;
};

export class HubSleep {
  readonly #hub: HubClient;
  readonly #o: HubSleepOptions;
  readonly #after: (ms: number, f: () => void) => () => void;
  #state: SleepState = "awake";
  /// Asked to sleep and the connection lost before the answer: awake again only as a later epoch the hub welcomed.
  #unknown = false;
  #timer: (() => void) | null = null;
  #idleSince: number | null = null;
  readonly #now: () => number;
  readonly #stops: (() => void)[] = [];

  constructor(hub: HubClient, opts: HubSleepOptions) {
    this.#hub = hub;
    this.#o = opts;
    this.#after = opts.after ?? wall.after;
    this.#now = opts.now ?? wall.now;
    this.#stops.push(
      hub.onDisconnected(() => {
        if (this.#state !== "draining") return;
        // (asked, not answered: the hub may have let it sleep, and a later session of it may be woken)
        this.#unknown = true;
        hub.nextEpoch();
      }),
      hub.onConnected(() => {
        if (!this.#unknown) return;
        this.#unknown = false;
        this.#state = "awake";
        this.#idleSince = null;
        log.info("hub", "awake again as a later session of this station", { epoch: hub.epoch });
      }),
    );
  }

  get state(): SleepState {
    return this.#state;
  }

  /// Looked at every SAMPLE_MS from now on: idle for IDLE_MS, the station asks to sleep.
  start(): void {
    const tick = () => {
      this.#timer = this.#after(this.#o.sampleMs ?? SAMPLE_MS, () => { // timer: local machine sampling (idleness) for a serverless station's sleep
        this.poke();
        tick();
      });
    };
    this.#timer?.();
    tick();
  }

  /// Whether the station is idle, looked at now: asleep asked for once it has been idle IDLE_MS.
  poke(): void {
    if (this.#state !== "awake") return;
    if (!this.#o.idle() || this.#hub.inboxBusy()) {
      this.#idleSince = null;
      return;
    }
    const now = this.#now();
    this.#idleSince ??= now;
    if (now - this.#idleSince >= (this.#o.idleMs ?? IDLE_MS)) void this.drain();
  }

  /// Asks the hub to let this station sleep, now (`poke` asks once it was idle long enough).
  async drain(): Promise<SleepState> {
    if (this.#state !== "awake" || !this.#o.idle() || this.#hub.inboxBusy() || !this.#hub.connected()) return this.#state;
    this.#state = "draining";
    let answer;
    try {
      answer = await this.#hub.sleepReq("idle");
    } catch (e) {
      // (the connection lost: what the hub decided is not known, onDisconnected takes it from here; a refusal of
      // another kind, a timeout: as not let, though only once the hub is heard again)
      if (e instanceof HubDown || this.#unknown) return this.#state;
      log.warn("hub", "asking the hub to sleep failed", { error: (e as Error).message });
      this.#unknown = true;
      this.#hub.nextEpoch();
      this.#hub.reconnect();
      return this.#state;
    }
    if (answer.ok && !this.#o.idle()) {
      // (something began here while it asked: awake, said to the hub as a later session of it)
      log.info("hub", "work began as this station asked to sleep; staying awake", { sleepSeq: answer.sleepSeq });
      this.#state = "awake";
      this.#idleSince = null;
      this.#hub.nextEpoch();
      this.#hub.reconnect();
      return this.#state;
    }
    if (answer.ok) {
      this.#state = "asleep";
      log.info("hub", "the hub let this station sleep", { sleepSeq: answer.sleepSeq });
      // (its connection let go first: no reconnect as the process ends)
      this.#hub.stop();
      this.#o.onSleep(answer.sleepSeq);
      return this.#state;
    }
    // Something came for it meanwhile: awake, and it takes it (the hub gives it now).
    log.info("hub", "the hub kept this station awake", { reason: answer.reason });
    this.#state = "awake";
    this.#idleSince = null;
    return this.#state;
  }

  stop(): void {
    this.#timer?.();
    for (const s of this.#stops.splice(0)) s();
  }
}
