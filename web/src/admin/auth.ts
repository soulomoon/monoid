// The accounts signed in on the console's origin, kept where the client core kept them (so a browser that ran the
// console on the core keeps its sign-in): IndexedDB `stillfail-core` (version 2), store `values`, key `accounts`, the
// UTF-8 JSON of the core's StoredAccount[] (client/core-ts/src/accounts.ts, client/core-ts/src/hosts/web.ts). The
// console runs no core: it reads and writes them here, each change one read-and-write transaction; takes in what the
// sign-in page handed on (login/handed.ts, the core's `migrate`); refreshes a token as the core does (POST
// /v1/auth/refresh, Bearer refresh, `{ request_id }`, given up after a minute); and signs out (POST /v1/auth/logout,
// `{ all: false }`).
//
// A refresh rotates the session and the cloud revokes the whole session when a rotated refresh token comes again
// (cloud/src/account.ts `refresh_reused`), so two tabs never refresh one account at once: a Web Lock per account
// (`stillfail-admin-refresh-<sub>`), and inside it the stored accounts read again, a token another tab got taken as it is;
// a core worker of a console from before still open in another tab is told this build is newer, and retires
// (web/src/core/worker.ts, `stillfail-core-builds`). What changes is told to the origin's other tabs (BroadcastChannel
// `stillfail-admin-accounts`). Each sign-in is its own `session` (a ULID, as the core gives one): what was asked for
// one session never lands on the next sign-in of the same account.
import { useSyncExternalStore } from "preact/compat";
import { t } from "../../ui/src/words.ts";
import { handedOn, kept, type Handed } from "../login/handed.ts";

declare const __BUILT_AT__: number;

const DATABASE = "stillfail-core";
const VERSION = 2;
const STORE = "values";
const RECORDS = "records";
const KEY = "accounts";
const CHANNEL = "stillfail-admin-accounts";
/** A token this close to its end (seconds) is refreshed first, as the core does. */
const MARGIN_S = 60;
/** A refresh that has not answered in this long is given up (the account kept): client/core-ts/src/accounts.ts. */
export const REFRESH_TIMEOUT_MS = 60_000;
let refreshTimeout = REFRESH_TIMEOUT_MS;

/** Tests: how long a refresh is waited for. */
export function setRefreshTimeoutForTests(ms: number): void {
  refreshTimeout = ms;
}

/** An account as the core keeps it (client/core-ts/src/accounts.ts StoredAccount): `access_expires` in epoch seconds. */
export type StoredAccount = {
  sub: string;
  email: string;
  name: string;
  picture: string;
  access: string;
  refresh: string;
  access_expires: number;
  session?: string;
};

/** A signed-in account, as the pages see it: never its tokens. `session`: which sign-in of it this is. */
export interface Account {
  sub: string;
  email: string;
  name: string;
  picture: string;
  session: string;
}

/** Why a call as an account failed: the cloud's code (`signed_out` once its session is gone) and its HTTP status. */
export class AuthError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

/** This browser's accounts could not be read (its storage refused, or what is there is not the core's). */
export class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageError";
  }
}

const sessionOf = (a: StoredAccount): string => a.session ?? "";
const view = (a: StoredAccount): Account => ({ sub: a.sub, email: a.email, name: a.name, picture: a.picture, session: sessionOf(a) });

/** The core's reading of a StoredAccount list: every field of its type, else none of it (client/core-ts/src/accounts.ts readStored). */
export function readStored(raw: unknown): StoredAccount[] | null {
  if (!Array.isArray(raw)) return null;
  const out: StoredAccount[] = [];
  for (const a of raw as Record<string, unknown>[]) {
    if (a === null || typeof a !== "object" || Array.isArray(a)) return null;
    const { sub, email, name, picture, access, refresh, access_expires, session } = a;
    if ([sub, email, name, picture, access, refresh].some((v) => typeof v !== "string") || typeof access_expires !== "number") return null;
    if (session !== undefined && typeof session !== "string") return null;
    const entry = { sub, email, name, picture, access, refresh, access_expires } as StoredAccount;
    if (typeof session === "string" && session.length > 0) entry.session = session;
    out.push(entry);
  }
  return out;
}

/** As the core writes one: its fields alone, in its order. */
function stored(a: StoredAccount): StoredAccount {
  const out: StoredAccount = { sub: a.sub, email: a.email, name: a.name, picture: a.picture, access: a.access, refresh: a.refresh, access_expires: a.access_expires };
  if (typeof a.session === "string" && a.session.length > 0) out.session = a.session;
  return out;
}

