#!/bin/sh
set -eu
# The Worker bounds public relay resource use independently of cloud accounts.
# This process only accepts internal connections from that Worker.
# RELAY_ACCESS (the Worker's, relay-worker.ts relayAccess): `off` lets anyone in; `observe` lets anyone in and counts
# who carries a valid relay token (metrics access_token_*); `enforce` lets in only those. A token is the cloud's
# (grants.ts signRelayToken), signed by one of RELAY_TOKEN_KEYS for the endpoint the handshake proved, which the
# Worker passes on as `Authorization: Bearer`.
# (before any table: a top-level key, or a table of its own)
access='access = "everyone"'
case "${RELAY_ACCESS:-off}" in
  observe|enforce)
    if [ -n "${RELAY_TOKEN_KEYS:-}" ]; then
      keys=$(printf '%s' "$RELAY_TOKEN_KEYS" | tr -cd 'A-Za-z0-9_,-' | sed 's/[^,][^,]*/"&"/g; s/,/, /g')
      enforce=false
      [ "$RELAY_ACCESS" = enforce ] && enforce=true
      access=$(printf '[access.signed_token]\nkeys = [%s]\nissuer = "stillfail-cloud"\ntyp = "stillfail-relay+jwt"\nenforce = %s' "$keys" "$enforce")
    fi
    ;;
esac
cat > /tmp/relay.toml <<CONF
enable_relay = true
http_bind_addr = "0.0.0.0:8080"
# Worker container only accepts internal HTTP from relay-worker.ts (no TLS or UDP 7842 ingress);
# standalone relays with TLS + UDP 7842 should enable QAD (docs/operations.md).
enable_quic_addr_discovery = false
enable_metrics = true
metrics_bind_addr = "0.0.0.0:9090"
$access
[limits.client.rx]
bytes_per_second = 4194304
max_burst_bytes = 8388608
CONF
exec /usr/local/bin/iroh-relay --config-path /tmp/relay.toml
