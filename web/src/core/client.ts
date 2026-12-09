import { UNTRACKED_OPERATIONS } from "./operations.ts";
// The UI's side of the core: one channel to the worker
// that runs it, calls with request ids, and subscriptions that survive the
// worker being replaced. Each tab has a dedicated Worker; one of them runs the
// core and the others' relay to it (worker.ts).
import { BUILT_AT } from "./built.ts";
import { BETA } from "../channel.ts";
import { applyDelta, type DeltaOp } from "./delta.ts";
import { t } from "../i18n.ts";
import { DEVICE_GLOBAL_TOPIC_SET } from "../../../client/core-ts/src/topic-policy.ts";

/** What a UI can subscribe to (`Topic` in client/core-ts/src/protocol.ts). */
export type Topic =
  | { topic: "decisionForm"; station: string; form: string }
  | { topic: "policyForm"; station: string; form: string }
  | { topic: "agentEnvForm"; station: string; form: string }
  | { topic: "profileFlow"; station: string; form: string }
  | { topic: "connectFlow"; station: string; form: string }
  | { topic: "slackTokens"; station: string; form: string }
  | { topic: "accounts" }
  | { topic: "workspaces" }
  | { topic: "workspace"; workspace: string }
  | { topic: "link"; station: string }
  | { topic: "overview"; station: string }
  | { topic: "sessions"; station: string }
  | { topic: "session"; station: string; key: string }
  | { topic: "live"; station: string; key: string }
  | { topic: "host"; station: string }
  | { topic: "footprint"; station: string }
  // The agents' memory on a station, read as a page shows it (what was read last shows meanwhile).
  | { topic: "memory"; station: string }
  // What a web link in a message is, read as its card shows (what was read last shows meanwhile).
  | { topic: "linkPreview"; station: string; url: string }
  // What a file a message names is, read as its card shows (what was read last shows meanwhile).
  | { topic: "filePeek"; station: string; key: string; path: string; line?: number }
  // One message of a chat a link names, read as its card shows (what was read last shows meanwhile).
  | { topic: "messagePeek"; station: string; thread: number; seq: number }
  // One chat's row (active or archived) a link names, read on demand as its card shows.
  | { topic: "chatPeek"; station: string; session: string }
  | { topic: "threads"; station: string }
  | { topic: "slackApp"; station: string; connect: string }
  // A station's background jobs still up, each with the chat it is in.
  | { topic: "jobs"; station: string }
  // A job's last `lines` lines of output and when it last grew, current as it grows.
  | { topic: "jobLog"; station: string; job: string; lines: number }
  // A station's logins to its command-line tools: the services it knows and its logins, one
  // login as it stands, and that login's terminal (only while it is looked at).
  | { topic: "machineLogins"; station: string }
  | { topic: "machineLogin"; station: string; id: string }
  | { topic: "machineLoginScreen"; station: string; id: string }
  | { topic: "loginSessions"; account: string }
  // `feedback`: bug reports about still.fail (a cloud from before has none: an error).
  | { topic: "admin"; account: string; list: "me" | "users" | "workspaces" | "invite-codes" | "feedback" | "audit" | "keys" | "hub" }
  | { topic: "adminList"; account: string; list: "users" | "workspaces" | "invite-codes" | "feedback" | "audit" | "keys"; query: string; filter?: string; sort?: string; limit?: number; messages?: number }
  | { topic: "adminItem"; account: string; list: "users" | "workspaces" | "feedback"; id: string }
  | { topic: "adminOverview"; account: string }
  // still.fail's relays and the load on each over the last day or week (a cloud from before has none: a 404).
  | { topic: "adminRelays"; account: string; range?: "day" | "week" }
  | { topic: "adminHubLoad"; account: string; range?: "day" | "week" }
  | { topic: "adminClientMetrics"; account: string; range?: "day" | "week" }
  // Views: put together by the core from the topics above.
  | { topic: "chats"; scope: string; mine: boolean; watching?: boolean }
  // With `drive`: those with a drive, this machine's (`here`) first.
  | { topic: "stations"; scope: string; drive?: boolean; here?: string }
  // This device's connection to a station with every figure: sampled while subscribed, so only where they are drawn
  // (the list says only how it is reached, `way`).
  | { topic: "stationNet"; station: string }
  | { topic: "connects"; scope: string; mine: boolean }
  // An item's page: its chat, or its agent before it has one.
  | { topic: "chat"; station: string; thread: number }
  | { topic: "chat"; station: string; session: string }
  // An agent's execution history, read for people.
  | { topic: "history"; station: string; key: string }
  // What the core is waiting on, when it is worth saying (a core from before it answers an error: nothing to say): a
  // workspace's (its stations, its account's socket, the relay), or with none all of it.
  | { topic: "status"; workspace?: string }
  // What a chat on a station says of its connection, when it says it all decided (client/core-ts/src/pill.ts).
  | { topic: "connection"; station: string }
  // What a person hears about while the client runs: a workspace's, or every one's.
  | { topic: "notices"; workspace?: string }
  // What is written to a chat on this device, until sent: `chat` its key, `thread:<id>`, or `new` (a new chat there).
  | { topic: "draft"; station: string; chat: string }
  // Notifications on this device: on or off, asked, whether to hold pushes, the notices to show now (`notice.claim`),
  // only a workspace's for a page in it.
  | { topic: "notify"; workspace?: string }
  // The chats of a scope a few words find, titles first (not `exclude`, `limit` at most; written on `station`, the
  // other stations' say so): the composer's `@` menu and the switcher. A core from before it answers an error.
  | { topic: "chatSearch"; scope: string; query: string; station?: string; exclude?: string; limit?: number; messages?: number }
  // What a few words find in a workspace, on the device and on every station (views/search.ts): ⌘K and
  // the phone's search. With `kind`, that kind alone, more of it.
  | { topic: "search"; scope: string; query: string; kind?: string; limit?: number }
  // The archived chats of a scope's stations online, newest first by day (client/core-ts/src/views/archive.ts).
  | { topic: "archive"; scope: string; q?: string; limit?: number }
  // A new chat's page in a scope: its stations, the one it starts on and what it runs there, as last picked here.
  | { topic: "newChat"; scope: string }
  // Where something another app shares goes (`source` what is shared, `query` narrowing the chats).
  | { topic: "shareIn"; scope: string; source: string; query?: string }
  // A model control: what it runs on now and what its panel picked (`of`: new, session:<key>, connect:<id>, connect-new).
  | { topic: "pick"; station: string; of: string }
  // A chat's services and background jobs as its pages show them (the same thread or session as its `chat`).
  // A chat's agent in brief, for its card over its avatar: what it did, cost and used, its account and quota, its jobs.
  | { topic: "agentCard"; station: string; key: string }
  // What a chat's agents and other chats' wrote each other, not said in it.
  | { topic: "chatLetters"; station: string; thread: number }
  // What was said in a chat besides words: its pictures, files, links and pull requests.
  | { topic: "chatThings"; station: string; thread: number; q?: string }
  | { topic: "chatJobs"; station: string; thread: number }
  | { topic: "chatJobs"; station: string; session: string }
  // An image of a chat open in the preview: the ones beside it, as the chat's page shows them (the same thread or
  // session as its `chat`; `path` the image's).
  | { topic: "imageNear"; station: string; thread: number; path: string }
  | { topic: "imageNear"; station: string; session: string; path: string }
  // The services and jobs left up a long while on the scope's stations that are up.
  | { topic: "longJobs"; scope: string }
  | { topic: "fleet"; scope: string }
  | { topic: "profiles"; scope: string }
  // What the agents of a scope's stations spent over its last `days` (7 or 30), by day, person, chat, profile and model
  // (client/core-ts/src/views/usage.ts). A core from before it answers an error.
  | { topic: "usage"; scope: string; days?: number; split?: string; only?: { list: string; key: string }; day?: string; all?: boolean; prices?: boolean; autoToOwner?: boolean }
  // What the settings say of the scope as a whole: how many stations have the automatic decisions on
  // (client/core-ts/src/views/settings.ts).
  | { topic: "settings"; scope: string }
  | { topic: "resources"; scope: string; station?: string }
  // A job as it is now (kept current by its events).
  | { topic: "job"; station: string; id: string }
  // A folder of a station's drive: `root` one of its roots' paths, `path` under it ("" the root itself).
  // Read again each time it is shown; what is held shows meanwhile, a refusal is the topic's error.
  | { topic: "drive"; station: string; root: string; path: string }
  // Where a file of a drive was left on this device (a text's offset, a video's time in ms): null before.
  | { topic: "drivePlace"; station: string; root: string; path: string }
  // A folder of a drive as a place on this device shows it: its order, what is chosen, a tree's folders open, its
  // columns' widths, the keys that act (client/core-ts/src/views/browse.ts; `place` the page's own name for it).
  | { topic: "driveBrowse"; owner: string; place: string; view: string; station: string; root: string; path: string; write?: boolean }
  // The files' page's tabs on this device: null before any.
  | { topic: "filesTabs"; workspace: string }
  // How its person likes it on this device, and what the device is (prefs.ts).
  | { topic: "prefs" }
  // What people set going on this device and the core has not finished: each call that changes something, until it
  // answers (client/core-ts/src/doing.ts; doing.ts).
  | { topic: "doing" }
  | { topic: "composer"; key: string }
  | { topic: "previewLoad"; station: string; port: number }
  // What changed in still.fail, as this app shows it (the tab `part`'s first `limit` changes), and what an update
  // brought until `changelog.seen` (`news` alone; client/core-ts/src/changelog.ts).
  | { topic: "changelog"; part?: string; limit?: number; news?: boolean }
  // What each workspace has waiting (how many chats want their person, how many are unread) and the chat last open in
  // it; of those other than `workspace` (the one in view), the most urgent (client/core-ts/src/views/marks.ts).
  | { topic: "workspaceMarks"; workspace?: string }
  // How its members' devices reach a workspace's stations, each way on or off (client/core-ts/src/views/ways.ts).
  | { topic: "workspaceWays"; workspace: string }
  // The workspace's security mode (its lock), and what turning it on would sign (client/core-ts/src/views/lock.ts).
  // A core from before it has neither.
  | { topic: "lock"; workspace: string }
  | { topic: "lockDraft"; workspace: string }
  // A page that decides of the lock shown (设置 › 安全, the vault, waiting to be let in): what the lock's stations keep
  // is read while it shows, `lock` and `vaults` alone reading none of it behind a Hub.
  | { topic: "lockLive"; workspace: string }
  | { topic: "lockPrompts" }
  // A station in several workspaces (client/core-ts/src/views/memberships.ts): the stations of the viewer's other
  // workspaces that could be added to this one, and the workspaces a station is in. A core from before has neither.
  | { topic: "joinable"; workspace: string }
  | { topic: "memberships"; station: string }
  // A station's screens a person can see and drive: a core from before it answers an error.
  | { topic: "screens"; station: string }
  | { topic: "screenCard"; station: string; screen: string }
  // A link to a station's 共享调试 as a message shows it.
  | { topic: "adbCard"; station: string }
  // The vault (client/core-ts/src/views/vault.ts): the viewer's vaults in a workspace and what waits on
  // them; a vault's items. A core from before has neither.
  | { topic: "vaults"; workspace: string }
  | { topic: "vaultItems"; workspace: string; vault: string }
  | { topic: "driveTransfers"; workspace: string }
  // A chat's files being downloaded to this device (client/core-ts views/downloads.ts), how far each has come.
  | { topic: "downloads" }
  | { topic: "vaultUses"; workspace: string; vault: string; item: string };

