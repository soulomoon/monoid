# `stillfail-rescue` Initiator Direct-Dial Fallback — Security Threat Model & Design

> Status: Wave 1.5 (`W1-C2`, R2) · Baseline: `AFK-surf/monoid` `origin/main` (post-`W1-C1` #9376 & `W2-A'` #9388)  
> Scope: `station/native/rescue` (Rust), `station/src/rescue/{trust,client}.ts` + `station/src/jobs/remote.ts` (Node), `pion/station-main/packages/station_cloud/src/{rescue_trust,rescue_wire}.pion` + `pion/station-host/` (Pion)

## 1. Purpose & Non-Goals

`stillfail-rescue` is a failure-domain-isolated remote-execution rescue daemon (`stillfail/rescue/1`) that runs independently of the main station process and communicates over iroh QUIC. Normally, an initiating station dials the target's `rescueId` through workspace-configured iroh relays (DERP).

When relays are unreachable, partitioned, or severely degraded while the target `stillfail-rescue` daemon is reachable over direct UDP (LAN/VPN/routable WAN), **Initiator Direct-Dial Fallback** supplies cryptographically endorsed, strictly filtered rescue UDP candidates alongside workspace relays in a **single concurrent `iroh` `connect()` call**, without weakening any cryptographic, isolation, or audit guarantee.

### Explicit Non-Goals
- **No new listening ports / zero external ingress**: `stillfail-rescue` continues to bind only its outbound ephemeral UDP iroh endpoint. No TCP, HTTP, SSH, or static bind-address listener is added.
- **No modification to `station/native/mesh/src/lib.rs`**: Uses existing `iroh` `Addr.ips` / `EndpointAddr` transport hints and existing `stillfail/rescue/1` wire framing (`proto.rs`).
- **No trust elevation of IP addresses**: Direct `ip:port` candidates are strictly **routing hints**, never authentication anchors.

---

## 2. Trust Anchors & Cryptographic Identity (`binding v1` & `binding v2`)

1. **Workspace Roster & Fail-Closed Target Resolution**:
   - The initiator resolves the target station strictly inside the caller's workspace roster (`resolveRescueTarget` / `resolve_verified_rescue_target`).
   - Self, task-only `rig` stations, safe-mode `unprotected` peers, and foreign workspaces are refused before any network I/O.
2. **Rescue-Owned Direct Address Source (Never Mixing Main Station Ports)**:
   - On startup after binding its own ephemeral UDP socket (and dynamically whenever `endpoint.watch_addr()` reports an address change, including becoming empty), `stillfail-rescue` filters its local `endpoint.addr().ip_addrs()` via `validate_direct_candidates` and atomically writes `<data>/rescue/direct_addrs.json` (`0600`, `{"v":1,"rescueId":"<64-hex>","writtenAtMs":<unix_ms>,"addrs":[...]}`).
   - The co-located main station (Node `readOwnRescueBinding` / Pion `rescue_attach_describe_binding`) reads `<data>/rescue/node_id` and `<data>/rescue/direct_addrs.json` (rejecting symlinks, oversized files, missing/non-positive `writtenAtMs`, and mismatched `rescueId`) and never substitutes its own main-station UDP sockets.
3. **Domain-Separated Ed25519 Binding (`v1` + backward-compatible `v2`)**:
   - **`v1` (always emitted & accepted for backward compatibility)**:
     - Payload: `"stillfail-rescue-bind-v1\0" || stationId || rescueId`
     - `describe` fields: `rescueId`, `rescueBindSig`
   - **`v2` (emitted alongside `v1` when non-expired validated direct addresses exist)**:
     - Payload: `"stillfail-rescue-bind-v2\0" || stationId || rescueId || "\0" || canonicalAddrsCsv || "\0" || expiryMsDecimal`
     - `canonicalAddrsCsv`: RFC 5952 lowercase canonical IPv6 / decimal IPv4 `ip:port` strings (filtered, deduped, truncated to `<= 4`), joined by `","`.
     - `expiryMs`: anchored to `writtenAtMs + 24h` (`86_400_000 ms`) so stale `direct_addrs.json` snapshots can never be infinitely renewed across `describe` calls and unchanged snapshots produce stable signatures (zero `peers.json` write churn).
     - `describe` fields: `rescueDirectAddrs`, `rescueDirectExpiryMs`, `rescueBindV2Sig`.
   - Old stations ignore unknown `rescueDirect*`/`rescueBindV2Sig` fields and verify `v1` seamlessly. New stations verify `v1` (fail-closed) and, when `v2` fields are present, verify `v2` signature + `nowMs <= expiryMs` + candidate filter on `describe` ingest, on `peers.json` reload (`load(nowMs)` / `from_json(raw, now_ms)`), and again at dial resolution time (`resolveRescueTarget` / `resolve_verified_rescue_target`, which accepts direct candidates **exclusively** from verified `binding v2`). Invalid or expired `v2` fields drop `directAddrs` cleanly while preserving `v1` relay rescue.
4. **End-to-End Mutual QUIC / TLS 1.3 Authentication**:
   - Every rescue connection uses iroh QUIC/TLS 1.3 with ALPN `stillfail/rescue/1`, cryptographically verifying that the responder possesses the Ed25519 private key for `verified_rescue_id`.
   - **Defense-in-depth pre-`openBi` identity check**: Both Node (`dialRescueOnce`) and Pion (BOTH front `rescue_connect` via `verify_front_rescue_connect_reply` in `daemon_core_front_ctrl.pion` and native direct `iroh.connect` in `DaemonLoop::on_rescue_connect_done` (`daemon_core_mesh_done.pion`) via synchronous `shell_sync_json("conn.remoteId", ...)` + `verify_direct_rescue_before_open_bi`) verify `remoteId == verified_rescue_id` **before** opening any bidirectional stream, closing with code `403` (`"rescue-id-mismatch"`) on mismatch.
   - On the responder (`station/native/rescue/src/mesh.rs`), `TrustStore::admit(&remote_id)` is checked on connection accept **and re-checked on every incoming stream**, refusing self, `rig: true` workspaces, and unauthorized peers regardless of transport path.

---

## 3. Single-Connect Concurrent Racing (No Relay Budget Haircut)

- Initiators make **one** `endpoint.connect` / `front.connect` call per rescue RPC, passing **both** merged workspace `relays` (with `disabledRelays`, plus `meshScope` passthrough in Node's low-level `dialRescueOnce`) **and** verified, filtered `ips` (`<= 4`), using **100% of `W1-C1`'s `connectMs` budget** (`<= 10_000 ms`).
- iroh QUIC natively races relay and direct UDP paths concurrently under the same Ed25519 `EndpointId` handshake, avoiding any artificial 60%/40% relay timeout haircut on slow cross-border cold dials and eliminating two-phase state-machine / late-callback races.
- Node uses monotonic time (`performance.now()`) for all connect/exec deadlines and explicitly closes any late-arriving connection (`conn.close(0, "too late")`) if `connect` resolves after `connectMs` timeout (matching Pion's `"too late"` close), preventing connection-slot exhaustion on the responder (`MAX_ACTIVE_CONNS = 32`).
- Note on iroh hole-punching: once a relay path succeeds, iroh's own NAT traversal may exchange signed endpoint addresses with the already-authenticated peer over the encrypted connection. Our candidate filter strictly governs the **unauthenticated pre-handshake `ips` hints** passed into `connect()`.

---

## 4. Threat Model & Mitigations

### T1. Active MITM / IP Hijacking / Stale NAT Port Reuse
- **Mitigation**: Direct hints are always paired with `EndpointId == verified rescueId` in iroh QUIC/TLS 1.3; mismatched keys fail the TLS 1.3 handshake before any stream opens, backed by pre-`openBi` `remoteId` assertion (`403` close on mismatch) in both Node and Pion.

### T2. SSRF, Cloud Metadata Probing & UDP Amplification
- **Mitigation**: Identical fail-closed `validate_direct_dial_candidates` in Rust (`direct.rs`), Node (`trust.ts`), and Pion (`rescue_trust.pion`) runs before signing, caching, and dialing:
  1. **Filter -> Dedupe -> Truncate to `MAX_DIRECT_CANDIDATES = 4`** (scanning at most 64 raw entries): multi-homed hosts with >4 NICs or one link-local address never poison valid candidates.
  2. **Strict literal `IP:port` syntax**: canonical decimal IPv4 (`a.b.c.d:port`, no leading zeros/octal/hex/integer) or bracketed IPv6 (`[addr]:port`, no embedded dotted IPv4 like `[2001:db8::192.0.2.1]:4433`, no `%` zone IDs, no hostnames/URLs/whitespace/control chars), normalized to RFC 5952 lowercase.
  3. **Port range `1024..=65535`**: rejects port `0` and privileged UDP ports `1..=1023`.
  4. **Blocked IP ranges**:
     - Unspecified: `0.0.0.0/8`, `::/128`.
     - Loopback: `127.0.0.0/8`, `::1/128` (rejected by default; allowed only under explicit test-only `allow_loopback: true`).
     - Link-local & cloud metadata: `169.254.0.0/16` (AWS/GCP/Azure IMDS), `100.100.100.200/32` (Alibaba Cloud metadata), `fe80::/10`, `fd00:ec2::254/128` (AWS IPv6 IMDS).
     - Translation/tunnel/reserved/fake-IP: `198.18.0.0/15` (benchmarking/fake-IP), `224.0.0.0/4`, `240.0.0.0/4`, `ff00::/8`, `::ffff:0:0/96`, `::/96`, `::ffff:0:0:0/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `2002::/16` (6to4), `2001::/32` (Teredo), `fec0::/10` (site-local).
  5. **Allowed routable ranges**: Global unicast IPv4/IPv6, RFC 1918 LAN (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), Tailscale/CGNAT (`100.64.0.0/10` excluding `100.100.100.200/32`), and IPv6 ULA (`fc00::/7` excluding `fd00:ec2::254/128`).
  6. When explicit empty relays (`relays: []`) are paired with all-rejected `ips`, initiators fail closed before `connect()` with zero outbound packets.

### T3. Cross-Workspace Isolation & Honest Path Auditing
- Responder `stillfail-rescue` enforces identical `TrustStore::admit` (connect + per-stream) and rate-limited rejection auditing regardless of transport path.
- `audit.log` (`0600`, 2 × 5 MiB cap) records `path: "direct" | "relay" | "unknown"` using the exact `chosen_way` algorithm from `station/native/mesh/src/lib.rs` (returning `"unknown"` when multiple mixed paths have no selected path and zero tx datagrams), alongside existing audit fields (`tsMs`, `remoteId`, `workspace`, `admitted`, `op`, `summary`, `reason`, `ok`, `exitCode`, `ms`, `error`) without logging secrets or tokens.
- Initiators record the real observed `conn.via()` (`"direct" | "relay" | "unknown"`).

---

## 5. Hard Security Invariants (Audit Checklist)

| # | Invariant | Enforced In |
|---|---|---|
| I1 | Direct hints come only from `stillfail-rescue`'s own `<data>/rescue/direct_addrs.json`, signed under Ed25519 `binding v2` with 24h expiry, verified on ingest/reload/resolve. | `identity.rs`, `trust.ts`, `rescue_trust.pion`, `daemon_rescue.pion` |
| I2 | Every dial authenticates `EndpointId == verified rescueId` via iroh QUIC/TLS 1.3 AND enforces pre-`openBi` `remoteId` equality (`403` close on mismatch) in both Node and Pion (front + direct). | `client.ts`, `daemon_rescue_dial.pion`, `daemon_core_front_ctrl.pion`, `daemon_core_mesh_done.pion` |
| I3 | Single concurrent `connect()` preserves 100% of `W1-C1` `connectMs` budget, preserves `meshScope`/`disabledRelays`, uses monotonic deadlines, and closes late-arriving connections. | `client.ts`, `daemon_core_outbound.pion` (`DaemonLoop::dial_rescue_once_impl`), `daemon_core_mesh_done.pion` |
| I4 | Identical Rust/Node/Pion filter blocks all metadata, unspecified, loopback (default), NAT64, 6to4, Teredo, site-local, IPv4-mapped/compat/translated IPv6, embedded dotted IPv6, fake-IP, multicast/broadcast, hostnames, and ports `< 1024`, applying filter->dedupe->truncate(4). | `direct.rs`, `trust.ts`, `rescue_trust.pion` |
| I5 | Responder enforces `TrustStore::admit` on connect + every stream and logs `path` via `chosen_way` (`"direct" \| "relay" \| "unknown"`) with zero secrets. | `mesh.rs`, `audit.rs` |
| I6 | Zero changes to `station/native/mesh/src/lib.rs` and zero new listening ports; `binding v1` stations remain 100% backward-compatible. | Repo diff |
