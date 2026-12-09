// The iroh surface a host gives the core (Hosts): an endpoint bound with a key, connections to
// stations, their streams, how each runs. Node has it from the native addon (station/native/mesh, hosts/node-iroh.ts);
// the browser from iroh's wasm build (relay only); Android from its JNI shell. The mesh (mesh.ts) is the core's own
// logic over it: links, credentials, renewals, races, measurements.
import type { Effect } from "effect";
import type { HostError } from "./error.ts";

/// Where an endpoint is: its id (hex), the relays it may be on, the addresses it may be at (`ip:port`).
export type IrohAddr = { id: string; relays?: string[]; ips?: string[]; meshScope?: string };

/// A root-signed neighbor identity. The program admits it before configuring a scope.
export type IrohMeshDescriptor = {
  binding: { scope: number[]; policy: number[]; endpoint: number[]; neighbor: number[]; generation: number; transit: boolean; signature: number[] };
  address: unknown;
};
export type IrohLeafAttachment = { scope: number[]; policy: number[]; issuer: IrohMeshDescriptor["binding"]; leaf: IrohMeshDescriptor["binding"]; target: number[]; id: number[]; expires_unix_ms: number; signature: number[] };
export type IrohMeshScope = {
  scope: string;
  transit: boolean;
  peers: IrohMeshDescriptor[];
  relayUrls: string[];
  globalRelays?: { node: string; name: string; generation: number; revision: number; address: { id: string; addrs: ({ Ip: string } | { Relay: string })[] } }[];
};

/// Why a connection went: the other end closed it saying `reason` (`application`), this end did (`local`), nothing was
/// heard (`timeout`), or something else (`other`, `reason` in words).
export type CloseReason = { kind: "application" | "local" | "timeout" | "other"; reason: string };

/// One way a connection can go now: through a relay (its URL) or direct; whether it is the one chosen, its round trip,
/// and the packets sent and lost on it alone since it opened (`id` tells one way's counts from another's). The
/// connection's own counts take in every way it tried, those dropped with packets still out counted lost. `ip`: a direct
/// way's address at the other end (`ip:port`; null through a relay, or from a host before it said it).
export type IrohPath = { id: string; selected: boolean; relay: string | null; ip?: string | null; rttMs: number | null; txPackets: number; lostPackets: number };

/// What went over a connection since it opened.
export type IrohStats = { rxBytes: number; txBytes: number };

/// A stream both ways (or one way: `read` then answers null at once).
export interface IrohStream {
  /// What came next; null at its end.
  read(): Effect.Effect<Uint8Array | null, HostError>;
  write(bytes: Uint8Array): Effect.Effect<void, HostError>;
  /// Nothing more goes out on it.
  finish(): Effect.Effect<void, HostError>;
  /// Once what was sent is acknowledged: null, or the code the other end stopped it with.
  stopped(): Effect.Effect<number | null, HostError>;
  /// Ends it at once, both ways.
  reset(code: number): void;
  /// A remote screen's view read by the host from now on, beginning with `prefix` (what was
  /// read past its reply): its picture's and sound's frames said to the app itself as the progress of its call `call`
  /// (as screens.ts would say them), `read` answering only the rest (a config too, and the first video frame's head
  /// after each). False where the host does not (then nothing changed). Hosts whose shell says to the app (Apple's).
  /// `cursor`: the page takes the pointer alone, each `cursor` frame said to it by the host as well, only the newest
  /// kept for `read`, given before whatever it gives next: "cursor" where the host does that, true where it does not
  /// (a shell from before: every `cursor` frame still read).
  tap?(call: number, prefix: Uint8Array, cursor?: boolean): Effect.Effect<boolean | "cursor", HostError>;
  /// Before its head is written: what comes on its connection as datagrams under `token` (a screen's video and audio
  /// frames, client/shell screen_dgram.rs) made whole and given among what `read` gives (or what `tap` says), as if it
  /// came on the stream. False where another stream of the connection takes that token.
  receiveMediaDatagrams?(token: number): Effect.Effect<boolean, HostError>;
}

export interface IrohConnection {
  remoteId(): string;
  openBi(): Effect.Effect<IrohStream, HostError>;
  /// The next stream the other end opened; null once the connection is gone.
  acceptBi(): Effect.Effect<IrohStream | null>;
  openUni(): Effect.Effect<IrohStream, HostError>;
  close(code: number, reason: string): void;
  closeReason(): CloseReason | null;
  /// Succeeds when it is gone, with why.
  closed(): Effect.Effect<CloseReason>;
  paths(): IrohPath[];
  stats(): IrohStats;
}

