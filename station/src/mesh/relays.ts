// Keeps the station on still.fail's relays (the Rust station's main.rs `keep_relays`): the ones browsers reach (they
// know no others), iroh homing on the nearest and the station kept on the rest too (keepers), so a device that reaches
// only some of them still reaches it. Those the cloud adds or takes away are put in or taken out as it pushes them.
// iroh's public relays come in only while none of ours answers (so the station can still be reached; the DHT says
// where), and go once one does again (else iroh may home on a public relay, where browsers can't follow). The relay
// iroh homes on is asked first, and once it answers asked again on the same connection, timed: the ping other stations
// are told of (jobs/load.ts). The workspaces' own relays (mesh/ways.ts, kept by their stations) are kept the same way,
// after still.fail's, as they are added or taken away; and a relay every workspace of the station's turns off (`off`:
// one's URL, `ours` for still.fail's) is not kept, nor dialed to another station (`stationAddr`).
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { dirname } from "node:path";
import { Clock, Effect, Option, Schedule, Stream } from "effect";
import type { Net } from "../jobs/load.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { ControlPlane } from "../services.ts";
import type { Cloud } from "../cloud/state.ts";
import type { Addr, Connection, Endpoint } from "./native.ts";
import { offRelays, sameUrl, waysOf, workspaceRelays } from "./ways.ts";
import { relayTokensOf, type RelayToken } from "./relay-token.ts";
import type { Ways } from "./ways.ts";

/// Asking our relays whether they answer is asking an outside system: the one timer here.
const RELAY_CHECK = "30 seconds";
/// How often `keepRelays` concurrently re-ranks all relays by measured RTT to pick the nearest live one
/// (skipped while the preferred relay stays connected and fast `<= FAST_RELAY_MS`).
export const RELAY_RANK_MS = 3_600_000;
/// How often `keepRelays` refreshes the cached RTT ping of the preferred relay (`load.relay.ping`)
/// while `relayStatus()` already shows a live relay connection.
export const RELAY_PING_MS = 300_000;
/// RTT threshold (ms) below which a connected preferred relay avoids periodic all-relay re-ranking.
const FAST_RELAY_MS = 80;
/// Timeout for each request in the concurrent relay ranking pass (falls back to sequential 10 s check if all miss).
const RELAY_RANK_TIMEOUT_MS = 5_000;

/// The relays the station is kept on: each of its workspaces' (`workspaceRelays`: still.fail's, then its own, but those
/// its ways turn off), the home one's first; still.fail's where it is in none. What its endpoint is bound with (mesh.ts,
/// rig/main.ts), so a front's endpoint taken over in a handover is reconciled with all of them (stillfail-pion `bind`).
export function wantedRelays(state: Cloud): string[] {
  const ways = waysOf(state);
  const out: string[] = [];
  for (const m of state.memberships()) for (const u of workspaceRelays(ways, m.workspace)) if (!out.some((o) => sameUrl(o) === sameUrl(u))) out.push(u);
  return out.length > 0 ? out : state.relays();
}

/// Maximum direct socket address hints forwarded from a peer's roster entry (matches `MAX_UNDERLAY_ADDRS`).
const MAX_PEER_IPS = 8;

function validPort(portStr: string): boolean {
  return /^[1-9]\d{0,4}$/.test(portStr) && Number(portStr) <= 65535;
}

/// Whether `raw` is a literal, dialable `IPv4:port` or `[IPv6]:port` socket address (matching Rust's
/// `std::net::SocketAddr::from_str` in `station/native/mesh/src/lib.rs`, so invalid hints in a roster are ignored
/// instead of failing `endpoint_addr`). Kept separate from `rescue/trust.ts` `validateDirectDialCandidates`, which
/// caps at 4 entries and rejects loopback, link-local, and v4-mapped addresses by default.
function validSocketAddr(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) return false;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]:");
    if (close <= 1) return false;
    const host = raw.slice(1, close);
    const portStr = raw.slice(close + 2);
    if (host.includes("%") || !isIPv6(host)) return false;
    if (host.replace(/[:0.]/g, "") === "" || /^[:0]*ffff:0\.0\.0\.0$/i.test(host)) return false;
    return validPort(portStr);
  }
  const colon = raw.indexOf(":");
  if (colon <= 0 || raw.lastIndexOf(":") !== colon) return false;
  const host = raw.slice(0, colon);
  const portStr = raw.slice(colon + 1);
  if (!isIPv4(host) || host === "0.0.0.0") return false;
  return validPort(portStr);
}

