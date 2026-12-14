// How loaded still.fail's relays are, for the admin's console (its 中继 page, GET /v1/admin/relays): each relay's
// counters (relay-metrics.ts Load) about a minute apart, kept a week. The relays on machines of their own send theirs
// (POST /v1/relays/load, relay-load.sh run by a timer there: receiveLoad says which each is); Cloudflare's is read by this Worker's cron from the
// relay process (index.ts). What is shown is worked out from the counters (relay-load-view.ts), kept as they come
// (relay-load-rollup.ts). What each did
// in the minute between two samples goes to Cloud Logging as well (a `relay minute` log line), beside the
// devices' and stations' records of the same minutes.
import { DurableObject } from "cloudflare:workers";
import { bearerToken, digest, nowSeconds, readText, reply } from "./auth";
import type { ClientMetricsDelta } from "./client-metrics";
import { initClientMetrics, nextClientMetricsRefresh, pruneClientMetrics, putClientMetrics, readClientMetrics } from "./client-metrics-store";
import { slotOf, type ClientMetricsView } from "./client-metrics-view";
import type { AdminList } from "./types";
import type { Directory, DirectoryLoad } from "./directory";
import type { Env } from "./env";
import type { HubLoad } from "./hub-load";
import { initHubLoad, nextHubRefresh, pruneHubLoad, putHubLoad, readHubLoad } from "./hub-load-store";
import { HUB_SLOT, hubSlot, type HubLoadView } from "./hub-load-view";
import { LIMITS } from "./limits";
import type { BudgetStanding, RelayBudget } from "./relay";
import { hasMetricSample, hasRelayCounterSample, relayConns, relayLoad, type Load } from "./relay-metrics";
import { relayMinute, type RelayLoadView, type RelayMinute } from "./relay-load-view";
import { dirtyRelays, LOAD_SQL, pruneRollup, rolledToday, rolledView, rollUp, ROLLUP_TABLES, samplesGone } from "./relay-load-rollup";
import { relayToTelemetry } from "./tracing";
import { allRelayUrls, ownRelay, relayName } from "./relays";
import type { ProbeLine } from "./probes";
import type { RelayHealthSnapshot } from "./relay-registry";

/** How long samples are kept: the week the console shows, and a day more. */
const KEEP = 8 * 86_400;
const CLIENT_REFRESH = 60;

