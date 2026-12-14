// What of the station's chats a viewer sees: those of their own workspace. A request that names
// a session, a chat or a job of another workspace is answered as one naming what is not there.
import { type Answer, type Request, codedError, codedRefusal, error, input, segment } from "./request.ts";
import type { ScreenSource } from "../screens/source.ts";
import { type InWorkspace, handedWs, sees, seesMissing } from "../store/rows.ts";
import type { Store } from "../store/store.ts";

/// Whether `viewer` sees a screen source: host-shared sources (desktop, simulators, Android, persistent user tabs)
/// are visible to every workspace on the station; session-owned browser tabs (Chrome / Farview) follow `sessionSeen`;
/// workspace-bound tabs without a session (e.g. profile/vault login tabs) follow `sees`.
export function screenSeen(
  store: Store,
  viewer: InWorkspace,
  source: Pick<ScreenSource, "id" | "userTab" | "openedBy" | "workspace">,
): boolean {
  if (source.userTab === true) return true;
  const session = source.openedBy?.();
  if (session) return sessionSeen(store, viewer, session);
  const ws = source.workspace?.();
  if (ws !== undefined) return sees(viewer, ws);
  return true;
}

/// Whether `viewer` sees a session (one not there: the home workspace's, but another station's task its workspace's:
/// rows.ts `seesMissing`).
export const sessionSeen = (store: Store, viewer: InWorkspace, key: string) => {
  const ws = store.sessionWs(key);
  return ws === undefined ? seesMissing(viewer, key) : sees(viewer, ws);
};

/// Whether `viewer` sees a thread: one of its sessions is in their workspace (a thread with none: the home one's).
export function threadSeen(store: Store, viewer: InWorkspace, id: number): boolean {
  const members = store.threadSessions(id);
  return members.length === 0 ? sees(viewer, null) : members.some((m) => sessionSeen(store, viewer, m.session));
}

/// Whether `viewer` sees a job: its session is theirs.
export const jobSeen = (store: Store, viewer: InWorkspace, id: string) => {
  const job = store.getJob(id);
  return job === null || sessionSeen(store, viewer, job.sessionKey);
};

/// Whether each viewer sees a session, a thread or a job (as `sessionSeen`, `threadSeen`, `jobSeen`), its workspaces
/// looked up once: an event is asked of every stream (events.ts `seer`), one lookup each held a busy station's thread.
export function seerOf(store: Store, of: { session: string } | { thread: number } | { job: string }): (viewer: InWorkspace) => boolean {
  if ("session" in of) {
    const ws = store.sessionWs(of.session);
    return ws === undefined ? (viewer) => seesMissing(viewer, of.session) : (viewer) => sees(viewer, ws);
  }
  if ("thread" in of) {
    const members = store.threadSessions(of.thread);
    if (members.length === 0) return (viewer) => sees(viewer, null);
    const each = members.map((m) => seerOf(store, { session: m.session }));
    return (viewer) => each.some((seen) => seen(viewer));
  }
  const job = store.getJob(of.job);
  return job === null ? () => true : seerOf(store, { session: job.sessionKey });
}

