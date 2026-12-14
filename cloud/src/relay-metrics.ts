// The relay process's counters; kept apart from the Durable Object so tests can read them.
/** What the relay process has counted since it started (its Prometheus metrics). */
export type Counters = { bytes: number; frames: number; accepts: number; disconnects: number };

/** Reads iroh-relay's metrics (text exposition) into the counters the budget uses. */
export function relayCounters(text: string): Counters {
  const value = (name: string) => Number(new RegExp(`^relayserver_${name}_total (\\S+)$`, "m").exec(text)?.[1] ?? 0) || 0;
  return {
    // Only what it sent: Cloudflare charges Containers for egress alone.
    bytes: value("bytes_sent"),
    frames: ["send_packets_sent", "send_packets_recv", "other_packets_sent", "other_packets_recv", "got_ping", "sent_pong"].reduce((sum, name) => sum + value(name), 0),
    accepts: value("accepts"),
    disconnects: value("disconnects"),
  };
}

/**
 * What a relay's load is read from (relay-load.ts): its counters since it started, and, for a relay on a machine of
 * its own, the machine's network card, load average and clock (the lines relay-load.sh adds to the metrics it sends).
 */
export type Load = {
  /** Bytes it sent to clients and received from them. */
  sent: number;
  recv: number;
  frames: number;
  /** Packets the relay forwarded and packets it dropped. */
  packets: number;
  dropped: number;
  /** Reasons for the drops, when the relay reports all seven. */
  drops?: DropCounts;
  /** These count send events separately from dropped packets. */
  send_queue_closed?: number;
  send_flush_failed?: number;
  accepts: number;
  disconnects: number;
  /** The machine's network card's bytes in and out, all traffic (TLS, the entries' forwarding, ssh). */
  rx?: number;
  tx?: number;
  /** The machine's load average over a minute. */
  load1?: number;
  /** When the relay's machine read these (seconds). */
  time?: number;
  /**
   * Its relay token checks (`access.signed_token`, docs/operations.md), since it started: connections with a valid one,
   * with none, with one that did not verify, and those refused (enforcing). Absent where it does not check them.
   */
  tokens?: TokenCounts;
  /**
   * Its closed connections since it started, by how long each lived and whether it relayed any datagram (`fwd`) or
   * none (`idle`: a probe, a handshake that went nowhere, pings alone); their sum is `disconnects`. Absent from an
   * iroh-relay from before them (zzj3720/iroh `conns_closed_*`).
   */
  closed?: ClosedCounts;
  /**
   * The datagram frames it received to relay since it started, and their bytes, by the size of one datagram in each
   * (control below 128 bytes; a full QUIC packet at QUIC's least, 1200 bytes, in `le1200`, and only one whose path
   * MTU was raised past it in `gt1200`). Absent from an iroh-relay from before them
   * (zzj3720/iroh `recv_frames_*`, `recv_bytes_*`).
   */
  sizes?: SizeCounts;
};

export type TokenCounts = { valid: number; missing: number; invalid: number; denied: number };

const DROP_REASONS = ["no_client", "queue_full", "queue_expired", "write_failed", "udp_no_addr", "udp_too_large", "udp_send_failed"] as const;
export type DropCounts = Record<(typeof DROP_REASONS)[number], number>;
export const SEND_EVENTS = ["send_queue_closed", "send_flush_failed"] as const;
const SEND_COUNTERS = new Set([...DROP_REASONS.map((reason) => `send_packets_dropped_${reason}`), ...SEND_EVENTS]);

/** How long a closed connection lived. */
export const LIVES = ["lt1s", "1s_10s", "10s_60s", "ge60s"] as const;
export type ClosedCounts = Record<`${(typeof LIVES)[number]}_${"fwd" | "idle"}`, number>;
/** The size of one datagram in a frame received. */
export const SIZES = ["le128", "le512", "le1200", "gt1200"] as const;
export type SizeCounts = Record<`${"frames" | "bytes"}_${(typeof SIZES)[number]}`, number>;

const RELAY_COUNTER_NAMES = new Set([
  "bytes_sent", "bytes_recv",
  "send_packets_sent", "send_packets_recv", "send_packets_dropped",
  "other_packets_sent", "other_packets_recv",
  "got_ping", "sent_pong",
  "accepts", "disconnects",
]);

export function hasMetricSample(text: string): boolean {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^[a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[^}\r\n]*\})?[ \t]+(\S+)(?:[ \t]+\S+)?$/.exec(line);
    if (m && Number.isFinite(Number(m[1]))) return true;
  }
  return false;
}