/** Every relay's samples, in one object ("primary"). */
export class RelayLoad extends DurableObject<Env> {
  #officialRelays: Set<string> | null = null;
  /** The hour the rollups were last pruned in (record): at most once an hour. */
  #prunedHour: number | null = null;
  /** The hour Hub load was last pruned in by a report (recordHubLoad): at most once an hour, the alarm's besides. */
  #hubPrunedHour: number | null = null;
  #hasObservedRelays = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS samples (relay TEXT NOT NULL, at INTEGER NOT NULL, load TEXT NOT NULL, PRIMARY KEY (relay, at))");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS samples_at ON samples(at)");
    // What a view shows of each relay, kept as its samples come (relay-load-rollup.ts).
    ctx.storage.sql.exec(ROLLUP_TABLES);
    initHubLoad(ctx.storage.sql);
    initClientMetrics(ctx.storage.sql);
    const { sql } = ctx.storage;
    const hadSchedule = sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'alarm_due'").toArray().length > 0;
    if (!hadSchedule) {
      // An alarm already persisted by an older Worker belongs to Hub load.
      void ctx.blockConcurrencyWhile(async () => {
        const pending = await ctx.storage.getAlarm();
        ctx.storage.transactionSync(() => {
          sql.exec("CREATE TABLE IF NOT EXISTS alarm_due (kind TEXT PRIMARY KEY, due INTEGER NOT NULL)");
          if (pending !== null) this.#keepDue("hub/load", Math.ceil(pending / 1000));
        });
      });
    }
    // What the latest probes from China's carriers and Hong Kong found of each relay (probes.ts, index.ts probeAndSay).
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS probes (relay TEXT PRIMARY KEY, at INTEGER NOT NULL, lines TEXT NOT NULL)");
  }

  async recordHubLoad(load: HubLoad): Promise<void> {
    const now = nowSeconds();
    const { sql } = this.ctx.storage;
    const accepted = this.ctx.storage.transactionSync(() => {
      // (what is older than KEEP is read by nothing: putHubLoad refuses it, readHubLoad reads from after it)
      const hour = Math.floor(now / 3600);
      if (this.#hubPrunedHour !== hour) {
        this.#hubPrunedHour = hour;
        pruneHubLoad(sql, now);
      }
      if (!putHubLoad(sql, load, now)) return false;
      // Reports arriving in the same minute share a refresh.
      this.#keepDue("hub/load", hubSlot(now) + HUB_SLOT);
      return true;
    });
    if (accepted) await this.#scheduleAlarm();
  }

  hubView(): HubLoadView {
    return readHubLoad(this.ctx.storage.sql, nowSeconds());
  }

  async recordClientMetrics(delta: ClientMetricsDelta): Promise<void> {
    const now = nowSeconds();
    const { sql } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      putClientMetrics(sql, delta, now, this.#officialRelayHosts(sql));
      this.#keepDue("client-metrics", slotOf(now, CLIENT_REFRESH) + CLIENT_REFRESH);
    });
    await this.#scheduleAlarm();
  }

  /** Known official relay hostnames cached in DO memory (populated once from samples/probes, updated on record). */
  #noteOfficialRelay(url: string): void {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (!host) return;
      if (this.#officialRelays) {
        this.#officialRelays.add(host);
        this.#hasObservedRelays = true;
      }
    } catch { /* ignore */ }
  }

  #officialRelayHosts(sql: SqlStorage): Set<string> | undefined {
    if (this.#officialRelays === null) {
      const hosts = new Set<string>();
      const add = (url: string) => {
        try { const h = new URL(url).hostname.toLowerCase(); if (h) hosts.add(h); } catch { /* ignore */ }
      };
      add(ownRelay(this.env));
      const rows = sql.exec<{ relay: string }>(LOAD_SQL.known).toArray();
      for (const { relay } of rows) add(relay);
      this.#officialRelays = hosts;
      this.#hasObservedRelays = rows.length > 0;
    }
    return this.#hasObservedRelays ? this.#officialRelays : undefined;
  }

  clientMetricsView(): ClientMetricsView {
    const { sql } = this.ctx.storage;
    return readClientMetrics(sql, nowSeconds(), this.#officialRelayHosts(sql));
  }

  async alarm(): Promise<void> {
    const now = nowSeconds();
    const { sql } = this.ctx.storage;
    const lists = this.ctx.storage.transactionSync(() => {
      const due = sql.exec<{ kind: "hub/load" | "client-metrics" }>("SELECT kind FROM alarm_due WHERE due <= ?", now).toArray();
      sql.exec("DELETE FROM alarm_due WHERE due <= ?", now);
      for (const { kind } of due) {
        if (kind === "hub/load") {
          pruneHubLoad(sql, now);
          this.#keepDue(kind, nextHubRefresh(sql, now));
        } else {
          pruneClientMetrics(sql, now);
          this.#keepDue(kind, nextClientMetricsRefresh(sql, now));
        }
      }
      return due.map(({ kind }) => kind);
    });
    await this.#scheduleAlarm();
    if (lists.length > 0) await this.env.DIRECTORY.getByName("primary").tellAdmins({ type: "admin", lists });
  }

  #keepDue(kind: Extract<AdminList, "hub/load" | "client-metrics">, due: number): void {
    if (!Number.isFinite(due)) return;
    this.ctx.storage.sql.exec(`
      INSERT INTO alarm_due (kind, due) VALUES (?, ?)
      ON CONFLICT (kind) DO UPDATE SET due = excluded.due WHERE excluded.due < alarm_due.due
    `, kind, due);
  }

  async #scheduleAlarm(): Promise<void> {
    const pending = await this.ctx.storage.getAlarm();
    const { due } = this.ctx.storage.sql.exec<{ due: number | null }>("SELECT MIN(due) AS due FROM alarm_due").one();
    if (due !== null && due * 1000 !== pending) await this.ctx.storage.setAlarm(due * 1000);
  }

  /** What the probes found now, by relay: each relay's latest kept, those older than KEEP gone. */
  recordProbes(found: Record<string, ProbeLine[]>): void {
    const now = nowSeconds();
    for (const [relay, lines] of Object.entries(found)) {
      if (lines.length > 0) {
        this.#noteOfficialRelay(relay);
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO probes (relay, at, lines) VALUES (?, ?, ?)", relay, now, JSON.stringify(lines));
      }
    }
    this.ctx.storage.sql.exec("DELETE FROM probes WHERE at < ?", now - KEEP);
  }

  /**
   * A relay's counters now; what it did since its sample before (relay-load-view.ts `relayMinute`).
   * Samples and probes are keyed purely by URL and stay fail-open (never rejected or wiped on move).
   */
  record(relay: string, load: Load): RelayMinute | null {
    const now = nowSeconds();
    this.#noteOfficialRelay(relay);
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync(() => {
      const before = sql.exec<{ at: number; load: string }>("SELECT at, load FROM samples WHERE relay = ? ORDER BY at DESC LIMIT 1", relay).toArray()[0];
      const dirty = dirtyRelays(sql);
      sql.exec("INSERT OR REPLACE INTO samples (relay, at, load) VALUES (?, ?, ?)", relay, now, JSON.stringify(load));
      const gone = new Map<string, number>();
      for (const { relay: r } of sql.exec<{ relay: string }>("DELETE FROM samples WHERE at < ? RETURNING relay", now - KEEP)) gone.set(r, (gone.get(r) ?? 0) + 1);
      samplesGone(sql, gone, relay, dirty);
      rollUp(sql, relay, now, load, before?.at ?? null, gone.get(relay) ?? 0, dirty.has(relay));
      const hour = Math.floor(now / 3600);
      if (this.#prunedHour !== hour) {
        this.#prunedHour = hour;
        pruneRollup(sql, now - KEEP);
      }
      return relayMinute(before ? { at: before.at, load: JSON.parse(before.load) as Load } : null, { at: now, load });
    });
  }

  /** What a relay has carried since midnight UTC, as its budget counts (relay.ts): from its samples since then. */
  today(relay: string): { bytes: number; frames: number } {
    return this.ctx.storage.transactionSync(() => rolledToday(this.ctx.storage.sql, relay, nowSeconds()));
  }

  /** When a relay's counters last came (status.ts); null: never, or none kept. */
  lastSampled(relay: string): number | null {
    return this.ctx.storage.sql.exec<{ at: number }>(LOAD_SQL.latest, relay).toArray()[0]?.at ?? null;
  }

  /** Latest sample timestamp and latest probe lines for each requested relay (for auto-quarantine reconciliation). */
  healthSnapshot(relays: string[]): RelayHealthSnapshot {
    const now = nowSeconds();
    const probed = new Map(this.ctx.storage.sql.exec<{ relay: string; at: number; lines: string }>("SELECT relay, at, lines FROM probes WHERE at >= ?", now - KEEP).toArray().map((r) => [r.relay, r] as const));
    const lastSampled: Record<string, number | null> = {};
    const probes: Record<string, { at: number; lines: ProbeLine[] }> = {};
    for (const url of relays) {
      lastSampled[url] = this.lastSampled(url);
      const p = probed.get(url);
      if (p) probes[url] = { at: p.at, lines: JSON.parse(p.lines) as ProbeLine[] };
    }
    return { lastSampled, probes };
  }

  /** The relays' views, in the order given; with the latest probes of each probed (none said of one not). */
  view(relays: string[]): (RelayLoadView & { probes?: { at: number; lines: ProbeLine[] } })[] {
    const now = nowSeconds();
    const probed = new Map(this.ctx.storage.sql.exec<{ relay: string; at: number; lines: string }>("SELECT relay, at, lines FROM probes WHERE at >= ?", now - KEEP).toArray().map((r) => [r.relay, r] as const));
    return relays.map((url) => {
      // (of its rollup, made again where its samples are not what it last saw: relay-load-rollup.ts)
      const view = this.ctx.storage.transactionSync(() => rolledView(this.ctx.storage.sql, url, now));
      const p = probed.get(url);
      return p ? { ...view, probes: { at: p.at, lines: JSON.parse(p.lines) as ProbeLine[] } } : view;
    });
  }
}

