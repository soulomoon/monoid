// How requests reach a station, and a preview socket's framing (station/wire.rs), as Effects. The mesh wire (mesh
// links) is in mesh-wire.ts; tests' stations answer over the host's fetch (`HostWire` below).
import { Effect, Scope } from "effect";
import { CoreError, asCoreError } from "../error.ts";
import type { Host, Pull } from "../host.ts";
import { t } from "../i18n.ts";
import type { LinkNet, PeerDiag, RequestHead, SocketOut } from "../mesh.ts";
import type { StationAddr } from "./addr.ts";

/// A request's head as it goes to a station, how a link to one runs and the client's half of a socket stream: the
/// mesh's own (mesh.ts), said here for what asks a station.
export type { LinkNet, PeerDiag, RequestHead, SocketOut };

/// A station's answer: status, headers, and the body as it arrives (open while the request's scope is); how it came
/// (`relay`, `direct`), when known.
/// `via`: relay or direct, on a mesh link; `relay`: the relay's host, through one.
/// `ended`: why the station ended the connection it came on, as it said in closing it (its reason, station/src/mesh/
/// serve.ts: `lock_unconfirmed`, `credential_revoked`…); null while the connection is open or it went otherwise (a
/// timeout, the network). None on a wire with no connection of its own.
/// `drop`: the way it came on taken for gone (its stream went silent), what else is open to the station kept where it
/// answers (`reset` takes the way requests go on now). None on a wire with no connection of its own.
/// `preferred`: a preferred transport became available. An events reader can resume there from its cursor.
export type WireReply = { status: number; headers: [string, string][]; body: Pull<Uint8Array>; via: string | null; relay?: string | null; ended?: () => string | null; drop?: (why?: string) => void; preferred?: Effect.Effect<void>; established?: () => void };