/// Where station `id` is dialed (peer.ts, peer-http.ts): through the relays of the workspace it is asked in, or, where
/// none is said (or it is another workspace's, sharing chats), of every workspace of this station's it is in too; and
/// not through those all of them turn off (`disabledRelays`: iroh drops them where Address Lookup names them, the
/// other station kept on them for a workspace of its own that keeps them on). Any valid direct `ip:port` hints carried
/// on matching peer entries in those shared workspaces are forwarded as `ips` (parity with Pion's peer dialers; dial
/// hints only, peer identity is still authenticated by Ed25519 EndpointId). One of none of them: as this station is
/// kept (`wantedRelays`).
export function stationAddr(cloud: Cloud, id: string, workspace: string | null = null): Addr & { disabledRelays: string[] } {
  const ways = waysOf(cloud);
  const memberships = cloud.memberships();
  const scoped = workspace !== null ? cloud.membership(workspace) : null;
  const shared = scoped !== null
    ? [workspace!]
    : memberships.filter((m) => m.peers.some((p) => p?.id === id) || cloud.rigs(m.workspace).some((r) => r.id === id)).map((m) => m.workspace);
  if (shared.length === 0) return { id, relays: wantedRelays(cloud), disabledRelays: [] };
  const relays: string[] = [];
  for (const ws of shared) for (const u of workspaceRelays(ways, ws)) if (!relays.some((r) => sameUrl(r) === sameUrl(u))) relays.push(u);
  const offs = shared.map((ws) => offRelays(ways, ws));
  const disabledRelays = offs[0]!.filter((u) => offs.every((o) => o.some((x) => sameUrl(x) === sameUrl(u))) && !relays.some((r) => sameUrl(r) === sameUrl(u)));
  const ips: string[] = [];
  for (const m of memberships) {
    if (!shared.includes(m.workspace)) continue;
    for (const p of m.peers) {
      if (p?.id !== id || !Array.isArray(p.ips)) continue;
      for (const ip of p.ips) {
        if (ips.length >= MAX_PEER_IPS) break;
        if (validSocketAddr(ip) && !ips.includes(ip)) ips.push(ip);
      }
      if (ips.length >= MAX_PEER_IPS) break;
    }
    if (ips.length >= MAX_PEER_IPS) break;
  }
  return { id, relays, disabledRelays, ...(ips.length > 0 ? { ips } : {}) };
}

const among = (urls: string[], url: string) => urls.some((u) => sameUrl(u) === sameUrl(url));

/// Whether every workspace of the station's turned still.fail's relays off for relays of its own: then iroh's public
/// relays, a third party's too, are not added while none of those answers (a workspace that keeps its packets off
/// still.fail's keeps them off n0's).
export function oursOff(state: Cloud, ways: Ways = waysOf(state)): boolean {
  const ms = state.memberships();
  return ms.length > 0 && ms.every((m) => ways.view(m.workspace).off.includes("ours") && offRelays(ways, m.workspace).length > 0);
}

/// The watch of the endpoint itself (`keepRelays`' `watch`), on the relays' check: a relay answering its ping says
/// nothing of whether the endpoint is still reached through it (FB-38: an endpoint stuck, every relay answering, the
/// station out of reach for hours), so the endpoint is probed end to end through one that answers (endpoint.ts
/// `probeRelay`): every `everyHealthy` checks while all looks well, every check while its relays say it is not on any,
/// held off one for another endpoint of its key (`conflict`), or a probe failed. After `failuresToRecover` probes in a
/// row that found the endpoint at fault (`endpoint_failed`, or no answer), it is told unhealthy (`onUnhealthy`: the
/// front restarted, or the endpoint closed and bound anew), never in the first `startupGraceMs`, and again only after a
/// cooldown, `cooldownMs` first and doubled each time it comes back (to `cooldownMaxMs`: two stations on one key would
/// otherwise take turns restarting), back to `cooldownMs` once a probe finds it well after the cooldown. A probe that
/// finds the relay out of this machine's reach (`probe_offline`), or no relay answering at all, is the network's, not
/// the endpoint's: it counts for nothing. A front or an addon from before that has no probe is not probed again.
/// One relay can fail the probe while the endpoint is well (a relay half down that still answers its ping, or one over
/// its quota that lets no one on), so a check probes through up to `MAX_PROBES_PER_TICK` relays that answer, the
/// first that did, then the next of the rest whose ping answers: one through which it is reached clears the failures;
/// a failure counts only once a second relay also fails, or when no other relay answering was left to ask. Relays that
/// failed since the last good probe are asked last, and relays the endpoint's status says it is on first, so two relays
/// gone bad together do not hide a third that still reaches it; those left unasked then count as asked only if they too
/// failed since. A check stops early only once three relays failed: two relays going bad together (one region's) are
/// not taken for the endpoint while a third that answers is left unasked.
/// A relay connection this endpoint took from another within `recentReachMs` (`lastRelayReachAt`) is the endpoint
/// reached end to end through a relay, which no probe says better: over a slow relay (seconds of RTT) a probe can run
/// out of time while devices keep reaching it, so then it is not probed, its failures so far are forgotten, and it is
/// never recovered (only a relay's: a LAN or direct connection says nothing of the relays, FB-38).
/// The cooldown outlives the process (`recoverStore`): a recovery restarts the front and hands Node over, and a
/// cooldown forgotten at each would recover an endpoint every few minutes for good.
export const PROBE = {
  startupGraceMs: 120_000,
  everyHealthy: 4,
  failuresToRecover: 3,
  cooldownMs: 600_000,
  cooldownMaxMs: 3_600_000,
  recentReachMs: 60_000,
};
export type ProbeParams = typeof PROBE;
/// The longest a probe is waited for (the addon's own takes some 25 s at most): a deadline.
const PROBE_DEADLINE = "60 seconds";
/// The most relays one check probes through (`PROBE`).
const MAX_PROBES_PER_TICK = 4;

