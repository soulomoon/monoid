// A stream the Hub carries tells its wire it is established as its first event comes (`link.ts`, `WireReply.established`),
// which begins the Hub's backoff of handing fallen-back streams to it anew (`hub-wire.ts` `#hubReturn`): never at its
// head alone, nor for a stream on a P2P link. 1:1 with b6c1_hub_stream_test.pion's `hub_established`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Queue, type Scope } from "effect";
import type { CoreError } from "../src/error.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HostWire, type RequestHead, type StationWire, type WireReply } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { base, started } from "./station-fixture.ts";

/// A wire whose `/events` streams come by `via`, sending `first` after their head where any; how often each told it
/// was established.
function wireOf(host: FakeHost, via: string, first: string | null, told: { n: number }): StationWire {
  const other = new HostWire(host);
  return {
    hubAlive: () => via === "hub",
    request(station: StationAddr, head: RequestHead, body: Uint8Array, wrote?: (n: number) => void, guard?: () => boolean): Effect.Effect<WireReply, CoreError, Scope.Scope> {
      if (!head.path.startsWith("/admin/api/events")) return other.request(station, head, body, wrote, guard);
      return Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Uint8Array | null>();
        if (first !== null) Queue.offerUnsafe(queue, new TextEncoder().encode(first));
        return {
          status: 200,
          headers: [["content-type", "text/event-stream"]] as [string, string][],
          body: { take: Queue.take(queue) },
          via,
          established: () => { told.n++; },
        } as WireReply;
      });
    },
  };
}

for (const [via, first, want, what] of [
  ["hub", "event: made\ndata: {}\n\n", 1, "a Hub stream at its first event"],
  ["hub", null, 0, "a Hub stream with its head alone"],
  ["direct", "event: made\ndata: {}\n\n", 0, "a stream on a P2P link"],
] as const) {
  test(`established is told ${want} time(s) for ${what}`, async () => {
    const told = { n: 0 };
    const s = await started(base(), 0, (host) => wireOf(host, via, first, told));
    await s.host.time.pass(1_000);
    assert.equal(told.n, want);
  });
}
