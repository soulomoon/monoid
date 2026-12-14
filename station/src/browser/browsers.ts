// Each chat's own environment in the station's browser ("A chat's own environment"): one
// Chrome for the station (browser.ts), and in it a browser context per chat, made over DevTools when the chat's agent
// first asks for the browser. A context is kept in memory only, as Chrome keeps one it is asked to make: no cookie of a
// chat is written to the station's disk, and none of another chat's reaches it (the gate on its agent's connection,
// gate.ts). What a chat is signed in to comes from the vault ( 登录态): a sign-in granted is put into its
// context (signins.ts) and taken out again when its grant ends, its cookies as they were then given back to the vault.
// The context goes when its chat is archived or deleted, and with Chrome when Chrome ends (idle, a crash): a chat asking
// again then has a new one, its sign-ins still granted put in again. The default context is the station's own, for the
// tabs it opens itself (a login's page), no chat's. Where Farview is a chat's browser (farview.ts
// `activeFor`: the station's config, or its agent's choice; `useFarview`), its sign-ins, tabs and sign-in form are its
// Farview's instead.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HelperApp } from "../helper/app.ts";
import { Fibers } from "../ops/fibers.ts";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";
import { type BrowserOptions, type BrowserStatus, StationBrowser } from "./browser.ts";
import type { Cdp } from "./cdp.ts";
import type { GateParts } from "./gate.ts";
import { type Authenticators, sitePasskeys } from "./passkeys.ts";
import { type CookieParam, type SignInInstallReport, type SignedIn, expired, keptOf, partitionLiveCookies, siteCookies, sitesOverlap, stateOf } from "./signins.ts";
import type { FarviewTabs } from "./farview.ts";
import { type SignInForm, TabForm } from "./signin-form.ts";
import type { TabInfo } from "./tabs.ts";

const RETRY_FIRST_MS = 250;
const RETRY_MAX_MS = 30_000;
const CHROME_DISPOSE_AFTER = 3;
const REVOKED_PENDING_MAX = 1024;

export type BrowsersOptions = BrowserOptions & {
  /// When true, persisted `contexts.json` sign-ins wait for `reconcileSignIns` (Keeper reconciliation after startup or
  /// handover) before publishing resumed browser tabs or handing out contexts.
  awaitReconcile?: boolean;
};

/// A sign-in taken out of a chat's context as its grant ended: its cookies (and passkeys) as they were then (the site may
/// have given new ones since), as the vault keeps them (signins.ts `keptOf`), for it to keep (secrets.ts `renewed`).
export type TakenOut = (session: string, request: string, cookies: string, workspace?: string) => void;

/// Each chat's context in the Chrome that runs, kept beside it (<data>/browser/contexts.json) so the next station
/// process takes them up with the browser: Chrome's DevTools address (which Chrome they are of) and, by session, its
/// context.
type Kept = { ws: string; contexts: Record<string, string>; signedIn?: Record<string, SignedIn[]> };

function parseKept(v: unknown): Kept | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.ws !== "string") return null;
  if (o.contexts === null || typeof o.contexts !== "object" || Array.isArray(o.contexts)) return null;
  const contexts: Record<string, string> = {};
  for (const [k, val] of Object.entries(o.contexts as Record<string, unknown>)) {
    if (typeof val !== "string" || val === "") return null;
    contexts[k] = val;
  }
  if (o.signedIn === undefined) return { ws: o.ws, contexts };
  if (o.signedIn === null || typeof o.signedIn !== "object" || Array.isArray(o.signedIn)) return null;
  const signedIn: Record<string, SignedIn[]> = {};
  for (const [session, rawList] of Object.entries(o.signedIn as Record<string, unknown>)) {
    if (!Array.isArray(rawList)) return null;
    const list: SignedIn[] = [];
    for (const item of rawList) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
      const x = item as Record<string, unknown>;
      if (typeof x.request !== "string" || x.request === "") return null;
      if (!Array.isArray(x.sites) || !x.sites.every((s) => typeof s === "string" && s !== "")) return null;
      if (typeof x.until !== "number" || !Number.isFinite(x.until)) return null;
      if (x.workspace !== undefined && typeof x.workspace !== "string") return null;
      if (x.engine !== undefined && x.engine !== "chrome" && x.engine !== "farview") return null;
      if (x.revoked !== undefined && x.revoked !== true) return null;
      list.push({
        request: x.request,
        sites: [...(x.sites as string[])],
        until: x.until,
        ...(x.workspace === undefined ? {} : { workspace: x.workspace }),
        ...(x.engine === undefined ? {} : { engine: x.engine }),
        ...(x.revoked === true ? { revoked: true as const } : {}),
      });
    }
    signedIn[session] = list;
  }
  return { ws: o.ws, contexts, signedIn };
}

export class Browsers {
  /// The station's one Chrome; its default context the station's own.
  readonly station: StationBrowser;
  readonly #dir: string;
  readonly #fibers: Fibers;
  /// Each chat's context, by session, in the Chrome at `#ws`.
  #contexts = new Map<string, string>();
  #ws: string | null = null;
  #file: PrivateFile | null = null;
  /// Contexts being made, by session: asked again meanwhile, the same one.
  readonly #making = new Map<string, Promise<string>>();
  /// The sign-ins put into each chat's context and not taken out yet, by session; their timers by request.
  readonly #signedIn = new Map<string, SignedIn[]>();
  readonly #timers = new Map<string, () => void>();
  #takenOut: TakenOut = () => {};
  /// A chat's context made anew (Chrome started again): its sign-ins still granted are to be put in again.
  #fresh: (session: string) => void = () => {};
  /// A chat's context taken up from the station process before (its passkeys went with that process's connection):
  /// the passkeys of its sign-ins still granted are to be put in again.
  #resumed: (session: string) => void = () => {};
  #used: (session: string, host: string) => void = () => {};
  #agentAct: (session: string, target: string, method: string) => string | null = () => null;
  #stopped: (session: string) => void = () => {};
  #crashed: (session: string, tab: { url: string; status: string }) => void = () => {};
  /// The chats' Farview, where the config makes it their browser.
  #farview: FarviewTabs | null = null;
  /// Startup reconciliation gate (Keeper vs persisted `contexts.json`).
  readonly #reconciled: Promise<void>;
  #resolveReconcile: () => void = () => {};
  #reconcileDone = false;
  /// In-flight pre-publication cleanup during `StationBrowser.#take`.
  #chromeTaking: Promise<void> | null = null;
  /// Per-session serialization queue for sign-in, expiry, revocation, and pre-publication cleanup.
  readonly #queues = new Map<string, Promise<void>>();
  readonly #inSerialize = new AsyncLocalStorage<Set<string>>();
  /// Requests revoked before/during an async `signIn` call (keyed by `${session}\0${request}`).
  readonly #revokedPending = new Set<string>();
  /// Bounded exponential backoff retry state for sessions with transient cleanup errors.
  readonly #retryTimers = new Map<string, () => void>();
  readonly #retryAttempts = new Map<string, number>();
  readonly #isolated = new Set<string>();
  readonly #isolateListeners = new Set<(session: string) => void>();
  /// Non-null when an existing `contexts.json` could not be read or parsed at startup; refuses publish/overwrite until readable.
  #readError: string | null = null;
  #lastIsActive: ((session: string, request: string) => boolean) | null = null;
  #closed = false;

