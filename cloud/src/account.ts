import { DurableObject } from "cloudflare:workers";
import { header } from "./compat";
import { EVENTS_PROTOCOLS, sockets, type Delivery } from "./directory";
import type { Env } from "./env";
import { noted, type SpanNotes } from "./tracing";
import { coordinatePersonal, extendReplacedRevoke, personalHead, PersonalLockRefused, validateExternalRetired, type PersonalEntry } from "./personal-lock";
import type { LockHead } from "./types";
import { ACCESS_TTL_SEC, REFRESH_RETRY_SEC, SESSION_IDLE_SEC, SESSION_TTL_SEC, bearerToken, denied, digest, limited, minuteLeft, nowSeconds, randomSecret, readJson, reply, seal, signToken, unseal, validId, verifyToken, type Claims, type Identity, type Tokens } from "./auth";

const LIMITS = { sessions: 16, requestsPerMinute: 120, credentialsPerMinute: 360 };
/** What of an account moves into another cloud (moveExport). */
const MOVED_KEYS = ["account", "personal-lock", "personal-lock-external-retired", "beta"];
/** Per-root KV key prefix for retired personal-lock chains (monotonic, never FIFO-evicted). */
const REPLACED_ROOT_PREFIX = "personal-lock-root:";
/** Cap on external (never-active-in-Cloud) retired roots stored per account to bound KV growth without evicting existing tombstones. */
const MAX_EXTERNAL_RETIRED_ROOTS = 32;
/** The minutes requests are counted in (`charge`). */
type Quota = "quota" | "quota-lock" | "quota-credential";
type Retry = { hash: string; request: string; until: number; response: string };
/** Why a session ended, kept a while (the last 32) for the span of a refresh that finds it gone. */
type Ended = { id: string; at: number; why: "reused" | "logout" | "logout_all" | "removed" | "blocked" };
const ENDED_KEPT = 32;
/** How long an account holding an events socket is taken as seen (`events`): another socket opening meanwhile tells the Directory nothing. */
const SEEN_WINDOW_SEC = 3600;
type Session = {
  id: string;
  name: string;
  created: number;
  expires: number;
  idle: number;
  generation: number;
  refreshHash: string;
  retry?: Retry;
  /** When it last rotated (absent before it first did, and in sessions from before it was kept). */
  rotated?: number;
};
type AccountData = Identity & { blocked: boolean; sessions: Session[]; ended?: Ended[] };
/** What `live` says of an access token: its session is live, over its requests a minute, or not let in where it asks. */
export type Live = boolean | "limited" | "not_beta";
/**
 * One account's sessions, and its devices' `/v1/events` sockets (hibernatable, so idle ones cost nothing), on which
 * what the Directory tells it is sent (directory.ts #deliver). What it may reach is the Directory's business.
 */
