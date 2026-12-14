// One station's own object, named by its key (hex): its presence socket (hibernatable, so an idle one costs nothing),
// and whether it is enrolled, which every request it signs asks (tracing.ts stationSender). What it is told (where it
// is, its peers, what is revoked: the `state` frame) stays the Directory's: this object reads it there as the socket
// opens, is told it as it changes (directory.ts #deliver), and keeps nothing of it but that the station is enrolled. Whether a station is up is not the cloud's to say: devices find it out over the mesh.
import { DurableObject } from "cloudflare:workers";
import { nowSeconds } from "./auth";
import { header } from "./compat";
import { CLOSE, SILENT_MS, sockets, type Delivery } from "./directory";
import { personLockReplyFrame, personLockRetryFrame, readPersonalLockWithRetry } from "./directory/sockets";
import type { Env } from "./env";
import { RELAY_TOKEN_TTL_SEC, relayTokenFrame } from "./grants";
import { giveMembership, membershipDue, type MemberGiven, type MemberWant } from "./membership";

/** How long a station's socket opening is taken as noted (`fetch`): one replacing it meanwhile, same version, only reads its state. */
const STATION_SEEN_WINDOW_SEC = 300;

/** `gen`: as the Directory counted this socket's opening (stationConnected), said back as it closes. `origin`: a
 * guest's it connected on (guests.ts), which its state frames name in this cloud's place, so it stays where it is. */
/** `member`: the membership token it was last given (when, for which workspaces and origin: grants.ts `membershipFrame`). */
type Attachment = { station: string; at: number; gen: number; dropped?: boolean; origin?: string; relayAt?: number; member?: MemberGiven; memberWant?: MemberWant };

/** A station's relay token is given again once half its life has gone, at the heartbeat's check (`sweep`). */
const RELAY_TOKEN_RENEW_MS = (RELAY_TOKEN_TTL_SEC * 1000) / 2;


/** `frame` for a socket of `origin`: a state frame naming that origin (the Directory names this cloud's own). */
function framed(frame: string, origin: string | undefined): string {
  if (!origin || !frame.startsWith('{"type":"state"')) return frame;
  try {
    return JSON.stringify({ ...(JSON.parse(frame) as Record<string, unknown>), origin });
  } catch {
    return frame;
  }
}