export function replyHeader(reply: { headers: [string, string][] }, name: string): string | undefined {
  return reply.headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/// The whole body; `each` hears each piece as it comes. Not `keep`: each piece goes to `each` alone (the body given is empty).
export function readAll(body: Pull<Uint8Array>, each?: (chunk: Uint8Array) => void, keep = true): Effect.Effect<Uint8Array, CoreError> {
  return Effect.gen(function* () {
    const parts: Uint8Array[] = [];
    for (;;) {
      const chunk = yield* Effect.mapError(body.take, asCoreError);
      if (chunk === null) break;
      each?.(chunk);
      if (keep) parts.push(chunk);
    }
    return concat(parts);
  });
}

/// A socket stream as it opened: the station's reply (101 once the service took it), and where the client's frames go;
/// a screen view's, `tap`: its picture and sound read by the host and said to the app itself (IrohStream.tap), where
/// it can: whether it does ("cursor": the pointer said to the page too, `cursor` asked); `replaced`: succeeds once the
/// specific link this stream opened on is replaced by another; `datagrams`: its video and audio frames come as datagrams
/// (put back among its frames by the host).
export type WireSocket = { reply: WireReply; send: SocketOut; tap?: (call: number, cursor?: boolean) => Effect.Effect<boolean | "cursor">; replaced?: () => Effect.Effect<void>; datagrams?: boolean };

/// How requests reach a station. A request for an event stream carries `accept: text/event-stream`. What is open (a
/// reply's body, a socket) closes with the scope it was asked in.
export interface StationWire {
  sleeping?(station: StationAddr): boolean;
  /// `wrote`: how much of the body has gone out, now and then as it goes (a wire that sends it whole says nothing).
  /// `guard`: optional capability predicate re-checked right before each transport send (and retry); returning
  /// `false` aborts the send immediately with `auth_stale`.
  request(station: StationAddr, head: RequestHead, body: Uint8Array, wrote?: (sent: number) => void, guard?: () => boolean): Effect.Effect<WireReply, CoreError, Scope.Scope>;
  /// The way to the station requests go on now is taken for gone: it closes, and requests go on another way open to
  /// it that answers, where there is one (else all that is open to it closes).
  reset?(station: StationAddr): void;
  /// Whether the wire itself finds another way to a station when the UI comes back.
  races?(): boolean;
  /// Succeeds once the way to the station a request would take now is replaced by another (never, for a wire that
  /// does not race).
  replaced?(station: StationAddr): Effect.Effect<void>;
  /// Whether a way to the station is up now (one open that answered when last asked): a stream gone with its way opens
  /// again on another, the station not taken for coming back (never, for a wire with one way).
  standing?(station: StationAddr): boolean;
  /// Succeeds once whether the way to the station answers its pings (every TICK_MS) is no longer `was`: false once each
  /// way missed DEAD_PINGS in a row, true once one answers again (never, for a wire that does not ping).
  healthChange?(station: StationAddr, was: boolean): Effect.Effect<boolean>;
  /// How the connection to the station runs now; null where there is none of its own.
  net?(station: StationAddr): LinkNet | null;
  /// How the station is currently reached (`path` and `relay`), without reading byte stats or backup-way measurements.
  way?(station: StationAddr): { path: string | null; relay: string | null } | null;
  /// Number of fast bulk lanes available to the station for concurrent striped transfers.
  bulkLanes?(station: StationAddr): number;
  /// Local connection diagnostics for the station; null where there is no mesh.
  diag?(station: StationAddr): PeerDiag | null;
  /// Measures the ways to the station now.
  measure?(station: StationAddr): Effect.Effect<void, CoreError>;
  /// Warms a P2P (iroh) link to a Hub-routed station on demand (e.g. while its detail page is open) so P2P latency is visible.
  warmP2p?(station: StationAddr): Effect.Effect<void, CoreError, Scope.Scope>;
  hubConfigured?(workspace: string): boolean;
  /// Whether a request that goes on P2P alone (a bulk part, a drive read) would dial a new P2P link to a station the Hub
  /// carries (on it now, or its workspace routed to a Hub): none is up to carry it. Work no one waits on (fill.ts) is
  /// not the reason to dial one.
  coldP2p?(station: StationAddr): boolean;
  /// The workspace's Hub link as its own row shows it (hub-wire.ts); null where the workspace has none.
  hubStatus?(workspace: string): HubStatus | null;
  hubRouted?(station: StationAddr): boolean;
  /// Whether the Hub carrying the station is heard now: its WebSocket welcomed and open, the station on its roster, and
  /// no probe gone unanswered a whole keepalive wake (hub-wire.ts `#suspect`). A stream it carries asks `noping=1` (the
  /// Hub's pings keep it), so this, not when the stream last spoke, says whether that stream is alive (link.ts
  /// `openEvents`).
  hubAlive?(station: StationAddr): boolean;
  hubOnline?(station: StationAddr): Effect.Effect<boolean>;
  /// Trims or updates open Hub WebSockets when the set of linked workspaces changes (e.g. `otherWorkspaces` off).
  reconcileWorkspaces?(): void;
  /// `told` each station the wire's Hub serves again (not serving it, then serving it): one waiting to reconnect tries
  /// now (`sync.ts`, to `link.ts` `cameOnline`). Never, for a wire with no Hub.
  onServesAgain?(told: (address: string) => void): void;
  /// Notifies the wire of a global `client.wake` (network change, retry, or resume after sleep/background).
  /// `away`: how long the device was away (`Wake.away`, 0 when not known).
  noteWake?(suspect: boolean, checks: boolean, away?: number): void;
  /// A preview page's WebSocket. Only the mesh carries one.
  socket?(station: StationAddr, head: RequestHead): Effect.Effect<WireSocket, CoreError, Scope.Scope>;
  /// A view of one of the station's screens: the head line carries `screen`, and the stream
  /// stays open both ways (the station's answer, then frames each way: screen-frames.ts). Only the mesh carries one.
  screen?(station: StationAddr, head: RequestHead, screen: ScreenAsk): Effect.Effect<WireSocket, CoreError, Scope.Scope>;
  /// A view of one of the station's terminals: the head line carries `terminal`, and the stream stays open both ways
  /// (the station's answer, then frames each way: terminals.ts). Only the mesh carries one.
  terminal?(station: StationAddr, head: RequestHead, terminal: TerminalAsk): Effect.Effect<WireSocket, CoreError, Scope.Scope>;
  /// A Farview tab's own protocol: the head line carries `farview` (the tab's screen), and the station carries the
  /// stream to the tab's host as it is, both ways (farview.ts). Only the mesh carries one.
  farview?(station: StationAddr, head: RequestHead, screen: string): Effect.Effect<WireSocket, CoreError, Scope.Scope>;
}

/// A workspace's Hub link: where it is, whether it is up (or on its way back), how many of the workspace's stations it
/// reaches (their addresses, `<workspace>/<station>`, in order), and its own figures while up.
export type HubStatus = { host: string; online: boolean; reconnecting: boolean; routedStations: number; routedStationIds: string[]; net: LinkNet | null };

/// What a terminal view asks, as its head line's `terminal` has it (station/src/terminals/terminals.ts `asked`): its
/// size in cells, whether it types (`control`) and takes it from whoever does (`taken`, 接管), where a new one opens.
export type TerminalAsk = { cols: number; rows: number; control: boolean; taken?: boolean; cwd?: string; chat?: string };

/// What a screen view asks for, as its head line's `screen` has it. `client`, `app`: this device's
/// name and which app it is, for those who look at who is on the screen; `self`: its main id, by which it knows its own
/// views there (the link may be another's, made for a LAN or a relay); `taken`: its person asked to drive it.
/// `peek`: a preview (a link's card in a chat): it only looks and is not among those on the screen (a station from
/// before previews would take it for a view; one is asked only of a screen its list says can be previewed).
/// `fit`: the stage it is shown on, on a phone or a tablet (its CSS pixels and their scale): a tab of the station's
/// browser is laid out for it while the view drives it.
/// `quality`: the 画质 chosen (none: 自动): the most the station lets its bit rate go to (a station before it lets it be).
/// `fps`: the 帧率 chosen (none: 自动): the most frames a second the station sends (a station before it lets it be).
/// `audio`: the computer's sound; `opus` with it: as Opus where the station's source encodes it (a station before it,
/// and one whose source encodes none, sends PCM).
/// `datagrams`: the token its video and audio frames may come under as datagrams (client/shell screen_dgram.rs), taken
/// already (mesh-wire.ts `screen`); a station that sends them so says `x-screen-dgram` with it (one before it sends them
/// on the stream).
export type ScreenAsk = { maxWidth: number; maxHeight: number; codecs: string[]; control: boolean; peek?: boolean; audio?: "pcm_s16le"; opus?: true; quality?: ScreenQuality; bitrate?: number; fps?: ScreenFps; fit?: { width: number; height: number; scale: number }; gamut?: "p3"; passkeys?: boolean; client?: string; app?: string; self?: string; taken?: boolean; datagrams?: number; privateClip?: true; chroma444?: true; gamepadMouse?: true };
export type ScreenQuality = "smooth" | "hd" | "qhd" | "uhd" | "original";
export const SCREEN_BITRATES = [5, 10, 20, 35, 50, 80, 100] as const;
export type ScreenBitrate = (typeof SCREEN_BITRATES)[number];
export const SCREEN_FPS = [120, 90, 60, 30, 15] as const;
export type ScreenFps = (typeof SCREEN_FPS)[number];

export function noMeasure(): Effect.Effect<void, CoreError> {
  return Effect.fail(new CoreError("unsupported", t("station.core.oneWay")));
}

export function noSocket(): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
  return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
}

