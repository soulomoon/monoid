// Connections that only trade packets that carry nothing. 2026-10-19 a phone on the station's LAN and the station sent each
// other some 48,000 packets a second for ten minutes and more, no request among them: the phone's of the smallest size
// QUIC has (a PING or an ACK request), the station's ACKs. Neither is held back by congestion control or pacing (noq),
// so once going it went at what the LAN takes, four of the station's threads half busy with it, until the phone's
// Wi-Fi went off. Why the phone kept asking is not known yet.
//
// So each connection is looked at every second (`Connection.stats`, a mesh addon from before it has no packet counts:
// not looked at). One receiving STORM_PACKETS a second or more, hardly any of them carrying data, is a storm: said in
// the log once as it begins (with how many of each kind came and went, and its paths), and once it has gone on
// STORM_SECONDS the connection is closed. Its device connects again (as it does after any connection is lost); what
// it was asking on the old one goes with it.
//
// The same looks are summed into one line a minute (`mesh keepalive minute`, MINUTE_MS): how many packets of each
// kind came and went on all the connections looked at, and, of those that lived to the minute's end, how many carried
// no data packet that minute (`idle`) or no more than PING_ONLY_DATA (`pingOnly`: kept up by the app's own pings, which
// are stream data), apart from those that closed in it (`closed`, however briefly they lived). It only says what was
// counted; nothing is changed by it.
import type { Fibers } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import type { Connection, Traffic } from "./endpoint.ts";

/// Packets a second coming on one connection from which it is looked at.
export const STORM_PACKETS = 1000;
/// Of them, at most one in this many carries data (stream, datagram, handshake) for it to be a storm.
const DATA_ONE_IN = 50;
/// Seconds a storm goes on before its connection is closed.
export const STORM_SECONDS = 10;
/// The close code of a connection ended as a storm.
export const STORM_CODE = 5;

type Watched = { conn: Connection; last: Traffic; at: number; since: number | null; seconds: number; data: number };

const COUNTS = ["rxPackets", "txPackets", "rxPings", "txPings", "rxAckRequests", "txAckRequests", "rxAcks", "txAcks", "rxData", "txData"] as const;
type Counts = Record<(typeof COUNTS)[number], number>;
const noCounts = (): Counts => Object.fromEntries(COUNTS.map((k) => [k, 0])) as Counts;

/// How often the looks are summed into a line (`KeepaliveMinute`).
export const MINUTE_MS = 60_000;
/// The most data packets a connection kept up by the app's own pings alone carries in a minute (a control stream's
/// ping each 5 s, both ways, with room for a frame of each split in two).
export const PING_ONLY_DATA = 30;

/// A minute of looks summed (mirrored by Pion `mesh_accept` `KeepaliveMinute`): the packets of each kind on every
/// connection looked at, the connections looked at, those that closed in it, and of those that lived to its end, the
/// ones that carried no data in it (`idle`) and the ones that carried no more than PING_ONLY_DATA (`pingOnly`).
export class KeepaliveMinute {
  #counts = noCounts();
  #conns = 0;
  #idle = 0;
  #pingOnly = 0;
  #closed = 0;
  #from: number;

  constructor(now: number) {
    this.#from = now;
  }

  /// What one connection did since its last look.
  add(grew: Counts): void {
    for (const k of COUNTS) this.#counts[k] += grew[k];
  }

  /// A connection that ended its minute (`closed`: closed in it instead), and how many data packets it carried in it.
  ended(data: number, closed = false): void {
    this.#conns++;
    if (closed) this.#closed++;
    else if (data === 0) this.#idle++;
    else if (data <= PING_ONLY_DATA) this.#pingOnly++;
  }

  /// Whether MINUTE_MS has passed since the minute began.
  due(now: number): boolean {
    return now - this.#from >= MINUTE_MS;
  }

  /// The minute's line once MINUTE_MS has passed, and a new minute begun; null before then, or when nothing was looked at.
  take(now: number): ({ secs: number; conns: number; idle: number; pingOnly: number; closed: number } & Counts) | null {
    if (!this.due(now)) return null;
    const line = this.#conns === 0 ? null : { secs: Math.round((now - this.#from) / 1000), conns: this.#conns, idle: this.#idle, pingOnly: this.#pingOnly, closed: this.#closed, ...this.#counts };
    this.#counts = noCounts();
    this.#conns = 0;
    this.#idle = 0;
    this.#pingOnly = 0;
    this.#closed = 0;
    this.#from = now;
    return line;
  }
}

export class Storms {
  readonly #fibers: Fibers;
  readonly #watched = new Set<Watched>();
  readonly #minute: KeepaliveMinute;

  constructor(fibers: Fibers) {
    this.#fibers = fibers;
    this.#minute = new KeepaliveMinute(fibers.now());
  }

  /// Looks at every connection each second, until the part closes.
  start(): void {
    this.#fibers.every(1000, () => this.look());
  }

  /// `conn` is looked at from now on, while it is open; not when its addon counts no packets.
  watch(conn: Connection): void {
    const now = conn.stats?.();
    if (now?.rxPackets === undefined) return;
    this.#watched.add({ conn, last: now, at: this.#fibers.now(), since: null, seconds: 0, data: 0 });
  }

  /// One look at each connection: how much came on it since the last.
  look(): void {
    const at = this.#fibers.now();
    const minuteOver = this.#minute.due(at);
    for (const w of this.#watched) {
      if (w.conn.isClosed()) {
        this.#minute.ended(w.data, true);
        this.#watched.delete(w);
        continue;
      }
      const now = w.conn.stats!();
      const seconds = Math.max(1, (at - w.at) / 1000);
      const grew = Object.fromEntries(COUNTS.map((k) => [k, Math.max(0, (now[k] ?? 0) - (w.last[k] ?? 0))])) as Counts;
      this.#minute.add(grew);
      w.data += grew.rxData + grew.txData;
      if (minuteOver) {
        this.#minute.ended(w.data);
        w.data = 0;
      }
      const rate = Object.fromEntries(COUNTS.map((k) => [k, Math.round(((now[k] ?? 0) - (w.last[k] ?? 0)) / seconds)])) as Counts;
      w.last = now;
      w.at = at;
      const storming = rate.rxPackets >= STORM_PACKETS && (rate.rxData + rate.txData) * DATA_ONE_IN <= rate.rxPackets;
      const device = w.conn.remoteId().slice(0, 12);
      if (!storming) {
        if (w.since !== null) log.info("mesh", "a connection's storm is over", { device, seconds: w.seconds });
        w.since = null;
        w.seconds = 0;
        continue;
      }
      w.seconds += seconds;
      if (w.since === null) {
        w.since = at;
        const paths = (w.conn.paths?.() ?? []).map((p) => `${p.selected ? "*" : ""}${p.ip ?? p.relay ?? "?"} ${p.rttMs == null ? "?" : `${Math.round(p.rttMs)}ms`}`).join("; ");
        log.warn("mesh", "a connection is storming: packets that carry nothing, thousands a second", { device, ...rate, paths });
      }
      if (w.seconds >= STORM_SECONDS) {
        log.warn("mesh", "a storming connection is closed", { device, seconds: Math.round(w.seconds) });
        if (!minuteOver) this.#minute.ended(w.data, true);
        this.#watched.delete(w);
        w.conn.close(STORM_CODE, "storm");
      }
    }
    const minute = minuteOver ? this.#minute.take(at) : null;
    if (minute) log.info("mesh", "mesh keepalive minute", minute);
  }
}