/** A chat as a page shows it (`client.focus`): by its thread, or its key before it has one; `end`: its end in view. */
interface ChatShown { station: string; thread: number | null; session: string | null; end?: boolean }

/**
 * Where this page's attention is (`client.focus`, client/core-ts/src/attend.ts): in view, looked at, the chat it shows,
 * the workspace it is in (an id, or `local`). Each field given changes; `chat: null` shows none; `left` says the chat
 * named is not shown any more; `newChat`, that the new chat of the workspace named shows (what it goes back to).
 */
export interface Focus { visible?: boolean; focused?: boolean; chat?: ChatShown | null; left?: ChatShown; workspace?: string; newChat?: string }

interface ErrorBody {
  code: string;
  message: string;
  status?: number;
}

/** A call or topic that failed; `code` is the core's (still.fail cloud's codes pass through). */
export class CoreError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(body: ErrorBody) {
    super(body.message);
    this.name = "CoreError";
    this.code = body.code;
    this.status = body.status;
  }
}

/** An error the worker caught in its own tasks (worker.ts), sent to one page to report. */
export interface WorkerFault {
  name: string;
  message: string;
  stack?: string;
}

/** One open channel to a worker. */
export interface Channel {
  post(message: unknown): void;
  close(): void;
}

/**
 * Opens a channel; messages from the worker go to `onMessage`, and `onFail`
 * when the worker is gone or broken (then the client opens a new one).
 */
