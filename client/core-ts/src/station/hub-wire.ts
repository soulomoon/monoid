// Hub WebSocket control plane and streams-v1 routing for member requests.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Deferred, Effect, Fiber, Queue, Scope, Semaphore } from "effect";
import { decodeHubStream, encodeHubStream, HUB_RESET, HUB_STREAM_ID_MAX, hubStreamAddress, STREAMS_V1, type HubStreamFrame } from "../../../../shared/hub-stream-frame.ts";
import { hubAdminPath, hubIrohOnlyPath } from "../../../../shared/hub-stream-routes.ts";
import { CoreError, asCoreError } from "../error.ts";
import type { DuplexSocket, Host, WsFrame } from "../host.ts";
import { t } from "../i18n.ts";
import { laterSleep, type Runner } from "../runtime.ts";
import { utf8 } from "../util.ts";
import type { StationAddr } from "./addr.ts";
import { BULK, BULK_LANE } from "./requests.ts";
import { HubTransfer, type HubInbound } from "./hub-stream.ts";
import type { LinkNet, PeerDiag, RequestHead, ScreenAsk, StationWire, TerminalAsk, WireReply, WireSocket } from "./wire.ts";

// deno-lint-ignore no-explicit-any
type J = any;

export const HUB_PROTOCOL = 1;
/// Single WebSocket keepalive interval shared across all stations on one Hub.
export const HUB_PING_MS = 25_000;
/// Default RPC deadline over the Hub.
export const HUB_REQ_TIMEOUT_MS = 30_000;
export type HubConnectorMethod =
  | "connect.list" | "connect.upsert" | "connect.delete" | "connect.verify"
  | "connect.reconnect" | "connect.admin" | "connect.route";

export class HubConnectorRefused extends CoreError {}

const HUB_FALLBACK = new Set(["station_offline", "workspace_locked", "unsupported", "hub_down", "hub_timeout", "bad_hub_url"]);
/// Storage key for the client's 32-byte ML-DSA-87 identity seed.
const HUB_PQ_SEED_KEY = "hub-mldsa87-seed";

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_REV = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHA.length; i++) B64_REV[B64_ALPHA.charCodeAt(i)] = i;
B64_REV[45] = 62; // '-'
B64_REV[95] = 63; // '_'

/// Hermes-safe standard base64 encoder (no Node `Buffer` or `btoa` dependency).
export function toBase64(bytes: Uint8Array, urlSafe = false): string {
  const len = bytes.length;
  let out = "";
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < len ? bytes[i + 1]! : 0;
    const c = i + 2 < len ? bytes[i + 2]! : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_ALPHA[(n >> 18) & 63]! + B64_ALPHA[(n >> 12) & 63]!;
    out += i + 1 < len ? B64_ALPHA[(n >> 6) & 63]! : (urlSafe ? "" : "=");
    out += i + 2 < len ? B64_ALPHA[n & 63]! : (urlSafe ? "" : "=");
  }
  return urlSafe ? out.replace(/\+/g, "-").replace(/\//g, "_") : out;
}

/// Hermes-safe base64 / base64url decoder.
export function fromBase64(text: string): Uint8Array {
  const clean = text.replace(/[\s=]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let j = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = i + 1 < clean.length ? clean.charCodeAt(i + 1) : 65;
    const c2 = i + 2 < clean.length ? clean.charCodeAt(i + 2) : 65;
    const c3 = i + 3 < clean.length ? clean.charCodeAt(i + 3) : 65;
    const v0 = c0 < 128 ? B64_REV[c0]! : -1;
    const v1 = c1 < 128 ? B64_REV[c1]! : -1;
    const v2 = c2 < 128 ? B64_REV[c2]! : -1;
    const v3 = c3 < 128 ? B64_REV[c3]! : -1;
    if (v0 < 0 || v1 < 0) break;
    const n = (v0 << 18) | (v1 << 12) | ((v2 < 0 ? 0 : v2) << 6) | (v3 < 0 ? 0 : v3);
    out[j++] = (n >> 16) & 0xff;
    if (i + 2 < clean.length && v2 >= 0) out[j++] = (n >> 8) & 0xff;
    if (i + 3 < clean.length && v3 >= 0) out[j++] = n & 0xff;
  }
  return out.subarray(0, j);
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i]!.toString(16).padStart(2, "0");
  return s;
}

/// Pure post-quantum ML-DSA-87 client identity (FIPS 204 / CNSA 2.0).
export type ClientHubPqKey = {
  /// Base64url-encoded raw 2592-byte ML-DSA-87 public key.
  readonly publicKey: string;
  /// Lowercase hex SHA-256 of the raw 2592-byte public key.
  readonly pkSha256: string;
  /// Signs a UTF-8 message with ML-DSA-87, returning the base64url-encoded 4627-byte signature.
  sign(message: string): string;
};