// ── IndexedDB, as the core's web host opens it ─────────────────────────────

let opening: Promise<IDBDatabase> | null = null;

/** The core's database, made as the core makes it (both its stores) where it is not there yet. */
function database(): Promise<IDBDatabase> {
  if (opening) return opening;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      if (typeof indexedDB === "undefined") throw new Error("IndexedDB");
      request = indexedDB.open(DATABASE, VERSION);
    } catch (e) {
      // (refused at once, a private window's say)
      return reject(new StorageError(e instanceof Error ? e.message : String(e)));
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of [STORE, RECORDS]) if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
    };
    request.onsuccess = () => {
      const db = request.result;
      // (another tab upgrading it later is not held up by this one; one the browser closed is opened again)
      db.onversionchange = () => { db.close(); if (opening === pending) opening = null; };
      db.onclose = () => { if (opening === pending) opening = null; };
      resolve(db);
    };
    request.onerror = () => reject(new StorageError(request.error?.message ?? "IndexedDB"));
  });
  opening = pending;
  // (one that failed is asked again next time)
  pending.catch(() => { if (opening === pending) opening = null; });
  return pending;
}

const bytesOf = (v: unknown): Uint8Array => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v as ArrayLike<number>));

function parsed(raw: unknown): StoredAccount[] | null {
  if (raw === undefined || raw === null) return [];
  try {
    return readStored(JSON.parse(new TextDecoder().decode(bytesOf(raw))));
  } catch {
    return null;
  }
}

/**
 * The stored accounts read and, where `change` says so (a new list), written in the one transaction: nothing another
 * tab writes comes between. What cannot be read is never written over (StorageError). Answers the list as it now is.
 */
async function update(change: (disk: StoredAccount[]) => StoredAccount[] | null): Promise<StoredAccount[]> {
  const db = await database();
  return new Promise<StoredAccount[]>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(STORE, "readwrite");
    } catch (e) {
      opening = null;
      return reject(new StorageError(e instanceof Error ? e.message : String(e)));
    }
    let result: StoredAccount[] = [];
    let failed: Error | null = null;
    const store = tx.objectStore(STORE);
    const get = store.get(KEY);
    get.onsuccess = () => {
      const disk = parsed(get.result);
      if (disk === null) {
        failed = new StorageError("accounts");
        tx.abort();
        return;
      }
      let next: StoredAccount[] | null;
      try {
        next = change(disk);
      } catch (e) {
        failed = e instanceof Error ? e : new Error(String(e));
        tx.abort();
        return;
      }
      result = next ?? disk;
      if (next !== null) store.put(new TextEncoder().encode(JSON.stringify(next.map(stored))), KEY);
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(failed ?? new StorageError(tx.error?.message ?? "IndexedDB"));
    tx.onabort = () => reject(failed ?? new StorageError(tx.error?.message ?? "IndexedDB"));
  });
}

const read = () => update(() => null);

// ── the list, in memory, as the pages read it ────────────────────────────

let list: StoredAccount[] | undefined;
let shown: Account[] | undefined;
let broken: StorageError | null = null;
const watchers = new Set<() => void>();
let channel: BroadcastChannel | null = null;
let builds: BroadcastChannel | null = null;

function notify(): void {
  for (const f of [...watchers]) f();
}

function set(next: StoredAccount[]): void {
  list = next;
  broken = null;
  const views = next.map(view);
  // (the same accounts as before: the same list, so what draws them is not drawn again)
  if (!shown || shown.length !== views.length || views.some((v, i) => JSON.stringify(v) !== JSON.stringify(shown![i]))) shown = views;
  notify();
}

function tell(): void {
  try { channel?.postMessage("accounts"); } catch { /* a tab alone */ }
}

/** The signed-in accounts; undefined until read (or while they cannot be: `storageFailure`). */
export function accounts(): Account[] | undefined {
  return shown;
}

/** Why the accounts could not be read, while they cannot: not the same as none signed in. */
export function storageFailure(): StorageError | null {
  return broken;
}

export function onAccounts(f: () => void): () => void {
  watchers.add(f);
  return () => { watchers.delete(f); };
}

/** The signed-in accounts, drawn again as they change; undefined until read. */
export function useAccounts(): Account[] | undefined {
  return useSyncExternalStore(onAccounts, accounts, accounts);
}