export interface IrohEndpoint {
  meshUseLeaf?(value: {scope: string; attachment: IrohLeafAttachment}): Effect.Effect<void, HostError>;
  meshDetachLeaf?(value: {scope: string; attachmentId: number[]}): Effect.Effect<void, HostError>;
  /// Configure only identities admitted by the program; a device always sets transit false.
  meshConfigure?(scope: IrohMeshScope): Effect.Effect<IrohMeshDescriptor, HostError>;
  meshRemove?(scope: string): Effect.Effect<void, HostError>;
  /// Its id (hex): the public half of its key.
  id(): string;
  /// A connection offering `alpn` (and the `additional` ones, for a station from before a rename). Once `givenUp`
  /// succeeds (its caller stopped waiting) the host gives the handshake up, its connection closed: left going, a dial
  /// retransmitted its Initial for the connection's whole idle timeout (station/native/mesh `dial`). It still answers,
  /// failing, or with the connection when that came first.
  connect(addr: IrohAddr, alpn: Uint8Array, additional: Uint8Array[], givenUp?: Effect.Effect<void>): Effect.Effect<IrohConnection, HostError>;
  /// The next connection another endpoint opened to this one, on one of the ALPNs it was bound to take (`alpns`), with
  /// the one agreed; null once the endpoint is closed. A host that takes none (the browser's) has no `accept`.
  accept?(): Effect.Effect<{ connection: IrohConnection; alpn: Uint8Array } | null>;
  /// Where an endpoint is, without looking it up (tests, a LAN with no relay).
  addAddr(addr: IrohAddr): void;
  /// The network changed: its sockets and relay connection looked at anew.
  networkChange(reconnectRelays?: boolean): Effect.Effect<void>;
  /// Its home relays, and whether it is connected to each now.
  relayStatus(): { url: string; connected: boolean; access?: string }[];
  /// What the DHT lookup's socket and lookups went through since the last take (each line with when, ms since the Unix
  /// epoch), kept from now on while `keep` (until a take without), none kept without; how many were dropped for want of
  /// room.
  /// A host whose endpoints look nothing up on the DHT has none.
  dhtSaid?(keep: boolean): { lines: { at: number; text: string }[]; dropped: number };
  /// Update forwarding entrances without closing any station connection.
  setRelayEntries?(entries: { entry: string; relay: string }[]): Effect.Effect<void, HostError>;
  /// Change one peer's relay policy without closing its connection (browser and native bridge).
  setDisabledRelays?(id: string, relays: string[]): Effect.Effect<void, HostError>;
  /// Insert a relay with its current forwarding entrances (browser and native bridge). `token`: the relay token the
  /// endpoint gives every relay from now on, this one and those inserted later (`BindOptions.relayToken`).
  insertRelay?(url: string, token?: string): Effect.Effect<void, HostError>;
  /// Remove a local relay connection (browser and native bridge).
  removeRelay?(url: string): Effect.Effect<void, HostError>;
  /// Whether its streams' `tap` decodes a view's Opus sound into the PCM the app plays now (the shell's, asked as each
  /// view opens: client/shell ScreenTap, `tap.opus`), so the view may ask the station for Opus.
  opus?(): boolean;
  /// Whether its streams take frames as datagrams (`IrohStream.receiveMediaDatagrams`).
  mediaDatagrams?(): boolean;
  close(): Effect.Effect<void>;
}

export type BindOptions = {
  /// 32 bytes.
  secretKey: Uint8Array;
  /// still.fail's relays, its own first; none: relays off (tests on one machine).
  relayUrls: string[];
  /// Alternative entrances to the same relay, not additional independent relays.
  relayEntries?: { entry: string; relay: string }[];
  /// When `lookup` is `false`, immutable iroh `relay_allowlist` ceiling (`[]` permits only IP and custom transports).
  /// When `lookup` is `true`, filters relay URLs returned by DHT and mDNS lookups and grows with `setRelayEntries`.
  /// Omitted: unrestricted.
  relayAllowlist?: string[];
  /// When true with `relayAllowlist`, also admit iroh's built-in default relays for emergency fallback when all
  /// configured relays are down.
  allowPublicRelays?: boolean;
  /// Look stations up on the LAN and in the DHT (a client's: not announced itself).
  lookup: boolean;
  /// With `lookup`, in the DHT too (true when not said): false looks on the LAN alone.
  dht?: boolean;
  /// DSCP (1 to 63) to mark this process's iroh packets with, `null` to clear a previous mark, or omitted to leave unchanged.
  dscp?: number | null;
  /// Relays alone, no IP transports (what measures a relay's way must not go direct).
  relayOnly: boolean;
  /// The ALPNs it takes connections on (`accept`): none, it takes none.
  alpns?: Uint8Array[];
  /// The relay token the device's relays ask of this endpoint, given every relay from the first connect (a host from
  /// before ignores it).
  relayToken?: string;
  /// Slower keep-alive interval and max idle timeout (ms) for `Backup` paths while an `Available` path is open
  /// (both or neither; omitted keeps transport defaults).
  backupKeepAliveMs?: number;
  backupIdleMs?: number;
};

export interface Iroh {
  bind(options: BindOptions): Effect.Effect<IrohEndpoint, HostError>;
}
