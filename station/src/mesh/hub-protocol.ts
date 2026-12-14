// The Monoid Hub wire protocol, v1 (trusted hub): what a station says to a hub it connects out to (`GET /v1/hub/ws`,
// UTF-8 JSON text frames) and what it is told back. The hub is trusted by every station of the workspace: frames are
// plain JSON over TLS (`wss://`; `ws://` only on loopback), with no keys of its own. A pure module: no IO, no timers.
//
// The hub carries what is small and many-to-many in one place, so a workspace of N stations keeps N connections
// instead of N(N-1)/2 and one change costs one write out and N-1 events in:
// - `state.*`: replicated slow-changing state (locks, persons' logs, statement bodies, ways, marks, memory, describe),
//   one value a key, each write getting a per-workspace `seq` (`expectedSeq` makes it a compare-and-set);
// - `tell` / `inbox.*`: a durable mailbox a station reads on reconnect from its own cursor (`lastInboxSeq`);
// - `ask` / `fanout.ask`: requests answered now by stations online;
// - `sleep.*` / `wake.*`: a serverless station sleeping without losing a message told it meanwhile.
// Bytes (`BYTES`, mesh/bus.ts), files asked whole, screens, terminals and port forwards stay on iroh (mesh/peer.ts).

export const HUB_PROTOCOL = 1;
/// The hub as the stations' sync sees it (mesh/hub-sync.ts): one more station of each workspace, whose id is no
/// station's (64 hex).
export const HUB_PEER = "hub";
export const HUB_PATH = "/v1/hub/ws";
export const HUB_CONNECTORS = "connectors";

/// One `state.put` / `state.event` / `state.sync.ok` item at most (MEMORY.md and a skill, 512 KiB, carried whole).
export const STATE_MAX_BYTES = 768 * 1024;
/// Any other frame at most.
export const MSG_MAX_BYTES = 256 * 1024;

export const STATE_KINDS = ["lock", "person", "bodies", "ways", "marks", "scope", "relays", "memory", "describe", "life"] as const;
export type StateKind = (typeof STATE_KINDS)[number];
export const isStateKind = (k: unknown): k is StateKind => typeof k === "string" && (STATE_KINDS as readonly string[]).includes(k);

export const ROLES = ["station", "waker", "client"] as const;
export type Role = (typeof ROLES)[number];
export type Mode = "resident" | "serverless";

export const ASK_ERR_CODES = ["no_link", "sleeping", "timeout", "refused", "too_large", "error"] as const;
export type AskErrCode = (typeof ASK_ERR_CODES)[number];
export const KICK_REASONS = ["replaced", "outbox_overflow", "revoked", "shutdown"] as const;
export type KickReason = (typeof KICK_REASONS)[number];
export const SLEEP_REJECT_REASONS = ["inbox_advanced", "ask_inflight", "epoch_mismatch"] as const;

type Json = any;

/// ML-DSA-87 (FIPS 204 / CNSA 2.0) raw public key and signature lengths in bytes.
export const HUB_MLDSA87_PUBLIC_KEY_BYTES = 2592;
export const HUB_MLDSA87_SIGNATURE_BYTES = 4627;

/// Canonical UTF-8 string signed by a station's ML-DSA-87 key over the Hub's challenge nonce.
export function hubHelloSignMessage(nonce: string, station: string, epoch: number, workspaces: string[]): string {
  const ws = [...new Set(workspaces)].sort().join(",");
  return `monoid-hub:v1:${nonce}:${station}:${epoch}:${ws}`;
}

/// Canonical UTF-8 string signed by a user client's ML-DSA-87 key over the Hub's challenge nonce (`epoch = 0`).
export function hubClientHelloSignMessage(nonce: string, clientId: string, workspaces: string[]): string {
  return hubHelloSignMessage(nonce, clientId, 0, workspaces);
}

// ── frames ──