/** Whether this tab gave way to the build served now, drawn again as it does. */
export function useRetired(): boolean {
  return useSyncExternalStore(onAccounts, isRetired, isRetired);
}

/** Why they cannot be read, drawn again as it changes. */
export function useStorageFailure(): StorageError | null {
  return useSyncExternalStore(onAccounts, storageFailure, storageFailure);
}

/** A ULID (26 characters of Crockford's base32), as the core names a refresh's request and a session. */
export function ulid(now = Date.now()): string {
  const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let time = Math.trunc(now);
  const out: string[] = new Array(26);
  for (let i = 9; i >= 0; i--) {
    out[i] = ALPHABET[time % 32]!;
    time = Math.floor(time / 32);
  }
  const random = crypto.getRandomValues(new Uint8Array(16));
  for (let i = 0; i < 16; i++) out[10 + i] = ALPHABET[random[i]! % 32]!;
  return out.join("");
}

/**
 * The accounts the sign-in page handed on, taken in (as the core's `migrate` takes them): one not here added; one here
 * replaced only by a newer sign-in (another refresh token, expiring later), which is a sign-in of its own (a new
 * `session`); the same as kept, or older, changes nothing.
 */
export function merged(disk: StoredAccount[], handed: Handed[]): { list: StoredAccount[]; changed: boolean } {
  const next = [...disk];
  let changed = false;
  for (const item of handed) {
    const { sub, email, access, refresh, accessExpires } = item;
    if (typeof sub !== "string" || typeof email !== "string" || typeof access !== "string" || typeof refresh !== "string" || typeof accessExpires !== "number") continue;
    const name = item.name ?? "";
    const picture = item.picture ?? "";
    if (typeof name !== "string" || typeof picture !== "string") continue;
    const i = next.findIndex((a) => a.sub === sub);
    if (i < 0) {
      next.push({ sub, email, name, picture, access, refresh, access_expires: accessExpires, session: ulid() });
      changed = true;
    } else if (next[i]!.refresh !== refresh && next[i]!.access_expires < accessExpires) {
      next[i] = { sub, email, name, picture, access, refresh, access_expires: accessExpires, session: ulid() };
      changed = true;
    }
  }
  return { list: next, changed };
}

/** Runs `f` holding this origin's lock `name` (every tab's), or alone where the browser has none. */
async function locked<T>(name: string, f: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : (navigator as { locks?: LockManager }).locks;
  if (!locks?.request) return f();
  return locks.request(name, f) as Promise<T>;
}

/** This build, as the core's workers name theirs (web/src/core/worker.ts): a later one than any of theirs. */
const BUILT = typeof __BUILT_AT__ === "number" ? __BUILT_AT__ : Date.now();

/** Whether this tab gave way to the build the origin serves now (a rollback): it refreshes and writes nothing more. */
let retired = false;
export const isRetired = (): boolean => retired;
/** The older builds told this one is newer: each told once. */
const replied = new Set<number>();

/** Which build the origin serves now: this document's (`ours`), another (`other`: rolled back, or on since), or not
 * known (it could not be asked, or what it answered names no script): never taken for this one. */
export type Served = "ours" | "other" | "unknown";
const scriptOf = (html: string): string | null => /<script[^>]*type="module"[^>]*src="([^"]+)"/.exec(html)?.[1] ?? null;
let served = async (): Promise<Served> => {
  const ours = typeof document === "undefined" ? null : document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src") ?? null;
  try {
    const answer = await fetch(`${origin()}/`, { cache: "no-store" });
    if (!answer.ok) return "unknown";
    const theirs = scriptOf(await answer.text());
    if (ours === null || theirs === null) return "unknown";
    return theirs === ours ? "ours" : "other";
  } catch {
    return "unknown";
  }
};

/** Tests: how this tab finds out which build the origin serves. */
export function setServedForTests(check: () => Promise<Served>): void {
  served = check;
}

let checking: Promise<Served> | null = null;

/**
 * The origin's tabs, followed: another changing the accounts (read again); a core worker of a console from before (or a
 * tab of it opened later) told this build is newer, and retires, refreshing nothing this tab refreshes. Each time one
 * speaks up, which build the origin serves is asked (one ask at a time): this one, and each such build is told once;
 * another (a rollback, to it or past it), and this tab gives way, so the two never take turns telling each other to
 * go; not known, and nothing is done.
 */