const bare = (url: string) => url.replace(/\/+$/, "");

/// Fetches `/ping` across `urls` concurrently (when a relay has forwarding entries) and returns the first 2xx
/// response, aborting losing in-flight requests so blocked raw-IP addresses do not stall for the full timeout.
async function fetchFirstPing(urls: readonly string[], timeoutMs: number): Promise<{ url: string; response: Response } | null> {
  if (urls.length === 0) return null;
  if (urls.length === 1) {
    try {
      const r = await fetch(`${bare(urls[0]!)}/ping`, { signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) return { url: urls[0]!, response: r };
      await r.body?.cancel().catch(() => {});
      return null;
    } catch {
      return null;
    }
  }
  const controllers = urls.map(() => new AbortController());
  const timeout = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve) => {
    let pending = urls.length;
    let settled = false;
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i]!;
      const signal = AbortSignal.any([controllers[i]!.signal, timeout]);
      void fetch(`${bare(u)}/ping`, { signal }).then(
        (r) => {
          if (!settled && r.ok) {
            settled = true;
            for (let j = 0; j < controllers.length; j++) if (j !== i) controllers[j]!.abort();
            resolve({ url: u, response: r });
            return;
          }
          void r.body?.cancel().catch(() => {});
          if (!settled && --pending === 0) resolve(null);
        },
        () => {
          if (!settled && --pending === 0) resolve(null);
        },
      );
    }
  });
}

/// One ping of a relay (and any forwarding entries configured for it), within 10 s: whether any answered ok.
async function pingOnce(url: string, entries: readonly string[] = []): Promise<boolean> {
  const hit = await fetchFirstPing(entries.length === 0 ? [url] : [url, ...entries], 10_000);
  if (hit === null) return false;
  await hit.response.body?.cancel().catch(() => {});
  return true;
}

/// What one probe through a relay found: no probe at all, the endpoint reached, the relay out of this machine's reach,
/// or the endpoint not reached (`detail`: its stage, or the error).
type ProbeOutcome =
  | { kind: "unsupported"; error: string }
  | { kind: "ok" }
  | { kind: "offline" }
  | { kind: "failed"; detail: Record<string, unknown> };

/// The last recovery and the cooldown it set (`PROBE`), kept across the processes of a station.
export type RecoverState = { lastRecoverAt: number; cooldown: number };
/// Where `RecoverState` is kept: null when none is (or it is gone); a failure to read or write is never the watch's.
export type RecoverStore = { load(): Promise<RecoverState | null>; save(state: RecoverState | null): Promise<void> };

/// `RecoverState` in a file of its own (`<data>/run/relay-probe-recover.json`), written whole (a temporary file renamed).
export function fileRecoverStore(path: string): RecoverStore {
  let seq = 0;
  return {
    load: async () => {
      try {
        const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
        if (raw === null || typeof raw !== "object") return null;
        const { lastRecoverAt, cooldown } = raw as Record<string, unknown>;
        return typeof lastRecoverAt === "number" && typeof cooldown === "number" ? { lastRecoverAt, cooldown } : null;
      } catch {
        return null;
      }
    },
    save: async (state) => {
      try {
        if (state === null) {
          await unlink(path).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e;
          });
          return;
        }
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.${process.pid}.${++seq}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify(state));
          await rename(tmp, path);
        } catch (e) {
          await unlink(tmp).catch(() => {});
          throw e;
        }
      } catch (e) {
        log.warn("mesh", "the relays' probe cooldown was not kept", { error: (e as Error).message });
      }
    },
  };
}

/// What watches the endpoint (`PROBE`): told when it is found at fault, `params` for a test's; `lastRelayReachAt` when
/// it last took a connection through a relay (null: none yet); `recoverStore` where its cooldown is kept.
export type RelayWatch = { onUnhealthy: () => void; params?: Partial<ProbeParams>; lastRelayReachAt?: () => number | null; recoverStore?: RecoverStore };

