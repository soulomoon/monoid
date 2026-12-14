// A station's one outbound connection to its workspace's hub (mesh/hub-protocol.ts): opened by the station, never
// listened for, kept up with a ping and opened again after a backoff when it drops. What the station was told last
// (its mailbox cursor, its boot epoch) is kept in `<data>/mesh/hub-cursor.json`, so a station started again says where
// it was and the hub sends only what came after.
//
// Messages in its mailbox (`inbox.msg`) are taken once each (by `msgId`, a bounded table kept with the cursor) and
// acknowledged cumulatively only once each one up to that seq was handled: one lost between handling and the ack is
// given again and dropped as seen.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as pqSign, verify as pqVerify, type KeyObject } from "node:crypto";
import { close as closeFd, existsSync, readFileSync } from "node:fs";
import { stationWakeHandle } from "./wake-handle.ts";
import { isIP, Socket as NetSocket } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import WsWebSocket from "ws";
import { log } from "../ops/log.ts";
import { wall } from "../ops/fibers.ts";
import { STREAMS_V1 } from "../../../shared/hub-stream-frame.ts";
import { PrivateFile } from "../ops/files.ts";
import { HubConnectorStreams } from "./hub-connector-streams.ts";
import { type Mesh, meshDscpOf } from "./native.ts";
import {
  HUB_CONNECTORS, HUB_MLDSA87_PUBLIC_KEY_BYTES, HUB_MLDSA87_SIGNATURE_BYTES, HUB_PROTOCOL, type AskErrCode, type FanoutAnswer, type FromHub, type InboxMsg, type AskIn, type ConnectorCommand, type ConnectorReply, type ConnectorStatus, type KickReason, type Mode,
  type StateEvent, type StateItem, type StateKind, type ToHub, decodeFromHub, encode, hubHelloSignMessage,
} from "./hub-protocol.ts";

/// RFC 9881 SPKI DER prefix for FIPS 204 / CNSA 2.0 ML-DSA-87 (`id-ml-dsa-87`, 22 bytes + 2592 raw pubkey bytes).
const SPKI_MLDSA87_HEADER = Buffer.from("30820a32300b060960864801650304031303820a2100", "hex");

/// Post-quantum ML-DSA-87 station identity key for authenticating `hello` to the Hub.
export type HubPqKey = {
  /// Base64url-encoded raw 2592-byte ML-DSA-87 public key.
  publicKey: string;
  /// Lowercase hex SHA-256 of the raw 2592-byte ML-DSA-87 public key.
  pkSha256: string;
  /// Signs a UTF-8 message with ML-DSA-87, returning the base64url-encoded 4627-byte signature.
  sign: (message: string) => string;
};

function makeHubPqKey(privateKey: KeyObject, publicKey: KeyObject): HubPqKey {
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - HUB_MLDSA87_PUBLIC_KEY_BYTES);
  const pubB64 = rawPub.toString("base64url");
  const pkSha256 = createHash("sha256").update(rawPub).digest("hex");
  return {
    publicKey: pubB64,
    pkSha256,
    sign: (message: string) => pqSign(null, Buffer.from(message, "utf8"), privateKey).toString("base64url"),
  };
}

export function generateHubPqKey(): HubPqKey {
  const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-87");
  return makeHubPqKey(privateKey, publicKey);
}

/// Loads this station's persisted ML-DSA-87 key (`<data>/mesh/hub-mldsa87.key`, 0600), or generates and saves one.
export function loadHubPqKey(path: string | null): HubPqKey {
  if (path === null) return generateHubPqKey();
  try {
    if (existsSync(path)) { // sync: read once, as the hub client is made at start
      const raw = JSON.parse(readFileSync(path, "utf8")); // sync: read once, as the hub client is made at start
      if (typeof raw?.pkcs8 === "string" && raw.pkcs8 !== "") {
        const priv = createPrivateKey({ key: Buffer.from(raw.pkcs8, "base64url"), format: "der", type: "pkcs8" });
        const pub = createPublicKey(priv);
        return makeHubPqKey(priv, pub);
      }
    }
  } catch (e) {
    log.warn("hub", "hub-mldsa87.key not read; generating a fresh ML-DSA-87 key", { error: (e as Error).message });
  }
  const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-87");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  void new PrivateFile(path).write(`${JSON.stringify({ alg: "ml-dsa-87", pkcs8 })}\n`).catch((e) => log.warn("hub", "hub-mldsa87.key was not written", { error: (e as Error).message }));
  return makeHubPqKey(privateKey, publicKey);
}

/// Verifies a raw base64url ML-DSA-87 signature against a raw base64url ML-DSA-87 public key.
export function verifyHubPqSignature(publicKeyB64: string, message: string, signatureB64: string): boolean {
  try {
    const rawPub = Buffer.from(publicKeyB64, "base64url");
    const sig = Buffer.from(signatureB64, "base64url");
    if (rawPub.length !== HUB_MLDSA87_PUBLIC_KEY_BYTES || sig.length !== HUB_MLDSA87_SIGNATURE_BYTES) return false;
    const pub = createPublicKey({ key: Buffer.concat([SPKI_MLDSA87_HEADER, rawPub]), format: "der", type: "spki" });
    return pqVerify(null, Buffer.from(message, "utf8"), pub, sig);
  } catch {
    return false;
  }
}