/** At most this much of a relay's metrics is read (iroh-relay's are a few kilobytes). */
const MAX_METRICS = 256 * 1024;

/**
 * A relay's counters, from relay-load.sh on its machine: its metrics as iroh-relay gives them, with node_rx, node_tx and
 * node_load1 lines for the machine's. Which relay of the cloud's list it is (relay-registry.ts): the one whose secret it
 * comes with (`authorization: Bearer`, given as it enrolled); else, one listed with no secret, the one
 * `x-stillfail-relay` names, believed when Cloudflare saw the request come from its own address (those the deploy's
 * config listed, named by their IP, which is where they send from).
 */
export async function receiveLoad(request: Request, env: Env): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_METRICS) return reply({ error: "too_large" }, 413);
  let text: string;
  try {
    text = await readText(request, MAX_METRICS);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "body_too_large") return reply({ error: "too_large" }, 413);
    if (code === "body_required") return reply({ error: "invalid_metrics" }, 400);
    throw error;
  }
  if (!hasMetricSample(text)) return reply({ error: "invalid_metrics" }, 400);
  const supplied = bearerToken(request);
  const secretHash = supplied ? await digest(supplied) : null;
  const named = request.headers.get("x-stillfail-relay") ?? "";
  const from = request.headers.get("cf-connecting-ip");
  const nowUrl = request.headers.get("x-stillfail-relay-now");
  const dir = env.DIRECTORY.getByName("primary");
  const loads = env.RELAY_LOAD.getByName("primary");
  let url: string;
  try {
    const heard = await dir.relayHeard(secretHash, named, from, nowUrl);
    if (heard.kind === "move") {
      if (!hasRelayCounterSample(text)) return reply({ error: "invalid_metrics" }, 400);
      const lastSampled = await loads.lastSampled(heard.fromUrl);
      const committed = await dir.relayCommitMove(secretHash!, heard.fromUrl, heard.toUrl, from, lastSampled, heard.checkedSeq);
      url = committed.url;
      if (committed.moved) {
        await relayToTelemetry(env, url, null, [{ what: "relay moved", fields: { from: heard.fromUrl, to: url } }]).catch(() => undefined);
      }
    } else {
      url = heard.url;
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "unknown_relay" || code === "invalid_relay") return reply({ error: code }, 400);
    if (code === "invalid_secret" || code === "not_from_relay" || code === "relay_move_forbidden") return reply({ error: code }, 403);
    if (code === "relay_not_movable" || code === "relay_now_required" || code === "relay_taken" || code === "relay_elsewhere" || code === "relay_move_conflict") return reply({ error: code }, 409);
    throw error;
  }
  const minute = await loads.record(url, relayLoad(text));
  await relayToTelemetry(env, url, minute, relayConns(text).map((fields) => ({ what: "relay conn", fields })));
  return reply({ ok: true, url });
}

