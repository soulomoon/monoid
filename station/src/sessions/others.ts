// Other conversations and sessions of the station, for an agent to read (the Rust station's hub/others.rs: chat_list,
// chat_read, session_history): people refer to another chat by its link, and the agent reads what was said there and
// what its agents did.
import { parseThreadAddress, threadAddress } from "../agents/instructions.ts";
import { wall } from "../ops/fibers.ts";
import { iso, type TimelineEntry } from "../read/transcript.ts";
import { type ChatListFilter, matchesChatFilter } from "../store/chat-list.ts";
import { lapsedMessage } from "../store/rows.ts";
import { type Attachment, type HandedChat, STILLFAIL_SURFACE, type SessionThread, type ThreadRow } from "../store/store.ts";
import { type Args, jsNumber, jsString } from "./args.ts";
import { threadHistory } from "./conversations.ts";
import { threadsToldOf } from "./afresh.ts";
import type { Hub } from "./hub.ts";
import { Refused } from "../jobs/remote.ts";
import { fetchAttachments, type Listed, type PeerPutRequest } from "./peer-files.ts";
import type { PeerMessageRequest } from "./messages.ts";
import { percentDecode } from "../api/request.ts";

type Json = any;

/// The method another station's agent reads a chat of this one by (chat_read and session_history with its link).
export const READ = "session.read";
/// The method another station's agent lists this one's chats by (chat_list with station).
export const LIST = "session.list";
const LIST_WAIT_MS = 20_000;

/// What an agent named: a conversation, or a session (maybe one entry of its execution history).
export type Named = { type: "thread"; thread: ThreadRow } | { type: "session"; key: string; entry: number | null };

/// Error returned when a cross-workspace delivery (`session.message` / `session.put`) omits `toWorkspace`.
export const MISSING_TARGET_WORKSPACE = "cross-workspace delivery requires a target workspace: update this station and try again";

/// Error returned when a request of another workspace's station does not say which of its workspaces it is for (`as`).
export const MISSING_CALLER_WORKSPACE = "cross-workspace request requires the caller's workspace: update this station and try again";

/// Error returned to an authorized cross-workspace writer whose chat was handed over to `station`: where it is now
/// (`link`, when this station can name it), and that its shares stayed behind (a handover carries no `chat_shares`).
export const chatMovedError = (station: string, link: string | null = null) =>
  `this chat moved to ${station}; send again to ${link ?? "its link on that station"}. Its shares did not move with it: if that is refused as not shared with your workspace, ask someone in the chat's workspace to share it with yours again`;

/// What a request to a station of another workspace always carries: the workspace there it is for (`workspace`) and
/// the caller's own workspace (`as`), so the receiver checks one workspace's shares and replies, never the union of
/// every workspace the calling station is in.
export type OutsideRequest = Record<string, unknown> & { method: string; workspace: string; as: string };

/// The caller's workspace an outside request names (`as`); throws `MISSING_CALLER_WORKSPACE` without it.
export function callerWorkspace(request: Record<string, unknown>): string {
  const as = request.as;
  if (typeof as !== "string" || as === "") throw new Error(MISSING_CALLER_WORKSPACE);
  return as;
}

/// A remote chat destination resolved from a link or handover record, with its required target workspace.
/// Keeping `toWorkspace` required from the moment a link or handover is parsed ensures no cross-station
/// `session.put` or `session.message` path (direct, same-workspace shortcut, or handover) can drop it.
export type DeliveryTarget = {
  readonly station: string;
  readonly session: string;
  readonly toWorkspace: string;
};

/// Cross-station delivery methods, which always require an explicit `toWorkspace`.
export type DeliveryMethod = "session.message" | "session.put";

/// Non-delivery cross-station RPC methods allowed on `PeerSender` (closed union so widened `string` variables
/// cannot slip past compile-time `toWorkspace` enforcement).
export type NonDeliveryMethod =
  | "peers"
  | "session.read"
  | "session.file"
  | "session.list"
  | "session.create"
  | "session.create.preset"
  | "session.create.speed"
  | "session.create.preset.speed"
  | "session.create.preset.tui"
  | "session.notice"
  | "session.archive"
  | "session.configure"
  | "projects.names"
  | "thread.classify";

/// Strongly typed cross-station delivery request (`session.message` or `session.put`) with required `toWorkspace`.
export type PeerDeliveryRequest = (PeerMessageRequest | PeerPutRequest) & { workspace?: string; as?: string };

/// Wire envelope for delivery requests accepted by `PeerSender` / `ChatShares.send`.
export type PeerDeliveryEnvelope = {
  method: DeliveryMethod;
  session: string;
  to: string;
  toWorkspace: string;
  workspace?: string;
  as?: string;
  [key: string]: any;
};

/// Non-delivery cross-station RPC request with a closed literal `method`.
export type PeerControlRequest = {
  method: NonDeliveryMethod;
  workspace?: string;
  as?: string;
  [key: string]: any;
};

/// Any cross-station RPC request: delivery methods require `toWorkspace: string`; other methods must be a closed literal
/// (never a variable widened to `string`).
export type PeerRequest = PeerDeliveryEnvelope | PeerControlRequest;

/// Enforces at compile time that any `session.message`, `session.put`, or widened-`string` request passed across
/// stations carries a non-optional `toWorkspace: string`.
export type CheckedPeerRequest<R extends { method: string }> =
  R extends { method: DeliveryMethod }
    ? R & { toWorkspace: string }
    : string extends R["method"]
      ? R & { toWorkspace: string }
      : R;

/// Cross-station RPC caller that rejects delivery requests missing `toWorkspace` and widened-`string` methods at compile time.
export type PeerSender = (station: string, request: PeerRequest) => Promise<Json>;

/// Dedicated typed delivery entry point for `session.message` and `session.put` requests.
export type DeliverySender = (station: string, request: PeerDeliveryRequest) => Promise<Json>;