export type Challenge = { type: "challenge"; nonce: string };
export type Hello = {
  type: "hello"; protocol: number; role: Role; station: string; workspaces: string[]; mode?: Mode; epoch: number;
  publicKey?: string; signature?: string; token?: string; lastInboxSeq?: number;
  account?: string; readOnly?: boolean; caps?: string[]; wake?: { handle: string };
};
export type Welcome = {
  type: "welcome"; protocol: number; hubId: string; station: string; epoch: number;
  shardCount?: number; serverTime?: number; role?: Role; account?: string; readOnly?: boolean; caps?: string[];
};
export type Ping = { type: "ping"; id: string };
export type Pong = { type: "pong"; id: string; serverTime?: number };
export type Kicked = { type: "kicked"; reason: KickReason; epoch?: number };

export type StatePut = { type: "state.put"; id: string; workspace: string; kind: StateKind; key: string; value?: Json; deleted?: boolean; expectedSeq?: number };
export type StatePutOk = { type: "state.put.ok"; id: string; seq: number };
export type StatePutErr = { type: "state.put.err"; id: string; code: string; error?: string; currentSeq?: number; currentValue?: Json };
export type StateItem = { kind: StateKind; key: string; seq: number; from: string; value?: Json; deleted?: boolean; at?: number };
export type StateEvent = { type: "state.event"; workspace: string } & StateItem;
export type StateSync = { type: "state.sync"; id: string; workspace: string; afterSeq: number; kinds?: StateKind[]; full?: boolean };
export type StateSyncOk = { type: "state.sync.ok"; id: string; workspace: string; full: boolean; headSeq: number; items: StateItem[] };

export type Tell = { type: "tell"; id: string; msgId: string; workspace: string; to: string; request: Json };
export type TellOk = { type: "tell.ok"; id: string; seq: number; waking?: boolean };
export type TellErr = { type: "tell.err"; id: string; code: string; error?: string };
export type InboxMsg = { type: "inbox.msg"; seq: number; msgId: string; workspace: string; from: string; request: Json; at?: number };
export type InboxAck = { type: "inbox.ack"; seq: number };

export type Ask = { type: "ask"; id: string; workspace: string; to: string; request: Json; timeoutMs?: number; wake?: boolean };
export type AskIn = { type: "ask.in"; id: string; workspace: string; from: string; request: Json };
export type Reply = { type: "reply"; id: string; result?: Json; error?: string; refused?: boolean };
export type AskOk = { type: "ask.ok"; id: string; result: Json };
export type AskErr = { type: "ask.err"; id: string; code: AskErrCode; error?: string };
export type FanoutAsk = { type: "fanout.ask"; id: string; workspace: string; request: Json; timeoutMs?: number; includeSleeping?: boolean };
export type FanoutAnswer = { ok: Json } | { error: string; code?: string };
export type FanoutAskOk = { type: "fanout.ask.ok"; id: string; answers: Record<string, FanoutAnswer> };

export type SleepReq = { type: "sleep.req"; id: string; lastInboxSeq: number; epoch: number; reason?: string };
export type SleepOk = { type: "sleep.ok"; id: string; sleepSeq: number; epoch: number };
export type SleepRejected = { type: "sleep.rejected"; id: string; reason: string; latestInboxSeq?: number };
export type WakeTask = { type: "wake.task"; taskId: string; workspace: string; station: string; attempt: number; maxAttempts: number; reason?: string };
export type WakePending = { type: "wake.pending"; taskId: string; delayMs: number };
export type WakeFail = { type: "wake.fail"; taskId: string; error: string };

/// A generic refusal of a frame (a malformed or too large one, `code: "too_large"`).
export type FrameErr = { type: "error"; id?: string; code: string; error?: string };

/// Whether an `ask.err` message reports that the peer's `reply` exceeded the hub's frame cap
/// (peers send `{ type: "reply", id, error: "a reply of <N> bytes is past the hub's <M>" }` when their reply
/// cannot fit on the hub, which older hubs forward with `code: "error"`).
export const isReplyTooLarge = (error: string | undefined): boolean =>
  typeof error === "string" && error.startsWith("a reply of ") && error.includes(" bytes is past the hub's ");

// ── client gateway frames (role: "client" <-> Hub <-> station) ──

export type ClientWake = { type: "client.wake"; id: string; workspace: string; station: string; timeoutMs: number };
export type ClientWakeReply =
  | { type: "client.wake.ok"; id: string; status: "online" }
  | { type: "client.wake.err"; id: string; code: string; error: string };