/// What names one of them: `/sessions/:key…`, `/threads/:id…`, `/jobs/:id…`.
const NAMED = /^\/*(sessions|threads|jobs)\/+([^/]+)/;

/// The 404 a request is answered with when what its path names is there but of another workspace than the viewer's;
/// null otherwise (what is not there at all is the route's to say).
export function elsewhere(store: Store, path: string, viewer: InWorkspace): string | null {
  const named = NAMED.exec(path);
  if (named === null) return null;
  const [, kind, raw] = named;
  const id = segment(raw!);
  switch (kind) {
    case "sessions":
      return store.getSession(id) !== null && !sessionSeen(store, viewer, id) ? `unknown session ${id}` : null;
    case "threads": {
      const n = /^[+-]?\d+$/.test(id) ? Number(id) : NaN;
      return Number.isSafeInteger(n) && store.getThread(n) !== null && !threadSeen(store, viewer, n) ? `unknown thread ${id}` : null;
    }
    default:
      return jobSeen(store, viewer, id) ? null : `no job ${id}`;
  }
}

/// The 404 `elsewhere`'s message for `path` is answered with: that message as `error` (as before codes), the chat-gone
/// code beside it for a session's or a chat's path (a job's path: text alone).
export function notHere(path: string, message: string): Answer {
  const kind = NAMED.exec(path)?.[1];
  return kind === "sessions" || kind === "threads" ? codedError(404, message, "station.refused.chat.gone") : error(404, message);
}

/// Where a chat a write's path names went (replica/handover.ts), for a viewer it is not seen by here: one of its sessions
/// handed to another station of the viewer's workspace and shown there (its `ws` here `handed:`), so that the write is
/// answered as a message to it is (409, `moved`: routes/hub.ts `movedOf`) and a device aims it there; null for
/// anything else (a chat of another workspace, one still coming here, one not there), which stays not there. Only for
/// what `elsewhere` said not seen: a thread with a session still here is written here.
export function went(store: Store, path: string, viewer: InWorkspace): { session: string; station: string; thread: number | null; there: number | null } | null {
  const named = NAMED.exec(path);
  if (named === null) return null;
  const [, kind, raw] = named;
  const id = segment(raw!);
  const keys = kind === "sessions" ? [id]
    : kind === "threads" && /^[+-]?\d+$/.test(id) && Number.isSafeInteger(Number(id)) ? store.threadSessions(Number(id)).map((m) => m.session)
    : [];
  for (const key of keys) {
    const h = store.handedTo(key);
    if (h === null || store.sessionWs(key)?.startsWith(handedWs("")) !== true || !sees(viewer, h.ws)) continue;
    return { session: key, station: h.station, thread: h.thread, there: h.there };
  }
  return null;
}

// Only after checking the viewer and replaying any receipt. Neither a temporary refusal nor a failed
// claim is a receipt: the same message can be sent under the same key if the chat stays here.
export function checkWrite(store: Store, keys: string[]): void {
  for (const key of keys) {
    // Keep refusing through the save of "shown": only shownThere changes the session's visibility.
    if (store.chatWrites.moving(key) || (store.handedTo(key) !== null && !store.sessionWs(key)?.startsWith(handedWs("")))) {
      throw codedRefusal(409, "This chat is moving to another station. Try again when the move is complete.", "station.refused.chat.moving", {}, { noCache: true });
    }
  }
}

export function admit(store: Store, keys: string[]): () => void {
  checkWrite(store, keys);
  return store.chatWrites.writing(keys);
}

export function members(store: Store, viewer: Request["viewer"], thread: number): string[] {
  const keys = new Set(store.threadSessions(thread).map((m) => m.session));
  const home = store.getThread(thread)?.home;
  if (home) keys.add(home);
  return [...keys].filter((key) => sessionSeen(store, viewer, key));
}

/// Called on a matched route. Read marks and selection intent are reads. Card decisions and shares
/// check their own permissions first. Batch actions check their actual selection in the hub route.
export function deviceWrite(store: Store, r: Request): (() => void) | undefined {
  if (r.method === "GET" || r.method === "HEAD") return;
  const [kind, raw, action] = r.path.split("/").filter(Boolean);
  if (kind === "threads") {
    const keys: string[] = [];
    if (!raw || action === "sessions") {
      const key = input(r).session;
      if (typeof key !== "string" || !sessionSeen(store, r.viewer, key)) return;
      keys.push(key);
    }
    if (raw) {
      if (!action || !["messages", "sessions", "archive", "relay", "regenerate-title", "title", "hidden", "muted", "keep", "dismissed", "classification", "proposals"].includes(action)) return;
      const id = Number(segment(raw));
      if (!Number.isSafeInteger(id)) return;
      keys.push(...members(store, r.viewer, id));
    }
    if (keys.length) return admit(store, keys);
  } else if (kind === "sessions" && raw) {
    if (action ? ["stop", "cancel-retry", "retry", "reassign", "evict", "warm", "compact", "clear", "settings", "archive", "jobs", "title", "pin", "widget-state"].includes(action) : r.method === "DELETE") {
      return admit(store, [segment(raw)]);
    }
  } else if (kind === "jobs" && raw && action === "stop") {
    const job = store.getJob(segment(raw));
    if (job) return admit(store, [job.sessionKey]);
  }
}