/**
 * still.fail's own relay's counters (the cron's, a minute apart): none while its process is not running. Its minute in
 * Cloud Logging says how near it is to each of its budget's limits (relay.ts admit: LIMITS), and which it has reached
 * (`full`): 2026-10-30 it answered every new connection 429 from 12:22 in Beijing, and nothing said whether the day's
 * bytes or the connections held had run out. Said while the process is not running too (the budget run out stops it).
 * Gives those it has reached, for still.fail/status (status.ts).
 *
 * The day's traffic is the budget's own count (relay.ts `standing`) where it is more than the samples here: the budget
 * reads the process between two of them, and once it ran out and stopped it no sample comes again, the samples' sum
 * left just under the limit (2026-11-14 to 11-18, four days of five said `none` while every connect was refused).
 */
export async function sampleOwnRelay(env: Env): Promise<string[]> {
  if (!env.RELAY || env.RELAY_URL) return [];
  let text: string | null = null;
  let scrapeError: string | null = null;
  try {
    text = await env.RELAY.getByName("primary").metrics();
  } catch (e) {
    // A scrape timeout/RPC error is not evidence the container stopped (its `metrics()` returns null when not running).
    scrapeError = ((e instanceof Error ? e.message : String(e)).trim() || "metrics_failed").slice(0, 200);
  }
  const url = ownRelay(env);
  const loads = env.RELAY_LOAD.getByName("primary");
  const load = text === null ? null : relayLoad(text);
  const minute = load === null ? null : await loads.record(url, load);
  const budget = env.RELAY_BUDGET ? await budgetStanding(env.RELAY_BUDGET.getByName("primary"), text !== null || scrapeError !== null) : null;
  const sampled = await loads.today(url);
  const limitBytes = budget?.limitBytes ?? LIMITS.bytesPerDay;
  const limitFrames = budget?.limitFrames ?? LIMITS.framesPerDay;
  const today = { bytes: Math.max(sampled.bytes, budget?.bytes ?? 0), frames: Math.max(sampled.frames, budget?.frames ?? 0) };
  const open = load === null ? 0 : Math.max(0, load.accepts - load.disconnects);
  const connects = minute === null ? null : Math.round((minute.accepts * 60) / minute.secs);
  const spent = [
    ...(today.bytes >= limitBytes ? ["bytes"] : []),
    ...(today.frames >= limitFrames ? ["frames"] : []),
  ];
  // The budget says it ran out though neither count reached its limit here (a limit of its own, a count at the edge):
  // the nearer of the two is what ran out.
  if (budget?.exhausted && spent.length === 0) spent.push(today.bytes / limitBytes >= today.frames / limitFrames ? "bytes" : "frames");
  const full = [
    ...spent,
    ...(open >= LIMITS.connections ? ["connections"] : []),
    ...(connects !== null && connects >= LIMITS.connectsPerMinute ? ["connects"] : []),
  ];
  await relayToTelemetry(env, url, {
    ...(minute ?? {}),
    ...(scrapeError !== null ? { scrape_error: scrapeError } : { running: text !== null, open }),
    today_bytes: today.bytes,
    today_frames: today.frames,
    limit_bytes: limitBytes,
    limit_frames: limitFrames,
    limit_connections: LIMITS.connections,
    limit_connects: LIMITS.connectsPerMinute,
    full: full.join(",") || "none",
  });
  return full;
}