/** Whether `text` has at least one `relayserver_*_total` counter parsed by `relayLoad`/`relayCounters` (including 0). */
export function hasRelayCounterSample(text: string): boolean {
  for (const raw of text.split("\n")) {
    const m = /^relayserver_([a-z_]+)_total (\S+)$/.exec(raw.trim());
    if (!m || !RELAY_COUNTER_NAMES.has(m[1]!)) continue;
    const v = Number(m[2]);
    if (Number.isFinite(v) && v >= 0) return true;
  }
  return false;
}

/** The relay writes each counter once as a decimal integer. A missing or ambiguous count cannot stand for zero. */
function readSendCounters(text: string, load: Load): void {
  const counts = new Map<string, number | undefined>();
  for (const raw of text.split("\n")) {
    const match = /^relayserver_([a-z_]+)_total(?:[ \t]+(.*))?$/.exec(raw.trim());
    if (!match || !SEND_COUNTERS.has(match[1]!)) continue;
    const name = match[1]!;
    const n = /^\d+$/.test(match[2] ?? "") ? Number(match[2]) : NaN;
    counts.set(name, !counts.has(name) && Number.isSafeInteger(n) ? n : undefined);
  }
  for (const name of SEND_EVENTS) {
    const n = counts.get(name);
    if (n !== undefined) load[name] = n;
  }
  const drops: Partial<DropCounts> = {};
  for (const reason of DROP_REASONS) {
    const n = counts.get(`send_packets_dropped_${reason}`);
    if (n === undefined) return;
    drops[reason] = n;
  }
  load.drops = drops as DropCounts;
}

export function relayLoad(text: string): Load {
  const value = (name: string) => Number(new RegExp(`^${name} (\\S+)$`, "m").exec(text)?.[1] ?? NaN);
  const counter = (name: string) => value(`relayserver_${name}_total`) || 0;
  const counters = relayCounters(text);
  const load: Load = {
    sent: counter("bytes_sent"),
    recv: counter("bytes_recv"),
    frames: counters.frames,
    packets: counter("send_packets_sent"),
    dropped: counter("send_packets_dropped"),
    accepts: counters.accepts,
    disconnects: counters.disconnects,
  };
  readSendCounters(text, load);
  // (an iroh-relay from before them says none of these lines: no `tokens` then)
  if (/^relayserver_access_token_valid_total /m.test(text)) {
    load.tokens = { valid: counter("access_token_valid"), missing: counter("access_token_missing"), invalid: counter("access_token_invalid"), denied: counter("access_token_denied") };
  }
  // (nor these, from an iroh-relay from before them: no `closed`, no `sizes` then)
  if (/^relayserver_conns_closed_lt1s_fwd_total /m.test(text)) {
    load.closed = Object.fromEntries(LIVES.flatMap((life) => (["fwd", "idle"] as const).map((k) => [`${life}_${k}`, counter(`conns_closed_${life}_${k}`)]))) as ClosedCounts;
  }
  if (/^relayserver_recv_frames_le128_total /m.test(text)) {
    load.sizes = Object.fromEntries(SIZES.flatMap((size) => (["frames", "bytes"] as const).map((k) => [`${k}_${size}`, counter(`recv_${k}_${size}`)]))) as SizeCounts;
  }
  for (const key of ["rx", "tx", "load1", "time"] as const) {
    const v = value(`node_${key}`);
    if (Number.isFinite(v) && v >= 0) load[key] = v;
  }
  return load;
}

/**
 * A client's TCP connection to a relay on a machine of its own, as its kernel saw it (relay-load.sh's `node_conn`
 * lines): the last stretch to a device or station, which the relay's own counters do not see. `peer` is its address cut
 * to a /24 (/48).
 */
export type RelayConn = {
  peer: string;
  port: number;
  /** Its round trip now and the least seen, ms. */
  rtt: number;
  minrtt: number;
  /** Bytes sent on it since it opened, and those of them sent again (lost, or taken to be). */
  sent: number;
  again: number;
  /** How fast it delivered lately (bits a second), and whether the relay then had nothing more to send it. */
  rate: number;
  limited: boolean;
};

/** At most this many connections of a minute are kept (relay-load.sh sends 200 at most), the busiest first. */
export const MAX_CONNS = 200;

export function relayConns(text: string): RelayConn[] {
  const conns: RelayConn[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f[0] !== "node_conn" || f.length < 10) continue;
    const [peer, port, rtt, minrtt, sent, again, rate, , limited] = f.slice(1);
    const n = (v: string | undefined) => Number(v);
    if (!/^[0-9a-f.:]{3,45}$/i.test(peer ?? "") || ![port, rtt, minrtt, sent, again, rate].every((v) => Number.isFinite(n(v)) && n(v) >= 0)) continue;
    conns.push({ peer: peer!, port: n(port), rtt: n(rtt), minrtt: n(minrtt), sent: n(sent), again: n(again), rate: n(rate), limited: limited === "1" });
  }
  return conns.sort((a, b) => b.sent - a.sent).slice(0, MAX_CONNS);
}
