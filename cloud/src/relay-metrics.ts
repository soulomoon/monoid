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
  /** Packets it passed on to their destination, and those it dropped (the destination gone, or its queue full). */
  packets: number;
  dropped: number;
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

/** How long a closed connection lived. */
export const LIVES = ["lt1s", "1s_10s", "10s_60s", "ge60s"] as const;
export type ClosedCounts = Record<`${(typeof LIVES)[number]}_${"fwd" | "idle"}`, number>;
/** The size of one datagram in a frame received. */
export const SIZES = ["le128", "le512", "le1200", "gt1200"] as const;
export type SizeCounts = Record<`${"frames" | "bytes"}_${(typeof SIZES)[number]}`, number>;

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