/**
 * What the budget counted today (relay.ts `standing`). The relay's Worker is deployed by hand, after this one: one from
 * before has no `standing`, and holds the limits it was deployed with. With its process stopped, what it refuses a
 * connect for says as much (`admit`, which starts nothing): refused with no connection held nor too many connects, it
 * ran out; a count under this Worker's limits ran out under its own, which is then that count. Running, it is not asked
 * (an admitted connect counts as one).
 */
async function budgetStanding(budget: DurableObjectStub<RelayBudget>, running: boolean): Promise<BudgetStanding | null> {
  return budget.standing().catch(async () => {
    if (running) return null;
    const refused = await budget.admit().catch(() => null);
    if (!refused) return null;
    const ranOut = refused.open + refused.dialing < LIMITS.connections && refused.connects < LIMITS.connectsPerMinute;
    return {
      bytes: refused.bytes,
      frames: refused.frames,
      limitBytes: LIMITS.bytesPerDay,
      limitFrames: ranOut && refused.bytes < LIMITS.bytesPerDay && refused.frames < LIMITS.framesPerDay ? refused.frames : LIMITS.framesPerDay,
      exhausted: ranOut,
    };
  });
}

type RelayRegistry = ReturnType<Directory["relayList"]>;

/**
 * The console's 中继 page: every relay, named, still.fail's own with the budget it is held to (relay.ts); and how loaded
 * the Directory itself is (directory.ts adminLoad), which the same minute's event has the page read again.
 */
export async function relaysLoad(env: Env): Promise<{ relays: (RelayLoadView & { name: string; limits?: { bytes: number; frames: number } })[]; directory: DirectoryLoad; registry: RelayRegistry }> {
  const dir = env.DIRECTORY.getByName("primary");
  const listed = await dir.relaysNow();
  const urls = allRelayUrls(listed);
  const [views, directory, registry] = await Promise.all([env.RELAY_LOAD.getByName("primary").view(urls), dir.adminLoad(), dir.relayList()]);
  return {
    directory,
    // The list as its operator keeps it (relay-registry.ts), for the page to put relays on it and take them off.
    registry,
    relays: views.map((v, i) => ({
      ...v,
      name: relayName(listed, v.url),
      ...(i === 0 && !env.RELAY_URL ? { limits: { bytes: LIMITS.bytesPerDay, frames: LIMITS.framesPerDay } } : {}),
    })),
  };
}
