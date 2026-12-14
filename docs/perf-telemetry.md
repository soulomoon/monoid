# Connection, Loading & Power Anti-Regression Benchmarks and Telemetry

This document defines the anti-regression guardrails for still.fail's client core across three pillars — **Connection**, **Loading**, and **Power / Battery** — and draws an explicit boundary between what deterministic benchmarks verify before merge versus what production Cloud Trace telemetry monitors after release.

## Running the Benchmark Suite

```bash
# Run the full Connection / Loading / Power benchmark suite (prints full Markdown table)
pnpm --dir client/core-ts run bench

# Machine-readable JSON output for before/after PR diffs
pnpm --dir client/core-ts run bench -- --json

# Run the deterministic CI budget gate alone
(cd client/core-ts && node --import ./test/setup-env.mjs --test test/perf-budget.test.ts)
```

All CI-asserted budgets (`client/core-ts/test/perf-budget.test.ts`) measure **deterministic virtual-clock latency, counts, and byte totals** so busy CI runners never flake. Wall-clock timings are printed alongside in `pnpm --dir client/core-ts run bench` for local before/after profiling.

## Pillar 1: Connection (Connect, Long-Wake Recovery, Relay Failover)

| Scenario ID | What it guards | Deterministic CI Budget |
|---|---|---|
| `conn.cold_dead_primary` | Happy Eyeballs 3s hedge when main/primary relay is blackholed | `connect_ms <= 3600 ms`, `dial_attempts <= 4` |
| `conn.long_wake_half_open_main` | Same-network 60s wake clears `#deadRelays` poisoned during background Doze and recovers via pinned hedge | `recover_ms <= 2500 ms`, `dead_relays_cleared >= 1`, `race_pinned_fallback === 1` |
| `conn.wedged_main_rebind` | 10-min wake with wedged main endpoint triggers `reconnectRelays=true`, marks `#stuck` after dead races drop, and rebinds | `rebind_ms <= 16000 ms`, `main_binds === 2`, `reconnect_relays_true >= 1` |
| `conn.multi_station_wake_storm` | 5 simultaneous stations waking coalesce main `networkChange` to 1 call | `main_network_changes === 1`, `stations_open === 5`, `links_raced === 5` |

### What benchmarks cannot simulate -> Production Cloud Trace

Real Android Doze / OEM background socket freezing, carrier CGNAT half-open TCP expiration windows, real Wi-Fi/5G handovers, and ISP UDP blackholing are observed post-release via:

- **`mesh.wake`** (`always` sampled on every suspect wake):
  - `stillfail.away_ms`, `stillfail.network`, `stillfail.retry`, `stillfail.reconnect_relays`
  - `stillfail.links_open`, `stillfail.links_main`, `stillfail.links_raced`, `stillfail.pinned_endpoints`
  - `stillfail.dead_relays_cleared`, `stillfail.stuck_preserved`, `stillfail.hot_relays`
- **`mesh.race`** (enriched):
  - `stillfail.race` (`old|new|neither`), `stillfail.wake`, `stillfail.main_timed_out`, `stillfail.pinned`, `stillfail.via`
- **`mesh.connect` / `mesh.route` / `mesh.path`** (existing): per-dial timing (`onto_ms`, `dialled_ms`, `credential_ms`), relay failover reasons, and path loss.

## Pillar 2: Loading (Cold Start, Wake HTTP Fanout, Chat Open)

| Scenario ID | What it guards | Deterministic CI Budget |
|---|---|---|
| `load.cold_start_multi_account` | 3-account real-SQLite cold start with 50 cached chats on active workspace opens only the active account DB with zero write transactions before first `chats` answer | `opened_account_dbs <= 1`, `account_sql_writes === 0`, `other_sql_writes <= 4` (`drive-kept` DDL baseline), `cached_chats_ready === 1`, `sql_reads <= 60` |
| `load.wake_http_fanout` | Zero eager fetches of unshown pages (`/rigs`, `/devices`, `/screens`, `/terminals`, `/drive/transfers`, `/machine-logins`) + `station.back` emits stream open & event recovery | `cold_unshown_requests === 0`, `post_wake_station_requests <= 2`, `post_wake_cloud_requests <= 6`, `post_wake_unshown_requests === 0`, `back_requests === 0`, `back_bytes === 0`, `back_span_event === 1`, `back_span_opened === 1` |

Complementary existing tests in `client/core-ts/test/`: `cold-start-db.test.ts`, `coldstart-fanout.test.ts`, `chat-open-perf.test.ts`, `history-perf.test.ts`, `idle-history-focus.test.ts`, and `topic-work.test.ts`.

### What benchmarks cannot simulate -> Production Cloud Trace

Real mobile flash I/O stalls on fragmented large SQLite files, Hermes GC pauses, and heterogeneous multi-station fanout bursts are monitored via:

- **`station.back`** (enriched):
  - Existing: `stillfail.back.away_ms`, `network`, `stream_open`, `opened_ms`, `resumed`, `heard_ms`, `event_ms`, `end` (`event|quiet|again`)
  - Added: `stillfail.back.requests`, `stillfail.back.bytes` (HTTP fanout during wake window), `stillfail.back.path`, `stillfail.back.via`
- **`app.fresh` / `station.fresh`** (1:1 TS `station/fresh.ts` + Pion `cc_station_fresh.pion`, verified by `shared/fixtures/fresh-cases.json`):
  - End-to-end monotonic-clock freshness spans from visible/wake/drop/retry until active workspace stations are `online` and `catching == null` (or `held` / `left` / `timeout` at 120 s), with `online_ms`, `tallied_ms`, `fresh_ms`, `stale_ms`, `tries`, `backoff_ms`, `seldom`, `presumed_off`, and dual-check `frozen` (wall-vs-monotonic drift > 5 s or unhidden sleep wake).