/// The socket a client speaks on: a WebSocket's text and binary frames (Node's own `WebSocket`, or a test's in-memory one).
export interface HubSocket {
  send(frame: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}
export type HubSocketEvents = { open: () => void; message: (frame: string | Uint8Array) => void; close: (code: number, reason: string) => void };
/// Opens a socket to `url`, calling `on`'s handlers as it opens, hears a frame and closes (once, whatever ended it).
export type HubDial = (url: string, on: HubSocketEvents) => HubSocket;

/// Opens a TCP connection to `(host, port)` with `dscp` applied before `connect(2)` and returns the connected raw fd.
export type TcpDscpDial = (host: string, port: number, dscp: number, timeoutMs?: number) => Promise<number>;

const HUB_DIAL_TIMEOUT_MS = 15_000;
const HUB_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

function wsText(data: WsWebSocket.RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function wsBytes(data: WsWebSocket.RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) {
    const buf = Buffer.concat(data);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(Buffer.from(String(data)));
}

/// A HubDial that marks the TCP socket with `dscp` before `connect(2)` via `dialTcp` so the initial SYN and every
/// subsequent packet carry the DSCP codepoint (bypassing a Monoid Machine's edge Xray TPROXY).
export function dscpDial(
  dscp: number,
  dialTcp: TcpDscpDial,
  tlsOptions?: { ca?: string | Buffer; rejectUnauthorized?: boolean; timeoutMs?: number },
): HubDial {
  if (!Number.isInteger(dscp) || dscp < 1 || dscp > 63) {
    throw new Error(`the DSCP to mark the mesh's packets with must be 1 to 63, not ${dscp}`);
  }
  const timeoutMs = tlsOptions?.timeoutMs ?? HUB_DIAL_TIMEOUT_MS;
  return (url, on) => {
    const parsed = new URL(url);
    const secure = parsed.protocol === "wss:";
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = parsed.port ? Number(parsed.port) : (secure ? 443 : 80);
    let closed = false;
    let rawSocket: NetSocket | null = null;
    let tlsSocket: TLSSocket | null = null;
    let cancelTlsTimer: (() => void) | null = null;
    const finishClose = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      cancelTlsTimer?.();
      cancelTlsTimer = null;
      on.close(code, reason);
    };
    const ws = new WsWebSocket(url, {
      perMessageDeflate: false,
      maxPayload: HUB_MAX_PAYLOAD_BYTES,
      handshakeTimeout: timeoutMs,
      createConnection: ((_opts: unknown, callback: (err: Error | null, socket?: Duplex) => void) => {
        let settled = false;
        const done = (err: Error | null, socket?: Duplex) => {
          if (settled) return;
          settled = true;
          cancelTlsTimer?.();
          cancelTlsTimer = null;
          callback(err, socket);
        };
        void dialTcp(host, port, dscp, timeoutMs).then(
          (fd) => {
            if (closed) {
              if (fd >= 0) closeFd(fd, () => {});
              done(new Error("hub dial cancelled"));
              return;
            }
            let sock: NetSocket;
            try {
              sock = new NetSocket({ fd, readable: true, writable: true });
            } catch (e) {
              if (fd >= 0) closeFd(fd, () => {});
              done(e instanceof Error ? e : new Error(String(e)));
              return;
            }
            rawSocket = sock;
            if (!secure) {
              done(null, sock);
              return;
            }
            const servername = isIP(host) === 0 ? host : undefined;
            const tlsSock = tlsConnect({
              socket: sock,
              host,
              ...(servername !== undefined ? { servername } : {}),
              rejectUnauthorized: tlsOptions?.rejectUnauthorized ?? true,
              ...(tlsOptions?.ca !== undefined ? { ca: tlsOptions.ca } : {}),
            });
            tlsSocket = tlsSock;
            const onTlsError = (err: Error) => {
              tlsSock.removeListener("close", onTlsClose);
              tlsSock.destroy();
              done(err);
            };
            const onTlsClose = () => {
              tlsSock.removeListener("error", onTlsError);
              done(new Error("TLS socket closed before handshake completed"));
            };
            // timer: deadline for TLS handshake before ws's handshakeTimeout starts on the socket
            cancelTlsTimer = wall.after(timeoutMs, () => {
              tlsSock.removeListener("error", onTlsError);
              tlsSock.removeListener("close", onTlsClose);
              tlsSock.destroy();
              done(new Error(`hub TLS handshake timed out within ${timeoutMs} ms`));
            });
            tlsSock.once("error", onTlsError);
            tlsSock.once("close", onTlsClose);
            tlsSock.once("secureConnect", () => {
              tlsSock.removeListener("error", onTlsError);
              tlsSock.removeListener("close", onTlsClose);
              if (closed) {
                tlsSock.destroy();
                done(new Error("hub dial cancelled"));
                return;
              }
              done(null, tlsSock);
            });
          },
          (err) => done(err instanceof Error ? err : new Error(String(err))),
        );
        return undefined as unknown as Duplex;
      }) as unknown as WsWebSocket.ClientOptions["createConnection"],
    });
    ws.binaryType = "arraybuffer";
    ws.on("open", () => {
      if (!closed) on.open();
    });
    ws.on("message", (data, isBinary) => {
      if (!closed) on.message(isBinary ? wsBytes(data) : wsText(data));
    });
    ws.on("close", (code, reason) => finishClose(code, reason.toString("utf8")));
    ws.on("error", () => finishClose(1006, "error"));
    return {
      send: (frame) => {
        if (ws.readyState !== WsWebSocket.OPEN || ws.bufferedAmount >= HUB_MAX_PAYLOAD_BYTES) {
          throw new HubDown("hub socket unavailable or backlogged");
        }
        ws.send(typeof frame === "string" ? frame : Buffer.from(frame));
      },
      close: (code, reason) => {
        const wasOpen = ws.readyState === WsWebSocket.OPEN;
        finishClose(code ?? 1000, reason ?? "");
        try {
          if (wasOpen) ws.close(code ?? 1000, reason);
          else ws.terminate();
        } catch {}
        if (!wasOpen) {
          if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
          if (rawSocket && !rawSocket.destroyed) rawSocket.destroy();
        }
      },
    };
  };
}

/// Picks the Hub dialer for `env`: `dscpDial` when `STILLFAIL_MESH_DSCP` is set, else `nodeDial`. Never silently falls
/// back to an unmarked dial when `STILLFAIL_MESH_DSCP` is set.
export function hubDialFor(mesh: Pick<Mesh, "dialTcpDscp">, env: NodeJS.ProcessEnv = process.env): HubDial {
  const dscp = meshDscpOf(env);
  if (dscp === undefined) return nodeDial;
  if (mesh.dialTcpDscp === undefined) {
    throw new Error("the native mesh addon cannot mark Hub TCP sockets with a DSCP");
  }
  const dialTcp = mesh.dialTcpDscp.bind(mesh);
  return dscpDial(dscp, dialTcp);
}

/// A WebSocket of Node's own (24+), as a HubDial.
export const nodeDial: HubDial = (url, on) => {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let closed = false;
  const close = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    on.close(code, reason);
  };
  ws.addEventListener("open", () => on.open());
  ws.addEventListener("message", (ev) => {
    const data = (ev as MessageEvent).data;
    on.message(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer));
  });
  ws.addEventListener("close", (ev) => close((ev as CloseEvent).code, (ev as CloseEvent).reason));
  ws.addEventListener("error", () => close(1006, "error"));
  return {
    send: (frame) => {
      if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount >= 32 * 1024 * 1024) throw new HubDown("hub socket unavailable or backlogged");
      ws.send(typeof frame === "string" ? frame : Buffer.from(frame));
    },
    close: (code, reason) => {
      try {
        ws.close(code ?? 1000, reason);
      } catch {}
      close(code ?? 1000, reason ?? "");
    },
  };
};

