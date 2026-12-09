// Pure freshness state machine (`app.fresh` + `station.fresh`) shared 1:1 with
// `pion/client-core/packages/sync/src/cc_station_fresh.pion` and verified against `shared/fixtures/fresh-cases.json`.
// No Effect, no IO, no polling: driven solely by visibility, wake, link-state, catching, and byte-heard transitions.

export const FRESH_AWAY_MS = 3_000;
export const FRESH_WATCH_MS = 120_000;
export const FRESH_FREEZE_DRIFT_MS = 5_000;

export type FreshTrigger = "cold" | "foreground" | "network" | "workspace" | "drop" | "retry";
export type FreshOutcome = "held" | "fresh" | "left" | "timeout";
export type FreshStage = "verify" | "connect" | "tally" | "catch";
export type FreshLinkState = "down" | "checking" | "behind" | "fresh";
export type FreshCatching = "none" | "checking" | "behind";
export type FreshVia = "direct" | "lan" | "tailnet" | "relay" | "hub";

export type AppFreshSpan = {
  trigger: FreshTrigger;
  outcome: FreshOutcome;
  stage?: FreshStage;
  online_ms?: number;
  tallied_ms?: number;
  fresh_ms?: number;
  verified_ms?: number;
  stale_ms: number;
  away_ms?: number;
  stations: number;
  stations_off: number;
  network_changes?: number;
  retries?: number;
  regressions?: number;
  frozen?: boolean;
};

export type StationFreshSpan = {
  station: string;
  trigger: FreshTrigger;
  end: "fresh" | "left" | "timeout" | "off" | "gone";
  stage?: FreshStage;
  cause?: string;
  online_ms?: number;
  tallied_ms?: number;
  fresh_ms?: number;
  stale_ms: number;
  tries: number;
  backoff_ms: number;
  seldom: boolean;
  presumed_off: boolean;
  resumed?: boolean;
  behind: number;
  via?: FreshVia;
  frozen?: boolean;
};

export type LinkSnapshot = {
  inScope: boolean;
  presumedOff: boolean;
  state: string;
  cause?: string;
  catching: FreshCatching;
  behind: number;
  resumed?: boolean;
  via?: FreshVia;
};

export type FreshSink = {
  onApp(span: AppFreshSpan): void;
  onStation(span: StationFreshSpan): void;
  armDeadline(ms: number): void;
  cancelDeadline(): void;
};

type TrackedStation = {
  station: string;
  trigger: FreshTrigger;
  t0Mono: number;
  t0Wall: number;
  presumedOff: boolean;
  wasNonFresh: boolean;
  verified: boolean;
  onlineMs?: number;
  talliedMs?: number;
  freshMs?: number;
  tries: number;
  backoffMs: number;
  seldom: boolean;
  resumed?: boolean;
  behind: number;
  via?: FreshVia;
  cause?: string;
  emitted: boolean;
};

type ActiveLook = {
  trigger: FreshTrigger;
  t0Mono: number;
  t0Wall: number;
  awayMs?: number;
  verifying: boolean;
  onlineMs?: number;
  talliedMs?: number;
  networkChanges: number;
  retries: number;
  regressions: number;
  stations: Map<string, TrackedStation>;
  stationsOff: number;
};

export function linkFreshness(state: string, catching: FreshCatching): FreshLinkState {
  // Always check link state before catching (handles cores where catching is not cleared on disconnect).
  if (state !== "online") return "down";
  if (catching === "checking") return "checking";
  if (catching === "behind") return "behind";
  return "fresh";
}

export class FreshWatch {
  readonly #sink: FreshSink;
  #shown = false;
  #coldDone = false;
  #links = new Map<string, LinkSnapshot>();
  #active: ActiveLook | null = null;
  // Web/native hosts can emit `client.wake` just before `client.focus(shown=true)`.
  #pendingWake: { awayMs: number; network: boolean; monoMs: number; wallMs: number } | null = null;
  // Stations that were presumed offline when a look began still get tracked independently so
  // Cloud stale-offline lag is quantified without stalling app.fresh.
  #offTracks = new Map<string, TrackedStation>();

  constructor(sink: FreshSink) {
    this.#sink = sink;
  }

  isActive(): boolean {
    return this.#active !== null;
  }

  isVerifying(): boolean {
    return this.#active?.verifying === true;
  }