export class Station extends DurableObject<Env> {
  /**
   * Sockets opening now (the Directory counts them already: `fetch`), and whether it was told something meanwhile (what
   * it read as it opened may be older), with the frames that were for its socket.
   */
  #opening = 0;
  #toldMeanwhile = false;
  #framesMeanwhile: string[] = [];
  /** How many times it was let go while this object lives: an answer read before one is not kept after it. */
  #letGo = 0;
  /**
   * The version and when the Directory last noted a socket opening here (stationConnected), while one is open: a
   * reconnect replacing a socket still open (the network blipped), of the same version within the window, only reads
   * its state (stationState), as each noting is a write on the Directory, which every request waits behind.
   */
  #lastVersion: string | null = null;
  #lastConnectedAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    if (sockets.where(env) === "primary") this.handBack();
  }

  /** Rolled back (directory.ts `sockets`): its socket closed as a restarting service's, so it reconnects onto the Directory. */
  protected handBack(): void {
    for (const ws of this.#open()) this.#drop(ws, 1012, "moved");
  }

  #directory() {
    return this.env.DIRECTORY.getByName("primary");
  }

  /** Whether the station is enrolled (in some workspace): asked of the Directory once, kept until it is let go. */
  async isStation(station: string): Promise<boolean> {
    if (this.ctx.storage.kv.get("enrolled")) return true;
    const before = this.#letGo;
    const enrolled = await this.#directory().isStation(station);
    if (enrolled && before === this.#letGo) this.ctx.storage.kv.put("enrolled", true);
    return enrolled;
  }

  /**
   * The presence socket, which the Worker authenticated (`x-stillfail-station`, whose signature it checked; its
   * version in `x-stillfail-version`). One per station: a reconnect replaces the one it gave up on.
   */
  async fetch(request: Request): Promise<Response> {
    const station = header(request, "station")!;
    const before = this.#letGo;
    this.#opening++;
    let said: { frame: string | null; gen: number };
    try {
      if (this.#opening === 1) {
        this.#toldMeanwhile = false;
        this.#framesMeanwhile = [];
      }
      said = await this.#opened(station, header(request, "version"));
    } finally {
      this.#opening--;
    }
    if (said.frame === null) {
      if (this.#opening === 0) {
        this.#toldMeanwhile = false;
        this.#framesMeanwhile = [];
      }
      this.#gone();
      return Response.json({ error: "station_removed" }, { status: 404 });
    }
    if (before === this.#letGo && !this.ctx.storage.kv.get("enrolled")) this.ctx.storage.kv.put("enrolled", true);
    const relayToken = await relayTokenFrame(this.env, station);
    for (const old of this.#open()) this.#drop(old, CLOSE.replaced, "replaced");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const origin = header(request, "origin") ?? undefined;
    const at = Date.now();
    pair[1].serializeAttachment({ station, at, gen: said.gen, relayAt: at, ...(origin ? { origin } : {}) } satisfies Attachment);
    pair[1].send(framed(said.frame, origin));
    pair[1].send(relayToken);
    await this.#member(pair[1], framed(said.frame, origin));
    const frames = this.#opening === 0 ? this.#framesMeanwhile.splice(0) : [...this.#framesMeanwhile];
    const told = this.#toldMeanwhile;
    if (this.#opening === 0) this.#toldMeanwhile = false;
    for (const frame of frames) this.#send(frame);
    if (told) await this.#sendState(station);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SILENT_MS); // timer: a heartbeat's check, the station's pings
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /**
   * What to tell a socket opening first, and its gen: read only, while the socket it replaces is still open, of the
   * same version and noted within STATION_SEEN_WINDOW_SEC (that socket's gen is the Directory's still); noted otherwise.
   */
  async #opened(station: string, version: string | null): Promise<{ frame: string | null; gen: number }> {
    const now = nowSeconds();
    if (this.#open().length > 0 && (version === null || version === this.#lastVersion) && this.#lastConnectedAt !== null && now >= this.#lastConnectedAt && now - this.#lastConnectedAt < STATION_SEEN_WINDOW_SEC) {
      const frame = await this.state(station);
      if (frame === null) return { frame: null, gen: 0 };
      // The socket it replaces may have gone while that was read (its close took it out of the Directory's `live`).
      const still = this.#open()[0];
      if (still) return { frame, gen: (still.deserializeAttachment() as Attachment).gen };
    }
    const said = await this.connected(station, version);
    if (said.frame !== null) {
      this.#lastVersion = version ?? this.#lastVersion;
      this.#lastConnectedAt = nowSeconds();
    }
    return said;
  }

  /** Its state as the Directory has it, read only as a socket replaces one still open (a test makes its answer late). */
  protected async state(station: string): Promise<string | null> {
    return this.#directory().stationState(station);
  }

  /** The Directory notes its socket opening, and says what to tell it first (a test makes its answer late). */
  protected async connected(station: string, version: string | null): Promise<{ frame: string | null; gen: number }> {
    return this.#directory().stationConnected(station, version);
  }

  /** What the Directory tells it (directory.ts #deliver): sent on its socket; whether it holds one. */
  async deliver(station: string, body: Delivery): Promise<{ live: boolean }> {
    // One opening is told as it opens, and is a socket already to the Directory, which would else stop telling it.
    if (this.#opening > 0) {
      if (body.state) this.#toldMeanwhile = true;
      this.#framesMeanwhile.push(...(body.frames ?? []));
    }
    if (body.state && !(await this.#sendState(station, body.frame))) return { live: false };
    for (const frame of body.frames ?? []) this.#send(frame);
    return { live: this.#open().length > 0 || this.#opening > 0 };
  }

  /** Its state as the Directory has it now (`told` with a delivery, else asked), sent; in no workspace now, it is let go (false). */
  async #sendState(station: string, told?: string | null): Promise<boolean> {
    const frame = told !== undefined ? told : await this.#directory().stationState(station);
    if (frame === null) {
      this.#gone();
      return false;
    }
    this.#send(frame);
    for (const ws of this.#open()) await this.#member(ws, framed(frame, (ws.deserializeAttachment() as Attachment).origin));
    return true;
  }

  /** Its membership token (membership.ts `giveMembership`) for state frame `frame`, the station's as it is now. */
  async #member(ws: WebSocket, frame: string | null): Promise<void> {
    await giveMembership(this.env, ws, frame, Date.now(), this.signMembership);
  }

  /** How a membership frame is signed (a test makes it fail or late). */
  protected signMembership: Parameters<typeof giveMembership>[4];

  /** At the heartbeat's check: a token due whatever the state says (membership.ts `membershipDue`) given for the state
   * as the Directory has it now, never as it was last given. */
  async #memberDue(ws: WebSocket, station: string, now: number): Promise<void> {
    if (!membershipDue(ws.deserializeAttachment() as Attachment, now)) return;
    try {
      const frame = await this.#directory().stationState(station);
      await this.#member(ws, frame === null ? null : framed(frame, (ws.deserializeAttachment() as Attachment).origin));
    } catch {
      // Given at the next check.
    }
  }

  /** In no workspace: no longer a station, its socket closed for good (4004: it stops reconnecting). */
  #gone(): void {
    this.#letGo++;
    this.#lastConnectedAt = null;
    this.ctx.storage.kv.delete("enrolled");
    for (const ws of this.#open()) this.#drop(ws, CLOSE.removed, "station_removed");
  }

  #send(frame: string): void {
    for (const ws of this.#open()) {
      try {
        ws.send(framed(frame, (ws.deserializeAttachment() as Attachment).origin));
      } catch {
        // Closing already: it hears all of it when it connects again.
      }
    }
  }

  /** The open presence sockets (at most one, but a replaced one may linger). */
  #open(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN && !(ws.deserializeAttachment() as Attachment).dropped);
  }

  /** Closes a socket from this side; its close event then changes nothing. */
  #drop(ws: WebSocket, code: number, reason: string): void {
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), dropped: true });
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /** "ping" is answered by the runtime; what else a station says (of the workspace locks, of its ways) is answered by
   * the Directory. `person_lock.get` asks are authorized synchronously by the Directory and fanned out directly to each
   * Account DO so each root's entries travel in their own independent RPC (avoiding single-RPC batch size limits and
   * isolating individual Account failures). */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    const { station, origin } = ws.deserializeAttachment() as Attachment;
    let isPersonLockGet = false;
    try {
      const parsed = JSON.parse(message) as { type?: unknown } | null;
      isPersonLockGet = parsed !== null && typeof parsed === "object" && parsed.type === "person_lock.get";
    } catch {
      return;
    }
    if (isPersonLockGet) {
      const asks = await this.#directory().stationPersonLockAsks(station, message);
      if (asks.length === 0) return;
      await Promise.allSettled(
        asks.map(async (q) => {
          try {
            const state = await readPersonalLockWithRetry(this.env.ACCOUNTS, q);
            if (ws.readyState !== WebSocket.OPEN || (ws.deserializeAttachment() as Attachment).dropped) return;
            try {
              ws.send(personLockReplyFrame(q, state));
            } catch {
              // Closing already; station syncs on reconnect.
            }
          } catch (err) {
            console.warn(`person_lock.get failed for ${q.sub}: ${err instanceof Error ? err.message : String(err)}`);
            if (ws.readyState === WebSocket.OPEN && !(ws.deserializeAttachment() as Attachment).dropped) {
              const retry = personLockRetryFrame(q);
              if (retry !== null) {
                try {
                  ws.send(retry);
                } catch {
                  // Closing already; station syncs on reconnect.
                }
              }
            }
          }
        }),
      );
      return;
    }
    for (const frame of await this.#directory().stationSaid(station, message)) ws.send(framed(frame, origin));
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // The runtime completed the close.
    }
    await this.#left(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.#left(ws);
  }

  /** A socket gone that this side did not close: when the station was last here, and it holds none now. */
  async #left(ws: WebSocket): Promise<void> {
    const { station, gen, dropped } = ws.deserializeAttachment() as Attachment;
    if (dropped) return;
    this.#lastConnectedAt = null;
    await this.#directory().stationLeft(station, gen);
  }

  // A station that vanishes without closing (power cut, network gone) can leave a socket the runtime keeps for a long
  // time. It sends "ping" every PING_SEC and the runtime answers without waking this object, noting when; while its
  // socket is open an alarm looks at that every SILENT_MS and drops it when silent, so when it was last here (the
  // console's and the app's last seen) is when it went, not when the runtime happened to notice.
  async alarm(): Promise<void> {
    if (await this.sweep(Date.now())) await this.ctx.storage.setAlarm(Date.now() + SILENT_MS); // timer: a heartbeat's check, the station's pings
  }

  /** Drops its socket if silent at `now`; says whether it is still connected. */
  protected async sweep(now: number): Promise<boolean> {
    let connected = false;
    for (const ws of this.#open()) {
      const attachment = ws.deserializeAttachment() as Attachment;
      const answered = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      if (now - Math.max(attachment.at, answered) > SILENT_MS) {
        this.#drop(ws, CLOSE.silent, "silent");
        this.#lastConnectedAt = null;
        await this.#directory().stationLeft(attachment.station, attachment.gen);
      } else {
        connected = true;
        if (now - (attachment.relayAt ?? attachment.at) > RELAY_TOKEN_RENEW_MS) {
          ws.serializeAttachment({ ...attachment, relayAt: now });
          try {
            ws.send(await relayTokenFrame(this.env, attachment.station));
          } catch {
            // Closing already: it is given one as it connects again.
          }
        }
        await this.#memberDue(ws, attachment.station, now);
      }
    }
    return connected;
  }
}