/// A request the hub refused (its `code`, as `ask.err`/`tell.err`/`state.put.err` said it).
export class HubError extends Error {
  readonly code: string;
  readonly detail: any;
  constructor(code: string, message: string, detail: any = null) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}
/// The hub is not connected now (or the connection dropped before the answer came).
export class HubDown extends HubError {
  constructor(message = "the hub is not connected") {
    super("hub_down", message);
  }
}

/// Backoff between reconnects: 1 s doubling to 30 s.
export const RECONNECT_MS = 1_000;
export const RECONNECT_MOST_MS = 30_000;
/// A ping this often; no frame from the hub for two of these closes the connection, which is opened again.
export const PING_MS = 25_000;
/// A request to the hub answered within this, or failed.
export const REQUEST_MS = 30_000;
/// The messages of the mailbox remembered as taken (by msgId), most recent.
export const SEEN_MOST = 1024;

export type HubCursor = { epoch: number; lastInboxSeq: number; seen: string[] };

export type HubTokenResult = { token: string; expiresAt: number; workspaces?: string[] };

export type HubClientOptions = {
  url: string;
  station: string;
  /// The workspaces this station is in (it is heard in each).
  workspaces: () => string[];
  mode?: Mode;
  token?: string;
  /// Dynamic ML-DSA-87 JWT provider (e.g. Cloud `POST /v1/stations/hub/token`) used when no static `token` is set.
  tokenProvider?: (pkSha256: string) => Promise<HubTokenResult | null>;
  /// Post-quantum ML-DSA-87 identity key used to sign the Hub's challenge nonce in `hello`.
  pqKey?: HubPqKey;
  /// Where the cursor is kept (null: in memory only, as in tests).
  cursorPath: string | null;
  wakeHandleFile?: string;
  dial?: HubDial;
  /// `f` once, `ms` from now; gives what calls it off (wall.after; a test's clock).
  after?: (ms: number, f: () => void) => () => void;
  /// The clock the keepalive goes by (wall.now; a test's clock with its `after`).
  now?: () => number;
  pingMs?: number;
  requestMs?: number;
};

type Pending = { resolve: (f: any) => void; reject: (e: Error) => void; cancel: () => void };
type InboxHandler = (msg: InboxMsg) => Promise<void>;
type AskHandler = (ask: AskIn) => Promise<any>;
/// The answer an inbound `ask.in` handler gives to say a refusal (its `{"error": …, refused: true}`).
export class AskRefused extends Error {}