function listen(): void {
  if (typeof BroadcastChannel === "undefined" || channel) return;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = () => { void reload(); };
  // (where the runtime keeps a process up for it, it does not: Node's)
  (channel as { unref?: () => void }).unref?.();
  const told = new BroadcastChannel("stillfail-core-builds");
  builds = told;
  (told as { unref?: () => void }).unref?.();
  told.onmessage = (event: MessageEvent) => {
    const other = (event.data as { built?: unknown } | null)?.built;
    if (typeof other !== "number" || other >= BUILT || retired) return;
    checking ??= served().finally(() => { checking = null; });
    void checking.then((now) => {
      if (retired) return;
      if (now === "other") retire();
      else if (now === "ours" && !replied.has(other)) {
        replied.add(other);
        told.postMessage({ built: BUILT });
      }
    });
  };
  told.postMessage({ built: BUILT });
}

function retire(): void {
  retired = true;
  for (const c of [channel, builds]) try { c?.close(); } catch { /* gone */ }
  channel = builds = null;
  notify();
}

let loading: Promise<Account[]> | null = null;

/**
 * The accounts as they are stored, with what the sign-in page handed on taken in first (and let go of there only once
 * written); read once, then followed. Rejects (StorageError, `storageFailure`) where they cannot be read: asked again
 * by `retryAccounts`.
 */
export function loadAccounts(): Promise<Account[]> {
  loading ??= (async () => {
    // (no channel where the browser gives none: this tab alone, its accounts read all the same)
    try { listen(); } catch { channel = builds = null; }
    const handed = handedOn();
    try {
      let took = false;
      const disk = await update((now) => {
        if (!handed?.length) return null;
        const { list: next, changed } = merged(now, handed);
        took = changed;
        return changed ? next : null;
      });
      // (written, or nothing to write: let go of on the sign-in page's side)
      if (handed?.length) kept(handed);
      if (took) tell();
      set(disk);
    } catch (e) {
      loading = null;
      broken = e instanceof StorageError ? e : new StorageError(e instanceof Error ? e.message : String(e));
      shown = undefined;
      notify();
      throw broken;
    }
    return shown!;
  })();
  return loading;
}

/** The accounts read again, after they could not be. */
export const retryAccounts = (): Promise<Account[]> => loadAccounts();

/** The accounts read again (another tab changed them). */
async function reload(): Promise<void> {
  try {
    set(await read());
  } catch { /* kept as they were */ }
}

const origin = () => location.origin;

const signedOut = (email?: string) => new AuthError("signed_out", email ? t("core-logic.accounts.session_expired", { email }) : t("core-logic.accounts.signed_out"), 401);

/** `sub`'s sign-in `session` (holding `refresh`, where given) taken out of the stored accounts: never a later sign-in. */
async function forget(sub: string, session: string, refresh?: string): Promise<void> {
  let changed = false;
  const next = await update((disk) => {
    const left = disk.filter((a) => !(a.sub === sub && sessionOf(a) === session && (refresh === undefined || a.refresh === refresh)));
    changed = left.length !== disk.length;
    return changed ? left : null;
  });
  if (changed) tell();
  set(next);
}

const refreshing = new Map<string, Promise<string>>();

/**
 * A token to call as `sub` with now: the one kept while it is good for another minute (and is not `rejected`, the one
 * the cloud just refused), else a refreshed one, asked once at a time in this tab and across the origin's tabs.
 */
export function accessToken(sub: string, rejected?: string): Promise<string> {
  if (retired) return Promise.reject(new AuthError("retired", t("web-login.reload")));
  const a = list?.find((x) => x.sub === sub);
  if (!a) return Promise.reject(signedOut());
  if (a.access !== rejected && a.access_expires - MARGIN_S > Date.now() / 1000) return Promise.resolve(a.access);
  const key = `${sub}\n${sessionOf(a)}`;
  let pending = refreshing.get(key);
  if (!pending) {
    pending = locked(`stillfail-admin-refresh-${sub}`, () => refresh(sub, a, rejected)).finally(() => refreshing.delete(key));
    refreshing.set(key, pending);
  }
  return pending;
}

const fresh = (a: StoredAccount, rejected?: string) => a.access !== rejected && a.access_expires - MARGIN_S > Date.now() / 1000;