export type ClientStations = { type: "client.stations"; id: string; workspace: string };
export type ClientStationInfo = { station: string; status: string; mode?: string; epoch?: number; at?: number };
export type ClientStationsOk = { type: "client.stations.ok"; id: string; workspace: string; stations: ClientStationInfo[] };
export type ClientLife = { type: "client.life"; workspace: string; station: string; status: string; mode?: string; epoch?: number; at?: number };

export type ConnectorCommand =
  | { type: "connect.list"; workspace: string }
  | { type: "connect.call"; workspace: string; connectId: string; method: string; params: Json; timeoutMs?: number }
  | { type: "connect.route"; workspace: string; connectId: string; channel: string; threadTs: string }
    & ({ read: true } | { station: string; expectedRev: number });
export type ConnectorReply =
  | { type: "connect.call.ok"; id: string; result: Json }
  | { type: "connect.list.ok"; id: string; connects: unknown[] }
  | { type: "connect.route.ok"; id: string; revision: number; found?: boolean; station?: string | null };
export type ConnectorStatus = { type: "connect.status.event"; workspace: string; connectId: string; state: string };

export type ToHub =
  | Hello | Ping | Pong | StatePut | StateSync | Tell | InboxAck | Ask | Reply | FanoutAsk
  | SleepReq | WakePending | WakeFail
  | ClientStations | ClientWake | (ConnectorCommand & { id: string });
export type FromHub =
  | Challenge | Welcome | Ping | Pong | Kicked | StatePutOk | StatePutErr | StateEvent | StateSyncOk
  | TellOk | TellErr | InboxMsg | AskIn | AskOk | AskErr | FanoutAskOk | SleepOk | SleepRejected | WakeTask
  | ClientStationsOk | ClientLife | ClientWakeReply | ConnectorReply | ConnectorStatus
  | FrameErr;

// ── checks ──

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v !== "";
const nat = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/// UTF-8 bytes of a frame as sent.
export const frameBytes = (text: string): number => Buffer.byteLength(text, "utf8");

/// The most a frame of `type` may carry (`state.*` items get STATE_MAX_BYTES, all else MSG_MAX_BYTES).
export function capOf(type: string): number {
  return type === "state.put" || type === "state.event" || type === "state.sync.ok" ? STATE_MAX_BYTES : MSG_MAX_BYTES;
}

/// A frame encoded, or why it may not go (too large: `too_large`).
export function encode(frame: ToHub | FromHub): { text: string } | { error: "too_large"; bytes: number; most: number } {
  const most = capOf(frame.type);
  if (frame.type === "state.sync.ok") {
    for (const item of frame.items ?? []) {
      const b = frameBytes(JSON.stringify(item));
      if (b > most) return { error: "too_large", bytes: b, most };
    }
    return { text: JSON.stringify(frame) };
  }
  const text = JSON.stringify(frame);
  const bytes = frameBytes(text);
  if (bytes > most) return { error: "too_large", bytes, most };
  return { text };
}

/// A frame the hub sent, checked for the fields this station reads; null when it is none (a malformed frame is
/// dropped, never thrown on the socket's reader).
export function decodeFromHub(text: string): FromHub | null {
  let f: any;
  try {
    f = JSON.parse(text);
  } catch {
    return null;
  }
  return isFromHub(f) ? f : null;
}