  constructor(o: BrowsersOptions) {
    this.#dir = o.dir;
    this.#fibers = new Fibers("browsers", o.clock);
    if (o.awaitReconcile) {
      this.#reconciled = new Promise<void>((resolve) => {
        this.#resolveReconcile = () => {
          this.#reconcileDone = true;
          resolve();
        };
      });
    } else {
      this.#reconcileDone = true;
      this.#reconciled = Promise.resolve();
    }
    this.station = new StationBrowser({
      ...o,
      contextOwner: (ctx) => this.#ownerOf(ctx),
      usedTab: (session, target) => this.used(session, target),
      crashedTab: (session, tab) => this.#crashed(session, tab),
      beforePublish: (up) => this.#beforeChromePublish(up),
    });
    const kept = this.#read();
    if (kept !== null) this.#applyKept(kept);
  }

  #applyKept(kept: Kept) {
    this.#ws = kept.ws;
    this.#contexts = new Map(Object.entries(kept.contexts));
    this.#signedIn.clear();
    for (const stop of this.#timers.values()) stop();
    this.#timers.clear();
    for (const [session, all] of Object.entries(kept.signedIn ?? {})) {
      this.#signedIn.set(session, all);
      for (const x of all) this.#arm(session, x);
    }
  }

  /// Ensures `contexts.json` was read cleanly (re-trying if startup hit a transient read/parse error).
  /// Never overwrites an unreadable ledger; once readable again, reloads and re-applies reconciliation fail-closed.
  async #ensureReadable(): Promise<void> {
    if (this.#readError === null) return;
    const kept = this.#read();
    if (this.#readError !== null) {
      throw new Error(`the browser sign-in ledger (contexts.json) could not be read (${this.#readError}); check file permissions or remove the damaged contexts.json after clearing browser profiles and retry`);
    }
    if (kept !== null) {
      this.#applyKept(kept);
      if (this.#lastIsActive !== null) {
        let changed = false;
        for (const [session, list] of this.#signedIn) {
          for (const x of list) {
            if (x.revoked) continue;
            let active = false;
            try {
              active = this.#lastIsActive(session, x.request);
            } catch {
              active = false;
            }
            if (!active) {
              x.revoked = true;
              this.#disarm(x.request, x.engine);
              changed = true;
            }
          }
        }
        if (changed) await this.#writeDurable();
      }
    }
  }

  #timerKey(request: string, engine?: "chrome" | "farview"): string {
    return `${request}\0${engine ?? ""}`;
  }

  #disarm(request: string, engine?: "chrome" | "farview") {
    if (engine !== undefined) {
      const k = this.#timerKey(request, engine);
      this.#timers.get(k)?.();
      this.#timers.delete(k);
      return;
    }
    for (const k of [...this.#timers.keys()]) {
      if (k.startsWith(`${request}\0`)) {
        this.#timers.get(k)?.();
        this.#timers.delete(k);
      }
    }
  }

  /// A timer for sign-in `x` of `session`, at its end.
  #arm(session: string, x: SignedIn) {
    const key = this.#timerKey(x.request, x.engine);
    this.#timers.get(key)?.();
    if (x.revoked) {
      this.#timers.delete(key);
      return;
    }
    this.#timers.set(key, this.#inSerialize.exit(() => this.#fibers.after(Math.max(0, x.until * 1000 - this.#fibers.now()), () => {
      this.#timers.delete(key);
      void this.#due(session).catch((e) => log.warn("browser", "a sign-in could not be taken out", { session, error: (e as Error).message }));
    })));
  }

  /// The chats' Farview (browser/module.ts): while its config is active, the chats' tabs and sign-ins are there.
  useFarview(f: FarviewTabs) {
    this.#farview = f;
    f.setBeforePublish(
      (session, host) => this.#beforeFarviewPublish(session, host.agent),
      (session) => this.#beforeFarviewStart(session),
    );
    if (this.#reconcileDone && this.#readError === null) {
      for (const session of [...this.#signedIn.keys()]) {
        if (this.#hasDirty(session, "farview")) {
          void this.#clean(session).catch((e) =>
            log.warn("browser", "pending Farview sign-in cleanup failed after Farview attached", { session, error: (e as Error).message }),
          );
        }
      }
    }
  }

  /// Registers a listener called immediately whenever `session` must be isolated fail-closed (e.g. closing active
  /// DevTools proxy WebSockets when a revoked sign-in could not be cleared from its running context).
  onIsolate(f: (session: string) => void): () => void {
    this.#isolateListeners.add(f);
    return () => this.#isolateListeners.delete(f);
  }

  #isolate(session: string) {
    this.#isolated.add(session);
    const ctx = this.#contexts.get(session);
    if (ctx !== undefined) this.station.isolateContext(ctx);
    for (const f of [...this.#isolateListeners]) {
      try { f(session); } catch {}
    }
  }

  #clearIsolation(session: string) {
    this.#clearRetry(session);
    if (this.#isolated.delete(session)) {
      const ctx = this.#contexts.get(session);
      if (ctx !== undefined) this.station.restoreContext(ctx);
    }
  }

  #matchesEngine(x: SignedIn, engine: "chrome" | "farview"): boolean {
    return x.engine === undefined ? true : x.engine === engine;
  }

  #isDirty(x: SignedIn, now: number): boolean {
    return x.revoked === true || x.until <= now;
  }

  #hasSignedIn(session: string, engine?: "chrome" | "farview"): boolean {
    const list = this.#signedIn.get(session);
    if (!list || list.length === 0) return false;
    return engine === undefined ? true : list.some((x) => this.#matchesEngine(x, engine));
  }

  #anySignedIn(engine: "chrome" | "farview"): boolean {
    for (const session of this.#signedIn.keys()) if (this.#hasSignedIn(session, engine)) return true;
    return false;
  }

  #hasDirty(session: string, engine?: "chrome" | "farview"): boolean {
    const now = this.#fibers.now() / 1000;
    const list = this.#signedIn.get(session);
    if (!list || list.length === 0) return false;
    return list.some((x) => this.#isDirty(x, now) && (engine === undefined || this.#matchesEngine(x, engine)));
  }

  #serialize<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const held = this.#inSerialize.getStore();
    if (held?.has(session)) return fn();
    const prev = this.#queues.get(session) ?? Promise.resolve();
    const nextHeld = new Set(held);
    nextHeld.add(session);
    const run = prev.catch(() => {}).then(() => this.#inSerialize.run(nextHeld, fn));
    const tail = run.then(() => {}, () => {});
    this.#queues.set(session, tail);
    void tail.finally(() => {
      if (this.#queues.get(session) === tail) this.#queues.delete(session);
    });
    return run;
  }

  /// Resolves once all currently queued sign-in / revocation operations for `session` have settled.
  async whenIdle(session: string): Promise<void> {
    while (true) {
      const pending = this.#queues.get(session);
      if (pending === undefined) return;
      await pending;
    }
  }

  #removeSignedIn(session: string, x: SignedIn) {
    const cur = this.#signedIn.get(session);
    if (cur === undefined) return;
    const next = cur.filter((y) => y !== x);
    if (next.length === 0) this.#signedIn.delete(session);
    else this.#signedIn.set(session, next);
    this.#disarm(x.request, x.engine);
  }

  #markEngineCleaned(session: string, x: SignedIn, cleanedEngine: "chrome" | "farview") {
    if (x.engine === cleanedEngine) {
      this.#removeSignedIn(session, x);
      return;
    }
    if (x.engine === undefined) {
      const other: "chrome" | "farview" = cleanedEngine === "chrome" ? "farview" : "chrome";
      // Always retain legacy engine-agnostic entries on the Farview side even if `useFarview` has not attached yet
      // (production Browser.layer starts Chrome resume before BrowserLive registers Farview).
      const otherPossible = other === "farview" ? true : this.#contexts.has(session);
      if (!otherPossible) {
        this.#removeSignedIn(session, x);
        return;
      }
      this.#disarm(x.request, undefined);
      x.engine = other;
      this.#arm(session, x);
    }
  }

  #clearChromeSignedIn() {
    for (const [session, list] of [...this.#signedIn]) {
      const keep: SignedIn[] = [];
      for (const x of list) {
        if (x.engine === "chrome") {
          this.#disarm(x.request, "chrome");
        } else if (x.engine === undefined) {
          // Preserve legacy engine-undefined entries as Farview regardless of registration order.
          this.#disarm(x.request, undefined);
          x.engine = "farview";
          this.#arm(session, x);
          keep.push(x);
        } else {
          keep.push(x);
        }
      }
      if (keep.length === 0) this.#signedIn.delete(session);
      else this.#signedIn.set(session, keep);
      if (!this.#hasDirty(session)) this.#clearIsolation(session);
    }
  }

  #clearRetry(session: string) {
    this.#retryTimers.get(session)?.();
    this.#retryTimers.delete(session);
    this.#retryAttempts.delete(session);
  }

  #scheduleRetry(session: string) {
    if (this.#closed || this.#retryTimers.has(session)) return;
    const attempts = Math.max(1, this.#retryAttempts.get(session) ?? 1);
    const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (attempts - 1));
    this.#retryTimers.set(session, this.#inSerialize.exit(() => this.#fibers.after(delay, () => {
      this.#retryTimers.delete(session);
      if (this.#closed) return;
      void this.#clean(session).catch((e) => log.warn("browser", "retrying sign-in removal failed", { session, error: (e as Error).message }));
    })));
  }

  /// Immediately revokes an active sign-in (removes cookies/passkeys without returning renewals).
  async revokeSignIn(session: string, request: string): Promise<void> {
    const key = `${session}\0${request}`;
    this.#revokedPending.add(key);
    if (this.#revokedPending.size > REVOKED_PENDING_MAX) {
      const oldest = this.#revokedPending.values().next().value;
      if (oldest !== undefined) this.#revokedPending.delete(oldest);
    }
    this.#disarm(request);
    await this.#serialize(session, async () => {
      const matches = (this.#signedIn.get(session) ?? []).filter((y) => y.request === request);
      if (matches.length === 0) return;
      for (const x of matches) x.revoked = true;
      await this.#writeDurable().catch((e) =>
        log.warn("browser", "failed to persist sign-in revocation; continuing fail-closed", { session, request, error: (e as Error).message }),
      );
      await this.#cleanSessionLocked(session);
    });
  }

  /// Reconciles all persisted `contexts.json` sign-ins against the live `Keeper` after startup or handover.
  /// Entries without an active grant are marked revoked and stripped without returning cookie renewals.
  async reconcileSignIns(isActive: (session: string, request: string) => boolean): Promise<void> {
    this.#lastIsActive = isActive;
    let changed = false;
    let writeErr: unknown = null;
    try {
      if (this.#readError !== null) {
        const kept = this.#read();
        if (this.#readError !== null) {
          throw new Error(`the browser sign-in ledger (contexts.json) could not be read: ${this.#readError}`);
        }
        if (kept !== null) this.#applyKept(kept);
      }
      for (const [session, list] of this.#signedIn) {
        for (const x of list) {
          if (x.revoked) continue;
          let active = false;
          try {
            active = isActive(session, x.request);
          } catch (e) {
            log.warn("browser", "failed to check sign-in grant during reconcile; treating as revoked", { session, request: x.request, error: (e as Error).message });
            active = false;
          }
          if (!active) {
            x.revoked = true;
            this.#disarm(x.request, x.engine);
            changed = true;
          }
        }
      }
      if (changed) {
        try {
          await this.#writeDurable();
        } catch (e) {
          writeErr = e;
          log.warn("browser", "failed to persist reconciled sign-in revocations; continuing fail-closed", { error: (e as Error).message });
        }
      }
    } finally {
      // Always unblock any `beforePublish` wait BEFORE running cleanup so Chrome/Farview resume never deadlocks.
      this.#resolveReconcile();
    }
    if (this.#chromeTaking !== null) await this.#chromeTaking.catch(() => {});
    for (const session of [...this.#signedIn.keys()]) {
      if (!this.#hasDirty(session)) continue;
      await this.#clean(session).catch((e) =>
        log.warn("browser", "reconciled sign-in could not be removed immediately; retrying", { session, error: (e as Error).message }),
      );
    }
    if (writeErr !== null) throw writeErr;
  }

  async #beforeChromePublish(up: { ws: string; cdp: Cdp; keys: Authenticators }): Promise<void> {
    const work = (async () => {
      await this.#ensureReadable();
      if (up.ws !== this.#ws) {
        // Another Chrome than the one the contexts were made in: Chrome contexts and Chrome sign-ins went with it,
        // while any Farview (or legacy engine-agnostic) sign-ins stay tracked independently.
        this.#ws = up.ws;
        for (const oldCtx of this.#contexts.values()) this.station.restoreContext(oldCtx);
        this.#contexts.clear();
        this.#clearChromeSignedIn();
        this.#write();
        return;
      }
      if (!this.#reconcileDone && this.#anySignedIn("chrome")) await this.#reconciled;
      if (this.#closed) return;
      for (const session of [...this.#signedIn.keys()]) {
        if (!this.#hasDirty(session, "chrome")) continue;
        await this.#serialize(session, () =>
          this.#cleanSessionLocked(session, { engine: "chrome", chrome: { cdp: up.cdp, keys: up.keys }, disposeOnFail: true }),
        );
      }
    })();
    this.#chromeTaking = work;
    try {
      await work;
    } finally {
      if (this.#chromeTaking === work) this.#chromeTaking = null;
    }
  }

  async #beforeFarviewStart(session: string): Promise<void> {
    if (!this.#reconcileDone && (this.#readError !== null || this.#hasSignedIn(session, "farview"))) await this.#reconciled;
    if (this.#closed) throw new Error("The station is stopping.");
    await this.#ensureReadable();
    if (!this.#hasDirty(session, "farview") && !this.#isolated.has(session)) return;
    await this.#serialize(session, () => this.#cleanSessionLocked(session, { engine: "farview", escalate: false }));
    if (this.#hasDirty(session, "farview")) {
      throw new Error("a revoked or ended sign-in could not be removed from this chat's Farview profile");
    }
  }

  async #beforeFarviewPublish(session: string, agent: number): Promise<void> {
    if (!this.#reconcileDone && (this.#readError !== null || this.#hasSignedIn(session, "farview"))) await this.#reconciled;
    if (this.#closed) throw new Error("The station is stopping.");
    await this.#ensureReadable();
    if (!this.#hasDirty(session, "farview")) return;
    await this.#serialize(session, () => this.#cleanSessionLocked(session, { engine: "farview", farviewAgent: agent }));
    if (this.#hasDirty(session, "farview")) {
      throw new Error("a revoked or ended sign-in could not be removed from this chat's Farview profile");
    }
  }

  async #ensureClean(session: string, engine: "chrome" | "farview"): Promise<void> {
    if (!this.#reconcileDone && (this.#readError !== null || this.#hasSignedIn(session, engine))) await this.#reconciled;
    if (this.#closed) throw new Error("The station is stopping.");
    await this.#ensureReadable();
    if (this.#hasDirty(session, engine) || this.#isolated.has(session)) {
      await this.#serialize(session, () => this.#cleanSessionLocked(session, { engine, escalate: false }));
    }
    if (this.#hasDirty(session, engine)) {
      throw new Error("a revoked or ended sign-in could not be removed from this chat's browser yet");
    }
  }

  /// macOS still.fail Helper for hardware H.264 browser encoding (`frames.encode`).
  useHelper(helper: HelperApp | null) {
    this.station.useHelper(helper);
  }

  /// The chats' Farview where it is `session`'s chat's browser (farview.ts `activeFor`: the config's, or its agent's
  /// choice), else null: its Chrome context.
  #fv(session: string): FarviewTabs | null {
    return this.#farview?.activeFor(session) ? this.#farview : null;
  }

  /// Whether `session`'s chat uses Farview rather than Chrome.
  isFarview(session: string): boolean {
    return this.#fv(session) !== null;
  }

  /// Hears each sign-in taken out of a chat's context, with its cookies as they were.
  onTakenOut(f: TakenOut) {
    this.#takenOut = f;
  }

  /// Hears each chat whose context was made anew, to put its sign-ins still granted in again.
  onFresh(f: (session: string) => void) {
    this.#fresh = f;
  }

  /// Hears each chat whose context was taken up from the station process before, to put its passkeys in again.
  onResumed(f: (session: string) => void) {
    this.#resumed = f;
  }

  /// A person or agent deliberately used a site in this chat's browser.
  onUsed(f: (session: string, host: string) => void) { this.#used = f; }

  /// An agent operated a tab of its chat's browser over DevTools (`Gate`).
  onAgentAct(f: (session: string, target: string, method: string) => string | null) { this.#agentAct = f; }

  /// `session`'s browser context was stopped or closed.
  onStopped(f: (session: string) => void) { this.#stopped = f; }

  /// A tab of `session`'s crashed (its renderer killed, by the kernel for memory too).
  onCrashed(f: (session: string, tab: { url: string; status: string }) => void) { this.#crashed = f; }

  used(session: string, target: string, url?: string) {
    const address = url ?? this.tabs(session).find((t) => t.id === target)?.url;
    if (!address) return;
    try { this.#used(session, new URL(address).hostname.toLowerCase()); } catch { /* not a site */ }
  }

  /// Extend the browser's removal timer without putting old cookies back over the current ones.
  extendSignIn(session: string, request: string, until: number) {
    const now = this.#fibers.now() / 1000;
    const matches = (this.#signedIn.get(session) ?? []).filter((y) => y.request === request && !y.revoked && y.until > now);
    if (matches.length === 0) return;
    for (const x of matches) {
      x.until = until;
      this.#arm(session, x);
    }
    this.#write();
  }

  /// Takes up the Chrome an earlier station process left running, with the chats' contexts in it.
  async resume(): Promise<void> {
    await this.#inSerialize.exit(() => this.station.resume());
    if (this.station.status().running && this.#reconcileDone && this.#readError === null) this.passkeysAgain();
  }

  /// Each chat with sign-ins in its context: their passkeys asked to be put in again (`onResumed`).
  passkeysAgain() {
    for (const session of this.#signedIn.keys()) if (this.#contexts.has(session) && !this.#isolated.has(session)) this.#resumed(session);
  }

  /// The passkeys of a sign-in still granted put into `session`'s chat's context again (its cookies are there still), if
  /// the browser runs with it. When `request` is supplied, only installs passkeys if `(session, request, engine)` is
  /// actively tracked in `#signedIn` (never creating untracked passkeys for failed/unregistered/revoked grants).
  async passkeysIn(session: string, d: { request?: string; sites: string[]; cookies: string }): Promise<void> {
    const passkeys = sitePasskeys(stateOf(d.cookies).passkeys, d.sites);
    if (passkeys.length === 0) return;
    await this.#serialize(session, async () => {
      if (this.#readError !== null || this.#isolated.has(session)) return;
      const fv = this.#fv(session);
      const engine: "chrome" | "farview" = fv !== null ? "farview" : "chrome";
      if (d.request !== undefined) {
        const now = this.#fibers.now() / 1000;
        const tracked = (this.#signedIn.get(session) ?? []).some(
          (x) => x.request === d.request && !this.#isDirty(x, now) && this.#matchesEngine(x, engine),
        );
        if (!tracked) return;
      }
      if (fv !== null) {
        // (its profile keeps them on disk: put in again only where its tab runs, no host started for it)
        if (fv.status(session).running) await fv.putPasskeys(session, passkeys);
        return;
      }
      const ctx = this.#contexts.get(session);
      if (ctx === undefined || !this.station.status().running) return;
      await (await this.station.passkeys()).put(ctx, passkeys);
    });
  }

  /// The session whose chat's context `ctx` is.
  #ownerOf(ctx: string | undefined): string | undefined {
    if (ctx === undefined) return undefined;
    for (const [session, c] of this.#contexts) if (c === ctx) return session;
    return undefined;
  }

  /// `session`'s chat's context in the browser (started if it is not running), made if it has none there.
  async context(session: string): Promise<string> {
    await this.#ensureReadable();
    const status = await this.#inSerialize.exit(() => this.station.endpoint());
    const ws = status.ws ?? "";
    if (ws !== this.#ws) {
      // Another Chrome than the one the contexts were made in: theirs went with it, the Chrome sign-ins in them too
      // (those still granted are put in again as each chat's context is made anew; Farview sign-ins stay intact).
      this.#ws = ws;
      for (const oldCtx of this.#contexts.values()) this.station.restoreContext(oldCtx);
      this.#contexts.clear();
      this.#clearChromeSignedIn();
      this.#write();
    }
    const had = this.#contexts.get(session);
    if (had !== undefined) return had;
    const making = this.#making.get(session);
    if (making) return making;
    const made = (async () => {
      const { browserContextId } = await this.station.send("Target.createBrowserContext", { disposeOnDetach: false });
      if (typeof browserContextId !== "string" || browserContextId === "") throw new Error("Chrome made no browser context.");
      this.#contexts.set(session, browserContextId);
      this.#write();
      log.info("browser", "a chat's own context made", { session });
      this.#fresh(session);
      return browserContextId;
    })().finally(() => this.#making.delete(session));
    this.#making.set(session, made);
    return made;
  }

  /// The door's way in for `session` (proxy.ts): the browser's DevTools and the gate's parts for its chat's context.
  async open(session: string): Promise<{ ws: string; gate: GateParts }> {
    if (!this.#reconcileDone && (this.#readError !== null || this.#hasSignedIn(session, "chrome"))) await this.#reconciled;
    await this.#ensureReadable();
    const context = await this.context(session);
    await this.#ensureClean(session, "chrome");
    const ws = this.station.status().ws;
    if (ws === undefined) throw new Error("the browser has no DevTools address");
    return {
      ws,
      gate: {
        context,
        contextOf: (id) => this.station.contextOf(id),
        opened: (id) => { this.#agentAct(session, id, "Target.createTarget"); },
        used: (id, url) => this.used(session, id, url),
        act: (id, method) => this.#agentAct(session, id, method),
      },
    };
  }

  /// What `session`'s agent is told of the browser (its tool): it runs, its chat's context made.
  async endpoint(session: string): Promise<BrowserStatus> {
    if (!this.#reconcileDone && (this.#readError !== null || this.#hasSignedIn(session, "chrome"))) await this.#reconciled;
    await this.#ensureReadable();
    await this.context(session);
    await this.#ensureClean(session, "chrome");
    return this.status(session);
  }

  /// The tabs of `session`'s chat.
  tabs(session: string): TabInfo[] {
    const fv = this.#fv(session);
    if (fv !== null) return fv.tabs(session);
    return this.station.tabs().filter((t) => t.session === session);
  }

  /// The sign-in form of `session`'s chat's tab `targetId`, on a connection of its own (signin-form.ts); refused for a
  /// tab not its chat's.
  async form(session: string, targetId: string): Promise<SignInForm> {
    if (!this.tabs(session).some((t) => t.id === targetId)) throw new Error("no such tab in this chat's browser");
    const fv = this.#fv(session);
    await this.#ensureClean(session, fv !== null ? "farview" : "chrome");
    if (fv !== null) return fv.form(session, targetId);
    const { cdp, session: tab } = await this.station.attach(targetId);
    return new TabForm(cdp, tab, targetId);
  }

  status(session: string): BrowserStatus {
    const s = this.station.status();
    if (!s.running || !this.#contexts.has(session)) return { running: false };
    return { ...s, tabs: this.tabs(session).length };
  }

  /// Closes `session`'s chat's context, its tabs with it; its sign-ins still granted are put in again when it asks.
  async stop(session: string): Promise<void> {
    this.#stopped(session);
    await this.#dispose(session);
  }

  /// `session`'s chat was archived or deleted: its context goes, its tabs and sign-ins with it; tabs it opened in the
  /// station's own context (before chats had their own) are closed.
  async closeOf(session: string): Promise<void> {
    this.#stopped(session);
    this.#isolate(session);
    this.#clearRetry(session);
    this.#isolated.delete(session);
    await this.#dispose(session);
    for (const x of this.#signedIn.get(session) ?? []) this.#disarm(x.request, x.engine);
    this.#signedIn.delete(session);
    for (const k of [...this.#revokedPending]) if (k.startsWith(`${session}\0`)) this.#revokedPending.delete(k);
    this.#write();
    await this.station.closeOf(session);
  }

  async #dispose(session: string) {
    const ctx = this.#contexts.get(session);
    if (ctx === undefined) return;
    this.#contexts.delete(session);
    this.#write();
    if (this.station.status().running) {
      (await this.station.passkeys()).forget(ctx);
      await this.station.send("Target.disposeBrowserContext", { browserContextId: ctx }).catch(() => {});
    }
    this.station.restoreContext(ctx);
  }

  /// The sign-in to `sites` in `session`'s chat's context (its Farview's profile where that is its browser), or in the
  /// station's own (`station`), as the vault keeps it (signins.ts `keptOf`): its live cookies, and its passkeys (a chat's
  /// only: the station's has no authenticator); the browser started if it is not running.
  async cookies(session: string, sites: string[], station: boolean): Promise<string> {
    const nowSec = Math.floor(this.#fibers.now() / 1000);
    const fv = this.#fv(session);
    if (fv !== null && !station) {
      await this.#ensureClean(session, "farview");
      const live = partitionLiveCookies(siteCookies(await fv.cookies(session), sites), nowSec).live;
      return keptOf({ cookies: live, passkeys: sitePasskeys(await fv.passkeys(session), sites) });
    }
    if (!station) {
      if (!this.#reconcileDone && this.#hasSignedIn(session, "chrome")) await this.#reconciled;
      await this.context(session);
      await this.#ensureClean(session, "chrome");
    }
    const ctx = station ? undefined : await this.context(session);
    const { cookies } = await this.station.send("Storage.getCookies", ctx ? { browserContextId: ctx } : {});
    const passkeys = ctx === undefined ? [] : await (await this.station.passkeys()).read(ctx, sites);
    const live = partitionLiveCookies(siteCookies(cookies, sites), nowSec).live;
    return keptOf({ cookies: live, passkeys });
  }

  /// Writes `cookies` to Chrome, falling back to per-cookie writes if a single malformed cookie causes Chrome to reject the whole batch.
  /// Throws the last error if every cookie fails (matching Pion `put_chrome_cookies`).
  async #putChromeCookies(ctx: string, cookies: CookieParam[]): Promise<void> {
    if (cookies.length === 0) return;
    try {
      await this.station.send("Storage.setCookies", { browserContextId: ctx, cookies });
    } catch (batchErr) {
      let anyOk = false;
      let lastErr: unknown = batchErr;
      for (const c of cookies) {
        try {
          await this.station.send("Storage.setCookies", { browserContextId: ctx, cookies: [c] });
          anyOk = true;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!anyOk) throw lastErr;
    }
  }

  /// Computes superseded prior active grants in `(session, engine)` whose sites overlap `sites`.
  #supersede(session: string, engine: "chrome" | "farview", request: string, sites: string[]) {
    const prev = this.#signedIn.get(session) ?? [];
    const replacedRequests: string[] = [];
    const clearSites = new Set<string>(sites);
    const nextList: SignedIn[] = [];
    for (const y of prev) {
      if (y.request === request && this.#matchesEngine(y, engine)) continue;
      if (!this.#matchesEngine(y, engine) || y.revoked) {
        nextList.push(y);
        continue;
      }
      const overlapping = y.sites.filter((s) => sites.some((ns) => sitesOverlap(s, ns)));
      if (overlapping.length === 0) {
        nextList.push(y);
        continue;
      }
      replacedRequests.push(y.request);
      for (const s of overlapping) clearSites.add(s);
      const remaining = y.sites.filter((s) => !sites.some((ns) => sitesOverlap(s, ns)));
      if (remaining.length > 0) {
        nextList.push({ ...y, sites: remaining });
      } else {
        this.#disarm(y.request, engine);
      }
    }
    return { prev, replacedRequests, clearSites: [...clearSites], nextList };
  }

  /// A sign-in granted (`request`): its live cookies and passkeys of `sites` put into `session`'s chat's context (the browser
  /// started if it is not running), clearing any prior state on overlapping sites first, verified on Chrome, and taken out again at `until` (unix seconds).
  async signIn(session: string, d: { request: string; workspace?: string; sites: string[]; cookies: string; until: number }): Promise<SignInInstallReport> {
    await this.#ensureReadable();
    const nowSec = Math.floor(this.#fibers.now() / 1000);
    const state = stateOf(d.cookies);
    const scopedCookies = siteCookies(state.cookies, d.sites);
    const { live: cookies, expiredCount, latestExpiredAt } = partitionLiveCookies(scopedCookies, nowSec);
    const passkeys = sitePasskeys(state.passkeys, d.sites);
    if (cookies.length === 0 && passkeys.length === 0) {
      if (expiredCount > 0) {
        const when = latestExpiredAt !== null ? ` (latest expired at ${new Date(latestExpiredAt * 1000).toISOString()})` : "";
        throw new Error(`All ${expiredCount} saved cookie(s) for ${d.sites.join(", ")} expired${when}. Use sign_in with again: true to sign in again and update the saved vault item.`);
      }
      throw new Error("The sign-in holds no cookies or passkeys for its approved sites.");
    }
    const key = `${session}\0${d.request}`;
    const emptyReport: SignInInstallReport = { installedCookies: 0, skippedExpired: expiredCount, latestExpiredAt, replacedRequests: [] };
    if (this.#revokedPending.has(key)) return emptyReport;
    const fvStart = this.#fv(session);
    if (fvStart !== null) await fvStart.endpoint(session);
    else await this.context(session);
    return await this.#serialize(session, async (): Promise<SignInInstallReport> => {
      if (this.#revokedPending.has(key)) return emptyReport;
      const fv = this.#fv(session);
      if (fv !== null) {
        const { prev, replacedRequests, clearSites, nextList } = this.#supersede(session, "farview", d.request, d.sites);
        const x: SignedIn = { request: d.request, ...(d.workspace === undefined ? {} : { workspace: d.workspace }), sites: d.sites, until: d.until, engine: "farview" };
        this.#signedIn.set(session, [...nextList, x]);
        try {
          await this.#writeDurable();
        } catch (err) {
          if (prev.length === 0) this.#signedIn.delete(session);
          else this.#signedIn.set(session, prev);
          throw err;
        }
        try {
          if (replacedRequests.length > 0 && clearSites.length > 0) {
            await fv.takeOut(session, clearSites);
          }
          await fv.putCookies(session, cookies);
          if (this.#revokedPending.has(key)) {
            x.revoked = true;
            await this.#writeDurable().catch(() => {});
            await this.#cleanSessionLocked(session, { engine: "farview" });
            return { installedCookies: 0, skippedExpired: expiredCount, latestExpiredAt, replacedRequests };
          }
          await fv.putPasskeys(session, passkeys);
          if (this.#revokedPending.has(key)) {
            x.revoked = true;
            await this.#writeDurable().catch(() => {});
            await this.#cleanSessionLocked(session, { engine: "farview" });
            return { installedCookies: 0, skippedExpired: expiredCount, latestExpiredAt, replacedRequests };
          }
        } catch (err) {
          if (!x.revoked) {
            x.revoked = true;
            await this.#writeDurable().catch(() => {});
            await this.#cleanSessionLocked(session, { engine: "farview" }).catch(() => {});
          }
          throw err;
        }
        log.info("browser", "a sign-in put into a chat's Farview", { session, request: d.request, sites: d.sites, cookies: cookies.length, passkeys: passkeys.length, skippedExpired: expiredCount, replaced: replacedRequests });
        this.#arm(session, x);
        return { installedCookies: cookies.length, skippedExpired: expiredCount, latestExpiredAt, replacedRequests };
      }
      const ctx = await this.context(session);
      if (this.#revokedPending.has(key)) return emptyReport;
      const { prev, replacedRequests, clearSites, nextList } = this.#supersede(session, "chrome", d.request, d.sites);
      const x: SignedIn = { request: d.request, ...(d.workspace === undefined ? {} : { workspace: d.workspace }), sites: d.sites, until: d.until, engine: "chrome" };
      this.#signedIn.set(session, [...nextList, x]);
      try {
        await this.#writeDurable();
      } catch (err) {
        if (prev.length === 0) this.#signedIn.delete(session);
        else this.#signedIn.set(session, prev);
        throw err;
      }
      let installedCookies = 0;
      try {
        // Clear any prior cookies/passkeys on overlapping sites before writing the new grant so stale cookies never leak across grants.
        if (clearSites.length > 0) {
          const { cookies: existing } = await this.station.send("Storage.getCookies", { browserContextId: ctx });
          const stale = siteCookies(existing, clearSites);
          if (stale.length > 0) await this.#putChromeCookies(ctx, expired(stale));
          if (replacedRequests.length > 0) await (await this.station.passkeys()).takeOut(ctx, clearSites);
        }
        if (cookies.length > 0) {
          await this.#putChromeCookies(ctx, cookies);
          const { cookies: landedRaw } = await this.station.send("Storage.getCookies", { browserContextId: ctx });
          const landed = partitionLiveCookies(siteCookies(landedRaw, d.sites), nowSec).live;
          if (landed.length === 0) {
            throw new Error(`Chrome accepted Storage.setCookies but 0 live cookies landed for ${d.sites.join(", ")} (all ${cookies.length} cookie(s) were rejected or dropped by Chrome). Use sign_in with again: true to sign in again and update the saved vault item.`);
          }
          installedCookies = landed.length;
        }
        if (this.#revokedPending.has(key)) {
          x.revoked = true;
          await this.#writeDurable().catch(() => {});
          await this.#cleanSessionLocked(session, { engine: "chrome" });
          return { installedCookies: 0, skippedExpired: expiredCount, latestExpiredAt, replacedRequests };
        }
        await (await this.station.passkeys()).put(ctx, passkeys);
        if (this.#revokedPending.has(key)) {
          x.revoked = true;
          await this.#writeDurable().catch(() => {});
          await this.#cleanSessionLocked(session, { engine: "chrome" });
          return { installedCookies: 0, skippedExpired: expiredCount, latestExpiredAt, replacedRequests };
        }
      } catch (err) {
        if (!x.revoked) {
          x.revoked = true;
          await this.#writeDurable().catch(() => {});
          await this.#cleanSessionLocked(session, { engine: "chrome" }).catch(() => {});
        }
        throw err;
      }
      log.info("browser", "a sign-in put into a chat's context", { session, request: d.request, sites: d.sites, cookies: installedCookies, passkeys: passkeys.length, skippedExpired: expiredCount, replaced: replacedRequests });
      this.#arm(session, x);
      return { installedCookies, skippedExpired: expiredCount, latestExpiredAt, replacedRequests };
    });
  }

  /// Takes out of `session`'s chat's browser any sign-ins whose grant ended or was revoked.
  async #due(session: string) {
    if (!this.#reconcileDone && this.#hasSignedIn(session)) await this.#reconciled;
    if (this.#closed) return;
    await this.#clean(session);
  }

  async #clean(session: string): Promise<void> {
    if (!this.#hasDirty(session) && !this.#isolated.has(session)) return;
    await this.#serialize(session, () => this.#cleanSessionLocked(session));
  }

  async #cleanSessionLocked(
    session: string,
    opts?: { engine?: "chrome" | "farview"; chrome?: { cdp: Cdp; keys: Authenticators }; farviewAgent?: number; disposeOnFail?: boolean; escalate?: boolean },
  ): Promise<void> {
    const escalate = opts?.escalate !== false;
    const now = this.#fibers.now() / 1000;
    const all = this.#signedIn.get(session) ?? [];
    const dirty = all.filter((x) => this.#isDirty(x, now) && (opts?.engine === undefined || this.#matchesEngine(x, opts.engine)));
    if (dirty.length === 0) {
      if (!this.#hasDirty(session)) this.#clearIsolation(session);
      return;
    }
    const activeEngine: "chrome" | "farview" = this.#fv(session) !== null ? "farview" : "chrome";
    const multiEngineRequests = new Set<string>();
    const seenRequests = new Set<string>();
    for (const x of all) {
      if (seenRequests.has(x.request)) multiEngineRequests.add(x.request);
      else seenRequests.add(x.request);
    }
    // Pin renewal suppression across retries and restarts: once a multi-engine grant enters expiry cleanup,
    // mark inactive-engine entries revoked so a failed cleanup retry never later mistakes itself for a sole copy
    // and overwrites the newer active-engine renewal with stale cookies.
    let suppressedStale = false;
    for (const x of all) {
      if (!x.revoked && this.#isDirty(x, now) && multiEngineRequests.has(x.request) && x.engine !== activeEngine) {
        x.revoked = true;
        suppressedStale = true;
      }
    }
    if (suppressedStale) this.#write();
    const chromeDirty = opts?.engine === "farview" ? [] : dirty.filter((x) => this.#matchesEngine(x, "chrome"));
    const farviewDirty = opts?.engine === "chrome" ? [] : dirty.filter((x) => this.#matchesEngine(x, "farview"));
    let failed: unknown = null;

    if (chromeDirty.length > 0) {
      if (opts?.chrome !== undefined || this.station.status().running) {
        const ctx = this.#contexts.get(session);
        if (ctx === undefined) {
          for (const x of chromeDirty) this.#markEngineCleaned(session, x, "chrome");
          this.#write();
        } else {
          const send = opts?.chrome
            ? (method: string, params: object) => opts.chrome!.cdp.send(method, params)
            : (method: string, params: object) => this.station.send(method, params);
          try {
            const keys = opts?.chrome ? opts.chrome.keys : await this.station.passkeys();
            const { cookies: read } = await send("Storage.getCookies", { browserContextId: ctx });
            for (const x of chromeDirty) {
              const otherActive = (this.#signedIn.get(session) ?? []).filter(
                (o) => o !== x && !this.#isDirty(o, now) && this.#matchesEngine(o, "chrome"),
              );
              const ownedSites = x.sites.filter((s) => !otherActive.some((o) => o.sites.some((os) => sitesOverlap(s, os))));
              const cookies = ownedSites.length > 0 ? siteCookies(read, ownedSites) : [];
              if (cookies.length > 0) await send("Storage.setCookies", { browserContextId: ctx, cookies: expired(cookies) });
              const passkeys = ownedSites.length > 0 ? await keys.takeOut(ctx, ownedSites) : [];
              this.#markEngineCleaned(session, x, "chrome");
              this.#write();
              log.info(
                "browser",
                x.revoked ? "a revoked sign-in taken out of a chat's context" : "a sign-in taken out of a chat's context as its grant ended",
                { session, request: x.request, sites: ownedSites },
              );
              const renewChrome = !multiEngineRequests.has(x.request) || activeEngine === "chrome";
              if (!x.revoked && renewChrome && ownedSites.length === x.sites.length && (cookies.length > 0 || passkeys.length > 0)) {
                this.#takenOut(session, x.request, keptOf({ cookies, passkeys }), x.workspace);
              }
            }
          } catch (err) {
            this.#isolate(session);
            const attempts = escalate ? (this.#retryAttempts.get(session) ?? 0) + 1 : Math.max(1, this.#retryAttempts.get(session) ?? 1);
            this.#retryAttempts.set(session, attempts);
            let disposed = false;
            if (opts?.disposeOnFail || (escalate && attempts >= CHROME_DISPOSE_AFTER)) {
              try {
                const keys = opts?.chrome ? opts.chrome.keys : await this.station.passkeys();
                await send("Target.disposeBrowserContext", { browserContextId: ctx });
                keys.forget(ctx);
                this.#contexts.delete(session);
                this.station.restoreContext(ctx);
                for (const x of [...(this.#signedIn.get(session) ?? [])]) {
                  if (this.#matchesEngine(x, "chrome")) this.#markEngineCleaned(session, x, "chrome");
                }
                this.#write();
                disposed = true;
                log.warn("browser", "disposed chat Chrome context after sign-in cleanup failure", { session, error: (err as Error).message });
              } catch {}
            }
            if (!disposed) {
              this.#scheduleRetry(session);
              failed = err;
            }
          }
        }
      }
    }

    if (farviewDirty.length > 0 && this.#farview !== null) {
      const fv = this.#farview;
      for (const x of farviewDirty) {
        try {
          const otherActive = (this.#signedIn.get(session) ?? []).filter(
            (o) => o !== x && !this.#isDirty(o, now) && this.#matchesEngine(o, "farview"),
          );
          const ownedSites = x.sites.filter((s) => !otherActive.some((o) => o.sites.some((os) => sitesOverlap(s, os))));
          const res = ownedSites.length > 0
            ? await fv.takeOut(session, ownedSites, {
                ...(opts?.farviewAgent === undefined ? { ephemeral: true } : { agent: opts.farviewAgent }),
              })
            : { cleaned: true, cookies: [], passkeys: [] };
          if (!res.cleaned) throw new Error("Farview profile could not be cleaned because the host binary is unavailable");
          this.#markEngineCleaned(session, x, "farview");
          this.#write();
          log.info(
            "browser",
            x.revoked ? "a revoked sign-in taken out of a chat's Farview" : "a sign-in taken out of a chat's Farview as its grant ended",
            { session, request: x.request, sites: ownedSites },
          );
          const renewFarview = !multiEngineRequests.has(x.request) || activeEngine === "farview";
          if (!x.revoked && renewFarview && ownedSites.length === x.sites.length && (res.cookies.length > 0 || res.passkeys.length > 0)) {
            this.#takenOut(session, x.request, keptOf({ cookies: res.cookies, passkeys: res.passkeys }), x.workspace);
          }
        } catch (err) {
          this.#isolate(session);
          if (opts?.farviewAgent === undefined) await fv.isolate(session).catch(() => {});
          const attempts = escalate ? (this.#retryAttempts.get(session) ?? 0) + 1 : Math.max(1, this.#retryAttempts.get(session) ?? 1);
          this.#retryAttempts.set(session, attempts);
          this.#scheduleRetry(session);
          failed ??= err;
          break;
        }
      }
    }

    if (!this.#hasDirty(session)) this.#clearIsolation(session);
    if (failed !== null) throw failed;
  }

  /// This station process ends: lets go of the browser, which goes on running with the chats' contexts for the next
  /// one to take up.
  async close(): Promise<void> {
    this.#closed = true;
    this.#resolveReconcile();
    for (const stop of this.#timers.values()) stop();
    this.#timers.clear();
    for (const stop of this.#retryTimers.values()) stop();
    this.#retryTimers.clear();
    this.#retryAttempts.clear();
    this.#farview?.setBeforePublish(null, null);
    await this.station.close();
    await this.#fibers.close();
    // What the next station process takes up: written down before this one lets go.
    await this.#file?.written();
  }

  #read(): Kept | null {
    try {
      const raw = readFileSync(join(this.#dir, "contexts.json"), "utf8"); // sync: once, as it is made (or retried on recovery)
      const parsed = parseKept(JSON.parse(raw));
      if (parsed !== null) {
        this.#readError = null;
        return parsed;
      }
      this.#readError = "invalid contexts.json structure";
      log.warn("browser", "contexts.json is malformed; failing closed until readable", { dir: this.#dir });
      return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.#readError = null;
        return null;
      }
      this.#readError = (e as Error)?.message ?? String(e);
      log.warn("browser", "contexts.json could not be read; failing closed until readable", { dir: this.#dir, error: this.#readError });
      return null;
    }
  }

  #payload(): string {
    return JSON.stringify({ ws: this.#ws ?? "", contexts: Object.fromEntries(this.#contexts), signedIn: Object.fromEntries(this.#signedIn) } satisfies Kept, null, 2) + "\n";
  }

  /// What is kept in memory, written down off the station's thread (the latest only).
  #write() {
    if (this.#readError !== null) {
      log.warn("browser", "skipping contexts.json write while existing ledger is unreadable", { error: this.#readError });
      return;
    }
    this.#file ??= new PrivateFile(join(this.#dir, "contexts.json"));
    void this.#file.write(this.#payload())
      .catch((e) => log.warn("browser", "the chats' contexts could not be written down", { error: (e as Error).message }));
  }

  /// Writes `contexts.json` and waits for the atomic rename to finish (propagating I/O errors so callers fail closed).
  async #writeDurable(): Promise<void> {
    if (this.#readError !== null) {
      throw new Error(`refusing to overwrite unreadable contexts.json: ${this.#readError}`);
    }
    this.#file ??= new PrivateFile(join(this.#dir, "contexts.json"));
    await this.#file.write(this.#payload());
  }
}