  /** True when every in-scope, non-presumed-off station is currently online and caught up (decoupled from look/verifying state). */
  areActiveStationsFresh(): boolean {
    let any = false;
    for (const snap of this.#links.values()) {
      if (!snap.inScope || snap.presumedOff) continue;
      any = true;
      if (linkFreshness(snap.state, snap.catching) !== "fresh") return false;
    }
    return any;
  }

  isStationFresh(station: string): boolean {
    const snap = this.#links.get(station);
    if (!snap) return false;
    return linkFreshness(snap.state, snap.catching) === "fresh";
  }

  onShown(shown: boolean, monoMs: number, wallMs: number): void {
    const was = this.#shown;
    this.#shown = shown;
    if (shown && !was) {
      const pending = this.#pendingWake;
      this.#pendingWake = null;
      if (this.#coldDone && pending && monoMs - pending.monoMs <= 2_000) {
        const trigger: FreshTrigger = pending.network ? "network" : "foreground";
        this.#startLook(trigger, pending.monoMs, pending.wallMs, pending.awayMs > 0 ? pending.awayMs : undefined);
        return;
      }
      this.#maybeStartCold(monoMs, wallMs);
    } else if (!shown && was) {
      this.#pendingWake = null;
      if (this.#active) this.#finishLook("left", monoMs, wallMs, false);
      this.#finishOffTracks("left", monoMs, wallMs, false);
    }
  }

  onWake(awayMs: number, network: boolean, retry: boolean, monoMs: number, wallMs: number): void {
    if (!this.#shown) {
      if (!retry && (network || awayMs >= FRESH_AWAY_MS)) {
        this.#pendingWake = { awayMs, network, monoMs, wallMs };
      }
      return;
    }
    if (this.#active) {
      // Unhidden sleep (lid close / OS freeze) followed by a wake with away >= 3s: backfill the
      // prior look as left at pre-sleep time (marked frozen) before opening the new wake look.
      if (!retry && awayMs >= FRESH_AWAY_MS) {
        const leftAtMono = Math.max(this.#active.t0Mono, monoMs - awayMs);
        const leftAtWall = Math.max(this.#active.t0Wall, wallMs - awayMs);
        this.#finishLook("left", leftAtMono, leftAtWall, true);
        this.#finishOffTracks("left", leftAtMono, leftAtWall, true);
      } else {
        if (network) this.#active.networkChanges++;
        if (retry) this.#active.retries++;
        return;
      }
    }
    if (retry) {
      if (this.#anyScopeNonFresh()) this.#startLook("retry", monoMs, wallMs);
      return;
    }
    if (!network && awayMs < FRESH_AWAY_MS) return;
    const trigger: FreshTrigger = network ? "network" : "foreground";
    this.#startLook(trigger, monoMs, wallMs, awayMs > 0 ? awayMs : undefined);
  }

  onWorkspaceFocus(monoMs: number, wallMs: number): void {
    if (!this.#shown) return;
    // Do not cancel an in-progress look here: callers refresh `inScope` on all links first,
    // which emits `gone` for stations leaving scope and lets the look adjust without killing cold starts.
    if (this.#active) return;
    if (!this.#coldDone) {
      this.#maybeStartCold(monoMs, wallMs);
      return;
    }
    if (this.#anyScopeNonFresh()) this.#startLook("workspace", monoMs, wallMs);
  }

  onLink(station: string, snap: LinkSnapshot, monoMs: number, wallMs: number): void {
    const prev = this.#links.get(station);
    const prevFresh = prev ? linkFreshness(prev.state, prev.catching) : null;
    this.#links.set(station, { ...snap });
    const nextFresh = linkFreshness(snap.state, snap.catching);

    // Check independent presumed-offline tracker first.
    const offTrack = this.#offTracks.get(station);
    if (offTrack && !offTrack.emitted) {
      this.#updateTracked(offTrack, snap, monoMs);
      if (nextFresh === "fresh") {
        this.#emitStation(offTrack, "fresh", monoMs, wallMs, false);
        this.#offTracks.delete(station);
      }
    }

    if (!this.#shown) return;

    if (!this.#active) {
      if (!this.#coldDone && snap.inScope && !snap.presumedOff) {
        this.#maybeStartCold(monoMs, wallMs);
        return;
      }
      if (snap.inScope && !snap.presumedOff && prevFresh === "fresh" && nextFresh !== "fresh") {
        this.#startLook("drop", monoMs, wallMs);
      }
      return;
    }

    const look = this.#active;
    const tr = look.stations.get(station);
    if (!tr) {
      if (snap.inScope && snap.presumedOff) {
        if (!this.#offTracks.has(station)) {
          this.#offTracks.set(station, this.#makeTracked(station, look.trigger, look.t0Mono, look.t0Wall, true, snap, false));
          look.stationsOff++;
        }
      } else if (snap.inScope && !snap.presumedOff && nextFresh !== "fresh") {
        // Avoid double-tracking if this station was previously in #offTracks.
        this.#offTracks.delete(station);
        const added = this.#makeTracked(station, look.trigger, look.t0Mono, look.t0Wall, false, snap, false);
        added.wasNonFresh = true;
        look.stations.set(station, added);
        look.verifying = false;
      }
      return;
    }

    // Station left active scope or was determined presumed-offline mid-look: stop stalling app.fresh.
    if (!snap.inScope) {
      look.stations.delete(station);
      if (tr.wasNonFresh && !tr.emitted) this.#emitStation(tr, "gone", monoMs, wallMs, false);
      if (look.stations.size === 0) {
        this.#active = null;
        this.#sink.cancelDeadline();
      } else {
        this.#checkLookProgress(monoMs, wallMs);
      }
      return;
    }
    if (snap.presumedOff) {
      look.stations.delete(station);
      look.stationsOff++;
      tr.presumedOff = true;
      if (!this.#offTracks.has(station)) this.#offTracks.set(station, tr);
      if (look.stations.size === 0) {
        this.#active = null;
        this.#sink.cancelDeadline();
      } else {
        this.#checkLookProgress(monoMs, wallMs);
      }
      return;
    }

    const wasOnline = tr.onlineMs !== undefined;
    if (nextFresh !== "fresh") {
      if (look.verifying) look.verifying = false;
      if (wasOnline && nextFresh === "down") look.regressions++;
      tr.wasNonFresh = true;
    }
    this.#updateTracked(tr, snap, monoMs);
    if (tr.wasNonFresh && nextFresh === "fresh" && !tr.emitted) {
      this.#emitStation(tr, "fresh", monoMs, wallMs, false);
    }
    this.#checkLookProgress(monoMs, wallMs);
  }

  onTry(station: string): void {
    const tr = this.#active?.stations.get(station) ?? this.#offTracks.get(station);
    if (tr && !tr.emitted) tr.tries++;
  }

  onBackoff(station: string, waitMs: number, seldom: boolean): void {
    const tr = this.#active?.stations.get(station) ?? this.#offTracks.get(station);
    if (!tr || tr.emitted) return;
    tr.backoffMs += Math.max(0, Math.round(waitMs));
    if (seldom) tr.seldom = true;
  }

  onHeard(station: string, monoMs: number, wallMs: number): void {
    const look = this.#active;
    if (!look || !look.verifying) return;
    const tr = look.stations.get(station);
    if (!tr) return;
    tr.verified = true;
    for (const s of look.stations.values()) {
      if (!s.verified) return;
    }
    this.#finishLook("held", monoMs, wallMs, false);
  }

  onDeadline(monoMs: number, wallMs: number): void {
    if (this.#active) this.#finishLook("timeout", monoMs, wallMs, false);
    this.#finishOffTracks("timeout", monoMs, wallMs, false);
  }

  #maybeStartCold(monoMs: number, wallMs: number): void {
    if (this.#coldDone || !this.#shown || this.#active) return;
    const scope = this.#scopeStations();
    if (scope.active.length === 0) return;
    this.#coldDone = true;
    if (scope.active.every(([, snap]) => linkFreshness(snap.state, snap.catching) === "fresh")) return;
    this.#startLook("cold", monoMs, wallMs);
  }

  #scopeStations(): { active: [string, LinkSnapshot][]; off: [string, LinkSnapshot][] } {
    const active: [string, LinkSnapshot][] = [];
    const off: [string, LinkSnapshot][] = [];
    for (const [st, snap] of this.#links) {
      if (!snap.inScope) continue;
      if (snap.presumedOff) off.push([st, snap]);
      else active.push([st, snap]);
    }
    return { active, off };
  }

  #anyScopeNonFresh(): boolean {
    const { active } = this.#scopeStations();
    return active.some(([, snap]) => linkFreshness(snap.state, snap.catching) !== "fresh");
  }

  #makeTracked(
    station: string,
    trigger: FreshTrigger,
    t0Mono: number,
    t0Wall: number,
    presumedOff: boolean,
    snap: LinkSnapshot,
    verifying: boolean,
  ): TrackedStation {
    const f = linkFreshness(snap.state, snap.catching);
    return {
      station,
      trigger,
      t0Mono,
      t0Wall,
      presumedOff,
      wasNonFresh: f !== "fresh",
      verified: false,
      onlineMs: !verifying && f !== "down" ? 0 : undefined,
      talliedMs: !verifying && (f === "behind" || f === "fresh") ? 0 : undefined,
      freshMs: !verifying && f === "fresh" ? 0 : undefined,
      tries: 0,
      backoffMs: 0,
      seldom: false,
      resumed: snap.resumed,
      behind: snap.behind,
      via: snap.via,
      cause: snap.cause,
      emitted: false,
    };
  }

  #updateTracked(tr: TrackedStation, snap: LinkSnapshot, monoMs: number): void {
    const elapsed = Math.max(0, Math.round(monoMs - tr.t0Mono));
    const f = linkFreshness(snap.state, snap.catching);
    if (snap.resumed !== undefined) tr.resumed = snap.resumed;
    if (snap.via !== undefined) tr.via = snap.via;
    if (snap.cause !== undefined) tr.cause = snap.cause;
    if (snap.behind > tr.behind) tr.behind = snap.behind;
    if (f !== "down" && tr.onlineMs === undefined) tr.onlineMs = elapsed;
    if ((f === "behind" || f === "fresh") && tr.talliedMs === undefined) tr.talliedMs = elapsed;
    if (f === "fresh" && tr.freshMs === undefined) tr.freshMs = elapsed;
  }

  #startLook(trigger: FreshTrigger, monoMs: number, wallMs: number, awayMs?: number): void {
    const { active, off } = this.#scopeStations();
    if (active.length === 0) return;
    const allFresh = active.every(([, snap]) => linkFreshness(snap.state, snap.catching) === "fresh");
    const verifying = allFresh && (trigger === "foreground" || trigger === "network");
    if (allFresh && !verifying) return;
    const stations = new Map<string, TrackedStation>();
    for (const [st, snap] of active) {
      stations.set(st, this.#makeTracked(st, trigger, monoMs, wallMs, false, snap, verifying));
    }
    for (const [st, snap] of off) {
      if (!this.#offTracks.has(st)) {
        this.#offTracks.set(st, this.#makeTracked(st, trigger, monoMs, wallMs, true, snap, false));
      }
    }
    this.#active = {
      trigger,
      t0Mono: monoMs,
      t0Wall: wallMs,
      awayMs,
      verifying,
      networkChanges: 0,
      retries: 0,
      regressions: 0,
      stations,
      stationsOff: off.length,
    };
    this.#sink.armDeadline(FRESH_WATCH_MS);
  }

  #checkLookProgress(monoMs: number, wallMs: number): void {
    const look = this.#active;
    if (!look || look.verifying) return;
    const elapsed = Math.max(0, Math.round(monoMs - look.t0Mono));
    let allOnline = true;
    let allTallied = true;
    let allFresh = true;
    for (const [st] of look.stations) {
      const snap = this.#links.get(st);
      const f = snap ? linkFreshness(snap.state, snap.catching) : "down";
      if (f === "down") allOnline = false;
      if (f === "down" || f === "checking") allTallied = false;
      if (f !== "fresh") allFresh = false;
    }
    if (allOnline && look.onlineMs === undefined) look.onlineMs = elapsed;
    if (allTallied && look.talliedMs === undefined) look.talliedMs = elapsed;
    if (allFresh) this.#finishLook("fresh", monoMs, wallMs, false);
  }

  #currentStage(look: ActiveLook): FreshStage {
    if (look.verifying) return "verify";
    let hasDown = false;
    let hasChecking = false;
    for (const [st] of look.stations) {
      const snap = this.#links.get(st);
      const f = snap ? linkFreshness(snap.state, snap.catching) : "down";
      if (f === "down") hasDown = true;
      else if (f === "checking") hasChecking = true;
    }
    if (hasDown) return "connect";
    if (hasChecking) return "tally";
    return "catch";
  }

  #stationStage(st: string): FreshStage {
    const snap = this.#links.get(st);
    const f = snap ? linkFreshness(snap.state, snap.catching) : "down";
    if (f === "down") return "connect";
    if (f === "checking") return "tally";
    return "catch";
  }

  #isFrozen(t0Mono: number, t0Wall: number, monoMs: number, wallMs: number, crossedSleepWake: boolean): boolean {
    if (crossedSleepWake) return true;
    const monoDelta = monoMs - t0Mono;
    const wallDelta = wallMs - t0Wall;
    return Math.abs(wallDelta - monoDelta) > FRESH_FREEZE_DRIFT_MS;
  }

  #emitStation(
    tr: TrackedStation,
    end: StationFreshSpan["end"],
    monoMs: number,
    wallMs: number,
    crossedSleepWake: boolean,
  ): void {
    if (tr.emitted) return;
    tr.emitted = true;
    const staleMs = Math.max(0, Math.round(monoMs - tr.t0Mono));
    const frozen = this.#isFrozen(tr.t0Mono, tr.t0Wall, monoMs, wallMs, crossedSleepWake);
    const span: StationFreshSpan = {
      station: tr.station,
      trigger: tr.trigger,
      end,
      stale_ms: staleMs,
      tries: tr.tries,
      backoff_ms: tr.backoffMs,
      seldom: tr.seldom,
      presumed_off: tr.presumedOff,
      behind: tr.behind,
    };
    if (end !== "fresh") span.stage = this.#stationStage(tr.station);
    if (end !== "fresh" && span.stage === "connect" && tr.cause) span.cause = tr.cause;
    if (tr.onlineMs !== undefined) span.online_ms = tr.onlineMs;
    if (tr.talliedMs !== undefined) span.tallied_ms = tr.talliedMs;
    if (end === "fresh") span.fresh_ms = tr.freshMs ?? staleMs;
    if (tr.resumed !== undefined) span.resumed = tr.resumed;
    if (tr.via !== undefined) span.via = tr.via;
    if (frozen) span.frozen = true;
    this.#sink.onStation(span);
  }