export function isFromHub(f: any): f is FromHub {
  if (!isObj(f) || typeof f.type !== "string") return false;
  switch (f.type) {
    case "challenge": return str(f.nonce);
    case "welcome": return nat(f.protocol) && typeof f.hubId === "string" && typeof f.station === "string" && nat(f.epoch);
    case "ping": case "pong": return typeof f.id === "string";
    case "kicked": return typeof f.reason === "string";
    case "state.put.ok": return str(f.id) && nat(f.seq);
    case "state.put.err": return str(f.id) && typeof f.code === "string";
    case "state.event": return str(f.workspace) && isStateKind(f.kind) && typeof f.key === "string" && nat(f.seq) && typeof f.from === "string";
    case "state.sync.ok": return str(f.id) && str(f.workspace) && nat(f.headSeq) && Array.isArray(f.items) && f.items.every(isItem);
    case "tell.ok": return str(f.id) && nat(f.seq);
    case "tell.err": return str(f.id) && typeof f.code === "string";
    case "inbox.msg": return nat(f.seq) && str(f.msgId) && str(f.workspace) && typeof f.from === "string" && "request" in f;
    case "ask.in": return str(f.id) && str(f.workspace) && typeof f.from === "string" && "request" in f;
    case "ask.ok": return str(f.id);
    case "ask.err": return str(f.id) && typeof f.code === "string";
    case "fanout.ask.ok": return str(f.id) && isObj(f.answers);
    case "sleep.ok": return str(f.id) && nat(f.sleepSeq) && nat(f.epoch);
    case "sleep.rejected": return str(f.id) && typeof f.reason === "string";
    case "wake.task": return str(f.taskId) && str(f.workspace) && str(f.station) && nat(f.attempt);
    case "client.wake.ok": return str(f.id) && f.status === "online";
    case "client.wake.err": return str(f.id) && str(f.code) && typeof f.error === "string";
    case "client.stations.ok": return str(f.id) && str(f.workspace) && Array.isArray(f.stations);
    case "client.life": return str(f.workspace) && str(f.station) && str(f.status);
    case "connect.call.ok": return str(f.id) && "result" in f;
    case "connect.list.ok": return str(f.id) && Array.isArray(f.connects);
    case "connect.route.ok": return str(f.id) && nat(f.revision);
    case "connect.status.event": return str(f.workspace) && str(f.connectId) && str(f.state);
    case "error": return typeof f.code === "string";
  }
  return false;
}

const isItem = (i: any): i is StateItem => isObj(i) && isStateKind(i.kind) && typeof i.key === "string" && nat(i.seq) && typeof i.from === "string";

/// A frame a station sent, checked (the mock hub's and a hub's reader); null when it is none.
export function decodeToHub(text: string): ToHub | null {
  let f: any;
  try {
    f = JSON.parse(text);
  } catch {
    return null;
  }
  return isToHub(f) ? f : null;
}

export function isToHub(f: any): f is ToHub {
  if (!isObj(f) || typeof f.type !== "string") return false;
  switch (f.type) {
    case "hello":
      return f.protocol === HUB_PROTOCOL && (ROLES as readonly string[]).includes(f.role as string) && str(f.station) && strs(f.workspaces) && nat(f.epoch)
        && (f.publicKey === undefined || str(f.publicKey)) && (f.signature === undefined || str(f.signature))
        && (f.lastInboxSeq === undefined || nat(f.lastInboxSeq)) && (f.mode === undefined || f.mode === "resident" || f.mode === "serverless");
    case "ping": case "pong": return typeof f.id === "string";
    case "state.put": return str(f.id) && str(f.workspace) && isStateKind(f.kind) && typeof f.key === "string" && (f.expectedSeq === undefined || nat(f.expectedSeq));
    case "state.sync": return str(f.id) && str(f.workspace) && nat(f.afterSeq) && (f.kinds === undefined || (Array.isArray(f.kinds) && f.kinds.every(isStateKind)));
    case "tell": return str(f.id) && str(f.msgId) && str(f.workspace) && str(f.to) && "request" in f;
    case "inbox.ack": return nat(f.seq);
    case "ask": return str(f.id) && str(f.workspace) && str(f.to) && "request" in f;
    case "reply": return str(f.id);
    case "fanout.ask": return str(f.id) && str(f.workspace) && "request" in f;
    case "sleep.req": return str(f.id) && nat(f.lastInboxSeq) && nat(f.epoch);
    case "wake.pending": return str(f.taskId) && nat(f.delayMs);
    case "wake.fail": return str(f.taskId) && typeof f.error === "string";
    case "client.wake": return str(f.id) && str(f.workspace) && str(f.station) && nat(f.timeoutMs);
    case "client.stations": return str(f.id) && str(f.workspace);
    case "connect.list": return str(f.id) && str(f.workspace);
    case "connect.call": return str(f.id) && str(f.workspace) && str(f.connectId) && str(f.method) && "params" in f;
    case "connect.route": return str(f.id) && str(f.workspace) && str(f.connectId) && typeof f.channel === "string" && typeof f.threadTs === "string"
      && (f.read === true || (str(f.station) && nat(f.expectedRev)));
  }
  return false;
}