export function makeClientHubPqKey(seed: Uint8Array): ClientHubPqKey {
  const { publicKey, secretKey } = ml_dsa87.keygen(seed);
  const pubB64 = toBase64(publicKey, true);
  const pkSha256 = toHex(sha256(publicKey));
  return {
    publicKey: pubB64,
    pkSha256,
    sign: (message: string) => toBase64(ml_dsa87.sign(utf8(message), secretKey), true),
  };
}

/// Canonical string signed by a client's ML-DSA-87 key over the Hub's challenge nonce (`epoch = 0`).
export function hubClientHelloSignMessage(nonce: string, clientId: string, workspaces: readonly string[]): string {
  const uniq = [...new Set(workspaces)];
  uniq.sort();
  return `monoid-hub:v1:${nonce}:${clientId}:0:${uniq.join(",")}`;
}

export function normalizeHubUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1";
  if (!(url.protocol === "wss:" || (url.protocol === "ws:" && loopback))) return null;
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/v1/hub/ws";
  return url.href;
}

/// Whether a station request must stay on direct iroh rather than going through the Hub.
export function isClientHubIrohOnly(head: RequestHead): boolean {
  return hubIrohOnlyPath(head.path) || head.headers.some(([key]) => {
    const name = key.toLowerCase();
    return name === BULK || name === BULK_LANE;
  });
}

function isEventsRequest(head: RequestHead): boolean {
  return head.method.toUpperCase() === "GET" && hubAdminPath(head.path).split("?", 1)[0] === "/events";
}

function eventsPath(path: string): { path: string; cold: boolean } {
  const question = path.indexOf("?");
  if (question < 0) return { path: `${path}?noping=1`, cold: true };
  const parts = path.slice(question + 1).split("&").filter((part) => part !== "");
  const key = (part: string) => part.split("=", 1)[0];
  const cold = !parts.some((part) => key(part) === "since");
  return { path: `${path.slice(0, question)}?${["noping=1", ...parts.filter((part) => key(part) !== "noping")].join("&")}`, cold };
}

export type WorkspaceHubConfig = {
  url: string;
  token?: string;
  account?: string;
  readOnly?: boolean;
  /// When true (default), falls back to direct iroh `MeshWire` if Hub is down, station is offline, or payload is too large.
  fallback?: boolean;
};

export type HubStationWireEnv = {
  host: Host;
  runner: Runner;
  connectorsChanged?: (workspace: string, available: boolean) => void;
  /// Returns the Hub config for `workspace`, or null if this workspace does not use a Hub.
  hubFor: (workspace: string) => WorkspaceHubConfig | null;
  /// All workspaces sharing `url` (sent in `hello.workspaces` so 1 Hub WS serves all of them).
  workspacesForUrl?: (url: string) => string[];
  /// Cached member credential for the `OPEN` metadata.
  credential?: (workspace: string) => string | undefined;
  /// Fetches (or reads from cache) a Cloud-signed member credential JWT for `workspace` bound to `device` (`pkSha256`).
  fetchCredential?: (workspace: string, device: string, fresh: boolean) => Effect.Effect<string | undefined, CoreError>;
  /// Returns true when `workspace` has a workspace lock active (safe mode stays on direct iroh).
  lockActive?: (workspace: string) => boolean;
  /// Fetches a Cloud-signed ML-DSA-87 `monoid-hub+jwt` bound to `pkSha256` when `hubFor` has no static token.
  fetchHubToken?: (workspace: string, pkSha256: string) => Effect.Effect<{ token: string; expiresAt: number } | null, CoreError>;
  /// Optional pre-generated ML-DSA-87 key (tests).
  pqKey?: ClientHubPqKey;
};

/// One authenticated connection and one monotonic stream-id space per Hub URL.
class SharedHubLink {
  readonly url: string;
  readonly host: string;
  readonly #host: Host;
  readonly #runner: Runner;
  readonly #key: ClientHubPqKey;
  readonly #connectorsChanged: NonNullable<HubStationWireEnv["connectorsChanged"]>;
  #workspaces: string[];
  #token: string | undefined;
  #account: string;
  #readOnly: boolean;
  #socket: DuplexSocket | null = null;
  #ready: Deferred.Deferred<void, CoreError> | null = null;
  #fiber: Fiber.Fiber<void, never> | null = null;
  #generation = 0;
  #negotiated = false;
  #connectors = false;
  #ids = 0;
  #control = 0;
  #heardAt = 0;
  #rttMs: number | null = null;
  #rxBytes = 0;
  #txBytes = 0;
  #ping: { id: string; at: number } | null = null;
  readonly #stationsReq = new Map<string, string>();
  readonly #connectorCalls = new Map<string, { method: HubConnectorMethod; reply: Deferred.Deferred<J, CoreError> }>();
  readonly #online = new Map<string, Set<string>>();
  readonly #streams = new Map<number, HubTransfer>();
  readonly #draining = new Set<HubTransfer>();
  readonly #cold = Semaphore.makeUnsafe(8);
  readonly #opening = Semaphore.makeUnsafe(1);
  #decoder = Semaphore.makeUnsafe(1);
  readonly counts = { dials: 0, sent: 0, heard: 0 };