/// Validates a decoded wire peer request at ingress without copying (preserving any attached `[BYTES]` symbol).
export function validateWirePeerRequest(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid peer request");
  }
  const req = raw as Record<string, unknown>;
  if ("method" in req && req.method !== undefined && typeof req.method !== "string") {
    throw new Error("invalid peer request method");
  }
  if ("as" in req && req.as !== undefined && req.as !== null && typeof req.as !== "string") {
    throw new Error("invalid caller workspace");
  }
  if ("toWorkspace" in req && req.toWorkspace !== undefined && req.toWorkspace !== null && typeof req.toWorkspace !== "string") {
    throw new Error("invalid target workspace");
  }
  if ("workspace" in req && req.workspace !== undefined && req.workspace !== null && typeof req.workspace !== "string") {
    throw new Error("invalid workspace");
  }
  return req;
}

/// Sends a typed delivery request (`session.message` or `session.put`) through `call`, enforcing non-empty `toWorkspace`.
export function sendDelivery(call: PeerSender, station: string, request: PeerDeliveryRequest): Promise<Json> {
  if (typeof request.toWorkspace !== "string" || request.toWorkspace.trim() === "") {
    throw new Error("target workspace is required");
  }
  return call(station, request);
}

/// admin/mod.rs `percent_decode`: %XX a byte, `+` a space, the rest as it is (UTF-8, lossy).
export { percentDecode };

