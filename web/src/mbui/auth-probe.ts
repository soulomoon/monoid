// Whether this browser has an account signed in, read before anything of the app is fetched (boot-gate.ts): the
// accounts the sign-in page handed on and no core took in yet (`stillfail.signedIn`, login/handed.ts), else the core's
// own list where its host keeps it (client/core-ts/src/hosts/web.ts: IndexedDB `stillfail-core`, store `values`, key
// `accounts`, read as client/core-ts/src/accounts.ts `readStored` reads it). Only read: a database not there is never
// made, one opened is closed at once and let go of should another tab upgrade it.
//
// It fails open: what cannot be read (storage refused, the database unopened or slow, a list not the core's) is
// `unknown`, which the page takes as signed in and loads the app, never sending a signed-in person to sign in again.
// Kept free of the DOM's globals (what it reads is handed in) so test/web-boot-gate.test.ts runs it in Node.
import { handedOn } from "../login/handed.ts";

export type AuthProbeState = "signed-in" | "signed-out" | "unknown";

/** The core's database, its store of values and the key its accounts are under (hosts/web.ts, accounts.ts). */
const DATABASE = "stillfail-core";
const STORE = "values";
const ACCOUNTS = "accounts";

/** How long the database may take to answer before the page loads the app anyway. */
const PROBE_MS = 1500;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** An account entry as `readStored` takes one. */
function isStored(a: unknown): boolean {
  if (!isObject(a)) return false;
  const { sub, email, name, picture, access, refresh, access_expires, session } = a;
  if ([sub, email, name, picture, access, refresh].some((v) => typeof v !== "string") || typeof access_expires !== "number") return false;
  return session === undefined || typeof session === "string";
}

/** What the core's stored accounts (`raw`: the value IndexedDB gave, bytes of JSON) say: none kept is signed out, a
 *  list of none too; a list of accounts signed in; anything else (not bytes, not JSON, an entry broken) unknown, as the
 *  core's `Accounts.isUnloaded()` takes it. */
export function parseStoredAccounts(raw: unknown): AuthProbeState {
  if (raw === null || raw === undefined) return "signed-out";
  let bytes: Uint8Array;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (typeof raw === "object" && typeof (raw as { length?: unknown }).length === "number") bytes = new Uint8Array(raw as ArrayLike<number>);
  else return "unknown";
  let list: unknown;
  try {
    list = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return "unknown";
  }
  if (!Array.isArray(list) || !list.every(isStored)) return "unknown";
  return list.length > 0 ? "signed-in" : "signed-out";
}

/** What of IndexedDB the probe uses (the browser's `indexedDB`, or a test's). */
export interface IdbFactory {
  open(name: string): IDBOpenDBRequest;
}

export interface ProbeDeps {
  /** The accounts handed on (login/handed.ts `handedOn`), or null where storage refused access. */
  readHanded?: () => readonly unknown[] | null;
  /** The browser's IndexedDB; undefined where it has none. */
  indexedDB?: IdbFactory | undefined;
  timeoutMs?: number;
}

/** The core's stored accounts read once, readonly (see the file's head). */
function probeDatabase(idb: IdbFactory, timeoutMs: number): Promise<AuthProbeState> {
  return new Promise((resolve) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const settle = (state: AuthProbeState) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(state);
    };
    // timer: a deadline (a database that does not answer: the app loads anyway)
    deadline = setTimeout(() => settle("unknown"), timeoutMs);
    let request: IDBOpenDBRequest;
    try {
      request = idb.open(DATABASE);
    } catch {
      settle("unknown");
      return;
    }
    let absent = false;
    request.onupgradeneeded = (event) => {
      // (none there: its making aborted, so none is left behind; the core makes its own as it runs)
      if (event.oldVersion === 0) {
        absent = true;
        try {
          request.transaction?.abort();
        } catch {
          // (aborted already)
        }
      }
    };
    request.onerror = (event) => {
      // (the abort above is this request's error: kept from the page's error handlers)
      event.preventDefault?.();
      settle(absent ? "signed-out" : "unknown");
    };
    request.onblocked = () => settle("unknown");
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (settled) {
        db.close();
        return;
      }
      try {
        if (!db.objectStoreNames.contains(STORE)) {
          db.close();
          settle("signed-out");
          return;
        }
        const tx = db.transaction(STORE, "readonly");
        const fail = (event: Event) => {
          event.preventDefault?.();
          db.close();
          settle("unknown");
        };
        // (a transaction aborted or failed, its get never answering: at once, not at the deadline)
        tx.onabort = fail;
        tx.onerror = fail;
        const get = tx.objectStore(STORE).get(ACCOUNTS);
        get.onsuccess = () => {
          db.close();
          settle(parseStoredAccounts(get.result));
        };
        get.onerror = fail;
      } catch {
        db.close();
        settle("unknown");
      }
    };
  });
}

/** Whether an account is signed in here: the accounts handed on at once where there are any, else the core's own. */
export async function probeAuth(deps: ProbeDeps = {}): Promise<AuthProbeState> {
  const readHanded = deps.readHanded ?? handedOn;
  try {
    const accounts = readHanded();
    if (accounts === null) return "unknown";
    if (accounts.length > 0) return "signed-in";
  } catch {
    // (storage refused, a private window: nothing to tell by)
    return "unknown";
  }
  const idb = "indexedDB" in deps ? deps.indexedDB : (globalThis as { indexedDB?: IdbFactory }).indexedDB;
  if (!idb) return "unknown";
  return probeDatabase(idb, deps.timeoutMs ?? PROBE_MS);
}