  constructor(url: string, env: HubStationWireEnv, key: ClientHubPqKey, workspaces: string[], opts: { token?: string; account?: string; readOnly?: boolean }) {
    this.url = url;
    this.host = new URL(url).host;
    this.#host = env.host;
    this.#runner = env.runner;
    this.#connectorsChanged = env.connectorsChanged ?? (() => {});
    this.#key = key;
    this.#workspaces = [...new Set(workspaces)].sort();
    this.#token = opts.token;
    this.#account = opts.account ?? this.#clientId();
    this.#readOnly = opts.readOnly === true;
  }

  #clientId(): string {
    return `cli-${this.#key.pkSha256.slice(0, 16)}`;
  }

  #helloSubject(): string {
    const part = this.#token?.split(".")[1];
    if (part) {
      try {
        const sub = JSON.parse(new TextDecoder().decode(fromBase64(part)))?.sub;
        if (typeof sub === "string" && sub !== "") return sub;
      } catch {}
    }
    return this.#clientId();
  }

  connected(): boolean {
    return this.#negotiated && this.#ready === null && this.#socket !== null;
  }

  connectorsAvailable(workspace: string): boolean {
    return this.connected() && this.#connectors && this.#workspaces.includes(workspace);
  }

  probe(): Effect.Effect<void, CoreError> {
    return this.#connect().pipe(Effect.asVoid);
  }

  connector(workspace: string, method: HubConnectorMethod, body: Record<string, unknown>, maySend: () => boolean): Effect.Effect<J, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      yield* self.#connect();
      if (!maySend()) return yield* Effect.fail(new CoreError("auth_stale", "Workspace access changed"));
      const socket = self.#socket;
      if (socket === null || !self.connectorsAvailable(workspace)) {
        return yield* Effect.fail(CoreError.unsupported());
      }
      const id = `c${++self.#control}`;
      const reply = Deferred.makeUnsafe<J, CoreError>();
      self.#connectorCalls.set(id, { method, reply });
      return yield* self.#text(socket, { ...body, type: method, id, workspace }).pipe(
        Effect.andThen(Deferred.await(reply)),
        Effect.ensuring(Effect.sync(() => { self.#connectorCalls.delete(id); })),
      );
    }).pipe(Effect.timeoutOrElse({
      duration: HUB_REQ_TIMEOUT_MS,
      orElse: () => Effect.fail(new CoreError("hub_timeout", t("core-logic.mesh.timed_out"))),
    }));
  }

  net(): LinkNet {
    return { path: "hub", relay: this.host || null, rttMs: this.#rttMs, rxBytes: this.#rxBytes, txBytes: this.#txBytes, packets: null, measured: null, today: null };
  }

  isStationOnline(workspace: string, station: string): boolean {
    return this.#online.get(workspace)?.has(station) === true;
  }

  updateConfig(workspaces: string[], opts: { token?: string; account?: string; readOnly?: boolean }): void {
    const next = [...new Set(workspaces)].sort();
    const changed = next.join(",") !== this.#workspaces.join(",");
    this.#workspaces = next;
    if (opts.token !== undefined) this.#token = opts.token;
    if (opts.account !== undefined) this.#account = opts.account;
    if (opts.readOnly !== undefined) this.#readOnly = opts.readOnly;
    if (changed && this.#fiber !== null) this.close();
  }

  close(): void {
    const fiber = this.#fiber;
    const failure = new CoreError("hub_down", "hub link closed");
    this.#closed(failure);
    for (const stream of this.#draining) stream.fail(failure);
    this.#draining.clear();
    if (fiber !== null) this.#runner.fork(Fiber.interrupt(fiber));
  }

  #closed(failure: CoreError, remoteEOF = false): void {
    this.#generation++;
    const ready = this.#ready;
    this.#ready = null;
    this.#fiber = null;
    this.#socket = null;
    this.#decoder = Semaphore.makeUnsafe(1);
    this.#negotiated = false;
    if (this.#connectors) {
      this.#connectors = false;
      for (const workspace of this.#workspaces) this.#connectorsChanged(workspace, false);
    }
    for (const { reply } of this.#connectorCalls.values()) Deferred.doneUnsafe(reply, Effect.fail(failure));
    this.#connectorCalls.clear();
    this.#stationsReq.clear();
    this.#online.clear();
    this.#ids = 0;
    this.#ping = null;
    if (ready !== null) Deferred.doneUnsafe(ready, Effect.fail(failure));
    for (const stream of this.#streams.values()) {
      if (remoteEOF && !stream.finished()) {
        this.#draining.add(stream);
        stream.eof(failure);
      } else stream.fail(failure);
    }
    this.#streams.clear();
  }

  #connect(): Effect.Effect<void, CoreError> {
    const self = this;
    return Effect.suspend(() => {
      if (self.connected()) return Effect.void;
      if (self.#ready !== null) return Deferred.await(self.#ready);
      const duplex = self.#host.websocketDuplex;
      if (duplex === undefined) return Effect.fail(new CoreError("unsupported", "host has no bidirectional websocket"));
      const ready = Deferred.makeUnsafe<void, CoreError>();
      const generation = ++self.#generation;
      self.#ready = ready;
      self.counts.dials++;
      self.#fiber = self.#runner.fork(Effect.scoped(Effect.gen(function* () {
        const sock = yield* Effect.mapError(duplex.call(self.#host, self.url, []), asCoreError);
        if (self.#generation !== generation) return;
        self.#socket = sock;
        self.#heardAt = self.#host.monotonicMs();
        const keepalive = Effect.forever(laterSleep(HUB_PING_MS).pipe( // timer: one keepalive per Hub WebSocket
          Effect.andThen(Effect.suspend(() => {
            const now = self.#host.monotonicMs();
            if (now - self.#heardAt >= 2 * HUB_PING_MS) return Effect.fail(new CoreError("hub_down", "hub ping timeout"));
            if (!self.#negotiated) return Effect.void;
            const id = `p${++self.#control}`;
            self.#ping = { id, at: now };
            return self.#text(sock, { type: "ping", id });
          })),
        ));
        yield* Effect.raceFirst(self.#read(sock, ready), keepalive);
      })).pipe(
        Effect.catch((error) => Effect.sync(() => {
          if (generation === self.#generation) self.#closed(error);
        })),
        Effect.ensuring(Effect.sync(() => {
          if (generation === self.#generation) self.#closed(new CoreError("hub_down", "hub websocket disconnected"));
        })),
      ));
      return Deferred.await(ready);
    });
  }

  #read(sock: DuplexSocket, ready: Deferred.Deferred<void, CoreError>): Effect.Effect<void, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      let helloSentAt: number | null = null;
      for (;;) {
        const message = yield* Effect.mapError(sock.take, asCoreError);
        if (sock !== self.#socket) return;
        if (message === null) {
          self.#closed(new CoreError("hub_down", "hub websocket disconnected"), true);
          return;
        }
        self.counts.heard++;
        self.#heardAt = self.#host.monotonicMs();
        if (typeof message !== "string") {
          self.#rxBytes += message.length;
          if (!self.#negotiated) continue;
          const frame = decodeHubStream(message);
          const address = frame ?? hubStreamAddress(message);
          if (address === null) continue;
          const stream = self.#streams.get(address.id);
          if (stream === undefined) continue;
          if (frame === null) yield* stream.reset(HUB_RESET.PROTOCOL_ERROR, "invalid stream frame");
          else yield* stream.enqueueFrame(frame);
          continue;
        }
        self.#rxBytes += utf8(message).length;
        let frame: J;
        try { frame = JSON.parse(message); } catch { continue; }
        if (!frame || typeof frame.type !== "string") continue;
        switch (frame.type) {
          case "challenge": {
            if (helloSentAt !== null || typeof frame.nonce !== "string") break;
            helloSentAt = self.#host.monotonicMs();
            const subject = self.#helloSubject();
            const msg = hubClientHelloSignMessage(frame.nonce, subject, self.#workspaces);
            yield* self.#text(sock, {
              type: "hello", protocol: HUB_PROTOCOL, role: "client", station: subject,
              account: self.#account, readOnly: self.#readOnly, workspaces: self.#workspaces, epoch: 0,
              caps: [STREAMS_V1, "connectors"], publicKey: self.#key.publicKey, signature: self.#key.sign(msg),
              ...(self.#token ? { token: self.#token } : {}),
            });
            break;
          }
          case "welcome":
            if (self.#negotiated) break;
            if (helloSentAt === null || !Array.isArray(frame.caps) || !frame.caps.includes(STREAMS_V1)) {
              return yield* Effect.fail(new CoreError("unsupported", "Hub does not offer streams-v1"));
            }
            self.#negotiated = true;
            self.#connectors = frame.caps.includes("connectors");
            self.#rttMs = Math.max(1, Math.round(self.#host.monotonicMs() - helloSentAt));
            for (const workspace of self.#workspaces) {
              const id = `s${++self.#control}`;
              self.#stationsReq.set(id, workspace);
              yield* self.#text(sock, { type: "client.stations", id, workspace });
            }
            self.#markReady(ready);
            break;
          case "ping":
            if (typeof frame.id === "string") yield* self.#text(sock, { type: "pong", id: frame.id });
            break;
          case "pong":
            if (self.#ping !== null && self.#ping.id === frame.id) {
              self.#rttMs = Math.max(1, Math.round(self.#host.monotonicMs() - self.#ping.at));
              self.#ping = null;
            }
            break;
          case "client.stations.ok": {
            const ws = self.#stationsReq.get(frame.id);
            if (ws === undefined || ws !== frame.workspace) break;
            const online = new Set<string>();
            if (Array.isArray(frame.stations)) for (const station of frame.stations) {
              if (station?.status === "online" && typeof station.station === "string") online.add(station.station);
            }
            self.#online.set(ws, online);
            self.#stationsReq.delete(frame.id);
            self.#markReady(ready);
            break;
          }
          case "client.life": {
            if (typeof frame.workspace !== "string" || typeof frame.station !== "string") break;
            const online = self.#online.get(frame.workspace);
            if (frame.status === "online") online?.add(frame.station);
            else online?.delete(frame.station);
            break;
          }
          case "connect.status.event":
            if (self.connectorsAvailable(frame.workspace) && typeof frame.connectId === "string") {
              self.#connectorsChanged(frame.workspace, true);
            }
            break;
          case "kicked":
            return yield* Effect.fail(new CoreError("hub_down", `Hub closed the connection: ${String(frame.reason)}`));
          case "error":
            if (!self.#negotiated) return yield* Effect.fail(new CoreError("hub_down", String(frame.error ?? frame.code ?? "Hub rejected the connection")));
            if (self.#stationsReq.delete(frame.id)) {
              self.#markReady(ready);
            } else {
              const call = self.#connectorCalls.get(frame.id);
              if (call !== undefined) Deferred.doneUnsafe(call.reply, Effect.fail(new HubConnectorRefused(
                typeof frame.code === "string" ? frame.code : "hub_protocol",
                typeof frame.error === "string" ? frame.error : "Hub refused the connector request",
              )));
            }
            break;
          default: {
            const call = self.#connectorCalls.get(frame.id);
            if (call !== undefined && frame.type === `${call.method}.ok`) {
              Deferred.doneUnsafe(call.reply, Effect.succeed(frame));
            }
            break;
          }
        }
      }
    });
  }

  #markReady(ready: Deferred.Deferred<void, CoreError>): void {
    if (this.#ready !== ready || this.#stationsReq.size !== 0) return;
    this.#ready = null;
    Deferred.doneUnsafe(ready, Effect.void);
    if (this.#connectors) {
      for (const workspace of this.#workspaces) this.#connectorsChanged(workspace, true);
    }
  }

  #text(sock: DuplexSocket, frame: object): Effect.Effect<void, CoreError> {
    return this.#send(sock, JSON.stringify(frame));
  }

  #send(sock: DuplexSocket, frame: WsFrame): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      if (sock !== this.#socket) return Effect.fail(new CoreError("hub_down", "hub websocket replaced"));
      this.counts.sent++;
      this.#txBytes += typeof frame === "string" ? utf8(frame).length : frame.length;
      return Effect.mapError(sock.send(frame), (error) => new CoreError("hub_down", error.message));
    });
  }

  request(workspace: string, station: string, head: RequestHead, body: Uint8Array, credential: string | undefined, wrote?: (sent: number) => void, guard?: () => boolean): Effect.Effect<WireReply, CoreError, Scope.Scope> {
    const self = this;
    const events = isEventsRequest(head) ? eventsPath(head.path) : null;
    const attempt = (release: Effect.Effect<unknown> = Effect.void) => Effect.gen(function* () {
      yield* self.#connect();
      const sock = self.#socket;
      if (sock === null) return yield* Effect.fail(new CoreError("hub_down", "hub websocket disconnected"));
      const { stream, drop } = yield* self.#opening.withPermit(Effect.gen(function* () {
        if (self.#ids >= HUB_STREAM_ID_MAX) {
          self.close();
          return yield* Effect.fail(new CoreError("hub_down", "hub stream id space exhausted"));
        }
        const id = ++self.#ids;
        const send = (frame: HubStreamFrame) => Effect.try({
          try: () => encodeHubStream(frame),
          catch: () => new CoreError("hub_protocol", "cannot encode Hub stream frame"),
        }).pipe(Effect.flatMap((bytes) => self.#send(sock, bytes)));
        const inbound = yield* Queue.unbounded<HubInbound>();
        const stream = new HubTransfer(id, events !== null, events?.cold === true, send, yield* Queue.unbounded<Uint8Array | null, CoreError>(), inbound);
        yield* Effect.forkScoped(stream.receiveFrames(self.#host, self.#decoder).pipe(
          Effect.ensuring(Effect.sync(() => self.#draining.delete(stream))),
        ));
        self.#streams.set(id, stream);
        const drop = () => Effect.suspend(() => {
          if (self.#streams.get(id) === stream) self.#streams.delete(id);
          return stream.reset(HUB_RESET.CANCEL, "");
        });
        yield* Effect.addFinalizer(() => drop());
        yield* stream.open(workspace, station, {
          method: head.method, path: events?.path ?? head.path, headers: head.headers, sse: events !== null,
          ...(credential !== undefined ? { credential } : {}),
        }, body.length === 0, guard).pipe(Effect.onExit((exit) => exit._tag === "Failure" ? drop() : Effect.void));
        return { stream, drop };
      }));
      if (events?.cold) yield* Effect.forkScoped(Deferred.await(stream.ready).pipe(Effect.ensuring(release)));
      if (body.length !== 0) yield* Effect.forkScoped(stream.write(body, wrote, guard).pipe(Effect.catch((error) => stream.abort(error))));
      const meta = yield* Deferred.await(stream.head).pipe(Effect.onExit((exit) => exit._tag === "Failure" ? drop() : Effect.void));
      return { ...stream.reply(meta), drop: () => { self.#runner.fork(drop()); } };
    }).pipe(Effect.timeoutOrElse({
      duration: HUB_REQ_TIMEOUT_MS,
      orElse: () => Effect.fail(new CoreError("hub_timeout", "Hub stream response timed out")),
    }));
    if (!events?.cold) return attempt();
    return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      yield* restore(self.#cold.take(1));
      let held = true;
      const release = Effect.suspend(() => {
        if (!held) return Effect.void;
        held = false;
        return Effect.asVoid(self.#cold.release(1));
      });
      yield* Effect.addFinalizer(() => release);
      return yield* restore(attempt(release)).pipe(Effect.onExit((exit) => exit._tag === "Failure" ? release : Effect.void));
    }));
  }
}

/// A `StationWire` that routes Hub-configured workspaces through ONE shared ML-DSA-87 WebSocket per Hub URL,
/// falling back transparently to `inner` (`MeshWire`) for bulk/media/lock traffic or stations outside the Hub.
export class HubStationWire implements StationWire {
  readonly #inner: StationWire;
  readonly #env: HubStationWireEnv;
  readonly #links = new Map<string, SharedHubLink>();
  readonly #tokens = new Map<string, { token: string; expiresAt: number }>();
  readonly #warmingP2p = new Set<string>();
  #pqKey: ClientHubPqKey | null;
  #pqLoading: Deferred.Deferred<ClientHubPqKey, CoreError> | null = null;

  constructor(inner: StationWire, env: HubStationWireEnv) {
    this.#inner = inner;
    this.#env = env;
    this.#pqKey = env.pqKey ?? null;
  }

  /// Diagnostics (tests): number of active Hub links and frame counts for a Hub URL.
  linkStats(url?: string): { links: number; dials: number; sent: number; heard: number } {
    const links = url === undefined ? [...this.#links.values()] : [...this.#links.values()].filter((link) => link.url === url);
    return links.reduce((acc, { counts }) => ({
      links: acc.links + 1, dials: acc.dials + counts.dials, sent: acc.sent + counts.sent, heard: acc.heard + counts.heard,
    }), { links: 0, dials: 0, sent: 0, heard: 0 });
  }

  closeAll(): void {
    for (const link of this.#links.values()) link.close();
    this.#links.clear();
  }

  connectorsAvailable(workspace: string): boolean {
    const cfg = this.#env.hubFor(workspace);
    const url = cfg === null ? null : normalizeHubUrl(cfg.url);
    return url !== null && this.#env.lockActive?.(workspace) !== true &&
      this.#links.get(url)?.connectorsAvailable(workspace) === true;
  }

  probeConnectors(workspace: string, current: () => boolean): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      const cfg = this.#env.hubFor(workspace);
      if (cfg === null || this.#env.lockActive?.(workspace) === true || !current()) return Effect.void;
      return this.#linkFor(workspace, cfg).pipe(Effect.flatMap((link) => current() ? link.probe() : Effect.void));
    }).pipe(Effect.timeoutOrElse({
      duration: HUB_REQ_TIMEOUT_MS,
      orElse: () => Effect.fail(new CoreError("hub_timeout", "Hub handshake timed out")),
    }));
  }

  connector(workspace: string, method: HubConnectorMethod, body: Record<string, unknown> = {}, guard?: () => boolean): Effect.Effect<J, CoreError> {
    return Effect.suspend(() => {
      const cfg = this.#env.hubFor(workspace);
      const maySend = () => this.#env.hubFor(workspace)?.url === cfg?.url &&
        this.#env.lockActive?.(workspace) !== true && (guard?.() ?? true);
      if (cfg === null || !maySend()) {
        return Effect.fail(new CoreError("unsupported", t("core-logic.hubConnect.unavailable")));
      }
      return this.#linkFor(workspace, cfg).pipe(
        Effect.flatMap((link) => link.connector(workspace, method, body, maySend)),
      );
    });
  }

  #getPqKey(): Effect.Effect<ClientHubPqKey, CoreError> {
    const self = this;
    return Effect.suspend(() => {
      if (self.#pqKey !== null) return Effect.succeed(self.#pqKey);
      if (self.#pqLoading !== null) return Deferred.await(self.#pqLoading);
      const d = Deferred.makeUnsafe<ClientHubPqKey, CoreError>();
      self.#pqLoading = d;
      self.#env.runner.fork(
        Effect.gen(function* () {
          let seed = yield* Effect.catch(self.#env.host.storageGet(HUB_PQ_SEED_KEY), () => Effect.succeed(null));
          if (seed === null || seed.length !== 32) {
            seed = new Uint8Array(32);
            self.#env.host.randomBytes(seed);
            yield* Effect.ignore(self.#env.host.storageSet(HUB_PQ_SEED_KEY, seed));
          }
          const key = makeClientHubPqKey(seed);
          self.#pqKey = key;
          self.#pqLoading = null;
          Deferred.doneUnsafe(d, Effect.succeed(key));
        }),
      );
      return Deferred.await(d);
    });
  }

  #linkFor(workspace: string, cfg: WorkspaceHubConfig): Effect.Effect<SharedHubLink, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const normalized = normalizeHubUrl(cfg.url);
      if (normalized === null) return yield* Effect.fail(new CoreError("bad_hub_url", `invalid hub url: ${cfg.url}`));
      const workspaces = [...(self.#env.workspacesForUrl?.(normalized) ?? [workspace])];
      if (!workspaces.includes(workspace)) workspaces.push(workspace);
      const pqKey = yield* self.#getPqKey();
      let token = cfg.token;
      if (token === undefined && self.#env.fetchHubToken !== undefined) {
        const cached = self.#tokens.get(normalized);
        const nowSec = Math.floor(self.#env.host.nowMs() / 1000);
        if (cached !== undefined && cached.expiresAt - nowSec > 300) {
          token = cached.token;
        } else {
          const fetched = yield* Effect.catch(self.#env.fetchHubToken(workspace, pqKey.pkSha256), () => Effect.succeed(null));
          if (fetched !== null) {
            self.#tokens.set(normalized, fetched);
            token = fetched.token;
          }
        }
      }
      let link = self.#links.get(normalized);
      if (link === undefined) {
        link = new SharedHubLink(normalized, self.#env, pqKey, workspaces, {
          ...(token !== undefined ? { token } : {}),
          ...(cfg.account !== undefined ? { account: cfg.account } : {}),
          ...(cfg.readOnly !== undefined ? { readOnly: cfg.readOnly } : {}),
        });
        self.#links.set(normalized, link);
      } else {
        link.updateConfig(workspaces, {
          ...(token !== undefined ? { token } : {}),
          ...(cfg.account !== undefined ? { account: cfg.account } : {}),
          ...(cfg.readOnly !== undefined ? { readOnly: cfg.readOnly } : {}),
        });
      }
      return link;
    });
  }

  request(
    station: StationAddr,
    head: RequestHead,
    body: Uint8Array,
    wrote?: (sent: number) => void,
    guard?: () => boolean,
  ): Effect.Effect<WireReply, CoreError, Scope.Scope> {
    const self = this;
    const cfg = this.#env.hubFor(station.workspace);
    if (
      cfg === null ||
      this.#env.host.websocketDuplex === undefined ||
      this.#env.lockActive?.(station.workspace) === true ||
      isClientHubIrohOnly(head)
    ) {
      return this.#inner.request(station, head, body, wrote, guard);
    }
    const fallback = cfg.fallback !== false;
    return Effect.gen(function* () {
      if (guard && !guard()) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      const attempted = yield* Effect.result(Effect.gen(function* () {
        const link = yield* self.#linkFor(station.workspace, cfg);
        const pqKey = yield* self.#getPqKey();
        const fetch = self.#env.fetchCredential;
        let credential = self.#env.credential?.(station.workspace);
        if (credential === undefined && fetch !== undefined) credential = yield* fetch(station.workspace, pqKey.pkSha256, false);
        const send = (value: string | undefined) => link.request(station.workspace, station.station, head, body, value, wrote, guard);
        const first = yield* send(credential);
        if (first.status !== 401 || fetch === undefined) return first;
        const renewed = yield* fetch(station.workspace, pqKey.pkSha256, true);
        if (renewed === undefined || renewed === credential) return first;
        first.drop?.();
        return yield* send(renewed);
      }));
      if (attempted._tag === "Success") return attempted.success;
      if (fallback && HUB_FALLBACK.has(attempted.failure.code)) return yield* self.#inner.request(station, head, body, wrote, guard);
      return yield* Effect.fail(attempted.failure);
    });
  }

  reset(station: StationAddr): void {
    this.#inner.reset?.(station);
  }
  races(): boolean {
    return this.#inner.races?.() ?? false;
  }
  replaced(station: StationAddr): Effect.Effect<void> {
    return this.#inner.replaced ? this.#inner.replaced(station) : Effect.never;
  }
  standing(station: StationAddr): boolean {
    const cfg = this.#env.hubFor(station.workspace);
    if (cfg !== null) {
      const norm = normalizeHubUrl(cfg.url);
      const link = norm ? this.#links.get(norm) : undefined;
      if (link?.connected() && link.isStationOnline(station.workspace, station.station)) return true;
    }
    return this.#inner.standing?.(station) ?? false;
  }
  healthChange(station: StationAddr, was: boolean): Effect.Effect<boolean> {
    return this.#inner.healthChange ? this.#inner.healthChange(station, was) : Effect.never;
  }
  net(station: StationAddr): LinkNet | null {
    const inner = this.#inner.net?.(station) ?? null;
    const cfg = this.#env.hubFor(station.workspace);
    if (cfg !== null) {
      const norm = normalizeHubUrl(cfg.url);
      const link = norm ? this.#links.get(norm) : undefined;
      if (link?.connected() && link.isStationOnline(station.workspace, station.station)) {
        const hub = link.net();
        if (inner === null) return hub;
        return {
          ...hub,
          measured: inner.measured ?? hub.measured,
          lan: inner.lan ?? hub.lan,
          p2p: inner,
        };
      }
    }
    return inner;
  }
  way(station: StationAddr): { path: string | null; relay: string | null } | null {
    const cfg = this.#env.hubFor(station.workspace);
    if (cfg !== null) {
      const norm = normalizeHubUrl(cfg.url);
      const link = norm ? this.#links.get(norm) : undefined;
      if (link?.connected() && link.isStationOnline(station.workspace, station.station)) {
        return { path: "hub", relay: link.host !== "" ? link.host : null };
      }
    }
    return this.#inner.way?.(station) ?? null;
  }
  bulkLanes(station: StationAddr): number {
    return this.#inner.bulkLanes?.(station) ?? 1;
  }
  diag(station: StationAddr): PeerDiag | null {
    return this.#inner.diag?.(station) ?? null;
  }
  measure(station: StationAddr): Effect.Effect<void, CoreError> {
    const innerMeasure = this.#inner.measure;
    if (!innerMeasure) return Effect.void;
    const self = this;
    return Effect.gen(function* () {
      const cfg = self.#env.hubFor(station.workspace);
      const norm = cfg !== null ? normalizeHubUrl(cfg.url) : null;
      const link = norm ? self.#links.get(norm) : undefined;
      if (link?.connected() && link.isStationOnline(station.workspace, station.station) && self.#inner.net?.(station) == null && self.#inner.warmP2p) {
        yield* self.#inner.warmP2p(station);
      }
      yield* innerMeasure.call(self.#inner, station);
    });
  }
  warmP2p(station: StationAddr): Effect.Effect<void, CoreError> {
    const innerWarm = this.#inner.warmP2p;
    if (innerWarm === undefined) return Effect.void;
    const self = this;
    const key = station.toString();
    return Effect.suspend(() => {
      const cfg = self.#env.hubFor(station.workspace);
      if (cfg === null) return Effect.void;
      const norm = normalizeHubUrl(cfg.url);
      const link = norm ? self.#links.get(norm) : undefined;
      if (!link?.connected() || !link.isStationOnline(station.workspace, station.station)) return Effect.void;
      if (self.#inner.net?.(station) != null || self.#warmingP2p.has(key)) return Effect.void;
      self.#warmingP2p.add(key);
      return innerWarm.call(self.#inner, station).pipe(
        Effect.ensuring(Effect.sync(() => {
          self.#warmingP2p.delete(key);
        })),
      );
    });
  }
  socket(station: StationAddr, head: RequestHead): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.socket) return this.#inner.socket(station, head);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  screen(station: StationAddr, head: RequestHead, screen: ScreenAsk): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.screen) return this.#inner.screen(station, head, screen);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  terminal(station: StationAddr, head: RequestHead, terminal: TerminalAsk): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.terminal) return this.#inner.terminal(station, head, terminal);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  farview(station: StationAddr, head: RequestHead, screen: string): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.farview) return this.#inner.farview(station, head, screen);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
}