// ── which requests go which way ──

/// Requests told and not answered by their result alone, delivered at least once even to a station asleep: through
/// the mailbox when the station cannot be asked now (`sleeping`, `no_link`), asked like any other otherwise (the
/// caller reads what the answer says: a message's chat and title, session/messages.ts).
export const TELL_METHODS: ReadonlySet<string> = new Set([
  "session.message", "session.notice", "session.put",
  "task.changed", "connect.event", "comma.changed", "share.changed", "xshare.changed", "share.slots", "share.autoChats",
  "rig.changed", "rig.hello", "rig.log", "login.told", "move.told", "retire.tell",
]);

/// Requests that can start a sleeping peer to complete explicit collaboration.
export const WAKE_METHODS: ReadonlySet<string> = new Set([
  "session.read", "session.start", "session.configure", "session.archive", "session.close", "session.size",
  "task.prepare", "task.start", "task.stop", "task.clean",
  "vault.run", "vault.capture", "vault.revoke",
  "share.borrow", "share.borrowModelPolicy", "share.lend", "share.quotaReset",
  "comma.task", "comma.task_back", "connect.call", "mcp.list", "mcp.call",
]);

/// Whether an ask of `request` wakes a sleeping station: a method of `WAKE_METHODS`, or any request its asker marked
/// `wake` (work asked of that station by name: station_task, station_file, sessions_remote `work_k`), whose first step
/// may be one that alone would not wake it (a `describe` before `task.prepare`). Pion: station_mesh `hub_ask_wakes`.
export function askWakes(request: any): boolean {
  const method = typeof request?.method === "string" ? request.method : "";
  return WAKE_METHODS.has(method) || request?.wake === true;
}

/// Requests whose answers or bodies are streams of bytes: never through the hub, whatever they carry.
export const STREAM_ONLY_METHODS: ReadonlySet<string> = new Set([
  "file.get", "file.put", "task.file", "task.files", "session.file", "drive.walk", "drive.part", "drive.release",
  "replica.put", "replica.get", "replica.chat", "move.repo.bundle", "move.open", "handover.put", "handover.rows",
  "plugin.registry.get", "plugin.blob.get",
]);

/// Requests asked of each station online at once through one `fanout.ask` (search, devices, describe).
export const FANOUT_METHODS: ReadonlySet<string> = new Set(["search.query", "devices.list", "describe"]);

// ── the hub's address and its settings ──

export function hubModeOf(raw: any, env: Record<string, string | undefined>): Mode {
  const mode = raw?.hub?.mode;
  if (mode === "resident" || mode === "serverless") return mode;
  return env.STILLFAIL_HUB_MODE === "serverless" ? "serverless" : "resident";
}

export type HubSettings = { url: string; mode: Mode; token?: string; fallback: boolean };

/// Where a station's hub is, from its config (`hub.url`, `hub.mode`, `hub.token`, `hub.fallback`) or the environment
/// (`STILLFAIL_HUB_URL`); null when there is none: the station is on the mesh alone, as always. A URL must be `wss:`, or
/// `ws:` to a loopback host (a test's, a hub beside the station).
export function hubSettingsOf(raw: any, env: Record<string, string | undefined> = process.env): HubSettings | null {
  const hub = isObj(raw?.hub) ? raw.hub : null;
  const url = typeof hub?.url === "string" && hub.url.trim() !== "" ? hub.url.trim() : (env.STILLFAIL_HUB_URL ?? "").trim();
  if (url === "") return null;
  const checked = hubUrl(url);
  if (checked === null) return null;
  const mode = hubModeOf(raw, env);
  return {
    url: checked,
    mode,
    ...(typeof hub?.token === "string" && hub.token !== "" ? { token: hub.token } : {}),
    // (on by default: a request the hub cannot carry, or one asked while it is not connected, goes by iroh as before)
    fallback: hub?.fallback !== false,
  };
}

/// A hub's websocket URL with its path, or null when it may not be one.
export function hubUrl(raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username || url.password || url.hash) return null;
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1";
  if (!(url.protocol === "wss:" || (url.protocol === "ws:" && loopback))) return null;
  if (url.pathname === "/" || url.pathname === "") url.pathname = HUB_PATH;
  return url.href;
}