/** POST /v1/auth/refresh with `refresh`, its answer read, within REFRESH_TIMEOUT_MS. */
async function ask(refresh: string): Promise<{ status: number; tokens: { access_token?: unknown; refresh_token?: unknown; expires_at?: unknown } | null }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), refreshTimeout); // timer: a refresh's deadline, as the core's
  (timer as { unref?: () => void }).unref?.();
  try {
    const response = await fetch(`${origin()}/v1/auth/refresh`, {
      method: "POST",
      // (a refresh asked twice with its one `request_id` is answered the same: client/core-ts/src/accounts.ts #post)
      headers: { "content-type": "application/json", authorization: `Bearer ${refresh}`, "x-stillfail-hedge": "1" },
      body: JSON.stringify({ request_id: ulid() }),
      signal: abort.signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { status: response.status, tokens: null };
    }
    // (its body cut off at the deadline is the deadline's, not an unreadable answer)
    return { status: response.status, tokens: await response.json().catch((e: unknown) => { if (abort.signal.aborted) throw e; return null; }) };
  } catch (e) {
    if (abort.signal.aborted) throw new AuthError("timeout", t("core-logic.mesh.timed_out"));
    throw new AuthError("network", e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}

async function refresh(sub: string, known: StoredAccount, rejected?: string): Promise<string> {
  if (retired) throw new AuthError("retired", t("web-login.reload"));
  // Another tab (or the core of a console from before) may have refreshed while this one waited: theirs is the session now.
  const disk = await read();
  const now = disk.find((a) => a.sub === sub && sessionOf(a) === sessionOf(known));
  if (!now) {
    set(disk);
    throw signedOut();
  }
  if (fresh(now, rejected)) {
    set(disk);
    return now.access;
  }
  const { status, tokens } = await ask(now.refresh);
  if (status === 401) {
    // The session is over (signed out elsewhere, expired, revoked): the account goes, from every tab.
    await forget(sub, sessionOf(now), now.refresh);
    throw signedOut(now.email);
  }
  if (status < 200 || status >= 300) throw new AuthError("refresh_failed", t("core-logic.accounts.refresh_failed", { status }), status);
  if (!tokens || typeof tokens.access_token !== "string" || typeof tokens.refresh_token !== "string" || typeof tokens.expires_at !== "number") {
    throw new AuthError("refresh_failed", t("core-logic.accounts.refresh_failed", { status }));
  }
  const access = tokens.access_token, rotated = tokens.refresh_token, expires = tokens.expires_at;
  let taken: string | null = null;
  let changed = false;
  // (a tab that gave way meanwhile writes nothing: the build served now keeps the accounts)
  if (retired) throw new AuthError("retired", t("web-login.reload"));
  const next = await update((again) => {
    const i = again.findIndex((a) => a.sub === sub && sessionOf(a) === sessionOf(now));
    if (i < 0) return null;
    const there = again[i]!;
    if (there.refresh !== now.refresh) {
      // (another tab rotated the same sign-in meanwhile: its token, where it is good)
      if (fresh(there, rejected)) taken = there.access;
      return null;
    }
    taken = access;
    changed = true;
    const out = [...again];
    out[i] = { ...there, access, refresh: rotated, access_expires: expires };
    return out;
  });
  if (changed) tell();
  set(next);
  // (signed out, or signed in again, meanwhile: what was asked for that sign-in is not given to the next)
  if (taken === null) throw signedOut();
  return taken;
}

/** Which sign-in of `sub` is signed in now; null where none is. */
export function sessionOfSub(sub: string): string | null {
  const a = list?.find((x) => x.sub === sub);
  return a ? sessionOf(a) : null;
}

/** Signs `sub` out: its session ended at the cloud (whatever it answers), that sign-in gone from every tab; a sign-in
 * of the same account made meanwhile stays. */
export async function signOut(sub: string): Promise<void> {
  const a = list?.find((x) => x.sub === sub);
  if (!a) return;
  const session = sessionOf(a);
  await fetch(`${origin()}/v1/auth/logout`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${a.refresh}` }, body: JSON.stringify({ all: false }) })
    .then((r) => void r.body?.cancel().catch(() => undefined), () => undefined);
  await forget(sub, session);
}

/** Tests: the state of this module forgotten. */
export function resetForTests(): void {
  list = undefined;
  shown = undefined;
  broken = null;
  loading = null;
  opening = null;
  refreshing.clear();
  watchers.clear();
  refreshTimeout = REFRESH_TIMEOUT_MS;
  retired = false;
  replied.clear();
  checking = null;
  for (const c of [channel, builds]) try { c?.close(); } catch { /* none */ }
  channel = null;
  builds = null;
}