export type Opener = (onMessage: (data: unknown) => void, onFail: (reason: string) => void) => Channel;

interface CallAuthCtx {
  conn: number;
  ws?: string;
  vault?: string;
  authGen: number;
  vaultGen?: number;
  isVault: boolean;
  isProtectedRead: boolean;
}

interface Pending {
  /** Its answer, with the bytes beside it when it carries some (a file read). */
  resolve: (value: unknown, bytes?: Uint8Array) => void;
  reject: (error: Error) => void;
  /** How far the call has got, for one that says so (a file asked for with `progress`); `bytes` beside a value that carries some (a screen view's frame). */
  onProgress?: ((value: unknown, bytes?: Uint8Array) => void) | undefined;
  /** Authorization context under which this call was signed and sent. */
  authCtx?: CallAuthCtx | undefined;
}

const AUTH_QUEUE_EXEMPT_CALLS = new Set(["auth.begin", "auth.complete", "auth.password"]);
const PROTECTED_READ_CALLS = new Set([
  "vault.open",
  "vault.openItem",
  "vault.export",
  "vault.setup",
  "workspace.createProvisionKey",
  "workspace.enroll",
  "station.file",
  "station.file.part",
]);

interface Subscription {
  topic: Topic;
  onValue: (value: unknown) => void;
  onError: (error: CoreError) => void;
  /** Told, before its first value, that it waits on a station: none of what it shows is on the device (store.ts `waits`). */
  onWaiting?: (() => void) | undefined;
  /** The whole current value, which deltas apply to; unset until the first value and after an error. */
  value?: unknown;
}

export { applyDelta, type DeltaOp } from "./delta.ts";

interface ClientOptions {
  /** Waits before reopening a failed worker; tests pass their own. */
  schedule?: (ms: number, run: () => void) => void;
  /** Errors in the worker (it reports them; the page cannot see them) and the worker failing, for error tracking. */
  onFault?: (error: Error) => void;
  /**
   * The channel is to a worker of the page's own (workerOpener): it ends as the page leaves, and a new one starts if the
   * page comes back. Kept in the back/forward cache with the page, it would be frozen there with the lock the core runs
   * under (worker.ts), and the pages after it would wait on that core for good (an iOS home-screen app coming back from
   * Google's sign-in, 2026-10-09).
   */
  endWithPage?: boolean;
}

// A worker that keeps failing (a broken build, a panic on start) is retried
// with growing pauses rather than in a tight loop.
const RETRY_MS = [0, 1000, 2000, 5000, 10_000, 30_000];
/** A worker that answered before and says nothing this long after the page is back is taken for gone. */
export const WAKE_ANSWER_MS = 5000;

// Promise identity survives thin generated bindings. Only identifying scalar params are retained, never bodies/tokens.
interface CallDetails { name: string; on: Record<string, string | number | boolean>; tracked: boolean }
const calls = new WeakMap<Promise<unknown>, CallDetails>();
let capturing: CallDetails[] | undefined;
/** Identifies the call behind a thin .then/async adapter. Multi-call orchestration keeps local feedback. */
export function captureCall<T>(run: () => Promise<T>): { promise: Promise<T>; details: CallDetails | undefined } {
  const parent = capturing;
  const found: CallDetails[] = [];
  capturing = found;
  try { const promise = run(); return { promise, details: calls.get(promise) ?? (found.length === 1 ? found[0] : undefined) }; }
  finally { capturing = parent; }
}
export const callDetails = (promise: Promise<unknown>) => calls.get(promise);

export class CoreClient {
  readonly #open: Opener;
  readonly #schedule: (ms: number, run: () => void) => void;
  readonly #onFault: (error: Error) => void;
  #channel: Channel | null = null;
  #nextId = 1;
  readonly #calls = new Map<number, Pending>();
  readonly #subs = new Map<number, Subscription>();
  /** Calls made while the worker is being replaced, sent once it is up. */
  #queue: unknown[] = [];
  #failures = 0;
  #closed = false;
  /** The current channel has answered: it was up, so silence from it means something. */
  #up = false;
  /** Bumped by every message from the worker, so a wake can tell whether anything came after it. */
  #heard = 0;
  /** Where this page's attention is, as told last: told again to a worker started anew. */
  #focus: Focus = {};
  readonly #endWithPage: boolean;
  /** The page left and its worker ended with it (`endWithPage`): a new one starts once it is back. */
  #left = false;
  /** Authoritative connection & generation state from Core `{ id: 0, auth }` handshake/boundary messages. */
  #authConn = 0;
  #minAuthConn = 0;
  #everHandshaked = false;
  #authGlobal = 1;
  #authAggregate = 1;
  #authScopes = new Map<string, number>();
  #authVaultGlobal = 1;
  #authVaults = new Map<string, number>();
  #pendingAuthCalls: { id: number; call: string; params: unknown; bytes?: Uint8Array }[] = [];

  constructor(open: Opener, options: ClientOptions = {}) {
    this.#open = open;
    this.#schedule = options.schedule ?? ((ms, run) => void setTimeout(run, ms));
    this.#onFault = options.onFault ?? (() => undefined);
    this.#endWithPage = options.endWithPage ?? false;
    this.#connect();
  }

  /** `signal` stops the call while it is under way; it then fails with `cancelled`. */
  call(name: string, params: unknown = {}, onProgress?: (value: unknown, bytes?: Uint8Array) => void, signal?: AbortSignal): Promise<unknown> {
    return this.#ask(name, params, undefined, onProgress, signal, (resolve) => (value) => resolve(value));
  }

  /**
   * A call with bytes: `bytes` go beside its params (a file's part going up), and it answers with the bytes beside its
   * answer, if any (a file read), never as base64 in either. Otherwise as [call].
   */
  callBytes(name: string, params: unknown, bytes?: Uint8Array, onProgress?: (value: unknown, bytes?: Uint8Array) => void, signal?: AbortSignal): Promise<{ value: unknown; bytes?: Uint8Array }> {
    return this.#ask(name, params, bytes, onProgress, signal, (resolve) => (value, got) => resolve(got === undefined ? { value } : { value, bytes: got }));
  }