/// Stations for tests, in place of the mesh: every one answers over the host's fetch, at `<cloud origin><path>`; an
/// event stream (`accept: text/event-stream`) and a preview's answer come as they are sent, the rest whole.
export class HostWire implements StationWire {
  readonly #host: Host;
  constructor(host: Host) {
    this.#host = host;
  }
  request(_station: StationAddr, head: RequestHead, body: Uint8Array, _wrote?: (sent: number) => void, guard?: () => boolean): Effect.Effect<WireReply, CoreError, Scope.Scope> {
    return Effect.suspend(() => {
      if (guard && !guard()) return Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      const stream = head.path.startsWith("/admin/api/preview/") || head.headers.some(([k, v]) => k.toLowerCase() === "accept" && v.includes("text/event-stream"));
      const request = {
        url: `${this.#host.cloudOrigin()}${head.path}`,
        body: body.length === 0 && head.method.toUpperCase() === "GET" ? null : body,
        method: head.method,
        headers: head.headers,
      };
      if (stream) return Effect.map(Effect.mapError(this.#host.fetchStream(request), asCoreError), (r) => ({ status: r.status, headers: r.headers, body: r.body, via: null }));
      return Effect.map(Effect.mapError(this.#host.fetch(request), asCoreError), (r) => {
        let done = false;
        const body: Pull<Uint8Array> = {
          take: Effect.sync(() => {
            if (done) return null;
            done = true;
            return r.body;
          }),
        };
        return { status: r.status, headers: r.headers, body, via: null };
      });
    });
  }
}

/// A WebSocket message on a socket stream: a kind byte (1 text, 2 binary, 8 close), the
/// payload's length (4 bytes, big-endian), the payload; a close's is its code (2 bytes) and reason.
export type Frame = { text: string } | { binary: Uint8Array } | { close: [number, string] };

export function encodeFrame(frame: Frame): Uint8Array {
  let kind: number;
  let payload: Uint8Array;
  if ("text" in frame) {
    kind = 1;
    payload = new TextEncoder().encode(frame.text);
  } else if ("binary" in frame) {
    kind = 2;
    payload = frame.binary;
  } else {
    kind = 8;
    const reason = new TextEncoder().encode(frame.close[1]);
    payload = new Uint8Array(2 + reason.length);
    payload[0] = (frame.close[0] >> 8) & 255;
    payload[1] = frame.close[0] & 255;
    payload.set(reason, 2);
  }
  const out = new Uint8Array(5 + payload.length);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, 5);
  return out;
}

/// The frames whole in `buf`, and what is left (the start of the next).
export function takeFrames(buf: Uint8Array): [Frame[], Uint8Array] {
  const frames: Frame[] = [];
  let at = 0;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const decoder = new TextDecoder();
  while (buf.length - at >= 5) {
    const len = view.getUint32(at + 1);
    if (buf.length - at - 5 < len) break;
    const payload = buf.subarray(at + 5, at + 5 + len);
    switch (buf[at]) {
      case 1:
        frames.push({ text: decoder.decode(payload) });
        break;
      case 2:
        frames.push({ binary: payload.slice() });
        break;
      case 8: {
        const code = payload.length >= 2 ? (payload[0] << 8) | payload[1] : 1005;
        frames.push({ close: [code, decoder.decode(payload.subarray(Math.min(2, payload.length)))] });
        break;
      }
    }
    at += 5 + len;
  }
  return [frames, buf.slice(at)];
}

export type { Scope };