/// A session key a reference holds, in whichever form people pass chats around: a chat's page (…/chats/<key>), a
/// still.fail link (…/o/<workspace>/<station>/<key>), a link to execution history (?history=<key>&entry=<n>).
export function linkedSession(reference: string): [string, number | null] | null {
  const end = (s: string) => {
    const at = s.search(/[/?#)>|"'\s]/u);
    return at < 0 ? s.length : at;
  };
  const history = reference.indexOf("history=");
  if (history >= 0) {
    const rest = reference.slice(history + "history=".length);
    const stop = rest.search(/[&#)>|\s]/u);
    const key = percentDecode(rest.slice(0, stop < 0 ? rest.length : stop));
    const at = reference.indexOf("entry=");
    const digits = at >= 0 ? (/^[0-9]*/.exec(reference.slice(at + "entry=".length))?.[0] ?? "") : "";
    const entry = digits !== "" && Number.isSafeInteger(Number(digits)) ? Number(digits) : null;
    return key !== "" ? [key, entry] : null;
  }
  const segment = (rest: string) => percentDecode(rest.slice(0, end(rest)).replaceAll("+", "%2B"));
  const chats = reference.indexOf("/chats/");
  if (chats >= 0) {
    const key = segment(reference.slice(chats + "/chats/".length));
    return key !== "" ? [key, null] : null;
  }
  const o = reference.indexOf("/o/");
  if (o >= 0) {
    const parts = splitN(reference.slice(o + "/o/".length), "/", 3);
    if (parts.length === 3) {
      const key = segment(parts[2]!);
      return key !== "" ? [key, null] : null;
    }
  }
  return null;
}

/// The station a link to a chat is on: a still.fail link (…/o/<workspace>/<station>/<key>) or a chat's page under its
/// station's (…/w/<workspace>/s/<station>/chats/<key>, as a reference written in a chat is).
export function linkedStation(reference: string): string | null {
  const page = /\/w\/[^/\s]+\/s\/([^/?#\s]+)\/chats\//u.exec(reference);
  if (page) return page[1]!;
  const at = reference.indexOf("/o/");
  if (at < 0) return null;
  const parts = splitN(reference.slice(at + 3), "/", 3);
  return parts.length === 3 && parts[1] !== "" ? parts[1]! : null;
}

/// The workspace a link to a chat names: a still.fail link (…/o/<workspace>/<station>/<key>) or a chat's page under its
/// station's (…/w/<workspace>/s/<station>/chats/<key>).
export function linkedWorkspace(reference: string): string | null {
  const page = /\/w\/([^/\s]+)\/s\/[^/?#\s]+\/chats\//u.exec(reference);
  if (page) return page[1]!;
  const at = reference.indexOf("/o/");
  if (at < 0) return null;
  const parts = splitN(reference.slice(at + 3), "/", 3);
  return parts.length === 3 && parts[0] !== "" ? parts[0]! : null;
}

/// Parses a cross-station chat link (`…/o/<workspace>/<station>/<key>` or `…/w/<workspace>/s/<station>/chats/<key>`)
/// into a `DeliveryTarget`, requiring non-empty workspace, station, and session key together.
export function linkedTarget(reference: string): DeliveryTarget | null {
  const session = linkedSession(reference)?.[0];
  const station = linkedStation(reference);
  const toWorkspace = linkedWorkspace(reference);
  if (session === undefined || station === null || toWorkspace === null) return null;
  return { station, session, toWorkspace };
}

/// Resolves the remote `DeliveryTarget` for `session_send` from `senderKey` to `to`, preserving the link's
/// addressed workspace across both direct links and local handover redirects (`handed_over`). Returns null
/// when `to` stays on this station (`here`).
export function resolveDeliveryTarget(hub: Hub, senderKey: string, to: string, here: string | null): DeliveryTarget | null {
  const parsed = linkedTarget(to);
  const linkWs = parsed?.toWorkspace ?? linkedWorkspace(to);
  const linkSt = parsed?.station ?? linkedStation(to);
  const session = parsed?.session ?? linkedSession(to)?.[0] ?? to;
  // A chat handed from here to another station is written to where it is now (replica/handover.ts),
  // preserving the workspace the link addressed (never clearing `toWorkspace` on handover).
  const handed = (linkSt === null || linkSt === here) ? hub.store.handedTo(session) : null;
  if (handed !== null) {
    if (handed.station === here) return null;
    const toWorkspace = linkWs ?? handed.ws ?? scopeOf(hub, senderKey) ?? hub.wsOf(null);
    if (toWorkspace === null || toWorkspace === "") {
      throw new Error(`${to} names no target workspace`);
    }
    return { station: handed.station, session, toWorkspace };
  }
  if (linkSt !== null && linkSt !== here) {
    if (parsed === null) throw new Error(`${to} names no chat`);
    return parsed;
  }
  return null;
}

/// The key a thread goes by where it is shared (xshare/index.ts): its own session's, else its first agent's.
const chatKeyOf = (hub: Hub, t: ThreadRow) => t.home ?? hub.store.threadSessions(t.id)[0]?.session ?? "";

/// The one chat a share by key `key` gives another workspace (store.ts shareThread): that chat alone, never the other
/// conversations its agent takes part in. One of another workspace reads, writes and fetches the files of that chat and
/// nothing else (no execution history either).
export function shareThreadOf(hub: Hub, key: string): ThreadRow | null {
  return hub.store.shareThread(key);
}

/// The key thread `t` is shared by, where a share by it gives that very thread (shareThreadOf); null where none can.
function shareKeyOf(hub: Hub, t: ThreadRow): string | null {
  const key = chatKeyOf(hub, t);
  return key !== "" && shareThreadOf(hub, key)?.id === t.id ? key : null;
}

/// Effective workspace of session `key` on `hub` (its recorded `ws`, falling back to the hub's home workspace).
export function sessionWorkspace(hub: Hub, key: string): string {
  const row = hub.store.getSession(key);
  if (row !== null && typeof row.ws === "string" && row.ws !== "") return row.ws;
  return (typeof hub.wsOf === "function" ? hub.wsOf(null) : null) ?? "";
}

/// Whether session `key` matches an explicit target workspace `targetWs`: when the session row records a workspace
/// or this hub knows its workspaces, the session's workspace must equal `targetWs`.
export function inTargetWorkspace(hub: Hub, key: string, targetWs: string | null): boolean {
  if (targetWs === null) return true;
  const row = hub.store.getSession(key);
  if (row === null) return false;
  if (typeof row.ws === "string" && row.ws !== "") return row.ws === targetWs;
  const home = typeof hub.wsOf === "function" ? hub.wsOf(null) : null;
  return home === null || home === targetWs;
}

/// Whether the chat session `key`'s share gives (shareThreadOf) is shared with workspace `ws` (without extending share
/// TTL). A share of another conversation the session takes part in does not count.
export function isSharedWith(hub: Hub, key: string, ws: string, write = false): boolean {
  return sharedTo(hub, key, ws, write) && shareThreadOf(hub, key) !== null;
}

/// Whether the chat shared by key `chat` (chatKeyOf) is shared with workspace `ws` (to write in: shared to write).
function sharedTo(hub: Hub, chat: string, ws: string, write = false): boolean {
  const share = hub.store.chatShare(chat);
  return share !== null && share.to.some((t) => t.workspace === ws) && (!write || share.write);
}

/// Whether workspace `ws` may reach session `key`'s chat: one of that workspace's, or one
/// another workspace of this station shares with it (to write in: shared to write), whose share goes on from now. `ws`
/// null: any.
export function reachable(hub: Hub, key: string, ws: string | null, write = false): boolean {
  if (ws === null || hub.inWorkspace(key, ws)) return true;
  if (!isSharedWith(hub, key, ws, write)) return false;
  hub.store.usedChatShare(key, [ws]);
  return true;
}

/// Validates and resolves a delivery (`session.message` / `session.put`) hitting a handed-over session.
/// Cross-workspace writes are NEVER forwarded across a handover: authorized writable guests are refused with
/// `"this chat moved to <station>; send again"` so they retry directly against the new owner (which authorizes them
/// itself), while unauthorized/read-only/wrong-workspace callers are refused without revealing the new station.
/// Same-workspace deliveries return the target workspace to forward to `handed.station`.
export function resolveHandoverDelivery(
  hub: Hub,
  peer: string,
  target: string,
  handed: HandedChat,
  ws: string | null,
  wantWs: string | null,
  callerAs: string | null,
  outside = false,
): string {
  const handedEffectiveWs = handed.ws ?? (typeof hub.wsOf === "function" ? hub.wsOf(null) : null);
  const notFound = () => new Error(`no session ${target} on this station (it may have been deleted)`);
  const moved = () => new Error(chatMovedError(handed.station, handedEffectiveWs === null ? null : (hub.linkAt(handed.station, handedEffectiveWs, target) ?? null)));
  if (outside) {
    throw moved();
  }
  // Cross-workspace write with explicit foreign `as` (defense-in-depth if invoked outside `xshare.outside`).
  if (callerAs !== null && ((ws !== null && callerAs !== ws) || (handedEffectiveWs !== null && callerAs !== handedEffectiveWs))) {
    if (!isSharedWith(hub, target, callerAs, true)) throw notFound();
    if (wantWs === null) throw new Error(MISSING_TARGET_WORKSPACE);
    if (handedEffectiveWs !== null && wantWs !== handedEffectiveWs) throw notFound();
    throw moved();
  }
  // Cross-workspace write over the same-workspace-peer shortcut (`ws` is the guest workspace, chat belonged to `handedEffectiveWs`).
  if (ws !== null && handedEffectiveWs !== null && handedEffectiveWs !== ws) {
    if (!isSharedWith(hub, target, ws, true)) throw notFound();
    if (wantWs === null) throw new Error(MISSING_TARGET_WORKSPACE);
    if (wantWs !== handedEffectiveWs) throw notFound();
    throw moved();
  }
  // Same-workspace handover forwarding.
  if (wantWs !== null && handedEffectiveWs !== null && wantWs !== handedEffectiveWs) {
    throw notFound();
  }
  if (hub.peers() === null || handed.station === peer) {
    throw notFound();
  }
  const multiWs = typeof hub.workspaces === "function" && hub.workspaces().length > 1;
  if (wantWs === null && (callerAs !== null || (ws === null && multiWs))) {
    throw new Error(MISSING_TARGET_WORKSPACE);
  }
  const forwardWs = wantWs ?? handedEffectiveWs ?? ws ?? (typeof hub.wsOf === "function" ? hub.wsOf(null) : null);
  if (forwardWs === null || forwardWs === "") {
    throw notFound();
  }
  return forwardWs;
}

/// Enforces destination workspace and cross-workspace share authorization for a local `session.message` / `session.put`
/// delivery, returning the destination session's effective workspace. Cross-workspace deliveries (including over the
/// same-workspace-peer shortcut) MUST carry a non-empty `toWorkspace` or fail closed with `MISSING_TARGET_WORKSPACE`.
export function assertDeliveryTargetAllowed(
  hub: Hub,
  target: string,
  ws: string | null,
  wantWs: string | null,
  callerAs: string | null,
): string {
  if (hub.store.getSession(target) === null) {
    throw new Error(`no session ${target} on this station (it may have been deleted)`);
  }
  if (callerAs !== null && wantWs === null) {
    throw new Error(MISSING_TARGET_WORKSPACE);
  }
  if (ws !== null) {
    if (hub.inWorkspace(target, ws)) {
      if (!inTargetWorkspace(hub, target, wantWs)) {
        throw new Error(`no session ${target} on this station (it may have been deleted)`);
      }
      return sessionWorkspace(hub, target);
    }
    // Cross-workspace delivery over the same-workspace-peer shortcut: refuse unshared targets as not found
    // (avoiding existence leaks), and require an explicit matching `toWorkspace` before touching share TTL.
    if (!isSharedWith(hub, target, ws, true)) {
      throw new Error(`no session ${target} on this station (it may have been deleted)`);
    }
    if (wantWs === null) {
      throw new Error(MISSING_TARGET_WORKSPACE);
    }
    if (!inTargetWorkspace(hub, target, wantWs)) {
      throw new Error(`no session ${target} on this station (it may have been deleted)`);
    }
    reachable(hub, target, ws, true);
    return sessionWorkspace(hub, target);
  }
  if (wantWs === null && typeof hub.workspaces === "function" && hub.workspaces().length > 1) {
    throw new Error(MISSING_TARGET_WORKSPACE);
  }
  if (!inTargetWorkspace(hub, target, wantWs)) {
    throw new Error(`no session ${target} on this station (it may have been deleted)`);
  }
  return sessionWorkspace(hub, target);
}

/// Whether a thread is a chat of workspace `ws` (null: any): its own session's, else its agents'; one without any is
/// the home workspace's.
export function threadIn(hub: Hub, thread: ThreadRow, ws: string | null): boolean {
  if (ws === null) return true;
  const keys = thread.home !== null ? [thread.home] : hub.store.threadSessions(thread.id).map((m) => m.session);
  return keys.length === 0 ? hub.wsOf(null) === ws : keys.some((k) => hub.inWorkspace(k, ws));
}

/// The workspace whose chats and stations session `key` reaches: its chat's; null (any) on
/// a station in no workspace, where there is no telling.
export function scopeOf(hub: Hub, key: string): string | null {
  return hub.workspaces().length === 0 ? null : hub.wsOf(key);
}

/// The station transport as session `key` asks it: in its chat's workspace, whose stations
/// alone it reaches (and those sharing chats with that workspace); null while there is none.
export function peersOf(hub: Hub, key: string): PeerSender | null {
  const call = hub.peers();
  if (!call) return null;
  const ws = scopeOf(hub, key);
  return ws === null ? call : (station, request) => call(station, { workspace: ws, ...request });
}

/// Dedicated typed delivery sender scoped to session `key`'s workspace (`session.message` / `session.put`).
export function deliveryOf(hub: Hub, key: string): DeliverySender | null {
  const call = peersOf(hub, key);
  if (!call) return null;
  return (station, request) => sendDelivery(call, station, request);
}

/// What another station answers with when it is from before a request (it took it for a task).
export function fromBefore(refusal: string): boolean {
  return refusal.includes("remote tasks are not enabled") || refusal.includes("task key");
}

/// The other station of the workspace a chat's link is on, for session `key` to read it there; null when it is on this
/// one (or this station is in no workspace, so has no others).
export function elsewhere(hub: Hub, key: string, reference: string): string | null {
  const link = hub.link(key);
  const here = link !== undefined ? linkedStation(link) : null;
  const there = linkedStation(reference);
  return here !== null && there !== null && there !== here ? there : null;
}

/// chat_read or session_history of a chat on another station of the workspace: asked of that station (`forPeer` there).
export async function readAfar(hub: Hub, key: string, station: string, tool: "chat_read" | "session_history", args: Args): Promise<string> {
  const call = peersOf(hub, key);
  if (!call) throw new Error("other stations cannot be reached from this one yet");
  const given = Object.fromEntries(["chat", "before", "limit", "max_chars"].filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
  let answer: Json;
  try {
    answer = await call(station, { method: READ, session: key, tool, args: given });
  } catch (error) {
    const why = (error as Error).message;
    if (error instanceof Refused && fromBefore(why)) throw new Error(`station ${station} is not updated yet: its chats cannot be read from here`);
    throw new Error(`not read from station ${station}: ${why}`);
  }
  if (typeof answer?.text !== "string") throw new Error(`station ${station} answered with nothing to read`);
  let text: string = answer.text;
  const files: Listed[] = Array.isArray(answer.files)
    ? answer.files.filter((f: Json) => typeof f?.path === "string" && typeof f?.size === "number").map((f: Json) => ({ path: f.path, name: String(f.name ?? ""), size: f.size }))
    : [];
  const wanted: string[] = Array.isArray(args.fetch) ? args.fetch.filter((p): p is string => typeof p === "string") : [];
  let fetched = "";
  if (files.length > 0 || wanted.length > 0) {
    // Its attachments, here: the paths read are this station's.
    const { here, left } = await fetchAttachments(hub, key, call, station, String(args.chat), files, wanted);
    for (const [there, local] of here) text = text.replaceAll(`- ${there} (`, `- ${local} (`);
    const asked = wanted.flatMap((p) => (here.has(p) ? [`${p} → ${here.get(p)}`] : []));
    if (asked.length > 0) fetched += `\n(Fetched here: ${asked.join("; ")}.)`;
    if (left.length > 0) fetched += `\n(Attachments left on station ${station}; fetch one with chat_read fetch=[its path]: ${left.join("; ")}.)`;
  }
  return `(Read from station ${station}: give its chats' links, not their addresses or keys, to read more there.)\n${text}${fetched}`;
}

/// What another station's session reads here (`readAfar` there), from station `peer`: its own chats are not involved.
/// `ws`: the workspace it was asked in, whose chats it reads (absent: any, as xshare/index.ts checked).
export async function forPeer(hub: Hub, peer: string, request: Json, ws: string | null = null): Promise<Json> {
  const tool = request?.tool;
  const args: Args = request?.args !== null && typeof request?.args === "object" && !Array.isArray(request.args) ? request.args : {};
  const from = typeof request?.session === "string" ? request.session : "";
  if (typeof args.chat !== "string" || args.chat.trim() === "") throw new Error("chat is required");
  if (tool === "chat_read") {
    // With the attachments of what it read, for that station to fetch (session.file, peer-files.ts).
    const seen: Attachment[] = [];
    const text = await chatRead(hub, `${peer}/${from}`, args, seen, ws);
    return { text, files: seen.map(({ path, name, size }) => ({ path, name, size })) };
  }
  if (tool === "session_history") return { text: await sessionHistory(hub, args, ws) };
  throw new Error(`cannot read with ${JSON.stringify(tool)}`);
}

/// The chats (by the session keys their links name) a session.* request of another station reads or writes in: what
/// must be shared with its workspace when it is not this one's (xshare/index.ts).
export function chatsTouched(hub: Hub, request: Json): string[] {
  // (a share gives one chat, shareThreadOf: a session by its own key only, a conversation only where its key gives it)
  const ofNamed = (what: Named) => {
    const key = what.type === "session" ? (shareThreadOf(hub, what.key) === null ? null : what.key) : shareKeyOf(hub, what.thread);
    return key === null ? [] : [key];
  };
  switch (request?.method) {
    case READ: {
      // Execution history spans every conversation of a session: never another workspace's to read.
      if (request?.tool !== "chat_read") return [];
      return ofNamed(named(hub, String(request?.args?.chat ?? "")));
    }
    case "session.file":
      return ofNamed(named(hub, String(request?.chat ?? "")));
    case "session.put":
    case "session.message": {
      const to = typeof request?.to === "string" ? request.to : "";
      if (hub.store.getSession(to) === null) return [];
      const targetWs = typeof request?.toWorkspace === "string" && request.toWorkspace !== "" ? request.toWorkspace : null;
      if (targetWs === null) return [];
      const handed = typeof hub.store.handedTo === "function" ? hub.store.handedTo(to) : null;
      if (handed !== null) {
        const handedEffectiveWs = handed.ws ?? (typeof hub.wsOf === "function" ? hub.wsOf(null) : null);
        if (handedEffectiveWs !== null && handedEffectiveWs !== targetWs) return [];
        return [to];
      }
      if (!inTargetWorkspace(hub, to, targetWs)) return [];
      return shareThreadOf(hub, to) === null ? [] : [to];
    }
  }
  return [];
}

/// str::splitn.
export function splitN(s: string, sep: string, n: number): string[] {
  const parts: string[] = [];
  let rest = s;
  while (parts.length < n - 1) {
    const at = rest.indexOf(sep);
    if (at < 0) break;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + sep.length);
  }
  parts.push(rest);
  return parts;
}

/// Cuts text to `max` characters, saying how much was left out.
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}… (${chars.length - max} more characters)`;
}

/// One-line text: a title or a message's start, as a list shows it.
const line = (text: string, max: number) => cut(text.split(/\s+/u).filter((w) => w !== "").join(" "), max);

/// Execution history entries as the agent reads them: numbered as the pages number them (…&entry=<n>).
export function formatSteps(start: number, entries: TimelineEntry[], maxChars: number): string {
  return entries
    .map((e, i) => {
      const what = e.kind === "tool_call" && e.tool !== undefined ? `tool_call ${e.tool}` : e.kind === "tool_result" && e.ok === false ? "tool_result (error)" : e.kind;
      const sub = e.subagent === true ? " subagent" : "";
      const at = e.at !== null ? ` ${e.at}` : "";
      return `#${start + i}${at} ${what}${sub}:\n${cut(e.text.trim(), maxChars)}`;
    })
    .join("\n\n");
}

/// What a reference names on this station: a chat link, an execution history link, a thread address (CHANNEL/THREAD_TS)
/// or a session key. Of the chats workspace `ws` reaches (`reachable`; null: any): one of another workspace is not there
/// for it unless shared with it (`write`: to write in).
export function named(hub: Hub, given: string, ws: string | null = null, write = false): Named {
  const reference = given.trim();
  if (reference === "") throw new Error("chat is required: a chat's link, a thread address (CHANNEL/THREAD_TS) or a session key; chat_list lists them");
  const linked = linkedSession(reference);
  if (linked) {
    const [key, entry] = linked;
    const there = linkedWorkspace(reference);
    const known = hub.store.getSession(key) !== null;
    if (known && there !== null && hub.workspaces().length > 0 && !hub.inWorkspace(key, there)) {
      throw new Error(`${reference} names session ${key}, which is not in workspace ${there}`);
    }
    if (known && !reachable(hub, key, ws, false) && there !== null && there !== ws) {
      const lapsedIdle = ws !== null ? hub.store.chatShareLapsedIdleMs(key, [ws]) : null;
      if (lapsedIdle !== null) throw new Error(`${reference} is a chat of another workspace: ${lapsedMessage(lapsedIdle)}`);
      throw new Error(`${reference} is a chat of another workspace: that chat is not shared with your workspace`);
    }
    if (!known || !reachable(hub, key, ws, false)) throw new Error(`${reference} names session ${key}, which is not on this station (it may be another station's, or deleted)`);
    if (!reachable(hub, key, ws, write)) throw new Error(`${reference} is shared with your workspace to read only: nothing can be sent to it`);
    return { type: "session", key, entry };
  }
  const address = parseThreadAddress(reference);
  if (address) {
    const found = hub.store.threadsAt(address[0], address[1]).filter((t) => threadIn(hub, t, ws));
    if (found.length === 0) throw new Error(`no conversation ${reference} on this station`);
    return { type: "thread", thread: found[0]! };
  }
  if (hub.store.getSession(reference) !== null && reachable(hub, reference, ws, write)) return { type: "session", key: reference, entry: null };
  throw new Error(`${JSON.stringify(reference)} is not a chat of this station: give a chat's link, a thread address (CHANNEL/THREAD_TS) or a session key; chat_list lists them`);
}

/// The conversation a session is best read in: its own chat on the pages, else the one it last heard from.
export function sessionThreadOf(hub: Hub, key: string): SessionThread {
  const home = hub.store.sessionHomeThread(key);
  if (home) return home;
  const latest = hub.store.latestThread(key);
  if (!latest) throw new Error(`session ${key} has no conversation yet`);
  return latest;
}

function resolveCreator(hub: Hub, key: string, raw: string): string {
  const s = raw.trim();
  if (s === "") return "";
  if (s.toLowerCase() === "me") {
    if (key === "") return "";
    let creator: string | null = null;
    try {
      const fromThread = sessionThreadOf(hub, key).thread.createdBy;
      if (fromThread !== null && fromThread !== "" && fromThread !== key) creator = fromThread;
    } catch {}
    const fromSession = hub.store.getSession(key)?.createdBy ?? null;
    creator ??= fromSession !== null && fromSession !== "" && fromSession !== key ? fromSession : null;
    if (!creator) throw new Error("cannot determine who started this chat: pass an email in created_by");
    return creator;
  }
  return s;
}

/// chat_list on this station for workspace `ws`.
async function chatListHere(hub: Hub, key: string, args: Args, ws: string | null, signal?: AbortSignal): Promise<string> {
  const compact = args.compact === true;
  const maxLimit = compact ? 500 : 100;
  const given = args.limit === undefined ? null : jsNumber(args.limit);
  const limit = given === null ? (compact ? 200 : 20) : Number.isNaN(given) ? 0 : Math.trunc(Math.min(maxLimit, Math.max(1, given)));
  const givenOffset = args.offset === undefined ? null : jsNumber(args.offset);
  const offset = givenOffset === null || Number.isNaN(givenOffset) ? 0 : Math.trunc(Math.max(0, givenOffset));
  const query = (args.query === undefined ? "" : jsString(args.query)).trim().toLowerCase();
  const model = (args.model === undefined ? "" : jsString(args.model)).trim().toLowerCase();
  const createdBy = args.created_by === undefined ? "" : resolveCreator(hub, key, jsString(args.created_by)).toLowerCase();
  const archived = typeof args.archived === "boolean" ? args.archived : undefined;
  const project = typeof args.project === "string" ? args.project.trim() : undefined;
  const filter: ChatListFilter | undefined =
    model !== "" || createdBy !== "" || archived !== undefined || project !== undefined || offset > 0
      ? {
          ...(model !== "" ? { model } : {}),
          ...(createdBy !== "" ? { createdBy } : {}),
          ...(archived !== undefined ? { archived } : {}),
          ...(project !== undefined ? { project } : {}),
          ...(offset > 0 ? { offset } : {}),
        }
      : undefined;
  const home = hub.wsOf(null);
  // The reader counts and selects before returning the page. A search, filter or non-zero offset checks each scoped chat.
  const listed = query === "" && filter === undefined
    ? hub.recentChatList != null ? await hub.recentChatList(ws, home, limit, signal)
      : hub.threadList == null ? hub.store.recentChatList(ws, home, limit) : null
    : hub.searchChatList != null ? await hub.searchChatList(ws, home, limit, query, filter)
      : hub.threadList == null ? hub.store.searchChatList(ws, home, limit, query, filter) : null;
  const sessions = new Map((listed?.sessions ?? hub.store.listSessions()).map((s) => [s.key, s]));
  const inWs = (k: string) => (sessions.get(k)?.ws ?? home) === ws;
  const ours = (t: { thread: ThreadRow; sessions: { session: string }[] }) =>
    ws === null || (t.thread.home !== null ? inWs(t.thread.home) : t.sessions.length === 0 ? home === ws : t.sessions.some((m) => inWs(m.session)));
  const threads = listed?.threads ?? (hub.threadList ? await hub.threadList() : hub.store.listThreads("", null, null, "none")).filter(ours);
  const when = (t: (typeof threads)[number]) => t.lastMessage?.createdAt ?? t.thread.createdAt;
  threads.sort((a, b) => when(b) - when(a));
  const lines: string[] = [];
  let matched = listed?.total ?? 0;
  let seenMatches = 0;
  for (const t of threads) {
    const titles = [t.thread.title, t.thread.autoTitle, t.firstText, ...t.sessions.map((m) => sessions.get(m.session)?.title ?? null)].filter((x): x is string => x !== null);
    const last = t.lastMessage?.text ?? "";
    if (listed === null) {
      if (filter !== undefined) {
        const members = t.sessions.map((m) => {
          const s = sessions.get(m.session);
          return { session: m.session, archivedAt: s?.archivedAt ?? null, model: s?.model ?? null, createdBy: s?.createdBy ?? null };
        });
        if (!matchesChatFilter(t.thread, members, filter)) continue;
      }
      if (query !== "") {
        const haystack = `${titles.join(" ")} ${last} ${t.sessions.map((m) => m.session).join(" ")}`.toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      matched++;
      seenMatches++;
      if (seenMatches <= offset) continue;
    }
    if (lines.length >= limit) continue;
    const address = threadAddress(t.thread.channel, t.thread.threadTs);
    const title = titles.length > 0 ? line(titles[0]!, 80) : "(untitled)";
    const link = t.sessions[0] ? hub.link(t.sessions[0].session) : undefined;
    const projName = typeof t.thread.project === "string" && t.thread.project !== "" ? t.thread.project : "";
    const threadTags = Array.isArray(t.thread.tags) && t.thread.tags.length > 0 ? t.thread.tags : [];
    if (compact) {
      const metaParts: string[] = [projName !== "" ? projName : "unclassified"];
      if (threadTags.length > 0) metaParts.push(threadTags.map((tg) => `#${tg}`).join(" "));
      if (t.thread.projectLocked === true) metaParts.push("locked");
      // Always emit exact thread address (never session link) so multi-thread sessions target the exact thread in reclassify.
      lines.push(`- ${address} "${title}" [${metaParts.join(" | ")}]`);
      continue;
    }
    const place = t.thread.surface === STILLFAIL_SURFACE ? "still.fail chat" : "Slack thread";
    const agents = t.sessions.map((m) => `${m.session}${m.session === key ? " (you)" : ""}${(sessions.get(m.session)?.archivedAt ?? null) !== null ? " archived" : ""}`);
    const at = iso(t.lastMessage?.createdAt ?? t.thread.createdAt);
    const hidden = t.thread.hiddenAt !== null ? ", archived" : "";
    let entry = `- ${address} (${place}${hidden}) "${title}"\n  agents: ${agents.length === 0 ? "none" : agents.join(", ")}; last message ${at}`;
    if (last !== "") entry += `: ${line(last, 120)}`;
    const runInfo = t.sessions
      .map((m) => {
        const s = sessions.get(m.session);
        if (!s?.runtime) return null;
        const mName = s.model ? `/${s.model}` : "";
        const effort = s.effort ? ` (${s.effort})` : "";
        const running = s.running ? " running" : "";
        return `${s.runtime}${mName}${effort}${running}`;
      })
      .filter((x): x is string => x !== null);
    const creator = t.thread.createdBy ?? t.sessions.map((m) => sessions.get(m.session)?.createdBy ?? null).find((c) => c !== null) ?? null;
    const details: string[] = [];
    if (runInfo.length > 0) details.push(`model: ${runInfo.join(", ")}`);
    if (creator) details.push(`by: ${creator}`);
    if (projName !== "") details.push(`project: ${projName}`);
    if (threadTags.length > 0) details.push(`tags: ${threadTags.join(", ")}`);
    if (details.length > 0) entry += `\n  ${details.join("; ")}`;
    // Its link: what to give people, who cannot open an address or a session key.
    if (link) entry += `\n  link: ${link}`;
    lines.push(entry);
  }
  // Chats other workspaces share with this one: read with chat_read, written to with session_send where allowed.
  const outside = filter !== undefined || compact
    ? []
    : hub.outsideChats(ws).filter((c) => query === "" || `${c.title} ${c.workspaceName} ${c.link}`.toLowerCase().includes(query));
  const shared = outside.slice(0, limit).map((c) => `- ${c.link} (shared from workspace "${line(c.workspaceName, 40)}", ${c.write ? "you may send to it" : "read only"}) "${line(c.title, 80)}"`);
  const sharedMore = outside.length > shared.length ? `\n(${outside.length - shared.length} more shared; narrow query)` : "";
  const sharedPart = shared.length > 0 ? `\n\nShared with this workspace by other workspaces (read with chat_read, by the link):\n${shared.join("\n")}${sharedMore}` : "";
  if (lines.length === 0) {
    const empty = query === "" && filter === undefined
      ? "No conversations on this station."
      : query !== "" && filter === undefined
        ? `No conversation matches ${JSON.stringify(query)}.`
        : "No conversation matches the filter.";
    return empty + sharedPart;
  }
  const remaining = matched - offset - lines.length;
  const more = remaining > 0
    ? compact || offset > 0
      ? `\n(${remaining} more of ${matched}; next offset=${offset + lines.length})`
      : `\n(${remaining} more; raise limit or narrow query)`
    : "";
  return `${lines.join("\n")}${more}${sharedPart}`;
}

/// chat_list: the station's conversations of session `key`'s workspace, or another/all stations of the workspace.
export async function chatList(hub: Hub, key: string, args: Args, signal?: AbortSignal): Promise<string> {
  const ws = scopeOf(hub, key);
  const station = typeof args.station === "string" ? args.station.trim() : "";
  if (station === "") return chatListHere(hub, key, args, ws, signal);
  const resolvedCreator = args.created_by === undefined ? "" : resolveCreator(hub, key, jsString(args.created_by));
  const forwarded: Args = {
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(resolvedCreator !== "" ? { created_by: resolvedCreator } : {}),
    ...(typeof args.archived === "boolean" ? { archived: args.archived } : {}),
    ...(typeof args.project === "string" ? { project: args.project } : {}),
    ...(args.offset !== undefined ? { offset: args.offset } : {}),
    ...(typeof args.compact === "boolean" ? { compact: args.compact } : {}),
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
  };
  const link = hub.link(key);
  const here = link !== undefined ? linkedStation(link) : null;
  if (here !== null && station === here) return chatListHere(hub, key, forwarded, ws, signal);
  const call = peersOf(hub, key);
  if (!call) {
    if (station.toLowerCase() === "all") return chatListHere(hub, key, forwarded, ws, signal);
    throw new Error("other stations cannot be reached from this one yet: leave station out to list this station");
  }
  const roster: Json = await call("", { method: "peers" });
  const rigIds = new Set<string>();
  for (const r of [...(Array.isArray(roster?.rigs) ? roster.rigs : []), ...(Array.isArray(roster?.rigsWaiting) ? roster.rigsWaiting : [])]) {
    if (typeof r?.id === "string" && r.id !== "") rigIds.add(r.id);
  }
  const stations: { id: string; name: string; isRig: boolean }[] = (Array.isArray(roster?.stations) ? roster.stations : [])
    .filter((s: Json) => typeof s?.id === "string" && s.id !== "")
    .map((s: Json) => ({
      id: s.id as string,
      name: typeof s.name === "string" && s.name !== "" ? (s.name as string) : (s.id as string),
      isRig: rigIds.has(s.id as string) || s.rig != null || s.mode === "tasks" || s.mode === "rig",
    }));
  const wantsNewFilter =
    typeof args.project === "string" ||
    args.compact === true ||
    (args.offset !== undefined && Math.trunc(Math.max(0, Number(args.offset) || 0)) > 0);
  if (station.toLowerCase() === "all") {
    const fullStations = stations.filter((s) => !s.isRig);
    const targets = fullStations.some((s) => s.id === here) ? fullStations : [{ id: here ?? "", name: "this station", isRig: false }, ...fullStations];
    const parts = await Promise.all(
      targets.map(async (s) => {
        const isHere = s.id === "" || (here !== null && s.id === here);
        const header = isHere ? `## ${s.name} (this station)` : `## ${s.name}`;
        try {
          if (isHere) return `${header}\n${await chatListHere(hub, key, forwarded, ws, signal)}`;
          const answer = await wall.within(LIST_WAIT_MS, call(s.id, { method: LIST, session: key, args: forwarded }), `did not answer within ${LIST_WAIT_MS / 1000} s`);
          if (typeof answer?.text !== "string") return `${header}\nNot listed: station answered without a list`;
          if (wantsNewFilter && answer.filtered !== true) return `${header}\nNot listed: station is not updated yet (does not support project/offset/compact options)`;
          return `${header}\n${answer.text}`;
        } catch (error) {
          const why = (error as Error).message;
          if (error instanceof Refused && fromBefore(why)) return `${header}\nNot listed: station is not updated yet`;
          return `${header}\nNot listed: ${why}`;
        }
      }),
    );
    return parts.join("\n\n");
  }
  const lower = station.toLowerCase();
  const found = stations.find((s) => s.id === station) ?? stations.find((s) => s.name.toLowerCase() === lower);
  if (!found) {
    const names = stations.map((s) => s.name);
    throw new Error(`no station ${station} in this workspace${names.length > 0 ? `; its stations: ${names.join(", ")}` : ""}`);
  }
  if (here !== null && found.id === here) return chatListHere(hub, key, forwarded, ws, signal);
  let answer: Json;
  try {
    answer = await wall.within(LIST_WAIT_MS, call(found.id, { method: LIST, session: key, args: forwarded }), `did not answer within ${LIST_WAIT_MS / 1000} s`);
  } catch (error) {
    const why = (error as Error).message;
    if (error instanceof Refused && fromBefore(why)) throw new Error(`station ${found.name} is not updated yet: its chats cannot be listed from here`);
    throw new Error(`not listed from station ${found.name}: ${why}`);
  }
  if (typeof answer?.text !== "string") throw new Error(`station ${found.name} answered without a list`);
  if (wantsNewFilter && answer.filtered !== true) throw new Error(`station ${found.name} is not updated yet (does not support project/offset/compact options)`);
  return answer.text;
}

/// Another station's agent lists this station's chats in workspace `ws`.
export async function listForPeer(hub: Hub, request: Json, ws: string | null = null): Promise<{ text: string; filtered: true }> {
  const args: Args = request?.args !== null && typeof request?.args === "object" && !Array.isArray(request.args) ? request.args : {};
  return { text: await chatListHere(hub, "", args, ws), filtered: true };
}

/// chat_read: the messages of any conversation of the station that workspace `ws` reaches (`named`). `seen` gets the
/// attachments of the messages given.
export async function chatRead(hub: Hub, key: string, args: Args, seen: Attachment[] | undefined, ws: string | null): Promise<string> {
  const reference = args.chat === undefined ? "" : jsString(args.chat);
  const what = named(hub, reference, ws);
  let thread: ThreadRow;
  let connect: string;
  let note = "";
  if (what.type === "thread") {
    thread = what.thread;
    connect = hub.store.threadSessions(thread.id)[0]?.connect ?? "";
  } else {
    // One of another workspace reads the chat the share gives (`named` checked it is shared with it), and is told
    // nothing of the other conversations the session takes part in.
    const outside = ws !== null && !hub.inWorkspace(what.key, ws);
    const shared = outside ? shareThreadOf(hub, what.key) : null;
    if (outside && shared === null) throw new Error(`${reference} is a chat of another workspace: that chat is not shared with your workspace`);
    const found = shared !== null ? { thread: shared, connect: hub.store.threadSessions(shared.id)[0]?.connect ?? "" } : sessionThreadOf(hub, what.key);
    [thread, connect] = [found.thread, found.connect];
    const recent = hub.store.recentSessionThreads(what.key);
    const others = outside ? [] : threadsToldOf(hub, what.key, { threads: recent.threads.filter((t) => t.thread.id !== found.thread.id), more: recent.more });
    if (others.length > 0) note = `\n(Session ${what.key} also takes part in ${others.join(", ")}; read them with chat_read chat=<address>.)`;
  }
  const address = threadAddress(thread.channel, thread.threadTs);
  // A chat let go to its cloud archive is read back first (replica/cloud-archive.ts).
  await hub.cloudArchive?.chats([thread.id]);
  const text = await threadHistory(hub, key, thread, connect, address, args, seen);
  const agents = hub.store.threadSessions(thread.id).map((m) => m.session);
  const link = agents[0] ? hub.link(agents[0]) : undefined;
  // (to another workspace by how many: an agent's key may name where it began, a chat not shared with it)
  const who = agents.length === 0 ? "none" : what.type === "session" && ws !== null && !hub.inWorkspace(what.key, ws) ? String(agents.length) : agents.join(", ");
  return `Conversation ${address}${link ? ` (${link})` : ""}; its agents: ${who}.\n${text}${note}`;
}

/// session_history: what a session's agent did (its execution history, as the pages show it), from its transcript; of
/// the sessions workspace `ws` reaches (`named`). Read where the station reads histories (live.ts `page`: the readers),
/// only the page asked for.
export async function sessionHistory(hub: Hub, args: Args, ws: string | null): Promise<string> {
  const reference = args.chat === undefined ? "" : jsString(args.chat);
  const what = named(hub, reference, ws);
  let session: string;
  let entry: number | null = null;
  if (what.type === "session") [session, entry] = [what.key, what.entry];
  else {
    const agents = hub.store.threadSessions(what.thread.id).map((m) => m.session);
    if (agents.length === 0) throw new Error(`${reference} has no agent, so no execution history`);
    if (agents.length > 1) throw new Error(`${reference} has several agents; give one of them as chat: ${agents.join(", ")}`);
    session = agents[0]!;
  }
  const number = (name: string, low: number, high: number, fallback: number) => {
    const n = args[name] === undefined ? null : jsNumber(args[name]);
    return n === null ? fallback : Number.isNaN(n) ? 0 : Math.trunc(Math.min(high, Math.max(low, n)));
  };
  const limit = number("limit", 1, 200, 40);
  const maxChars = number("max_chars", 100, 4000, 1500);
  const given = args.before === undefined ? null : jsNumber(args.before);
  // A link to one entry: it and what came around it.
  const before = given !== null ? (Number.isNaN(given) ? 0 : Math.trunc(Math.max(0, given))) : entry !== null ? entry + 1 + Math.floor(limit / 2) : Number.MAX_SAFE_INTEGER;
  const row = hub.store.getSession(session);
  if (!row) throw new Error(`unknown session ${session}`);
  // It spans every conversation the session takes part in, where a share gives one chat (shareThreadOf).
  if (ws !== null && !hub.inWorkspace(session, ws)) throw new Error(`${reference} is a chat of another workspace: its execution history is not shared with your workspace; read the chat itself with chat_read`);
  await hub.cloudArchive?.transcripts([session]);
  const read = await hub.live.page(session, before, limit);
  if (!read || read.end === 0) return `Session ${session} has no execution history yet.`;
  const { start, entries, end: total } = read;
  if (entries.length === 0) return `Session ${session} has ${total} entries of execution history; none before #${before}.`;
  const model = row.model !== null ? `, ${row.model}` : "";
  const older = start > 0 ? ` Older ones: before=${start}.` : "";
  return `Session ${session} (${row.runtime}${model}): entries #${start}–#${start + entries.length - 1} of ${total}.${older}\n\n${formatSteps(start, entries, maxChars)}`;
}
