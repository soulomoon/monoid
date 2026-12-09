// What a station's first round of sync costs, said once as it is over (`station.first_round`, a span of its own): from
// its stream opening after the device was away (`sync.ts` `#catchingFrom`: read afresh, or `resumed` from where the
// device was) until nothing is left to catch up on there (`catching` none again), each answer that came meanwhile, by
// what it was of (`roundKind`), with its body's bytes as `http.response.body.size` counts them, the bytes its request
// sent (`http.request.body.size`: a `POST /changed/*` may send more than it gets back) and whether it was unchanged
// (304), and the bytes its events stream brought. Only said: nothing is asked or held back for it. Mirrored
// 1:1 by Pion `pion/client-core/packages/sync/src/station_first_round.pion`.

/// What an answer is of, in the order the span says them.
export const ROUND_KINDS = ["overview", "marks", "shared", "jobs", "sessions", "threads", "changed", "batch", "other"] as const;
export type RoundKind = (typeof ROUND_KINDS)[number];

/// What a request to a station (its path and query) is of: its lists by the query that names them or the `/changed/*`
/// that brings them, any other `/changed/*` as `changed`, the history's reads as `batch`, all else `other`.
export function roundKind(path: string): RoundKind {
  const q = path.indexOf("?");
  const route = q < 0 ? path : path.slice(0, q);
  const query = `&${q < 0 ? "" : path.slice(q + 1)}&`;
  if (route === "/overview") return "overview";
  if (route === "/chats") return query.includes("&marks=1&") ? "marks" : query.includes("&shared=1&") ? "shared" : "other";
  if (route === "/changed/shared") return "shared";
  if (route === "/changed/sessions") return "sessions";
  if (route === "/changed/threads") return "threads";
  if (route.startsWith("/changed/")) return "changed";
  if (route === "/jobs") return "jobs";
  if (route === "/sessions") return "sessions";
  if (route === "/threads") return "threads";
  if (route === "/batch") return "batch";
  return "other";
}

/// Whether a stream's path is the station's events (`link.ts` `#path`): only its bytes are the round's events.
export function isEvents(path: string): boolean {
  return path === "/events" || path.startsWith("/events?");
}

type Tally = { requests: number; bytes: number; sent: number; unchanged: number };

export class FirstRound {
  readonly resumed: boolean;
  readonly #kinds = new Map<RoundKind, Tally>();
  #events = 0;

  constructor(resumed: boolean) {
    this.resumed = resumed;
  }

  /// An answer that came (any status), its body's bytes, and the bytes its request sent.
  replied(path: string, status: number, bytes: number, sent = 0): void {
    const kind = roundKind(path);
    let t = this.#kinds.get(kind);
    if (!t) this.#kinds.set(kind, (t = { requests: 0, bytes: 0, sent: 0, unchanged: 0 }));
    t.requests++;
    t.bytes += Math.max(0, bytes);
    t.sent += Math.max(0, sent);
    if (status === 304) t.unchanged++;
  }

  /// Bytes its events stream brought.
  streamed(bytes: number): void {
    this.#events += Math.max(0, bytes);
  }

  /// What its span says: whether it went on from where the device was, its totals, its events' bytes, then each kind
  /// that had an answer, in ROUND_KINDS order. `cut`: its stream went before it was over.
  attrs(cut: boolean): [string, number | boolean][] {
    let requests = 0, bytes = 0, sent = 0, unchanged = 0;
    const each: [string, number][] = [];
    for (const kind of ROUND_KINDS) {
      const t = this.#kinds.get(kind);
      if (!t) continue;
      requests += t.requests;
      bytes += t.bytes;
      sent += t.sent;
      unchanged += t.unchanged;
      each.push(
        [`stillfail.round.${kind}.requests`, t.requests],
        [`stillfail.round.${kind}.bytes`, t.bytes],
        [`stillfail.round.${kind}.sent_bytes`, t.sent],
        [`stillfail.round.${kind}.unchanged`, t.unchanged],
      );
    }
    return [
      ["stillfail.resumed", this.resumed],
      ...(cut ? [["stillfail.cut", true] as [string, boolean]] : []),
      ["stillfail.round.requests", requests],
      ["stillfail.round.bytes", bytes],
      ["stillfail.round.sent_bytes", sent],
      ["stillfail.round.unchanged", unchanged],
      ["stillfail.round.events_bytes", this.#events],
      ...each,
    ];
  }
}