  #needsAuthQueue(name: string): boolean {
    if (name.startsWith("client.") || name.startsWith("prefs.") || name.startsWith("changelog.")) return false;
    if (AUTH_QUEUE_EXEMPT_CALLS.has(name)) return false;
    return name.includes(".");
  }

  #ask<T>(name: string, params: unknown, bytes: Uint8Array | undefined, onProgress: Pending["onProgress"], signal: AbortSignal | undefined, answered: (resolve: (v: T) => void) => Pending["resolve"]): Promise<T> {
    if (this.#closed) return Promise.reject(new CoreError({ code: "closed", message: t("web-main.core.closed") }));
    if (signal?.aborted) return Promise.reject(new CoreError({ code: "cancelled", message: t("web-main.core.cancelled") }));
    const id = this.#nextId++;
    const needsAuth = this.#needsAuthQueue(name);
    if (needsAuth && this.#authConn === 0 && this.#everHandshaked) {
      // Fail-closed tradeoff during reconnect (`#everHandshaked && #authConn === 0`): reject old-page
      // protected calls with `auth_stale` and let the caller/user retry after the new handshake rather
      // than queuing and silently re-signing pre-reconnect page intent under a potentially new identity.
      return Promise.reject(new CoreError({ code: "auth_stale", message: t("core-misc.auth.stale") }));
    }
    const promise = new Promise<T>((resolve, reject) => {
      let cleanup = () => {};
      const settleResolve = (value: T) => { cleanup(); resolve(value); };
      const settleReject = (error: unknown) => { cleanup(); reject(error); };
      const pending: Pending = { resolve: answered(settleResolve), reject: settleReject, onProgress };
      this.#calls.set(id, pending);
      if (needsAuth && this.#authConn === 0) {
        this.#pendingAuthCalls.push(bytes === undefined ? { id, call: name, params } : { id, call: name, params, bytes });
      } else {
        const signed = this.#callAuthFor(name, params);
        if (signed !== undefined) pending.authCtx = signed.ctx;
        const auth = signed?.auth;
        this.#send(
          bytes === undefined
            ? auth !== undefined
              ? { id, call: name, params, auth }
              : { id, call: name, params }
            : auth !== undefined
              ? { id, call: name, params, bytes, auth }
              : { id, call: name, params, bytes },
        );
      }
      if (signal && this.#calls.has(id)) {
        const onAbort = () => {
          if (!this.#calls.has(id)) return;
          const queuedIdx = this.#pendingAuthCalls.findIndex((q) => q.id === id);
          if (queuedIdx >= 0) {
            this.#pendingAuthCalls.splice(queuedIdx, 1);
            this.#calls.delete(id);
            settleReject(new CoreError({ code: "cancelled", message: t("web-main.core.cancelled") }));
            return;
          }
          // The core answers `cancelled`; with no worker to tell, it is so here and now.
          if (this.#channel) {
            this.#post({ id, cancel: true });
          } else {
            this.#calls.delete(id);
            this.#queue = this.#queue.filter((m) => (m as { id?: number }).id !== id);
            settleReject(new CoreError({ code: "cancelled", message: t("web-main.core.cancelled") }));
          }
        };
        cleanup = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    const on = Object.fromEntries(Object.entries((params ?? {}) as Record<string, unknown>).filter(([k, v]) =>
      !/token|code|password|secret/i.test(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean"))) as CallDetails["on"];
    const details = { name, on, tracked: !UNTRACKED_OPERATIONS.has(name) };
    calls.set(promise, details);
    capturing?.push(details);
    return promise;
  }

  /** Values arrive on `onValue` (the whole current value each time, deltas already applied); returns the unsubscribe. */
  subscribe(topic: Topic, onValue: (value: unknown) => void, onError: (error: CoreError) => void, onWaiting?: () => void): () => void {
    const id = this.#nextId++;
    this.#subs.set(id, { topic, onValue, onError, onWaiting });
    // While the worker is being replaced, #connect subscribes everything anew.
    if (this.#channel) this.#post({ id, subscribe: topic, keyed: true });
    return () => {
      if (this.#subs.delete(id) && this.#channel) this.#post({ id, unsubscribe: true });
    };
  }

  /** Tells the core where this page's attention is (see `Focus`); a core from before it refuses it (`unknown_call`). */
  focus(part: Focus): Promise<unknown> {
    // (a new chat shown is kept by the core as what its workspace goes back to: not said again to a core started anew)
    const { left, newChat: _, ...rest } = part;
    const next: Focus = { ...this.#focus, ...rest };
    if (left && next.chat && same(next.chat, left)) next.chat = null;
    this.#focus = next;
    return this.call("client.focus", part);
  }

  /** The page is going away (or into the back/forward cache): the worker drops this client, or ends (`endWithPage`). */
  suspend(): void {
    if (this.#channel) {
      this.#post({ bye: true });
      if (!this.#endWithPage) return;
      this.#channel.close();
      this.#channel = null;
    }
    if (this.#endWithPage) this.#left = true;
  }

  /**
   * The page is back from the back/forward cache: the worker forgot us (or ended as the page left: a new one), so
   * subscribe again. Calls in flight were lost with the old client.
   */
  resume(): void {
    if (this.#left) return this.#back();
    this.#invalidateConnectionState();
    this.#rejectCalls(t("web-main.core.resumed"));
    if (this.#channel) for (const [id, sub] of this.#subs) this.#post({ id, subscribe: sub.topic, keyed: true });
    this.#refocus();
  }

  /**
   * Back after its worker ended with the page leaving: what was asked of that one is lost, and a new one is told every
   * subscription and where the page is.
   */
  #back(): void {
    this.#invalidateConnectionState();
    this.#rejectCalls(t("web-main.core.resumed"));
    this.#left = false;
    this.#connect();
  }

  /**
   * The page is back after `away` ms hidden (a phone's page frozen in the background): the core gives up what went
   * out before and reconnects (client/core-ts/src/wake.ts). A worker that was up and now says nothing at all is gone
   * (the system can end it without a word to its port): a new one is started.
   */
  wake(away: number): void {
    if (this.#closed) return;
    // Shown again after leaving without the cache bringing it back (no pageshow said so): its worker is started anew.
    if (this.#left) this.#back();
    const channel = this.#channel;
    const heard = this.#heard;
    // With the worker being replaced it waits in the queue: a worker joined again (a shared one) is the same core.
    this.call("client.wake", { away: Math.max(0, Math.round(away)) }).catch(() => undefined);
    if (!this.#up || !channel) return;
    this.#schedule(WAKE_ANSWER_MS, () => {
      if (this.#channel !== channel || this.#heard !== heard) return;
      // A worker only frozen longer than this, not gone, drops this page's client rather than keep it.
      this.#post({ bye: true });
      this.#restart(t("web-main.core.wakeSilent"));
    });
  }

  /**
   * The device's network changed (it came back online): every connection the core has was on the old one, so all
   * that is under way is given up and opened anew (client/core-ts/src/wake.ts). A core from before this takes it for a
   * wake after no time away, which does nothing.
   */
  networkChanged(): void {
    if (this.#closed) return;
    this.call("client.wake", { away: 0, network: true }).catch(() => undefined);
  }

  /**
   * A person asked to try again (重试 where a station or still.fail cloud shows down): what waits stops waiting, and
   * the connections are tried against new ones, but nothing under way is failed (client/core-ts/src/wake.ts). `network`
   * goes with it for a core from before `retry`, which takes it for the network changed.
   */
  retry(): void {
    if (this.#closed) return;
    this.call("client.wake", { away: 0, network: true, retry: true }).catch(() => undefined);
  }

  close(): void {
    this.#closed = true;
    this.#rejectCalls(t("web-main.core.closed"));
    this.#subs.clear();
    this.#channel?.close();
    this.#channel = null;
  }

  #connect(): void {
    if (this.#closed || this.#left || this.#channel) return;
    let channel: Channel | null = null;
    // Late news from a channel already replaced is ignored.
    const current = () => channel !== null && channel === this.#channel;
    try {
      channel = this.#open(
        (data) => { if (current()) this.#receive(data); },
        (reason) => { if (current()) this.#restart(reason); },
      );
    } catch (error) {
      this.#channel = null;
      this.#retry();
      console.error("still.fail core: could not start the worker", error);
      return;
    }
    this.#channel = channel;
    this.#up = false;
    this.#authConn = 0;
    for (const [id, sub] of this.#subs) this.#post({ id, subscribe: sub.topic, keyed: true });
    const queued = this.#queue;
    this.#queue = [];
    for (const message of queued) this.#post(message);
    this.#refocus();
  }

  #callAuthFor(name: string, params: unknown): { auth: Record<string, unknown>; ctx: CallAuthCtx } | undefined {
    if (this.#authConn <= 0 || !this.#needsAuthQueue(name)) return undefined;
    const p = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : null;
    let ws: string | undefined;
    // (an operator's `admin.*` call names the workspace it changes, not a scope of theirs: client-auth.ts)
    if (p && !name.startsWith("admin.")) {
      if (typeof p.workspace === "string" && p.workspace !== "") ws = p.workspace;
      else if (typeof p.scope === "string" && p.scope !== "") ws = p.scope;
      else if (typeof p.station === "string" && p.station.includes("/")) ws = p.station.slice(0, p.station.indexOf("/"));
      else if (typeof p.key === "string") {
        if (p.key.startsWith("new:") && p.key.length > 4) ws = p.key.slice(4);
        else if (p.key.includes("/")) ws = p.key.slice(0, p.key.indexOf("/"));
      }
    }
    const authGen = ws !== undefined ? Math.max(this.#authGlobal, this.#authScopes.get(ws) ?? 0) : this.#authGlobal;
    const auth: Record<string, unknown> = { conn: this.#authConn, authGen };
    if (ws !== undefined) auth.workspace = ws;
    if (p && typeof p.account === "string" && p.account !== "") auth.account = p.account;
    let vault: string | undefined;
    let vaultGen: number | undefined;
    const isVault = name.startsWith("vault.") && name !== "vault.lock";
    if (isVault) {
      vault = p && typeof p.vault === "string" && p.vault !== "" ? p.vault : undefined;
      if (vault !== undefined) auth.vault = vault;
      const vKey = ws !== undefined && vault !== undefined ? `${ws}/${vault}` : ws;
      vaultGen = Math.max(this.#authVaultGlobal, vKey !== undefined ? (this.#authVaults.get(vKey) ?? 0) : 0);
      auth.vaultGen = vaultGen;
    }
    const ctx: CallAuthCtx = {
      conn: this.#authConn,
      ...(ws !== undefined ? { ws } : {}),
      ...(vault !== undefined ? { vault } : {}),
      authGen,
      ...(vaultGen !== undefined ? { vaultGen } : {}),
      isVault,
      isProtectedRead: PROTECTED_READ_CALLS.has(name),
    };
    return { auth, ctx };
  }

  #invalidateSub(id: number, sub: Subscription): void {
    if ("value" in sub) {
      delete sub.value;
      sub.onWaiting?.();
    }
    if (this.#channel) {
      this.#post({ id, subscribe: sub.topic, keyed: true });
    }
  }

  #takeAuth(auth: Record<string, unknown>): void {
    const conn = typeof auth.conn === "number" ? auth.conn : 0;
    if (conn <= 0 || conn < this.#authConn) return;
    if (this.#authConn === 0 && conn <= this.#minAuthConn) return;
    const hasSnapshot = typeof auth.scopes === "object" && auth.scopes !== null && typeof auth.vaults === "object" && auth.vaults !== null;
    if (hasSnapshot) {
      const sameConn = conn === this.#authConn;
      this.#authConn = conn;
      this.#everHandshaked = true;
      const snapGlobal = typeof auth.global === "number" && auth.global > 0 ? auth.global : 1;
      const snapAgg = typeof auth.aggregate === "number" && auth.aggregate > 0 ? auth.aggregate : snapGlobal;
      const snapVaultGlobal = typeof auth.vaultGlobal === "number" && auth.vaultGlobal > 0 ? auth.vaultGlobal : 1;
      let globalAdvanced = false;
      let aggAdvanced = false;
      let vaultGlobalAdvanced = false;
      const advancedWs = new Set<string>();
      const advancedVaultKeys = new Set<string>();
      if (sameConn) {
        // Same connection full snapshot must never regress monotonic watermarks.
        if (snapGlobal > this.#authGlobal) { this.#authGlobal = snapGlobal; globalAdvanced = true; }
        if (snapAgg > this.#authAggregate) { this.#authAggregate = snapAgg; aggAdvanced = true; }
        if (snapVaultGlobal > this.#authVaultGlobal) { this.#authVaultGlobal = snapVaultGlobal; vaultGlobalAdvanced = true; }
        for (const [k, v] of Object.entries(auth.scopes as Record<string, unknown>)) {
          if (typeof v === "number" && v > (this.#authScopes.get(k) ?? 0)) {
            this.#authScopes.set(k, v);
            advancedWs.add(k);
          }
        }
        for (const [k, v] of Object.entries(auth.vaults as Record<string, unknown>)) {
          if (typeof v === "number" && v > (this.#authVaults.get(k) ?? 0)) {
            this.#authVaults.set(k, v);
            advancedVaultKeys.add(k);
          }
        }
      } else {
        this.#authGlobal = snapGlobal;
        this.#authAggregate = snapAgg;
        this.#authVaultGlobal = snapVaultGlobal;
        this.#authScopes.clear();
        for (const [k, v] of Object.entries(auth.scopes as Record<string, unknown>)) {
          if (typeof v === "number") this.#authScopes.set(k, v);
        }
        this.#authVaults.clear();
        for (const [k, v] of Object.entries(auth.vaults as Record<string, unknown>)) {
          if (typeof v === "number") this.#authVaults.set(k, v);
        }
      }
      // Clear any non-device-global subscribers whose held value belongs to an older connection or generation.
      for (const [id, sub] of this.#subs) {
        if (DEVICE_GLOBAL_TOPIC_SET.has(sub.topic.topic) || !("value" in sub)) continue;
        if (!sameConn || globalAdvanced) {
          this.#invalidateSub(id, sub);
          continue;
        }
        if (aggAdvanced && (sub.topic.topic === "workspaces" || sub.topic.topic === "lockPrompts" || sub.topic.topic === "downloads")) {
          this.#invalidateSub(id, sub);
          continue;
        }
        if (vaultGlobalAdvanced && this.#isVaultTopic(sub.topic)) {
          this.#invalidateSub(id, sub);
          continue;
        }
        let hit = false;
        for (const ws of advancedWs) {
          if (this.#topicMatchesWorkspace(sub.topic, ws)) { hit = true; break; }
        }
        if (!hit && this.#isVaultTopic(sub.topic)) {
          const ws = this.#topicWorkspace(sub.topic);
          const t = sub.topic as Record<string, unknown>;
          const v = typeof t.vault === "string" && t.vault !== "" ? t.vault : undefined;
          if (ws !== undefined && (advancedVaultKeys.has(ws) || (v !== undefined && advancedVaultKeys.has(`${ws}/${v}`)))) {
            hit = true;
          }
        }
        if (hit) this.#invalidateSub(id, sub);
      }
      const queued = this.#pendingAuthCalls;
      this.#pendingAuthCalls = [];
      for (const q of queued) {
        const pending = this.#calls.get(q.id);
        if (!pending) continue;
        const signed = this.#callAuthFor(q.call, q.params);
        if (signed !== undefined) pending.authCtx = signed.ctx;
        const callAuth = signed?.auth;
        this.#send(
          q.bytes === undefined
            ? callAuth !== undefined
              ? { id: q.id, call: q.call, params: q.params, auth: callAuth }
              : { id: q.id, call: q.call, params: q.params }
            : callAuth !== undefined
              ? { id: q.id, call: q.call, params: q.params, bytes: q.bytes, auth: callAuth }
              : { id: q.id, call: q.call, params: q.params, bytes: q.bytes },
        );
      }
      return;
    }
    // Never let an incremental boundary advance `#authConn` from 0 before a full handshake snapshot arrives.
    if (this.#authConn === 0) return;
    this.#authConn = conn;
    if (typeof auth.aggregate === "number" && auth.aggregate > this.#authAggregate) this.#authAggregate = auth.aggregate;
    if (typeof auth.global === "number" && auth.global > this.#authGlobal) {
      this.#authGlobal = auth.global;
      for (const [id, sub] of this.#subs) {
        if (!DEVICE_GLOBAL_TOPIC_SET.has(sub.topic.topic)) this.#invalidateSub(id, sub);
      }
    }
    if (typeof auth.workspace === "string" && typeof auth.authGen === "number") {
      const prev = this.#authScopes.get(auth.workspace) ?? 0;
      const wsAdvanced = auth.authGen > prev;
      if (wsAdvanced) this.#authScopes.set(auth.workspace, auth.authGen);
      // Merge cross-workspace `dependentVaultGens` independently of `authGen > prev` so out-of-order
      // dependent workspace updates still advance each dependent workspace's own watermark.
      const deps = new Set<string>();
      if (wsAdvanced && Array.isArray(auth.dependentWorkspaces)) {
        for (const dep of auth.dependentWorkspaces) {
          if (typeof dep === "string") deps.add(dep);
        }
      }
      if (typeof auth.dependentVaultGens === "object" && auth.dependentVaultGens !== null) {
        for (const [dep, vg] of Object.entries(auth.dependentVaultGens as Record<string, unknown>)) {
          if (typeof vg === "number" && vg > (this.#authVaults.get(dep) ?? 0)) {
            this.#authVaults.set(dep, vg);
            deps.add(dep);
          }
        }
      }
      if (wsAdvanced || deps.size > 0) {
        for (const [id, sub] of this.#subs) {
          if (
            (wsAdvanced && this.#topicMatchesWorkspace(sub.topic, auth.workspace)) ||
            (sub.topic.topic === "vaults" && typeof sub.topic.workspace === "string" && deps.has(sub.topic.workspace))
          ) {
            this.#invalidateSub(id, sub);
          }
        }
      }
    }
    if (auth.vaultAll === true && typeof auth.vaultGen === "number") {
      if (auth.vaultGen > this.#authVaultGlobal) {
        this.#authVaultGlobal = auth.vaultGen;
        for (const [id, sub] of this.#subs) {
          if (this.#isVaultTopic(sub.topic)) this.#invalidateSub(id, sub);
        }
      }
    } else if (typeof auth.workspace === "string" && typeof auth.vault === "string" && typeof auth.vaultGen === "number") {
      const k = `${auth.workspace}/${auth.vault}`;
      if (auth.vaultGen > (this.#authVaults.get(k) ?? 0)) this.#authVaults.set(k, auth.vaultGen);
      if (auth.vaultGen > (this.#authVaults.get(auth.workspace) ?? 0)) this.#authVaults.set(auth.workspace, auth.vaultGen);
      const deps = new Set<string>([auth.workspace]);
      if (Array.isArray(auth.dependentWorkspaces)) {
        for (const dep of auth.dependentWorkspaces) {
          if (typeof dep === "string") {
            deps.add(dep);
            if (auth.vaultGen > (this.#authVaults.get(dep) ?? 0)) this.#authVaults.set(dep, auth.vaultGen);
          }
        }
      }
      for (const [id, sub] of this.#subs) {
        if (sub.topic.topic === "vaults" && typeof sub.topic.workspace === "string" && deps.has(sub.topic.workspace)) {
          this.#invalidateSub(id, sub);
        } else if (
          (sub.topic.topic === "vaultItems" || sub.topic.topic === "vaultUses") &&
          sub.topic.workspace === auth.workspace &&
          sub.topic.vault === auth.vault
        ) {
          this.#invalidateSub(id, sub);
        }
      }
    }
  }

  #isVaultTopic(topic: Topic): boolean {
    return topic.topic === "vaults" || topic.topic === "vaultItems" || topic.topic === "vaultUses";
  }

  #topicWorkspace(topic: Topic): string | undefined {
    const t = topic as Record<string, unknown>;
    if (typeof t.workspace === "string" && t.workspace !== "") return t.workspace;
    if (typeof t.scope === "string" && t.scope !== "") return t.scope;
    if (typeof t.station === "string" && t.station.includes("/")) return t.station.slice(0, t.station.indexOf("/"));
    return undefined;
  }

  #topicMatchesWorkspace(topic: Topic, ws: string): boolean {
    if (topic.topic === "workspaces" || topic.topic === "lockPrompts" || topic.topic === "downloads") return true;
    return this.#topicWorkspace(topic) === ws;
  }

  #isMsgStaleForSub(msg: { conn?: number; authGen?: number; vaultGen?: number }, topic: Topic): boolean {
    if (DEVICE_GLOBAL_TOPIC_SET.has(topic.topic)) {
      return this.#authConn > 0 && msg.conn !== this.#authConn;
    }
    if (this.#authConn <= 0) return true;
    if (msg.conn !== this.#authConn) return true;
    const ws = this.#topicWorkspace(topic);
    const curAuth =
      topic.topic === "workspaces" || topic.topic === "lockPrompts" || topic.topic === "downloads"
        ? Math.max(this.#authGlobal, this.#authAggregate)
        : ws !== undefined
          ? Math.max(this.#authGlobal, this.#authScopes.get(ws) ?? 0)
          : this.#authGlobal;
    if (typeof msg.authGen !== "number" || msg.authGen < curAuth) return true;
    if (this.#isVaultTopic(topic)) {
      const t = topic as Record<string, unknown>;
      const vKey = ws !== undefined && typeof t.vault === "string" && t.vault !== "" ? `${ws}/${t.vault}` : ws;
      const curVault = Math.max(this.#authVaultGlobal, vKey !== undefined ? (this.#authVaults.get(vKey) ?? 0) : 0);
      if (typeof msg.vaultGen !== "number" || msg.vaultGen < curVault) return true;
    }
    return false;
  }

  #isMsgStaleForCall(msg: { conn?: number; authGen?: number; vaultGen?: number }, call: Pending, isProgress: boolean): boolean {
    const guarded = isProgress || call.onProgress !== undefined || (call.authCtx?.isProtectedRead ?? false);
    if (!guarded || this.#authConn <= 0) return false;
    if (msg.conn !== this.#authConn) return true;
    const ctx = call.authCtx;
    if (!ctx) return false;
    if (ctx.conn !== this.#authConn) return true;
    const curAuth = ctx.ws !== undefined ? Math.max(this.#authGlobal, this.#authScopes.get(ctx.ws) ?? 0) : this.#authGlobal;
    if (typeof msg.authGen !== "number" || msg.authGen !== curAuth || ctx.authGen !== curAuth) return true;
    if (ctx.isVault) {
      const vKey = ctx.ws !== undefined && ctx.vault !== undefined ? `${ctx.ws}/${ctx.vault}` : ctx.ws;
      const curVault = Math.max(this.#authVaultGlobal, vKey !== undefined ? (this.#authVaults.get(vKey) ?? 0) : 0);
      if (typeof msg.vaultGen !== "number" || msg.vaultGen !== curVault) return true;
      if (ctx.vaultGen !== undefined && ctx.vaultGen !== curVault) return true;
    }
    return false;
  }

  /** A core that forgot this page (a worker started anew, a page back from the cache) hears where it is again. */
  #refocus(): void {
    if (Object.keys(this.#focus).length) this.call("client.focus", this.#focus).catch(() => undefined);
  }

  /** Resets connection auth state and clears all non-device-global subscribers synchronously on reconnect/resume/rejoin. */
  #invalidateConnectionState(): void {
    if (this.#authConn > this.#minAuthConn) this.#minAuthConn = this.#authConn;
    this.#authConn = 0;
    this.#pendingAuthCalls = [];
    for (const sub of this.#subs.values()) {
      if (!DEVICE_GLOBAL_TOPIC_SET.has(sub.topic.topic)) {
        delete sub.value;
        sub.onWaiting?.();
      }
    }
  }

  #restart(reason: string): void {
    console.error("still.fail core: worker failed:", reason);
    this.#onFault(Object.assign(new Error(reason), { name: "CoreFailed" }));
    this.#channel?.close();
    this.#channel = null;
    this.#invalidateConnectionState();
    // Whether they ran is unknown: the caller decides whether to try again.
    this.#rejectCalls(t("web-main.core.restarted"));
    this.#retry();
  }

  #retry(): void {
    const ms = RETRY_MS[Math.min(this.#failures, RETRY_MS.length - 1)] ?? 0;
    this.#failures++;
    this.#schedule(ms, () => this.#connect());
  }

  #rejectCalls(message: string): void {
    const calls = [...this.#calls.values()];
    this.#calls.clear();
    this.#queue = [];
    this.#pendingAuthCalls = [];
    for (const call of calls) call.reject(new CoreError({ code: "core_restarted", message }));
  }

  #send(message: unknown): void {
    if (this.#channel) this.#post(message);
    else this.#queue.push(message);
  }

  #post(message: unknown): void {
    try {
      this.#channel?.post(message);
    } catch (error) {
      // Not cloneable (a caller's mistake): fail that call only.
      const id = (message as { id?: number }).id;
      const call = id === undefined ? undefined : this.#calls.get(id);
      if (id !== undefined && call) {
        this.#calls.delete(id);
        call.reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        throw error;
      }
    }
  }

  #receive(data: unknown): void {
    if (typeof data !== "object" || data === null) return;
    this.#heard++;
    const message = data as { id?: number; ok?: unknown; value?: unknown; bytes?: Uint8Array; delta?: DeltaOp[]; waiting?: boolean; error?: ErrorBody; fatal?: string; fault?: WorkerFault; retired?: boolean; rejoin?: boolean };
    // A newer build's core took over: this page is of the older build, so it loads the newer one.
    if (message.retired) {
      location.reload();
      return;
    }
    // The core this page talked to went with its tab; another tab's worker runs it now: this page asks it again.
    if (message.rejoin) {
      this.resume();
      return;
    }
    if (message.fatal !== undefined) {
      this.#restart(message.fatal);
      return;
    }
    if (message.fault) {
      const { name, message: text, stack } = message.fault;
      this.#onFault(Object.assign(new Error(text), { name, ...(stack ? { stack } : {}) }));
      return;
    }
    // A healthy answer: the worker is up again.
    this.#failures = 0;
    this.#up = true;
    const rawAuth = (data as { auth?: unknown }).auth;
    if (message.id === 0 && typeof rawAuth === "object" && rawAuth !== null) {
      this.#takeAuth(rawAuth as Record<string, unknown>);
      return;
    }
    if (message.id === undefined) return;
    const wireGen = data as { conn?: number; authGen?: number; vaultGen?: number };
    const call = this.#calls.get(message.id);
    if (call) {
      const isProgress = "value" in message && !message.error;
      if (!message.error && this.#isMsgStaleForCall(wireGen, call, isProgress)) {
        this.#calls.delete(message.id);
        if (isProgress && this.#channel) this.#post({ id: message.id, cancel: true });
        call.reject(new CoreError({ code: "auth_stale", message: t("core-misc.auth.stale") }));
        return;
      }
      // Values under a call's id tell how far it has got; its answer comes after them.
      if (isProgress) {
        call.onProgress?.(message.value, message.bytes);
        return;
      }
      this.#calls.delete(message.id);
      if (message.error) call.reject(new CoreError(message.error));
      else call.resolve(message.ok, message.bytes);
      return;
    }
    const sub = this.#subs.get(message.id);
    if (!sub) return; // unsubscribed while a value was on its way
    if (this.#isMsgStaleForSub(wireGen, sub.topic)) return;
    if (message.error) {
      delete sub.value;
      sub.onError(new CoreError(message.error));
    } else if ("value" in message) {
      sub.value = message.value;
      sub.onValue(sub.value);
    } else if (message.delta && "value" in sub) {
      sub.value = applyDelta(sub.value, message.delta);
      sub.onValue(sub.value);
    } else if (message.waiting === true && !("value" in sub)) {
      sub.onWaiting?.();
    }
  }
}

/**
 * The worker's name: its build, and on the test channel (app.youdid.wtf) a mark, by which the core there names the
 * product youdid.wtf (worker.ts; a worker has no page to look at).
 */
const workerName = `stillfail-core-${BUILT_AT}${BETA ? "-test" : ""}`;

/**
 * Opens a channel to this tab's core worker (worker.ts: one of the tabs' workers runs the core, the others relay to
 * it). The browser is asked to keep what the core stores (it is the only copy of what was sent offline).
 */
function workerOpener(): Opener {
  void navigator.storage?.persist?.().catch(() => false);
  return (onMessage, onFail) => {
    const receive = (event: MessageEvent) => {
      onMessage(event.data);
    };
    // Spelled out: Vite bundles a worker only from a literal `new Worker(new URL(…, import.meta.url))`.
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: workerName });
    worker.onmessage = receive;
    worker.onerror = (event) => onFail(event.message || t("web-main.core.workerFailed"));
    return { post: (message) => worker.postMessage(message), close: () => worker.terminate() };
  };
}

function same(a: ChatShown, b: ChatShown): boolean {
  return a.station === b.station && ((a.thread !== null && a.thread === b.thread) || (a.session !== null && a.session === b.session));
}

/** Starts (or joins) the core and keeps the page's client in step with the page's lifecycle. */
export function connectCore(): CoreClient {
  const client = new CoreClient(workerOpener(), { onFault: (error) => console.error("still.fail core:", error), endWithPage: true });
  addEventListener("pagehide", () => client.suspend());
  // Hidden since when (wall clock: a frozen page's monotonic clock may stand still).
  let hidden = document.visibilityState === "hidden" ? Date.now() : null;
  const back = () => {
    if (hidden === null) return;
    const away = Date.now() - hidden;
    hidden = null;
    client.wake(away);
  };
  addEventListener("pageshow", (event) => {
    if (event.persisted) client.resume();
    back();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") hidden ??= Date.now();
    else back();
  });
  // In view, and looked at: what is read and which notices this page leaves out follow (client/core-ts/src/attend.ts).
  const attend = () => void client.focus({ visible: document.visibilityState === "visible", focused: document.hasFocus() }).catch(() => undefined);
  attend();
  document.addEventListener("visibilitychange", attend);
  addEventListener("focus", attend);
  addEventListener("blur", attend);
  addEventListener("online", () => client.networkChanged());
  // Another network with no time offline between (Wi-Fi to mobile data): only where the browser says which kind it is
  // on (Chrome on Android); its other changes (speed, round trip) are the same network.
  const connection = (navigator as { connection?: EventTarget & { type?: string } }).connection;
  let kind = connection?.type;
  connection?.addEventListener("change", () => {
    const now = connection.type;
    if (now === kind) return;
    const was = kind;
    kind = now;
    if (was !== undefined && now !== undefined && now !== "none") client.networkChanged();
  });
  return client;
}
