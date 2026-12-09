# host_devices

Self-contained flat 2-layer Actor/CSP package for ADB / Phone sharing, local process/session gating, async streaming `phone_send`, and Rig device tunnels / `GET /rigs` / `station_use` / `POST /mode`.

## Architecture & Invariants

- **Single serial actor**: `DevicesService` runs one OS thread (`DevicesActor`) owning a typed `host_runtime::Mailbox[DeviceCommand]`, its `sqlite_ffi::Db` connection, active phone shares, grant doors, and rig state. Long-lived TCP tunnels and `phone_send` file transfers run on scoped worker threads connected by `host_runtime::Stream`, `host_runtime::io_copy_duplex`, and `host_runtime::CancelToken`, never blocking the actor loop.
- **FIN half-close & transport-layer retirement**: A phone `op: "share"` client that writes its `head.adb` NDJSON line and immediately calls `shutdown(SHUT_WR)` stays online, binds a real local loopback ADB listener (`PhoneTransport` + `phone_port_owner`), and continues receiving `AdbStateEvent` lines until explicitly unshared, revoked, cancelled, or retired by an explicit transport-layer close / application code 0 callback (`notify_phone_transport_closed`).
- **Fail-closed authorization & 4-tuple gating**: SQLite, JSON decode, or required OS probe errors reject the connection. Match the reverse TCP 4-tuple by address family, addresses, and ports using Linux `/proc/net/tcp{,6}`, macOS `libproc`, or Windows `GetExtendedTcpTable`. Match the resulting PID against `jobs(session_key, pgid)`, runner PIDs, and the canonical workspace path. Windows uses job leader PIDs, checks parent creation time to reject PID reuse, and reads the process CWD from the PEB when available. `phone_port_owner` checks all live grants of `owner_email` across all workspaces and rejects unauthorized callers when another workspace holds a live grant.
- **Irreversible atomic approvals & 1h idle expiry**: Phone grant and `station_use` decisions update `adb_requests`/`rig_requests` with `WHERE status = 'pending'` (verifying `changes() == 1`) and insert into `closed_cards` inside a single `BEGIN IMMEDIATE ... COMMIT` SQLite transaction. `GrantScope::Idle` expires after 1 hour (`3600000 ms`) of inactivity.
- **Cryptographic Rig authorization & Node persistence alignment (`rig_auth.pion`, `rig_cloud.pion`)**: Rigs are partitioned strictly by `(workspace, station)` (`rig_map_key`). `sync_rigs_from_cloud_json` loads Node `<data>/mesh/cloud.json` (`rig` + `joined[].rig`) and `<data>/rig/grants.json` (Ed25519-signed `devices` defaulting to `open: false` with signed serial `baud`, signed `settings`/`deviceSettings`, `scopedGrants`/`scopedRevoked`/`scopedReleased` + uncovered legacy `revoked`), rebuilding snapshot state from empty on every reload (including atomic file hot-reload without roster change, backfilling newer SQLite `usedAt` into `<data>/rig/grants.json` for Node handover) and cutting active tunnels immediately on workspace leave, revocation, target change, or grant expiry (`sweep_expired_rig_tunnels`). Rig access is granted only from Ed25519-verified `SignedRigGrant` records bound to the owner's verified personal lock chain (`stillfail-lock/1`, `stillfail-rig-grant/1\0 || sha256(canonical(body))`), workspace, and rig ID (or signed `rig.open` / `device.open`), never raw unsigned DB rows; `rig_grant_usage` persists `(workspace, request_id)` renewals across restarts (with one-time open-time migration of legacy bare `request_id` rows only when `rig_requests` uniquely identifies their owner workspace, and zero bare read fallback) and writes back `usedAt` to `<data>/rig/grants.json`. `probe_rig_tunnel` checks authorization with `touch = false` and `for_dial = false` (zero dial, never renewing `last-used`, compatible with non-TCP devices such as ADB serials, serial ports, AirPlay, and Android TV); `OpenRigDeviceTunnel` dispatches strictly by `device.kind` (`tcp` -> `host:port`/`[ipv6]:port`, `adb` -> `127.0.0.1:<ANDROID_ADB_SERVER_PORT|5037>`, `serial` -> POSIX `stty raw -echo <baud>` + PTY/serial fd, `airplay` -> private HTTP control server with active-stream cancellation tracking in `rig_tunnels`, `android_tv` -> 4-byte HTTP / isolated-ADB demux server with active-stream cancellation tracking in `rig_tunnels`), preserves signed `model`/`protocols`/`paired` metadata (bumping `spec_version` and cutting active tunnels on protocol changes), records `CommandKind::Device`, and re-checks remaining live grants on partial revocations.
- **Whole-station device tunnels**: Read Node's live SQLite `devices` by authenticated workspace and device id. Task-only workspaces use signed rig authorization. TCP and ADB targets use the station's literal-address guard and the plane's live port reservations, including its gateway and active forwards. The duplex worker checks loopback reservations before and after connecting. Mesh peer revocation closes the stream. AirPlay and Android TV control use a private HTTP socket. An Android TV stream with ADB enabled uses the first four bytes to distinguish raw ADB from HTTP. Its private ADB server (Unix socket, or loopback port on Windows) connects the authorized TV before accepting the stream. Its smartsocket only accepts a version query or requests bound to that serial, and checks the device service before releasing the byte stream. Pairing and commands use the station device key directory. Never use the machine’s USB ADB server or start a device-control TCP listener. Remote v2 checks the PIN against both TLS keys and keeps the paired fingerprint with the encrypted client identity.
- **Deterministic codecs (all files <= 800 lines)**: Protocol structs are split across 5 sub-packages under `proto/{adb_proto,grant_proto,rig_proto,rig_signed_proto,rig_use_proto}/`, each verified by `pion/tools/codecgen` (`codecgen check` reports zero drift and every generated `schema_codec_gen.pion` is <= 800 lines).

## Verification

Use the toolchain locked in `pion/station-host/pion.lock`.

```sh
for p in adb_proto adb_wire_proto grant_proto rig_proto rig_signed_proto rig_use_proto; do
  "$PIONC" run pion/tools/codecgen -- check \
    --pkg "pion/station-host/host_devices/proto/$p" \
    --out "pion/station-host/host_devices/proto/$p/src/schema_codec_gen.pion" \
    --pionc "$PIONC"
  "$PIONC" fmt --check "pion/station-host/host_devices/proto/$p"
done
cc -std=c11 -O2 -Wall -Wextra -Werror -fsyntax-only pion/station-host/host_devices/native/devices_os.c
"$PIONC" fmt --check pion/station-host/host_devices
"$PIONC" fmt --check pion/station-host/host_devices/tests/integration
"$PIONC" fmt --check pion/station-host/host_devices/tests/rig_interop_check
"$PIONC" check --json pion/station-host/host_devices
"$PIONC" check --json pion/station-host/host_devices/tests/integration
"$PIONC" check --json pion/station-host/host_devices/tests/rig_interop_check
"$PIONC" test --json pion/station-host/host_devices
PIONC="$PIONC" node pion/station-host/host_devices/tests/node_rig_interop.mjs
"$PIONC" run pion/station-host/host_devices/tests/integration
```
