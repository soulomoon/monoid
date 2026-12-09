// A workspace's Monoid Hub as the stations list shows it on a row of its own (the `hub` view): where it is, whether it
// is up, how many of the workspace's stations it reaches, and its own round trip and bytes. One Hub link carries every
// station of the workspace, so its figures are told once here instead of on each station's row.
import { Effect, type Fiber } from "effect";
import type { Inner } from "../core.ts";
import type { Owner } from "../core/routing.ts";
import type { Topic } from "../protocol.ts";
import { laterSleep } from "../runtime.ts";
import type { Value } from "../store.ts";
import { equal } from "../util.ts";
import { NET_EVERY_MS } from "./topics.ts";
import type { HubStatus } from "./wire.ts";

/// Samples of the Hub link kept: the last minute's, as a station's `net` keeps them.
const HUB_KEPT = 30;

type Sample = { at: number; rttMs: number | null; rxBps: number; txBps: number };

/// What the `hubNet` topic holds: null where the workspace has no Hub (or safe mode keeps it off the Hub).
export type HubShownValue = {
  host: string;
  online: boolean;
  reconnecting: boolean;
  routedStations: number;
  routedStationIds: string[];
  /// The Hub link's figures, as `present.net` reads a station's `net`; null while it is not up.
  net: { path: "hub"; relay: string; rttMs: number | null; rxBytes: number; txBytes: number; samples: Sample[] } | null;
} | null;

type Sampling = { fiber: Fiber.Fiber<void, never>; sample: () => void };

export class HubShown implements Owner {
  readonly #core: Inner;
  readonly #sampling = new Map<string, Sampling>();
  readonly #values = new Map<string, HubShownValue>();

  constructor(core: Inner) {
    this.#core = core;
  }

  owns(topic: Topic): boolean {
    return topic.topic === "hubNet";
  }

  start(topic: Topic): void {
    const workspace = topic.workspace as string;
    if (this.#sampling.has(workspace)) return;
    const core = this.#core;
    let last: [number, HubStatus["net"] & object] | null = null;
    let samples: Sample[] = [];
    const sampleOnce = () => {
      const status = core.stations.wire.hubStatus?.(workspace) ?? null;
      const now = core.host.nowMs();
      let value: HubShownValue = null;
      if (status !== null) {
        const reading = status.net;
        let net: NonNullable<HubShownValue>["net"] = null;
        if (reading === null) {
          last = null;
          samples = [];
        } else {
          const since = last !== null && reading.rxBytes >= last[1].rxBytes && reading.txBytes >= last[1].txBytes ? last : null;
          // (read again at once as the roster moves, in the same moment: no rate of no time, the samples as they were)
          if (since !== null && now <= since[0]) {
            net = { path: "hub", relay: status.host, rttMs: reading.rttMs, rxBytes: reading.rxBytes, txBytes: reading.txBytes, samples };
          } else if (since !== null) {
            const secs = Math.max((now - since[0]) / 1000, 0.001);
            samples = [...samples, {
              at: Math.round(now),
              rttMs: reading.rttMs,
              rxBps: Math.round((reading.rxBytes - since[1].rxBytes) / secs),
              txBps: Math.round((reading.txBytes - since[1].txBytes) / secs),
            }];
            if (samples.length > HUB_KEPT) samples = samples.slice(samples.length - HUB_KEPT);
          } else samples = [];
          if (net === null) {
            last = [now, reading];
            net = { path: "hub", relay: status.host, rttMs: reading.rttMs, rxBytes: reading.rxBytes, txBytes: reading.txBytes, samples };
          }
        }
        value = { host: status.host, online: status.online, reconnecting: status.reconnecting, routedStations: status.routedStations, routedStationIds: status.routedStationIds, net };
      } else {
        last = null;
        samples = [];
      }
      if (!this.#values.has(workspace) || !equal(this.#values.get(workspace), value)) {
        this.#values.set(workspace, value);
        core.store.invalidate({ topic: "hubNet", workspace });
      }
    };
    // Sampled while shown and the app in view, as a station's connection is (topics.ts `#sampleNet`).
    const inView = Effect.suspend(() => core.attention?.attend.untilShown() ?? Effect.void);
    const fiber = core.runner.fork(Effect.forever(Effect.andThen(inView, Effect.andThen(Effect.sync(sampleOnce), laterSleep(NET_EVERY_MS))))); // timer: sample this device's Hub link figures (round trip, bytes) while its row is shown
    this.#sampling.set(workspace, { fiber, sample: sampleOnce });
  }

  stop(topic: Topic): void {
    const workspace = topic.workspace as string;
    const running = this.#sampling.get(workspace);
    if (running === undefined) return;
    this.#core.runner.interrupt(running.fiber as Fiber.Fiber<unknown, unknown>);
    this.#sampling.delete(workspace);
    this.#values.delete(workspace);
  }

  compute(topic: Topic): Value | undefined {
    const value = this.#values.get(topic.workspace as string);
    return value === undefined ? undefined : { ok: value };
  }

  /// The Hub's roster, connection or a workspace's config moved: what is shown is read again at once, not at the next
  /// sample.
  changed(): void {
    for (const running of this.#sampling.values()) running.sample();
  }
}