export class HubClient {
  readonly url: string;
  readonly station: string;
  readonly mode: Mode;
  readonly #opts: HubClientOptions;
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #dial: HubDial;
  readonly #now: () => number;
  readonly #pqKey: HubPqKey;
  readonly #file: PrivateFile | null;
  #cursor: HubCursor;
  readonly #seen: Set<string>;
  #socket: HubSocket | null = null;
  #helloSent = false;
  #cachedToken: { token: string; expiresAt: number; workspaces: Set<string> | null } | null = null;
  #welcomed = false;
  #hubId = "";
  #stopped = true;
  #kickedFor: KickReason | null = null;
  #retryWait = 0;
  #retry: (() => void) | null = null;
  #ping: (() => void) | null = null;
  #heardAt = 0;
  #ids = 0;
  readonly #pending = new Map<string, Pending>();
  /// Mailbox seqs being handled, and the highest seq handled with every one before it.
  readonly #inboxGoing = new Set<number>();
  readonly #inboxDone = new Set<number>();
  #acked = 0;
  readonly #listeners = {
    connected: new Set<() => void>(),
    disconnected: new Set<() => void>(),
    state: new Set<(e: StateEvent) => void>(),
    connectorStatus: new Set<(e: ConnectorStatus) => void>(),
    kicked: new Set<(reason: KickReason) => void>(),
  };
  /// The workspaces said in the last hello (the hub fans out to this station each of them alone).
  #said = "";
  /// The workspaces the current socket was dialed to say, compared until its hello is sent (`#said` is still the last
  /// socket's then); null once sent, from when what the hello really said (`#said`) decides.
  #dialed: string | null = null;
  #inbox: InboxHandler | null = null;
  #ask: AskHandler | null = null;
  #streams = false;
  #connectors = false;
  readonly connectorStreams: HubConnectorStreams;
  readonly #binaryListeners = new Set<(frame: Uint8Array) => void>();
  /// Counters (tests, metrics): frames sent and heard, connections opened.
  readonly counts = { sent: 0, heard: 0, dials: 0 };

  constructor(opts: HubClientOptions) {
    this.#opts = opts;
    this.url = opts.url;
    this.station = opts.station;
    this.mode = opts.mode ?? "resident";
    this.#after = opts.after ?? wall.after;
    this.#dial = opts.dial ?? nodeDial;
    this.#now = opts.now ?? wall.now;
    this.#pqKey = opts.pqKey ?? generateHubPqKey();
    this.#file = opts.cursorPath === null ? null : new PrivateFile(opts.cursorPath);
    const read = readCursor(opts.cursorPath);
    // A new epoch at each start: a later session of this station takes the place of an earlier one at the hub.
    // On disk-backed stations, floor by current unix seconds so deleting `hub-cursor.json` never regresses below an
    // earlier epoch on the hub and gets permanently kicked as `replaced`.
    const epoch = opts.cursorPath !== null
      ? Math.max(read.epoch + 1, Math.floor(this.#now() / 1000))
      : read.epoch + 1;
    this.#cursor = { ...read, epoch };
    this.#seen = new Set(read.seen);
    this.#acked = read.lastInboxSeq;
    this.connectorStreams = new HubConnectorStreams(this);
    this.#save();
  }

  get epoch(): number {
    return this.#cursor.epoch;
  }
  get lastInboxSeq(): number {
    return this.#cursor.lastInboxSeq;
  }
  get hubId(): string {
    return this.#hubId;
  }
  /// Whether the hub welcomed this connection (requests go now).
  connected(): boolean {
    return this.#welcomed && this.#socket !== null;
  }
  carriesConnectors(workspace: string): boolean {
    return this.connected() && this.#connectors && this.#said.split("\n").includes(workspace) && this.#opts.workspaces().includes(workspace);
  }
  cursor(): HubCursor {
    return { ...this.#cursor, seen: [...this.#seen] };
  }

  // ── listeners ──

  onConnected(f: () => void): () => void {
    return this.#on("connected", f);
  }
  onDisconnected(f: () => void): () => void {
    return this.#on("disconnected", f);
  }
  onStateEvent(f: (e: StateEvent) => void): () => void {
    return this.#on("state", f);
  }
  onConnectorStatus(f: (e: ConnectorStatus) => void): () => void {
    return this.#on("connectorStatus", f);
  }
  onKicked(f: (reason: KickReason) => void): () => void {
    return this.#on("kicked", f);
  }
  /// Who takes the mailbox's messages: acknowledged once its promise resolves (a rejection is logged and acknowledged
  /// too: a message that fails here would fail again).
  onInboxMsg(f: InboxHandler): void {
    this.#inbox = f;
  }
  /// Who answers requests asked of this station through the hub.
  onAskIn(f: AskHandler): void {
    this.#ask = f;
  }
  onBinaryFrame(f: (frame: Uint8Array) => void): () => void {
    this.#binaryListeners.add(f);
    return () => this.#binaryListeners.delete(f);
  }

  sendBinary(frame: Uint8Array): boolean {
    if (!this.#streams || !this.connected()) return false;
    try {
      this.#socket!.send(frame);
      this.counts.sent++;
      return true;
    } catch {
      this.#drop("binary send failed");
      return false;
    }
  }

  #on(k: "connected" | "disconnected" | "state" | "connectorStatus" | "kicked", f: any): () => void {
    const set = (this.#listeners as any)[k] as Set<any>;
    set.add(f);
    return () => set.delete(f);
  }
  #tell(k: "connected" | "disconnected" | "state" | "connectorStatus" | "kicked", ...args: any[]): void {
    for (const f of [...(this.#listeners as any)[k] as Set<(...a: any[]) => void>]) {
      try {
        f(...args);
      } catch (e) {
        log.warn("hub", "a hub listener failed", { what: k, error: (e as Error).message });
      }
    }
  }

  // ── the connection ──

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#kickedFor = null;
    this.#open();
  }

  stop(): void {
    this.#stopped = true;
    this.#retry?.();
    this.#retry = null;
    this.#drop("stopped");
    void this.#file?.written();
  }

  /// Closed and opened again at once (a station that slept wakes, a test).
  reconnect(): void {
    this.#drop("reconnecting");
    // (opened again now: no backoff)
    this.#retry?.();
    this.#retry = null;
    this.#retryWait = 0;
    if (!this.#stopped) this.#open();
  }

  /// The station's workspaces may have changed (joined, left, its roster come): where they are not those the last hello
  /// said, the hub is told by connecting again as a later epoch (a hello is the only frame that says them).
  /// Returns true when the carried workspace set actually changed.
  workspacesChanged(): boolean {
    if (this.#stopped || this.#socket === null || wordOf(this.#opts.workspaces()) === (this.#dialed ?? this.#said)) return false;
    log.info("hub", "this station's workspaces changed; connecting again to say them", {});
    this.#cachedToken = null;
    this.nextEpoch();
    this.reconnect();
    return true;
  }

  /// A later session of this station (a serverless one woken): a new epoch, said at the next hello.
  nextEpoch(): number {
    this.#cursor.epoch++;
    this.#save();
    return this.#cursor.epoch;
  }

  #open(): void {
    if (this.#stopped || this.#socket !== null) return;
    this.counts.dials++;
    this.#dialed = wordOf(this.#opts.workspaces());
    let me: HubSocket | null = null;
    const ws = this.#dial(this.url, {
      open: () => {
        if (this.#socket !== me) return;
        this.#heardAt = this.#now();
        this.#helloSent = false;
      },
      message: (text) => {
        if (this.#socket !== me) return;
        this.#heard(text);
      },
      close: (code, reason) => {
        if (this.#socket !== me) return;
        this.#lost(`closed ${code}${reason ? ` ${reason}` : ""}`);
      },
    });
    me = ws;
    this.#socket = ws;
  }

  #sendHello(nonce: string): void {
    if (this.#helloSent || this.#socket === null) return;
    this.#helloSent = true;
    const sock = this.#socket;
    const send = (token: string | undefined, tokenWorkspaces: ReadonlySet<string> | null, handle?: string) => {
      if (this.#stopped || this.#socket !== sock) return;
      const latest = this.#opts.workspaces();
      const sendWs = tokenWorkspaces ? latest.filter((w) => tokenWorkspaces.has(w)) : latest;
      this.#said = wordOf(sendWs);
      this.#dialed = null;
      const msg = hubHelloSignMessage(nonce, this.station, this.#cursor.epoch, sendWs);
      this.#write({
        type: "hello", protocol: HUB_PROTOCOL, role: "station", station: this.station, workspaces: sendWs, mode: this.mode,
        epoch: this.#cursor.epoch, lastInboxSeq: this.#cursor.lastInboxSeq, caps: [STREAMS_V1, HUB_CONNECTORS],
        publicKey: this.#pqKey.publicKey,
        signature: this.#pqKey.sign(msg),
        ...(token ? { token } : {}),
        ...(handle ? { wake: { handle } } : {}),
      });
    };
    const finish = (token: string | undefined, tokenWorkspaces: ReadonlySet<string> | null) => {
      const handle = stationWakeHandle(this.#opts.wakeHandleFile, this.mode === "serverless");
      if (handle instanceof Promise) void handle.then((value) => send(token, tokenWorkspaces, value));
      else send(token, tokenWorkspaces, handle);
    };
    if (this.#opts.token) return finish(this.#opts.token, null);
    if (!this.#opts.tokenProvider) return finish(undefined, null);
    const initialWorkspaces = this.#opts.workspaces();
    const nowSec = Math.floor(this.#now() / 1000);
    const cached = this.#cachedToken;
    const coversAll = cached !== null && (cached.workspaces === null || initialWorkspaces.every((w) => cached.workspaces!.has(w)));
    if (cached !== null && cached.expiresAt - nowSec > 600 && coversAll) return finish(cached.token, cached.workspaces);
    void this.#opts.tokenProvider(this.#pqKey.pkSha256).then(
      (res) => {
        if (this.#stopped || this.#socket !== sock) return;
        if (!res || !res.token) {
          log.warn("hub", "station hub token provider returned no token; reconnecting with backoff", {});
          this.#drop("no hub token");
          return;
        }
        const tokenWs = Array.isArray(res.workspaces) ? new Set(res.workspaces) : null;
        this.#cachedToken = {
          token: res.token,
          expiresAt: res.expiresAt,
          workspaces: tokenWs,
        };
        finish(res.token, tokenWs);
      },
      (e: Error) => {
        if (this.#stopped || this.#socket !== sock) return;
        log.warn("hub", "failed to obtain station hub ML-DSA-87 JWT; reconnecting with backoff", { error: e?.message ?? String(e) });
        this.#drop("hub token fetch failed");
      },
    );
  }

  /// The connection is gone: what waited on it fails, and it is opened again after a backoff.
  #lost(why: string): void {
    const was = this.#welcomed;
    this.#socket = null;
    this.#helloSent = false;
    this.#welcomed = false;
    this.#streams = false;
    this.#connectors = false;
    this.#ping?.();
    this.#ping = null;
    for (const [id, p] of this.#pending) {
      p.cancel();
      p.reject(new HubDown(`the hub connection closed (${why})`));
      this.#pending.delete(id);
    }
    // (being handled is not being taken: what was not acknowledged comes again on the next connection)
    this.#inboxGoing.clear();
    this.#inboxDone.clear();
    if (was) this.#tell("disconnected");
    if (this.#stopped || this.#kickedFor === "replaced" || this.#kickedFor === "revoked") return;
    this.#retryWait = this.#retryWait === 0 ? RECONNECT_MS : Math.min(this.#retryWait * 2, RECONNECT_MOST_MS);
    log.info("hub", "the hub connection closed; opening it again", { why, waitMs: this.#retryWait });
    this.#retry?.();
    this.#retry = this.#after(this.#retryWait, () => { // timer: backoff on hub reconnect
      this.#retry = null;
      this.#open();
    });
  }

  #drop(why: string): void {
    const s = this.#socket;
    if (s === null) return;
    this.#lost(why);
    try {
      s.close(1000, why);
    } catch {}
  }

  #keepAlive(): void {
    const ms = this.#opts.pingMs ?? PING_MS;
    this.#ping?.();
    const beat = () => {
      this.#ping = this.#after(ms, () => { // timer: hub keepalive ping
        if (!this.connected()) return;
        if (this.#now() - this.#heardAt > 2 * ms) return this.#drop("no pong");
        this.#write({ type: "ping", id: `p${++this.#ids}` });
        beat();
      });
    };
    beat();
  }

  #write(frame: ToHub): void {
    const s = this.#socket;
    if (s === null) throw new HubDown();
    const e = encode(frame);
    if ("error" in e) throw new HubError("too_large", `a ${frame.type} of ${e.bytes} bytes is past the hub's ${e.most}`);
    this.counts.sent++;
    s.send(e.text);
  }

  #heard(text: string | Uint8Array): void {
    this.counts.heard++;
    this.#heardAt = this.#now();
    if (typeof text !== "string") {
      if (this.#streams) for (const listen of this.#binaryListeners) listen(text);
      return;
    }
    const f = decodeFromHub(text);
    if (f === null) {
      log.warn("hub", "a frame the hub sent was not understood", { bytes: text.length });
      return;
    }
    this.#take(f);
  }

  #take(f: FromHub): void {
    switch (f.type) {
      case "challenge":
        this.#sendHello(f.nonce);
        return;
      case "welcome":
        this.#welcomed = true;
        this.#streams = Array.isArray(f.caps) && f.caps.includes(STREAMS_V1);
        this.#connectors = Array.isArray(f.caps) && f.caps.includes(HUB_CONNECTORS);
        this.#hubId = f.hubId;
        this.#retryWait = 0;
        this.#keepAlive();
        this.#tell("connected");
        return;
      case "ping":
        this.#write({ type: "pong", id: f.id });
        return;
      case "pong":
        return;
      case "kicked":
        this.#kickedFor = f.reason;
        this.#cachedToken = null;
        log.warn("hub", "the hub let this connection go", { reason: f.reason });
        this.#tell("kicked", f.reason);
        this.#drop(`kicked: ${f.reason}`);
        return;
      case "state.event":
        this.#tell("state", f);
        return;
      case "connect.status.event":
        if (this.carriesConnectors(f.workspace)) this.#tell("connectorStatus", f);
        return;
      case "inbox.msg":
        this.#inboxMsg(f);
        return;
      case "ask.in":
        this.#askIn(f);
        return;
      case "wake.task":
        return;
      case "error":
        if (!this.#welcomed && (f.code === "unauthorized" || f.code === "invalid")) {
          this.#cachedToken = null;
        }
        if (f.id !== undefined) return this.#settle(f.id, null, new HubError(f.code, f.error ?? f.code));
        log.warn("hub", "the hub refused a frame", { code: f.code, error: f.error });
        return;
      case "state.put.err": return this.#settle(f.id, null, new HubError(f.code, f.error ?? f.code, f));
      case "tell.err": return this.#settle(f.id, null, new HubError(f.code, f.error ?? f.code));
      case "ask.err": return this.#settle(f.id, null, new HubError(f.code, f.error ?? f.code));
      default:
        if ("id" in f && typeof f.id === "string") return this.#settle(f.id, f, null);
    }
  }

  #settle(id: string, frame: any, error: Error | null): void {
    const p = this.#pending.get(id);
    if (p === undefined) return;
    this.#pending.delete(id);
    p.cancel();
    if (error !== null) p.reject(error);
    else p.resolve(frame);
  }

  /// A frame that is answered: sent, and its answer (or the hub's refusal, or the connection's end) awaited.
  #request<T>(frame: ToHub & { id: string }, ms = this.#opts.requestMs ?? REQUEST_MS): Promise<T> {
    if (!this.connected()) return Promise.reject(new HubDown());
    return new Promise<T>((resolve, reject) => {
      const cancel = this.#after(ms, () => { // timer: a deadline for the hub's answer
        this.#pending.delete(frame.id);
        reject(new HubError("timeout", `the hub did not answer ${frame.type} within ${ms} ms`));
      });
      this.#pending.set(frame.id, { resolve, reject, cancel });
      try {
        this.#write(frame);
      } catch (e) {
        this.#pending.delete(frame.id);
        cancel();
        reject(e as Error);
      }
    });
  }

  async connector<T extends ConnectorCommand>(command: T): Promise<Extract<ConnectorReply, { type: `${T["type"]}.ok` }>> {
    if (!this.carriesConnectors(command.workspace)) throw new HubError("unsupported", "This workspace's Hub is not serving connectors");
    const timeout = command.type === "connect.call" ? (command.timeoutMs ?? 15_000) + 5_000 : undefined;
    const answer = await this.#request<ConnectorReply>({ ...command, id: this.#id() }, timeout);
    if (answer.type !== `${command.type}.ok`) throw new HubError("invalid", "The Hub returned an unexpected connector reply");
    return answer as Extract<ConnectorReply, { type: `${T["type"]}.ok` }>;
  }

  #id(): string {
    return `r${++this.#ids}`;
  }

  // ── state ──

  /// Writes (or with `deleted`, tombstones) `kind/key` in `ws`; `expectedSeq` makes it a compare-and-set (a HubError
  /// `cas_mismatch` carrying `currentSeq` and `currentValue` when another write came first). Its seq.
  async statePut(ws: string, kind: StateKind, key: string, value: any, opts: { expectedSeq?: number; deleted?: boolean } = {}): Promise<number> {
    const ok = await this.#request<{ seq: number }>({
      type: "state.put", id: this.#id(), workspace: ws, kind, key, ...(opts.deleted ? { deleted: true } : { value }),
      ...(opts.expectedSeq !== undefined ? { expectedSeq: opts.expectedSeq } : {}),
    });
    return ok.seq;
  }

  /// What changed in `ws` after `afterSeq` (or with `full`, the newest of every key), of `kinds` (all when none said).
  stateSync(ws: string, afterSeq: number, kinds?: StateKind[], full = false): Promise<{ headSeq: number; items: StateItem[]; full: boolean }> {
    return this.#request<{ headSeq: number; items: StateItem[]; full: boolean }>({
      type: "state.sync", id: this.#id(), workspace: ws, afterSeq, ...(kinds ? { kinds } : {}), ...(full ? { full: true } : {}),
    });
  }

  // ── tell, ask ──

  /// Tells `to` in `ws` durably (`msgId`: one for each message, kept as it is retried). Its mailbox seq, and whether its
  /// station is being woken for it.
  tell(ws: string, to: string, request: any, msgId: string): Promise<{ seq: number; waking: boolean }> {
    return this.#request<{ seq: number; waking?: boolean }>({ type: "tell", id: this.#id(), msgId, workspace: ws, to, request })
      .then((ok) => ({ seq: ok.seq, waking: ok.waking === true }));
  }

  /// Asks `to` in `ws` and awaits its answer (a HubError with `ask.err`'s code otherwise).
  async ask(ws: string, to: string, request: any, opts: { timeoutMs?: number; wake?: boolean } = {}): Promise<any> {
    const timeoutMs = opts.timeoutMs ?? REQUEST_MS;
    const ok = await this.#request<{ result: any }>({
      type: "ask", id: this.#id(), workspace: ws, to, request, timeoutMs, ...(opts.wake ? { wake: true } : {}),
    }, timeoutMs + 5_000);
    return ok.result;
  }

  /// Asks every station of `ws` online now (`includeSleeping`: those asleep too, woken), answered by each, by id.
  async fanoutAsk(ws: string, request: any, opts: { timeoutMs?: number; includeSleeping?: boolean } = {}): Promise<Record<string, FanoutAnswer>> {
    const timeoutMs = opts.timeoutMs ?? 6_000;
    const ok = await this.#request<{ answers: Record<string, FanoutAnswer> }>({
      type: "fanout.ask", id: this.#id(), workspace: ws, request, timeoutMs, ...(opts.includeSleeping ? { includeSleeping: true } : {}),
    }, timeoutMs + 5_000);
    return ok.answers;
  }

  // ── sleep ──

  /// Asks the hub to let this station sleep, with what it took of its mailbox: `ok` once nothing more can come to it
  /// awake (`sleepSeq`), else why not.
  sleepReq(reason = "idle"): Promise<{ ok: true; sleepSeq: number } | { ok: false; reason: string; latestInboxSeq?: number }> {
    return this.#request<any>({ type: "sleep.req", id: this.#id(), lastInboxSeq: this.#cursor.lastInboxSeq, epoch: this.#cursor.epoch, reason })
      .then((f) => (f.type === "sleep.ok" ? { ok: true as const, sleepSeq: f.sleepSeq } : { ok: false as const, reason: f.reason, ...(f.latestInboxSeq !== undefined ? { latestInboxSeq: f.latestInboxSeq } : {}) }));
  }

  /// Whether a mailbox message is being handled now (a station about to sleep waits for none).
  inboxBusy(): boolean {
    return this.#inboxGoing.size > 0;
  }

  // ── inbound ──

  #inboxMsg(m: InboxMsg): void {
    // (one acknowledged already, or being handled: given again by a reconnect)
    if (m.seq <= this.#acked || this.#inboxGoing.has(m.seq) || this.#inboxDone.has(m.seq)) return;
    if (this.#seen.has(m.msgId)) {
      this.#inboxDone.add(m.seq);
      this.#ackUpTo(m.seq);
      return;
    }
    this.#inboxGoing.add(m.seq);
    const handler = this.#inbox;
    const done = () => {
      // Always record `msgId` as seen (and persist), even if the socket dropped while handling, so reconnect replay
      // never executes the same message twice.
      this.#remember(m.msgId);
      if (!this.#inboxGoing.delete(m.seq)) {
        this.#save();
        return;
      }
      this.#inboxDone.add(m.seq);
      this.#ackUpTo(m.seq);
    };
    if (handler === null) {
      // (no one takes them yet: left for the next connection, unacknowledged)
      this.#inboxGoing.delete(m.seq);
      return;
    }
    handler(m).then(done, (e) => {
      log.warn("hub", "a message of the mailbox failed", { from: m.from.slice(0, 12), seq: m.seq, method: String(m.request?.method ?? m.request?.type ?? ""), error: (e as Error).message });
      done();
    });
  }

  /// Acknowledges the highest seq with every one before it handled, as far as this connection knows them: the hub's
  /// seqs of one station's mailbox go up but may skip (a seq of another subject between), so only those heard count.
  #ackUpTo(_seq: number): void {
    let minGoing = Infinity;
    for (const g of this.#inboxGoing) if (g < minGoing) minGoing = g;
    let top = this.#acked;
    for (const s of this.#inboxDone) {
      if (s < minGoing) {
        if (s > top) top = s;
        this.#inboxDone.delete(s);
      }
    }
    if (top <= this.#acked) return;
    this.#acked = top;
    this.#cursor.lastInboxSeq = top;
    this.#save();
    if (this.connected()) this.#write({ type: "inbox.ack", seq: top });
  }

  #remember(msgId: string): void {
    this.#seen.delete(msgId);
    this.#seen.add(msgId);
    while (this.#seen.size > SEEN_MOST) this.#seen.delete(this.#seen.values().next().value!);
  }

  #askIn(a: AskIn): void {
    const handler = this.#ask;
    const reply = (r: { result?: any; error?: string; refused?: boolean }) => {
      if (!this.connected()) return;
      try {
        this.#write({ type: "reply", id: a.id, ...r });
      } catch (e) {
        // (an answer too large for the hub: said so, to be asked by iroh)
        if (e instanceof HubError && e.code === "too_large") this.#write({ type: "reply", id: a.id, error: e.message });
      }
    };
    if (handler === null) return reply({ error: "station is starting" });
    handler(a).then((result) => reply({ result: result ?? null }), (e) => reply({ error: (e as Error).message, ...(e instanceof AskRefused || (e as any)?.refused === true ? { refused: true } : {}) }));
  }



  #save(): void {
    if (this.#file === null) return;
    void this.#file.write(`${JSON.stringify({ ...this.#cursor, seen: [...this.#seen] })}\n`).catch((e) => log.warn("hub", "the hub cursor was not written", { error: (e as Error).message }));
  }

  /// What was written of the cursor (tests).
  written(): Promise<void> {
    return this.#file?.written() ?? Promise.resolve();
  }
}

const wordOf = (workspaces: string[]) => [...new Set(workspaces)].sort().join("\n");

/// The cursor as kept, or one from nothing.
export function readCursor(path: string | null): HubCursor {
  const empty: HubCursor = { epoch: 0, lastInboxSeq: 0, seen: [] };
  if (path === null) return empty;
  try {
    if (!existsSync(path)) return empty; // sync: read once, as the hub client is made at start
    const raw = JSON.parse(readFileSync(path, "utf8")); // sync: read once, as the hub client is made at start
    const nat = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);
    return {
      epoch: nat(raw?.epoch),
      lastInboxSeq: nat(raw?.lastInboxSeq),
      seen: Array.isArray(raw?.seen) ? raw.seen.filter((s: unknown): s is string => typeof s === "string").slice(-SEEN_MOST) : [],
    };
  } catch (e) {
    log.warn("hub", "hub-cursor.json not read; starting from nothing", { error: (e as Error).message });
    return empty;
  }
}

/// The code of a failed ask as PeerBus says failures: refused, not there now, or neither.
export const askCodeOf = (e: unknown): AskErrCode | "hub_down" | null => (e instanceof HubError ? (e.code as AskErrCode) : null);