/// Runs for good (until interrupted). `bound`: the relays the endpoint was bound with (still.fail's where not said):
/// those wanted that it lacks are put in before it is kept on them, and those not wanted taken out. `watch`: the
/// endpoint probed end to end on the relays' check, and what is told when it is at fault (`PROBE`).
export const keepRelays = (endpoint: Endpoint, net?: Net, bound?: string[], watch?: RelayWatch) =>
  Effect.gen(function* () {
    const cloud = yield* ControlPlane;
    const ways = waysOf(cloud.state);
    const wanted = () => wantedRelays(cloud.state);
    const wantedEntries = (relays: string[]) => cloud.state.relayEntries?.(relays) ?? [];
    const entriesKey = (entries: { entry: string; relay: string }[]) =>
      entries.map((e) => `${sameUrl(e.entry)}->${sameUrl(e.relay)}`).sort().join("\n");
    let ours = wanted();
    const was = bound ?? cloud.state.relays();
    // The station's relay token (relay-token.ts), on each relay put in; a new one given to every relay it is on.
    const tokens = relayTokensOf(cloud.state);
    yield* Effect.promise(() => tokens.load());
    const timeNow = yield* Clock.Clock;
    const token = () => tokens.current(timeNow.currentTimeMillisUnsafe())?.token;
    // (the token the relays were given as it started; one come meanwhile is given them once its listener is on, below)
    const startToken = token();
    for (const url of ours.filter((u) => !among(was, u))) {
      yield* Effect.promise(() => endpoint.insertRelay(url, startToken).catch((e) => log.warn("mesh", "a workspace's relay was not added", { relay: url, error: (e as Error).message })));
    }
    // (an endpoint the front kept across a handover may hold the relays it was bound with without the token: given it)
    const given = startToken;
    if (given !== undefined) {
      for (const url of ours.filter((u) => among(was, u))) {
        yield* Effect.promise(() => endpoint.insertRelay(url, given).catch((e) => log.warn("mesh", "the relay token was not given a relay", { relay: url, error: (e as Error).message })));
      }
    }
    for (const url of was.filter((u) => !among(ours, u))) {
      yield* Effect.promise(() => endpoint.removeRelay(url).catch((e) => log.warn("mesh", "a relay turned off was not removed", { relay: url, error: (e as Error).message })));
    }
    let curEntries = wantedEntries(ours);
    let curEntriesKey = entriesKey(curEntries);
    const entriesFor = (relay: string): string[] => {
      const key = sameUrl(relay);
      const seen = new Set<string>([key]);
      const out: string[] = [];
      for (const e of curEntries) {
        if (sameUrl(e.relay) !== key) continue;
        const ek = sameUrl(e.entry);
        if (seen.has(ek)) continue;
        seen.add(ek);
        out.push(e.entry);
      }
      return out;
    };
    if (curEntries.length > 0 && endpoint.setRelayEntries !== undefined) {
      yield* Effect.promise(() => endpoint.setRelayEntries!(curEntries).catch((e) => log.warn("mesh", "relay entries were not set", { error: (e as Error).message })));
    }
    endpoint.keep(ours);
    // Whether iroh's public relays are on: not known at first, since an endpoint kept across a handover (the front's)
    // may have them on from the process before; the first check that finds ours answering takes them off.
    let added: boolean | null = null;

    // As the cloud pushes still.fail's, and as a workspace's own are added or taken away. One change at a time.
    let changing: Promise<void> = Promise.resolve();
    const changed = () => (changing = changing.then(async () => {
      const now = wanted();
      // (none: not in a workspace now, cloud.json gone; the relays stay as they are)
      if (now.length === 0) return;
      const relaysChanged = now.length !== ours.length || !now.every((u, i) => sameUrl(u) === sameUrl(ours[i]!));
      const nextEntries = wantedEntries(now);
      const nextKey = entriesKey(nextEntries);
      const entriesChanged = nextKey !== curEntriesKey;
      if (!relaysChanged && !entriesChanged) return;
      if (relaysChanged) {
        log.info("mesh", "the relays kept changed", { relays: now });
        const prev = ours;
        ours = now;
        for (const url of now.filter((u) => !among(prev, u))) await endpoint.insertRelay(url, token());
        for (const url of prev.filter((u) => !among(now, u))) await endpoint.removeRelay(url);
        endpoint.keep(now);
      }
      if (entriesChanged) {
        curEntries = nextEntries;
        curEntriesKey = nextKey;
        if (endpoint.setRelayEntries !== undefined) {
          await endpoint.setRelayEntries(nextEntries);
        }
      }
    }).catch((e) => log.warn("mesh", "the relays kept were not changed", { error: (e as Error).message })));
    const follow = cloud.changes.pipe(Stream.runForEach(() => Effect.promise(changed)));
    const stopWays = ways.listen(() => void changed());
    // A new relay token: every relay the endpoint is on put in again with it, in turn with the changes above.
    // Each relay apart: one refusing it leaves the others given it.
    const retoken = (given: RelayToken) => void (changing = changing.then(async () => {
      for (const url of ours) {
        await endpoint.insertRelay(url, given.token).catch((e) => log.warn("mesh", "the relay token was not given a relay", { relay: url, error: (e as Error).message }));
      }
    }));
    const stopTokens = tokens.listen(retoken);
    // A token come while the relays were put in above, before anyone listened for it.
    const now = tokens.current(timeNow.currentTimeMillisUnsafe());
    if (now !== null && now.token !== startToken) retoken(now);

    // The endpoint's watch (`PROBE`).
    const p: ProbeParams = { ...PROBE, ...watch?.params };
    const startedAt = yield* Clock.currentTimeMillis;
    let failures = 0;
    // (the relays that failed a probe since the last one that reached it, bare)
    const streakFailed = new Set<string>();
    let healthyTicks = 0;
    let unsupported = false;
    let lastRecoverAt: number | null = null;
    let cooldown = p.cooldownMs;
    const store = watch?.recoverStore;
    const save = (state: RecoverState | null) => (store === undefined ? Effect.void : Effect.promise(() => store.save(state).catch(() => {})));
    if (store !== undefined) {
      // (a recovery's cooldown from the process before: one found absurd or long over is not kept)
      const kept = yield* Effect.promise(() => store.load().catch(() => null));
      if (kept !== null && Number.isFinite(kept.lastRecoverAt) && Number.isFinite(kept.cooldown) && kept.lastRecoverAt <= startedAt + 60_000 && startedAt - kept.lastRecoverAt <= p.cooldownMaxMs * 2) {
        lastRecoverAt = kept.lastRecoverAt;
        cooldown = Math.min(Math.max(kept.cooldown, p.cooldownMs), p.cooldownMaxMs);
        log.info("mesh", "the relays' probe cooldown kept from the process before", { lastRecoverAt, cooldownMs: cooldown });
      }
    }
    // (once the cooldown is over, back to its first, and nothing kept)
    const cooledDown = (now: number) =>
      Effect.gen(function* () {
        if (lastRecoverAt === null || now - lastRecoverAt < cooldown) return;
        cooldown = p.cooldownMs;
        lastRecoverAt = null;
        yield* save(null);
      });
    const probeTick = (up: boolean, reachable: string | null, rest: string[]) =>
      Effect.gen(function* () {
        if (watch === undefined || endpoint.probeRelay === undefined || unsupported) return;
        // (none of the relays answers: this machine's network or the relays', not the endpoint's)
        if (!up) {
          failures = 0;
          streakFailed.clear();
          return;
        }
        if (reachable === null) return;
        const reached = watch.lastRelayReachAt?.() ?? null;
        {
          const now = yield* Clock.currentTimeMillis;
          if (reached !== null && now >= reached && now - reached < p.recentReachMs) {
            if (failures > 0 || streakFailed.size > 0) {
              log.info("mesh", "the endpoint took an incoming relay connection after earlier probe failures; not the endpoint's", { failures, failedBefore: [...streakFailed], reachedMsAgo: now - reached });
              failures = 0;
              streakFailed.clear();
            }
            yield* cooledDown(now);
            healthyTicks = 0;
            return;
          }
        }
        const status = endpoint.relayStatus?.() ?? [];
        const suspect = (status.length > 0 && status.every((s) => !s.connected)) || status.some((s) => s.conflict === true) || failures > 0;
        if (!suspect && ++healthyTicks < p.everyHealthy) return;
        healthyTicks = 0;
        const probe = endpoint.probeRelay.bind(endpoint);
        const runOne = (relay: string) =>
          Effect.map(
            Effect.timeoutOption(Effect.promise(() => probe(relay).then((found) => ({ found }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))), PROBE_DEADLINE), // timer: a deadline on the probe
            (answer): ProbeOutcome => {
              const said = Option.isNone(answer) ? { error: `no answer in ${PROBE_DEADLINE}` } : answer.value;
              if ("error" in said) return /no operation|not a function/.test(said.error) ? { kind: "unsupported", error: said.error } : { kind: "failed", detail: { error: said.error } };
              if (said.found.ok) return { kind: "ok" };
              if (said.found.stage === "probe_offline") return { kind: "offline" };
              return { kind: "failed", detail: { stage: said.found.stage ?? "unknown" } };
            },
          );
        let probed = 0;
        let candIdx = 0;
        let exhausted = false;
        const connected = new Set(status.filter((s) => s.connected).map((s) => bare(s.url)));
        const connectedRelays = ours.filter((u) => connected.has(bare(u)));
        const pool = [...new Map([reachable, ...connectedRelays, ...rest].map((u) => [bare(u), u])).values()];
        const rank = (u: string) => (streakFailed.has(bare(u)) ? 2 : connected.has(bare(u)) ? 0 : 1);
        const candidates = [0, 1, 2].flatMap((r) => pool.filter((u) => rank(u) === r));
        const failedRelays: string[] = [];
        let firstDetail: Record<string, unknown> = {};
        const offlineRelays: string[] = [];
        while (probed < MAX_PROBES_PER_TICK) {
          // The next candidate that answers its ping (`reachable` answered this check's; relays the endpoint is already
          // connected to need not pass an extra HTTP ping before probing end to end).
          let relay: string | null = null;
          while (relay === null && candIdx < candidates.length) {
            const c = candidates[candIdx++]!;
            if (bare(c) === bare(reachable) || connected.has(bare(c)) || (yield* Effect.promise(() => pingOnce(c, entriesFor(c))))) relay = c;
          }
          if (relay === null) {
            exhausted = true;
            break;
          }
          const res = yield* runOne(relay);
          probed++;
          if (res.kind === "unsupported") {
            // (a front or an addon from before: never restarted for having no probe)
            failures = 0;
            streakFailed.clear();
            unsupported = true;
            log.info("mesh", "the endpoint cannot be probed through a relay; not probed again", { relay, error: res.error });
            return;
          }
          if (res.kind === "ok") {
            if (failedRelays.length > 0) log.info("mesh", "the endpoint was not reached through one relay, but answered through another; not the endpoint's", { relay: failedRelays[0], okRelay: relay, ...firstDetail });
            else if (streakFailed.size > 0) log.info("mesh", "the endpoint answered through another relay after earlier failures; not the endpoint's", { okRelay: relay, failedBefore: [...streakFailed] });
            failures = 0;
            streakFailed.clear();
            yield* cooledDown(yield* Clock.currentTimeMillis);
            return;
          }
          if (res.kind === "offline") {
            offlineRelays.push(relay);
            continue;
          }
          if (failedRelays.length === 0) firstDetail = res.detail;
          failedRelays.push(relay);
          streakFailed.add(bare(relay));
          // (three relays found it out of reach: the endpoint's; two may be one region's, `PROBE`)
          if (failedRelays.length >= 3) break;
        }
        if (failedRelays.length < 3 && candidates.slice(candIdx).every((c) => streakFailed.has(bare(c)))) exhausted = true;
        if (failedRelays.length === 0) {
          log.info("mesh", "a probe through a relay that answers did not get on it; the network's, not the endpoint's", { relay: offlineRelays[0] ?? reachable, ...(offlineRelays.length > 1 ? { relays: offlineRelays } : {}) });
          return;
        }
        if (failedRelays.length === 1 && !exhausted) {
          log.info("mesh", "a probe failed through one relay while other relays could not be reached; not counting it against the endpoint", { relay: failedRelays[0], offline: offlineRelays, ...firstDetail });
          return;
        }
        const also = failedRelays.length > 1 ? { also: failedRelays.slice(1).join(",") } : {};
        failures++;
        log.warn("mesh", "the endpoint was not reached through a relay that answers", { relay: failedRelays[0], ...also, ...firstDetail, failures });
        const now = yield* Clock.currentTimeMillis;
        if (failures < p.failuresToRecover || now - startedAt < p.startupGraceMs || (lastRecoverAt !== null && now - lastRecoverAt < cooldown)) return;
        cooldown = lastRecoverAt === null ? p.cooldownMs : Math.min(cooldown * 2, p.cooldownMaxMs);
        lastRecoverAt = now;
        // (kept before the front restarts: the next process keeps the cooldown)
        yield* save({ lastRecoverAt, cooldown });
        log.error("mesh", "the endpoint failed its end-to-end probes through a relay that answers; recovering it", { relay: failedRelays[0], ...also, failures, cooldownMs: cooldown });
        failures = 0;
        streakFailed.clear();
        watch.onUnhealthy();
      });

    let preferred: { relay: string; hitUrl: string; at: number; ms: number | null } | null = null;
    let lastPingAt: number | null = null;
    let lastRankAt: number | null = null;
    let ranked: string[] = [];
    let rankedOurs: string[] = [];

    const ping = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.promise(async () => {
        const list = ours;
        let up = false;
        let reachable: string | null = null;
        let rest: string[] = [];
        const status = endpoint.relayStatus?.() ?? [];
        const connectedSet = new Set(status.filter((s) => s.connected).map((s) => sameUrl(s.url)));
        const disconnectedSet = new Set(status.filter((s) => !s.connected).map((s) => sameUrl(s.url)));
        const connectedOurs = list.filter((u) => connectedSet.has(sameUrl(u)));
        const useRank = net !== undefined && list.length > 1;
        if (!useRank) {
          preferred = null;
          lastRankAt = null;
          ranked = [];
          rankedOurs = [];
        }
        if (connectedOurs.length > 0 && net === undefined) {
          const home = endpoint.home();
          reachable = (home !== null ? connectedOurs.find((u) => sameUrl(u) === sameUrl(home)) : undefined) ?? connectedOurs[0]!;
          up = true;
          rest = list.filter((u) => sameUrl(u) !== sameUrl(reachable!));
        } else {
          // Only treat `preferred` as disconnected when `relayStatus()` explicitly reports it `connected: false`
          // (relays inserted after bind live on transport 0 / keepers and do not appear in `home_relay_status`).
          const preferredDisconnected = preferred !== null && disconnectedSet.has(sameUrl(preferred.relay));
          const preferredHealthy = preferred !== null && !preferredDisconnected;
          const preferredFast = preferred !== null && preferred.ms !== null && preferred.ms <= FAST_RELAY_MS;
          const listChanged =
            (preferred !== null && !among(list, preferred.relay)) ||
            (rankedOurs.length > 0 && list.some((u) => !among(rankedOurs, u)));
          const rankCooldownOk = connectedOurs.length === 0 || lastRankAt === null || now - lastRankAt >= RELAY_PING_MS;
          const rankExpired =
            preferred !== null &&
            now - preferred.at >= RELAY_RANK_MS &&
            !(connectedOurs.length > 0 && preferredHealthy && preferredFast);
          const needRank =
            useRank &&
            (listChanged ||
              (rankCooldownOk &&
                (preferred === null ||
                  (connectedOurs.length > 0 && preferredDisconnected) ||
                  rankExpired)));
          if (
            !needRank &&
            connectedOurs.length > 0 &&
            lastPingAt !== null &&
            now - lastPingAt < RELAY_PING_MS &&
            (!useRank || !preferredDisconnected)
          ) {
            up = true;
            if (useRank && preferred !== null) {
              reachable = list.find((u) => sameUrl(u) === sameUrl(preferred!.relay)) ?? connectedOurs[0]!;
              rest = ranked.filter((u) => among(list, u) && sameUrl(u) !== sameUrl(reachable!));
              for (const u of list) if (sameUrl(u) !== sameUrl(reachable!) && !among(rest, u)) rest.push(u);
            } else {
              const home = endpoint.home();
              reachable = (home !== null ? connectedOurs.find((u) => sameUrl(u) === sameUrl(home)) : undefined) ?? connectedOurs[0]!;
              rest = list.filter((u) => sameUrl(u) !== sameUrl(reachable!));
            }
          }
          if (!up && needRank) {
            lastRankAt = now;
            const results = await Promise.all(
              list.map(async (relay, idx): Promise<{ relay: string; hitUrl: string; ms: number; idx: number } | null> => {
                try {
                  const hit = await fetchFirstPing([relay, ...entriesFor(relay)], RELAY_RANK_TIMEOUT_MS);
                  if (hit === null) return null;
                  await hit.response.arrayBuffer();
                  const start = wall.now();
                  const again = await fetch(`${bare(hit.url)}/ping`, { signal: AbortSignal.timeout(RELAY_RANK_TIMEOUT_MS) });
                  await again.arrayBuffer();
                  if (!again.ok) return null;
                  return { relay, hitUrl: hit.url, ms: wall.now() - start, idx };
                } catch {
                  return null;
                }
              }),
            );
            const okSorted = results
              .filter((x): x is { relay: string; hitUrl: string; ms: number; idx: number } => x !== null)
              .sort((a, b) => {
                if (connectedOurs.length > 0) {
                  const da = disconnectedSet.has(sameUrl(a.relay)) ? 1 : 0;
                  const db = disconnectedSet.has(sameUrl(b.relay)) ? 1 : 0;
                  if (da !== db) return da - db;
                }
                return a.ms - b.ms || a.idx - b.idx;
              });
            if (okSorted.length > 0) {
              const fastest = okSorted[0]!;
              const okIdx = new Set(okSorted.map((x) => x.idx));
              const failedRelays = list.filter((_, idx) => !okIdx.has(idx));
              up = true;
              reachable = fastest.relay;
              preferred = { relay: fastest.relay, hitUrl: fastest.hitUrl, at: now, ms: fastest.ms };
              lastPingAt = now;
              ranked = [...okSorted.map((x) => x.relay), ...failedRelays];
              rankedOurs = [...list];
              rest = ranked.slice(1);
              net.pinged(bare(fastest.relay), fastest.ms);
            } else {
              preferred = null;
              ranked = [];
              rankedOurs = [];
            }
          }
          if (!up) {
            let order: string[];
            if (useRank && preferred !== null) {
              order = [];
              const pushUnique = (u: string) => {
                if (!among(order, u)) order.push(u);
              };
              for (const u of list) if (sameUrl(u) === sameUrl(preferred.relay)) pushUnique(u);
              for (const u of ranked) if (among(list, u)) pushUnique(u);
              for (const u of list) pushUnique(u);
            } else {
              const home = endpoint.home();
              order = home === null ? list : [...list.filter((u) => bare(u) === bare(home)), ...list.filter((u) => bare(u) !== bare(home))];
            }
            // Two tries each: one lost request is not the relay down. When we already have a winning URL for the
            // preferred relay, try that URL alone first to avoid opening and aborting a redundant concurrent handshake.
            relays: for (const [idx, relay] of order.entries()) {
              const allTargets = [relay, ...entriesFor(relay)];
              const sticky =
                preferred !== null && sameUrl(relay) === sameUrl(preferred.relay) && among(allTargets, preferred.hitUrl)
                  ? preferred.hitUrl
                  : null;
              for (let i = 0; i < 2; i++) {
                try {
                  const targets = i === 0 && sticky !== null ? [sticky] : allTargets;
                  const hit = await fetchFirstPing(targets, 10_000);
                  if (hit !== null) {
                    up = true;
                    reachable = relay;
                    // (the relays after it, not asked this check: probed through where it fails, `PROBE`)
                    rest = order.slice(idx + 1);
                    if (net !== undefined) {
                      // Once more on the connection made (its body read, so it is free again): the time is the way there and
                      // back, not the handshakes.
                      try {
                        await hit.response.arrayBuffer();
                        const start = wall.now();
                        const again = await fetch(`${bare(hit.url)}/ping`, { signal: AbortSignal.timeout(10_000) });
                        await again.arrayBuffer();
                        if (again.ok) {
                          const ms = wall.now() - start;
                          net.pinged(bare(relay), ms);
                          lastPingAt = now;
                          if (preferred !== null && sameUrl(relay) === sameUrl(preferred.relay)) {
                            preferred.hitUrl = hit.url;
                            preferred.ms = ms;
                          }
                        }
                      } catch {}
                    } else {
                      await hit.response.body?.cancel().catch(() => {});
                    }
                    break relays;
                  }
                } catch {}
              }
            }
            if (useRank && preferred !== null && (!up || reachable === null || bare(reachable) !== bare(preferred.relay))) {
              preferred = null;
            }
            // If HTTP `/ping` failed (e.g. a proxy that allows WSS but blocks plain HTTP `/ping`), live connected
            // relays in `relayStatus()` still prove our relays are reachable; avoid falsely turning on public relays.
            if (!up && connectedOurs.length > 0) {
              const home = endpoint.home();
              reachable = (home !== null ? connectedOurs.find((u) => sameUrl(u) === sameUrl(home)) : undefined) ?? connectedOurs[0]!;
              up = true;
              rest = list.filter((u) => sameUrl(u) !== sameUrl(reachable!));
              lastPingAt = now;
            }
          }
        }
        if (!up && oursOff(cloud.state, ways)) {
          // (none answers, but iroh's public relays are off too: the workspaces turned still.fail's off)
          if (added !== false) {
            log.warn("mesh", "none of the workspaces' relays answers; iroh's public relays stay off, still.fail's being turned off", { relays: list });
            await endpoint.publicRelays(false);
            added = false;
          }
        } else if (!up && added !== true) {
          log.warn("mesh", "none of still.fail's relays answers; adding iroh's public relays until one does", { relays: list });
          await endpoint.publicRelays(true);
          added = true;
        } else if (up && added !== false) {
          if (added === true) log.info("mesh", "still.fail's relays answer again; back home to them", { relays: list });
          await endpoint.publicRelays(false);
          added = false;
        }
        return { up, reachable, rest };
      });
    });
    const check = Effect.gen(function* () {
      const { up, reachable, rest } = yield* ping;
      yield* probeTick(up, reachable, rest);
    });

    yield* Effect.all([follow, Effect.repeat(check, Schedule.spaced(RELAY_CHECK))], { concurrency: "unbounded", discard: true }).pipe(Effect.ensuring(Effect.sync(() => { stopWays(); stopTokens(); }))); // timer: a ping that measures the relays, which tell nothing by themselves
  });

/// Calls `sweep` whenever a workspace's ways or the cloud's state change here; returns what stops it.
export function onRelaysChanged(cloud: Cloud, sweep: () => void): () => void {
  const stopWays = waysOf(cloud).listen(sweep);
  const stopCloud = cloud.listen(sweep);
  return () => {
    stopWays();
    stopCloud();
  };
}

/// Whether `conn` goes through one of `relays` now (its path chosen): a connection kept from before they were turned off,
/// let go so the next request dials anew, not through them (peer.ts, peer-http.ts).
export function goesThrough(conn: Connection, relays: string[] | undefined): boolean {
  if (relays === undefined || relays.length === 0) return false;
  const via = conn.paths?.().find((p) => p.selected)?.relay;
  return typeof via === "string" && relays.some((u) => sameUrl(u) === sameUrl(via));
}