export class Account extends DurableObject<Env> {
  /** How many times it was told whether it is let into the test channel while this object lives (`beta`). */
  #betaTold = 0;
  /** Events sockets opening now (the Directory counts them already: `events`), and what it was told for them meanwhile. */
  #opening = 0;
  #toldMeanwhile: string[] = [];
  /**
   * When the Directory last noted a socket opening here (`events`), while one is open; and the noting under way, which
   * a socket opening meanwhile waits on rather than noting again. Each noting is a write on the Directory, which every
   * request waits behind: a second tab or device opening while one is open says nothing new.
   */
  #lastSeenAt: number | null = null;
  #openingPromise: Promise<number> | null = null;
  /**
   * This minute's requests of each quota (`charge`), counted in memory and never stored: a write on every request held
   * each answer of this object behind the storage's output gate, and a burst of a person's devices asking for
   * credentials together waited on each other's writes for seconds (2026-11-24: 24 to 30 of them answered in the same
   * millisecond, 2 to 7 s late). An object evicted forgets its counts, and the minute starts again.
   */
  #quotas = new Map<Quota, { minute: number; requests: number; seen: Set<string>; prevSeen: Set<string> }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    if (sockets.where(env) === "primary") this.handBack();
  }

  /** Rolled back (directory.ts `sockets`): its devices' sockets closed as a restarting service's, to reconnect onto the Directory. */
  protected handBack(): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1012, "moved");
      } catch {
        // Closed already.
      }
    }
  }

  private data(): AccountData | undefined {
    return this.ctx.storage.kv.get<AccountData>("account");
  }
  private save(data: AccountData) {
    this.ctx.storage.kv.put("account", data);
  }
  private session(data: AccountData | undefined, claims: Pick<Claims, "sub" | "sid">): Session | undefined {
    const now = nowSeconds();
    return data && !data.blocked && data.sub === claims.sub ? data.sessions.find((s) => s.id === claims.sid && s.expires > now && s.idle > now) : undefined;
  }
  /**
   * One request more this minute, unless the minute's are used up. `quota-lock` is the minute of the locks kept here
   * for the stations and devices from before (api.ts `LOCK_ROUTE`), apart from the account system's own: a device is
   * sent what it signs there without waiting on it, as many as a person's devices sign, and that used up the minute
   * their next change to a workspace (a member added) was refused in (the locks' end to end, 2026-11-10: 44 of an
   * account's 123). `quota-credential` is the minute of member credentials (api.ts `CREDENTIAL_ROUTE`): each device asks
   * one for every endpoint of every workspace's stations, which used up the account system's minute (2026-11-23: 379
   * refused in 4 minutes, starving `GET /v1/workspaces/:id`).
   */
  private charge(of: Quota = "quota", requestId?: string): boolean {
    const minute = Math.floor(nowSeconds() / 60);
    const limit = of === "quota-credential" ? LIMITS.credentialsPerMinute : LIMITS.requestsPerMinute;
    const old = this.#quotas.get(of);
    const quota =
      old?.minute === minute
        ? old
        : {
            minute,
            requests: 0,
            seen: new Set<string>(),
            prevSeen: old?.minute === minute - 1 ? old.seen : new Set<string>(),
          };
    if (requestId && (quota.seen.has(requestId) || quota.prevSeen.has(requestId))) {
      this.#quotas.set(of, quota);
      return true;
    }
    if (quota.requests >= limit) return false;
    quota.requests++;
    if (requestId) quota.seen.add(requestId);
    this.#quotas.set(of, quota);
    return true;
  }
  /** This minute's count of a quota (`charge`), as this object counts it. */
  protected quotaOf(of: Quota = "quota"): { minute: number; requests: number } | undefined {
    const quota = this.#quotas.get(of);
    return quota ? { minute: quota.minute, requests: quota.requests } : undefined;
  }

  /** What moves into another cloud (move.ts): the account and its sessions, its own lock (active + all retired roots), whether it is let into the
   * test channel; not this minute's counts. */
  moveExport(): Record<string, unknown> {
    const out: Record<string, unknown> = Object.fromEntries(MOVED_KEYS.flatMap((key) => {
      const value = this.ctx.storage.kv.get(key);
      return value === undefined ? [] : [[key, value]];
    }));
    for (const [key, value] of this.ctx.storage.kv.list<PersonalEntry[]>({ prefix: REPLACED_ROOT_PREFIX })) {
      out[key] = value;
    }
    return out;
  }

  /** What another cloud's moveExport said, in this one's place (what it does not say taken out). */
  moveImport(kept: Record<string, unknown>): void {
    this.#lastSeenAt = null;
    for (const [key] of this.ctx.storage.kv.list({ prefix: REPLACED_ROOT_PREFIX })) {
      this.ctx.storage.kv.delete(key);
    }
    this.ctx.storage.kv.delete("personal-lock-replaced");
    this.#clearLegacyLockKeys();
    for (const key of MOVED_KEYS) {
      if (key in kept) this.ctx.storage.kv.put(key, kept[key]);
      else this.ctx.storage.kv.delete(key);
    }
    for (const [key, value] of Object.entries(kept)) {
      if (key.startsWith(REPLACED_ROOT_PREFIX)) this.ctx.storage.kv.put(key, value);
    }
    const legacy = kept["personal-lock-replaced"];
    if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
      for (const [root, chain] of Object.entries(legacy as Record<string, unknown>)) {
        if (Array.isArray(chain) && chain.length > 0) this.ctx.storage.kv.put(`${REPLACED_ROOT_PREFIX}${root}`, chain);
      }
    }
  }

  /** The person's own lock (personal-lock.ts): kept whole, read and written by themselves. */
  personalLock(): PersonalEntry[] {
    return this.ctx.storage.kv.get<PersonalEntry[]>("personal-lock") ?? [];
  }

  /** The person's own lock head and entries (or an archived retired root's chain when `root` is requested).
   * When `genesis` matches the resolved head and `after >= 0`, returns only entries with `seq > after` so DO RPCs stay small. */
  personalLockState(root?: string, genesis?: string, after?: number): { head: LockHead | null; entries: PersonalEntry[] } {
    const entries = this.personalLock();
    const head = personalHead(entries);
    let resolvedHead = head;
    let resolvedEntries = entries;
    if (typeof root === "string" && root.length > 0) {
      if (head?.genesis === root) {
        resolvedHead = head;
        resolvedEntries = entries;
      } else {
        const archived = this.#getReplacedPersonalLock(root);
        if (archived !== null) {
          resolvedHead = personalHead(archived);
          resolvedEntries = archived;
        } else {
          return { head: null, entries: [] };
        }
      }
    }
    if (
      typeof genesis === "string"
      && resolvedHead !== null
      && resolvedHead.genesis === genesis
      && typeof after === "number"
      && Number.isSafeInteger(after)
      && after >= 0
    ) {
      return { head: resolvedHead, entries: resolvedEntries.filter((e) => e.seq > after) };
    }
    return { head: resolvedHead, entries: resolvedEntries };
  }

  #getReplacedPersonalLock(root: string): PersonalEntry[] | null {
    const direct = this.ctx.storage.kv.get<PersonalEntry[]>(`${REPLACED_ROOT_PREFIX}${root}`);
    if (Array.isArray(direct) && direct.length > 0) return direct;
    const legacy = this.ctx.storage.kv.get<Record<string, PersonalEntry[]>>("personal-lock-replaced")?.[root];
    return Array.isArray(legacy) && legacy.length > 0 ? legacy : null;
  }

  #putReplacedPersonalLock(root: string, entries: PersonalEntry[], force = false): void {
    const prev = this.#getReplacedPersonalLock(root);
    if (!force && prev !== null && prev.length > entries.length) return;
    this.ctx.storage.kv.put(`${REPLACED_ROOT_PREFIX}${root}`, entries);
  }

  #clearLegacyLockKeys(): void {
    this.ctx.storage.kv.delete("personal-lock-strict");
    this.ctx.storage.kv.delete("personal-lock-aside");
  }

  /**
   * Coordinates entries for the person's own lock (`coordinatePersonal`), or linearly coordinates pure `device.remove`
   * revocations on an archived retired root (`opts.root`) without altering the active root.
   * Each genesis has a single monotonic history: retired roots are never evicted and can never be resurrected as the
   * active root with a shorter chain. Broadcasts `personal_lock` on `/v1/events` whenever either active or retired
   * root history advances.
   */
  appendPersonalLock(
    sub: string,
    entries: unknown,
    opts?: { replace?: string; root?: string; reconcile?: boolean },
  ):
    | { head: LockHead | null; entries: PersonalEntry[]; changed: boolean; replacedRoot?: true }
    | { refused: string; status: number; current?: { head: LockHead | null; entries: PersonalEntry[] } } {
    const state = { entries: this.personalLock() };
    const activeHead = personalHead(state.entries);
    if (typeof opts?.root === "string" && opts.root.length > 0 && activeHead?.genesis !== opts.root) {
      const archived = this.#getReplacedPersonalLock(opts.root);
      if (archived === null) {
        const rawArr = Array.isArray(entries) ? entries : [];
        const looksExternalRetired =
          rawArr.length > 0
          && (rawArr[0] as { seq?: unknown } | undefined)?.seq === 0
          && (rawArr[rawArr.length - 1] as { kind?: unknown } | undefined)?.kind === "chain.retire";
        if (!looksExternalRetired) {
          return {
            refused: "lock_conflict",
            status: 409,
            current: { head: activeHead, entries: state.entries },
          };
        }
        const external = this.ctx.storage.kv.get<string[]>("personal-lock-external-retired") ?? [];
        if (external.length >= MAX_EXTERNAL_RETIRED_ROOTS) {
          return {
            refused: "lock_refused",
            status: 409,
          };
        }
        try {
          const validated = validateExternalRetired(sub, opts.root, entries);
          const head = personalHead(validated);
          this.#clearLegacyLockKeys();
          this.#putReplacedPersonalLock(opts.root, validated);
          this.ctx.storage.kv.put("personal-lock-external-retired", [...external, opts.root]);
          this.#broadcastEvent({ type: "personal_lock", head });
          return { head, entries: validated, changed: true, replacedRoot: true };
        } catch (error) {
          if (error instanceof PersonalLockRefused) {
            return {
              refused: error.code,
              status: error.status,
              ...(error.conflict ? { current: { head: activeHead, entries: state.entries } } : {}),
            };
          }
          return { refused: (error as Error).message, status: 409 };
        }
      }
      try {
        const next = extendReplacedRevoke(sub, archived, entries, { reconcile: opts.reconcile });
        const head = personalHead(next.entries);
        if (next.changed) {
          this.#clearLegacyLockKeys();
          this.#putReplacedPersonalLock(opts.root, next.entries, next.reconciled === true);
          this.#broadcastEvent({ type: "personal_lock", head });
        }
        return { head, entries: next.entries, changed: next.changed, replacedRoot: true };
      } catch (error) {
        if (error instanceof PersonalLockRefused) {
          return {
            refused: error.code,
            status: error.status,
            ...(error.conflict ? { current: { head: personalHead(archived), entries: archived } } : {}),
          };
        }
        return { refused: (error as Error).message, status: 409 };
      }
    }
    try {
      const next = coordinatePersonal(sub, state, entries, opts);
      const nextHead = personalHead(next.entries);
      // Never resurrect a retired genesis as the active root (prevents rolling back an archived root's revocations).
      if (nextHead !== null && nextHead.genesis !== activeHead?.genesis && this.#getReplacedPersonalLock(nextHead.genesis) !== null) {
        return {
          refused: "lock_exists",
          status: 409,
          current: { head: activeHead, entries: state.entries },
        };
      }
      if (next.changed) {
        if (next.replaced && activeHead !== null && state.entries.length > 0) {
          this.#putReplacedPersonalLock(activeHead.genesis, state.entries);
        }
        this.ctx.storage.kv.put("personal-lock", next.entries);
        this.#clearLegacyLockKeys();
        this.#broadcastEvent({ type: "personal_lock", head: nextHead });
      }
      return { head: nextHead, entries: next.entries, changed: next.changed };
    } catch (error) {
      if (error instanceof PersonalLockRefused) {
        return {
          refused: error.code,
          status: error.status,
          ...(error.conflict ? { current: { head: personalHead(state.entries), entries: state.entries } } : {}),
        };
      }
      return { refused: (error as Error).message, status: 409 };
    }
  }

  #broadcastEvent(event: { type: "personal_lock"; head: LockHead | null }): void {
    const frame = JSON.stringify(event);
    for (const ws of this.#liveSockets()) this.#send(ws, [frame]);
    if (this.#opening > 0) this.#toldMeanwhile.push(frame);
  }

  /** A new access credential for the session. */
  private async access(data: AccountData, session: Session): Promise<{ access_token: string; expires_at: number }> {
    const now = nowSeconds();
    const expires = Math.min(now + ACCESS_TTL_SEC, session.expires, session.idle);
    const claims = { sub: data.sub, email: data.email, name: data.name ?? "", sid: session.id };
    return { access_token: await signToken(this.env, "access", claims, expires, now), expires_at: expires };
  }

  private async mint(data: AccountData, session: Session): Promise<Tokens> {
    const now = nowSeconds();
    const claims = { sub: data.sub, email: data.email, name: data.name ?? "", sid: session.id };
    const { access_token: access, expires_at: expires } = await this.access(data, session);
    const refresh = await signToken(
      this.env,
      "refresh",
      {
        ...claims,
        gen: session.generation,
        nonce: randomSecret(),
      },
      session.expires,
      now,
    );
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      subject: data.sub,
      email: data.email,
      name: data.name ?? "",
      session_id: session.id,
      expires_at: expires,
      session_expires_at: session.expires,
      refresh_expires_at: session.idle,
    };
  }

  /** `shared`: an account several people sign in to (App Store review's, password.ts): a new session ends its oldest
   * when there are as many as it may have, rather than being refused. */
  async create(identity: Identity, id: string, name: string, shared = false): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = nowSeconds();
      const data = this.data() ?? { ...identity, blocked: false, sessions: [] };
      if (data.sub !== identity.sub || !validId(id) || name.length > 80) return denied();
      if (data.blocked) return reply({ error: "account_blocked" }, 403);
      await this.prune(data);
      if (shared)
        for (const old of [...data.sessions].sort((a, b) => a.created - b.created).slice(0, Math.max(0, data.sessions.length - LIMITS.sessions + 1)))
          await this.revoke(data, old.id, "removed");
      // (not charged to the account's requests a minute: what its other devices ask must not keep the person from
      // signing in a new one; sign-in has its own limits, login.ts's by address and the sessions an account may have)
      if (data.sessions.length >= LIMITS.sessions) return limited();
      data.email = identity.email;
      data.name = identity.name || data.name;
      data.picture = identity.picture || data.picture;
      await this.env.DIRECTORY.getByName("primary").upsertUser({ ...identity, name: data.name, picture: data.picture });
      const session: Session = {
        id,
        name,
        created: now,
        expires: now + SESSION_TTL_SEC,
        idle: now + SESSION_IDLE_SEC,
        generation: 0,
        refreshHash: "",
      };
      const tokens = await this.mint(data, session);
      session.refreshHash = await digest(tokens.refresh_token);
      data.sessions.push(session);
      this.save(data);
      await this.schedule(data);
      return reply(tokens);
    });
  }

  async refresh(token: string, requestId: string): Promise<Response> {
    const claims = await verifyToken(this.env, token, "refresh");
    if (!claims || !validId(requestId)) return denied();
    const hash = await digest(token);
    // Its span says whose session it was and what became of the refresh (signing out).
    const notes: SpanNotes = { "stillfail.account": claims.sub, "stillfail.session": claims.sid, "stillfail.auth.presented_generation": claims.gen ?? -1 };
    const outcome = (response: Response, what: string, more: SpanNotes = {}) => noted(response, { ...notes, "stillfail.auth.outcome": what, ...more });
    return this.ctx.blockConcurrencyWhile(async () => {
      const data = this.data();
      const session = this.session(data, claims);
      if (!session || !data) return outcome(denied(), "no_session", this.gone(data, claims));
      if (!this.charge()) return outcome(limited(minuteLeft()), "limited");
      const now = nowSeconds();
      const rotated: SpanNotes = session.rotated === undefined ? {} : { "stillfail.auth.rotated_ago": now - session.rotated };
      // The credential that just rotated, while what it rotated to has not been used (that would have rotated again and
      // replaced this retry): an interrupted rotation, or another client of the same device (a second tab's core, say)
      // racing this one. Both get the same new credentials; not reuse. Later than the retry window too: a phone that
      // slept with the answer on its way sends the same request again minutes later (2026-10-03, 142 s), and it never
      // got the credential it is now offered, so nobody else can have used it. Its access credential is made again.
      if (session.retry?.hash === hash) {
        const answer = await unseal(this.env, session.retry.response);
        if (session.retry.until > now) return outcome(reply(answer), "retried", rotated);
        return outcome(reply({ ...answer, ...(await this.access(data, session)) }), "retried_late", rotated);
      }
      if (session.refreshHash !== hash || session.generation !== claims.gen) {
        // A validly signed older refresh credential outside the exact retry is
        // evidence of reuse. Revoke the family, including its access credentials.
        await this.revoke(data, session.id, "reused");
        return outcome(reply({ error: "refresh_reused" }, 401), "reused", { "stillfail.auth.generation": session.generation, ...rotated });
      }
      session.generation++;
      session.rotated = now;
      // A session in use lives on: its lifetime counts from its last refresh, not from signing in, so one used every
      // day is never signed out in the middle of it (2026-10-31). Unused, it still ends after SESSION_IDLE_SEC.
      session.expires = now + SESSION_TTL_SEC;
      session.idle = Math.min(session.expires, now + SESSION_IDLE_SEC);
      const tokens = await this.mint(data, session);
      session.retry = {
        hash,
        request: requestId,
        until: nowSeconds() + REFRESH_RETRY_SEC,
        response: await seal(this.env, tokens, session.expires),
      };
      session.refreshHash = await digest(tokens.refresh_token);
      this.save(data);
      await this.schedule(data);
      return outcome(reply(tokens), "rotated", { "stillfail.auth.generation": session.generation, ...rotated });
    });
  }

  /** Why a refresh found no live session, for its span. */
  private gone(data: AccountData | undefined, claims: Claims): SpanNotes {
    if (!data) return { "stillfail.auth.gone": "no_account" };
    if (data.blocked) return { "stillfail.auth.gone": "blocked" };
    const now = nowSeconds();
    const ended = [...(data.ended ?? [])].reverse().find((e) => e.id === claims.sid);
    if (ended) return { "stillfail.auth.gone": ended.why, "stillfail.auth.ended_ago": now - ended.at };
    const session = data.sessions.find((s) => s.id === claims.sid);
    if (session) return { "stillfail.auth.gone": session.expires <= now ? "expired" : "idle" };
    // Pruned once it expired or idled out, or ended before endings were kept.
    return { "stillfail.auth.gone": "unknown" };
  }

  /** Ends one session, or all of them; the stations of the account's workspaces stop taking their credentials too. */
  private async revoke(data: AccountData, id: string | undefined, why: Ended["why"]) {
    const now = nowSeconds();
    const ending = id ? data.sessions.filter((s) => s.id === id) : data.sessions;
    data.ended = [...(data.ended ?? []), ...ending.map((s) => ({ id: s.id, at: now, why }))].slice(-ENDED_KEPT);
    data.sessions = id ? data.sessions.filter((s) => s.id !== id) : [];
    this.save(data);
    this.#liveSockets();
    await this.env.DIRECTORY.getByName("primary").revokeSessions(data.sub, id ? [id] : null);
  }

  async logout(token: string, all: boolean): Promise<Response> {
    const claims = await verifyToken(this.env, token, "refresh");
    if (!claims) return denied();
    // Even a previously rotated credential may revoke its own session; it may
    // revoke other sessions only while it is the current refresh credential.
    const hash = await digest(token);
    const data = this.data();
    if (!data || data.sub !== claims.sub) return denied();
    const session = this.session(data, claims);
    if (all && (!session || session.refreshHash !== hash)) return denied();
    await this.revoke(data, all ? undefined : claims.sid, all ? "logout_all" : "logout");
    await this.schedule(data);
    return reply({ revoked: true, scope: all ? "account" : "session" });
  }

  /** The account deleted itself (DELETE /v1/me, once the Directory let it go): every session ends and nothing of it is kept. */
  async erase(): Promise<void> {
    const data = this.data();
    if (data) await this.revoke(data, undefined, "removed");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.#liveSockets();
  }

  async administer(blocked: boolean): Promise<Response> {
    const data = this.data();
    if (!data) return reply({ error: "account_not_found" }, 404);
    data.blocked = blocked;
    if (blocked) await this.revoke(data, undefined, "blocked");
    else this.save(data);
    await this.schedule(data);
    return reply({ blocked: data.blocked });
  }

  private async prune(data: AccountData) {
    const now = nowSeconds();
    const ended = data.sessions.filter((s) => s.expires <= now || s.idle <= now).map((s) => s.id);
    if (ended.length === 0) return;
    data.sessions = data.sessions.filter((s) => s.expires > now && s.idle > now);
    this.#liveSockets();
    // Keep the ended ids until the Directory has taken them: a failed call must leave the next alarm able to retry.
    await this.env.DIRECTORY.getByName("primary").revokeSessions(data.sub, ended);
    this.save(data);
  }
  private async schedule(data: AccountData) {
    const deadlines = data.sessions.flatMap((s) => [s.expires, s.idle]);
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, Math.min(...deadlines) * 1000));
    else await this.ctx.storage.deleteAlarm();
  }
  async alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const data = this.data();
      if (data) {
        await this.prune(data);
        await this.schedule(data);
      }
    });
  }

  /**
   * Whether an access token's session is still live (not logged out, blocked or expired); `limited` when it is, but
   * over its requests a minute (`quota`: `true` the locks' minute, `"credential"` the credentials', `charge`); on the
   * test channel (`testChannel`), `not_beta` for an account not let in. An object from before takes `"credential"` as
   * the locks' minute, which still keeps the account system's.
   */
  async live(claims: Claims, testChannel = false, quota: boolean | "credential" = false, requestId?: string): Promise<Live> {
    if (!this.session(this.data(), claims)) return false;
    if (testChannel && !(await this.beta(claims.sub))) return "not_beta";
    const bucket = quota === "credential" ? "quota-credential" : quota ? "quota-lock" : "quota";
    return this.charge(bucket, requestId) ? true : "limited";
  }

  /** Whether an access token's session is still live, not charged to the account's requests a minute: for what has
   * a budget of its own (telemetry, tracing.ts's by sender), so that it uses up none of the account system's. */
  signedIn(claims: Pick<Claims, "sub" | "sid">): boolean {
    return this.session(this.data(), claims) !== undefined;
  }

  /** Whether it is let into the test channel: asked of the Directory once, then told as it changes (`deliver`). */
  private async beta(sub: string): Promise<boolean> {
    const kept = this.ctx.storage.kv.get<boolean>("beta");
    if (kept !== undefined) return kept;
    const told = this.#betaTold;
    const beta = await this.env.DIRECTORY.getByName("primary").isBeta(sub);
    if (told === this.#betaTold) this.ctx.storage.kv.put("beta", beta);
    return beta;
  }

  /** What the Directory tells it (directory.ts #deliver): sent on its devices' sockets; whether it holds any. */
  deliver(_sub: string, body: Delivery): { live: boolean } {
    if (body.beta !== undefined) {
      this.#betaTold++;
      this.ctx.storage.kv.put("beta", body.beta);
    }
    const open = this.#liveSockets();
    for (const ws of open) this.#send(ws, body.frames ?? []);
    // One opening is told as it opens, and is a socket already to the Directory, which would else stop telling it.
    if (this.#opening > 0) this.#toldMeanwhile.push(...(body.frames ?? []));
    return { live: open.length > 0 || this.#opening > 0 };
  }

  /** A connection belongs to its sign-in session, including after hibernation or a revocation. */
  #liveSockets(): WebSocket[] {
    const data = this.data();
    return this.ctx.getWebSockets().filter((ws) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const claims = ws.deserializeAttachment() as Pick<Claims, "sub" | "sid">;
      if (this.session(data, claims)) return true;
      // Connections from before the session was kept reconnect and are checked there too.
      ws.close(1008, "session ended");
      return false;
    });
  }

  #send(ws: WebSocket, frames: string[]): void {
    for (const frame of frames) {
      try {
        ws.send(frame);
      } catch {
        // Closing already; its device reconnects and reads it all again.
      }
    }
  }

  /**
   * A device's events socket, which the Worker checked the access token's signature of (its session, `x-stillfail-sub`
   * and `-sid`, is checked here; the subprotocol to select in `-protocol`; `-channel` beta on the test channel).
   * The Directory notes the device was seen, and tells this object what its devices are to hear from then on.
   */
  private async events(request: Request): Promise<Response> {
    const claims = { sub: header(request, "sub") ?? "", sid: header(request, "sid") ?? "" };
    if (!this.session(this.data(), claims)) return denied();
    if (header(request, "channel") === "beta" && !(await this.beta(claims.sub))) return reply({ error: "not_beta" }, 403);
    if (!this.charge("quota", header(request, "request-id") ?? undefined)) return limited(minuteLeft());
    const now = nowSeconds();
    // Another socket while one is open and was noted within the window: the Directory tells this object already, and
    // nothing is awaited, so nothing can come between.
    if (this.#liveSockets().length > 0 && this.ctx.storage.kv.get<number>("events-gen") !== undefined && this.#lastSeenAt !== null && now >= this.#lastSeenAt && now - this.#lastSeenAt < SEEN_WINDOW_SEC) {
      return this.#accept(request, claims);
    }
    this.#opening++;
    let gen: number;
    try {
      gen = await this.#noteOpened(claims.sub);
    } catch (error) {
      if (--this.#opening === 0) this.#toldMeanwhile = [];
      throw error;
    }
    this.#opening--;
    this.#lastSeenAt = nowSeconds();
    // The latest opening's, whichever answer came last (sockets opening together, given one, write it once).
    const kept = this.ctx.storage.kv.get<number>("events-gen");
    const latest = Math.max(gen, kept ?? 0);
    if (latest !== kept) this.ctx.storage.kv.put("events-gen", latest);
    // A revocation may have completed while the Directory was noting this opening. Nothing queued for it may leak.
    if (!this.session(this.data(), claims)) {
      if (this.#opening === 0) {
        this.#toldMeanwhile = [];
        if (this.#liveSockets().length === 0) await this.env.DIRECTORY.getByName("primary").closed(claims.sub, latest);
      }
      return denied();
    }
    return this.#accept(request, claims);
  }

  /** The socket itself, told what came for the sockets opening meanwhile. */
  #accept(request: Request, claims: { sub: string; sid: string }): Response {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ sub: claims.sub, sid: claims.sid });
    this.#send(pair[1], this.#toldMeanwhile);
    if (this.#opening === 0) this.#toldMeanwhile = [];
    return new Response(null, { status: 101, webSocket: pair[0], headers: { "sec-websocket-protocol": header(request, "protocol") ?? EVENTS_PROTOCOLS[0] } });
  }

  /** The Directory's noting under way, or a new one: sockets opening together are noted once. */
  #noteOpened(sub: string): Promise<number> {
    if (this.#openingPromise) return this.#openingPromise;
    const p: Promise<number> = this.opened(sub).finally(() => {
      if (this.#openingPromise === p) this.#openingPromise = null;
    });
    this.#openingPromise = p;
    return p;
  }

  /** The Directory notes a socket opening here, and says which opening it is (a test makes its answer late). */
  protected async opened(sub: string): Promise<number> {
    return this.env.DIRECTORY.getByName("primary").seen(sub);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // The runtime completed the close.
    }
    await this.#closed(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.#closed(ws);
  }

  /** Its last socket gone: the Directory need not tell it what is for them (the latest opening's, so not one after). */
  async #closed(gone: WebSocket): Promise<void> {
    if (this.ctx.getWebSockets().some((ws) => ws !== gone && ws.readyState === WebSocket.OPEN)) return;
    this.#lastSeenAt = null;
    const { sub } = gone.deserializeAttachment() as { sub: string };
    const gen = this.ctx.storage.kv.get<number>("events-gen");
    if (gen !== undefined) await this.env.DIRECTORY.getByName("primary").closed(sub, gen);
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/events") return this.events(request);
    const token = bearerToken(request);
    const claims = token ? await verifyToken(this.env, token, "access") : null;
    const data = this.data();
    if (!claims || !this.session(data, claims)) return denied();
    if (!this.charge()) return limited(minuteLeft());
    const path = new URL(request.url).pathname;
    if (path === "/v1/auth/session" && request.method === "GET")
      return reply({
        subject: claims.sub,
        email: data!.email,
        name: data!.name ?? "",
        picture: data!.picture ?? "",
        session_id: claims.sid,
        expires_at: claims.exp,
      });
    if (path === "/v1/auth/sessions" && request.method === "GET")
      return reply({
        sessions: data!.sessions
          .filter((s) => s.expires > nowSeconds() && s.idle > nowSeconds())
          .map((s) => ({
            id: s.id,
            name: s.name,
            created_at: s.created,
            expires_at: s.expires,
            refresh_expires_at: s.idle,
            current: s.id === claims.sid,
          })),
      });
    const target = /^\/v1\/auth\/sessions\/([0-7][0-9A-HJKMNP-TV-Z]{25})$/.exec(path)?.[1];
    if (target && request.method === "DELETE") {
      await this.revoke(data!, target, "removed");
      await this.schedule(data!);
      return reply({ revoked: true });
    }
    return reply({ error: "not_found" }, 404);
  }
}