  #finishLook(outcome: FreshOutcome, monoMs: number, wallMs: number, crossedSleepWake: boolean): void {
    const look = this.#active;
    if (!look) return;
    this.#active = null;
    this.#sink.cancelDeadline();
    const staleMs = Math.max(0, Math.round(monoMs - look.t0Mono));
    const frozen = this.#isFrozen(look.t0Mono, look.t0Wall, monoMs, wallMs, crossedSleepWake);
    const span: AppFreshSpan = {
      trigger: look.trigger,
      outcome,
      stale_ms: staleMs,
      stations: look.stations.size,
      stations_off: look.stationsOff,
    };
    if (outcome === "held") {
      span.verified_ms = staleMs;
    } else if (outcome === "fresh") {
      span.online_ms = look.onlineMs ?? staleMs;
      span.tallied_ms = look.talliedMs ?? staleMs;
      span.fresh_ms = staleMs;
    } else {
      span.stage = this.#currentStage(look);
      if (look.onlineMs !== undefined) span.online_ms = look.onlineMs;
      if (look.talliedMs !== undefined) span.tallied_ms = look.talliedMs;
    }
    if (look.awayMs !== undefined) span.away_ms = look.awayMs;
    if (look.networkChanges > 0) span.network_changes = look.networkChanges;
    if (look.retries > 0) span.retries = look.retries;
    if (look.regressions > 0) span.regressions = look.regressions;
    if (frozen) span.frozen = true;
    this.#sink.onApp(span);

    if (outcome === "left" || outcome === "timeout") {
      for (const tr of look.stations.values()) {
        if (!tr.emitted && tr.wasNonFresh) {
          this.#emitStation(tr, outcome, monoMs, wallMs, crossedSleepWake);
        }
      }
    }
  }

  #finishOffTracks(end: "left" | "timeout", monoMs: number, wallMs: number, crossedSleepWake: boolean): void {
    for (const [st, tr] of this.#offTracks) {
      if (!tr.emitted && (tr.tries > 0 || tr.seldom)) {
        this.#emitStation(tr, end, monoMs, wallMs, crossedSleepWake);
      }
      this.#offTracks.delete(st);
    }
  }
}