- **`station.first_round`** (1:1 TS `station/first-round.ts` + Pion `station_first_round.pion`): what a station's first round of sync cost, from its stream opening after the device was away (`stillfail.resumed`) until `catching == null` (`stillfail.cut` where a new round or a lost link ended it first). It gives `stillfail.round.{requests,bytes,sent_bytes,unchanged,events_bytes}` and, for each kind answered (`overview`, `marks`, `shared` with `/changed/shared`, `jobs`, `sessions` and `threads` with their `/changed/*`, `changed`, `batch`, `other`), `stillfail.round.<kind>.{requests,bytes,sent_bytes,unchanged}` (`unchanged`: 304). `bytes` are those `http.response.body.size` counts, `sent_bytes` those of `http.request.body.size`. The cloud sums whole rounds' totals as `round_*` client metrics, and cut rounds apart (`round_cut`, `round_cut_bytes`).
- **`app.first_page`**, **`app.first_page_ready`**, **`core.start`**, **`core.flush`**, **`chat.send.e2e`**, **`ui.chat_open`** (`fresh_at_open`).
- **`ui.hang_summary`** is sent where a window crossed a bad-window threshold, and also for an even fifth of the windows a finger moved in (the first and every fifth after, `moved_frames + moved_laid_frames > 0`), quiet or bad alike, marked `stillfail.sampled = true`. Only the sampled ones are an unbiased sample of dragging: read the share of drag frames over 8 ms (120 Hz's frame, `(moved_over_8 + moved_laid_over_8) / (moved_frames + moved_laid_frames)`) from `stillfail.sampled = true` spans alone, never from every `ui.hang_summary`; the cloud's admin aggregates (`hang_windows` and its counts) take a sampled one only where it crossed a threshold.

## Pillar 3: Power & Battery (Idle Wakeups, Pinned Relay Drain, Hot Relays)

| Scenario ID | What it guards | Deterministic CI Budget |
|---|---|---|
| `power.steady_idle_wakeup_budget` | 3 stations over 15 min steady idle (`idle=true`, `hotRelays=2`, 5 relays) stay on `IDLE_TICK_MS` (30s, not 5s), keep 0 pinned endpoints, narrow main relays to `<= 2`, and issue 0 spurious dials | `sim_pings_per_station_min <= 2.3` (network-level baseline 2.19 pings/min, +5% margin), `health_pings_recorded === 1`, `bg_idle_health_uploads === 0`, `telemetry_hot_relays <= 2`, `idle_ticks >= 1`, `pinned_endpoints === 0`, `active_main_relays <= 2`, `spurious_dials === 0` |
| `power.zero_link_zero_timers` | 0-link idle mesh over 30 min adds zero wakeup timers and emits zero spurious `mesh.health` spans | `timer_sleeps <= 30` (1/min `TALLY_EVERY_MS` baseline, +0% margin), `sub_minute_timers === 0`, `spurious_health_spans === 0` |

### What benchmarks cannot simulate -> Production Cloud Trace

Real cellular RRC tail energy, OS wakelocks, SoC thermal throttling (mW/mA), and long-tail "stuck on pinned relay" incidents are monitored with **zero extra wakeup timers** via:

- **`mesh.health`** (`always` sampled, piggybacked on existing `#steer` ticks, `#watch` wakes, and `close()`, at most once per `HEALTH_REPORT_MS = 15 min` when activity is non-zero):
  - `stillfail.window_ms`, `stillfail.stations`, `stillfail.main_links`, `stillfail.pinned_links`, `stillfail.pinned_endpoints`
  - `stillfail.hot_relays`, `stillfail.configured_relays`
  - `stillfail.steer_pings`, `stillfail.idle_ticks`, `stillfail.active_ticks` (detects accidental regression from 30s `IDLE_TICK_MS` to 5s `TICK_MS`)
  - `stillfail.dials`, `stillfail.rebinds`, `stillfail.network_changes`, `stillfail.relay_reconnects`, `stillfail.dead_relays`

## Post-Release Cloud Trace Queries

1. **Android long-background wake failures (`end="quiet"` or `race="neither"`)**:
   - Filter `span.name = "mesh.wake"` + `stillfail.away_ms >= 60000` grouped by `service.version`, `stillfail.reconnect_relays`, `stillfail.dead_relays_cleared`, `stillfail.stuck_preserved`.
   - Correlate with `span.name = "mesh.race"` where `stillfail.wake = true` and `stillfail.race = "neither"` or `stillfail.main_timed_out = true`.
2. **Battery / idle wakeup regressions across releases**:
   - Filter `span.name = "mesh.health"` grouped by `service.version` & `os.type`: watch `steer_pings / (window_ms / 60000) / max(stations, 1)`, `pinned_endpoints > 0` rate, `pinned_links > 0` rate, `active_ticks / (idle_ticks + active_ticks)`, and `dials` / `rebinds` rate.
3. **Wake recovery HTTP fanout bloat**:
   - Filter `span.name = "station.back"` grouped by `service.version`: track p50/p95 of `stillfail.back.requests`, `stillfail.back.bytes`, `stillfail.back.opened_ms`, and `stillfail.back.event_ms`.
4. **Dragging smoothness, unbiased**:
   - Filter `span.name = "ui.hang_summary"` + `stillfail.sampled = true`, grouped by `service.version`, `stillfail.display_hz` and `stillfail.core_kind`: the share of drag frames over 8 ms, `sum(moved_over_8 + moved_laid_over_8) / sum(moved_frames + moved_laid_frames)`, and the share of sampled windows whose own such share is `>= 1%` (`0.01`).
