# still.fail's relay and TCP entry on L4ES

still.fail runs two of its own services as L4ES managed sandbox services: regional iroh **relays** (the cloud lists
their public endpoints for clients) and an optional fixed-backend **TCP entry** (HAProxy passing TLS bytes through to
`app.still.fail:443`, the caller's TLS session kept end to end). Monoid builds both system images here and registers
them as **custom images** (L4ES DESIGN §27) of the L4ES workspace the services run in. L4ES itself keeps nothing of
still.fail's. The station's image is built the same way (`station/l4es/`), and the shared steps are in
`scripts/l4es-image.sh`.

- `mk-relay.sh`: Debian 13 with certbot, the pinned iroh-relay that `.github/workflows/relay.yml` publishes, the load
  reporter `cloud/relay-load.sh`, and the `stillfail-relay*` units and start script here.
- `mk-entry.sh`: Debian 13 with HAProxy (`stillfail-entry.cfg`, restarted by `stillfail-entry-restart.conf`).
- `test_relay.py`: the start script's rendering and endpoint resolution, its rate bounds, the load wrapper's secret
  handling and the builder's units (`python3 cloud/l4es/test_relay.py`, run by `scripts/check.sh` when these change).

Both change rarely, so they are built and registered by hand. No CI job publishes them. Relays and entries already
registered and running keep their images until you update them as below.

## Build and publish an image

On a Debian 13 amd64 host with sudo, mmdebstrap, curl, zstd, erofs-utils and cryptsetup-bin (veritysetup):

```sh
cloud/l4es/mk-relay.sh /tmp/relay-image      # or: cloud/l4es/mk-entry.sh /tmp/entry-image
```

This writes `monoid-relay-<sha256>.erofs.zst` and `monoid-relay.json`: `{file, sha256, verity: {root_hash, salt,
data_blocks}}`. To keep the packages of an earlier relay image, pass its EROFS as the second argument (decompressed,
its verity tree cut off at `data_blocks × 4096` bytes). Only the units, start script, reporter and relay binary are
installed again.

Put it in the releases bucket under its content address, where L4ES's nodes fetch it from
`https://app.still.fail/releases/l4es/…` (a `CLOUDFLARE_API_TOKEN` with R2 write access to the bucket, and the AWS CLI):

```sh
node scripts/l4es-image-put.ts /tmp/relay-image monoid-relay     # --dry-run first to see what it puts
```

## Register it in the services' L4ES workspace

As a member of the L4ES workspace that runs the services, add the image under its name (§27.5; at most 5 live custom
images in a workspace). L4ES refuses a name already taken (409), so remove the earlier image of that name first: a
soft delete, which sandboxes already on it keep running.

```sh
m=/tmp/relay-image/monoid-relay.json
ssh _.WS@l4es.afk.surf image rm monoid-relay        # only when one is there already
ssh _.WS@l4es.afk.surf image add monoid-relay "https://app.still.fail/releases/$(jq -r .file $m)" \
  "$(jq -r .sha256 $m)" "$(jq -r .verity.root_hash $m)" "$(jq -r .verity.salt $m)" "$(jq -r .verity.data_blocks $m)"
```

Or over the API (`web_api.gleam`): `DELETE /api/workspaces/WS/images/monoid-relay`, then
`POST /api/workspaces/WS/images` with `{name, url, sha256, verity: {root_hash, salt, data_blocks}}` (`verity` is the
optional descriptor `images.verity_decoder` reads), or the web UI's System images page. The node fetches the image as
a sandbox first needs it and refuses one whose digest, size or verity tree does not match.

A sandbox's or service's `image` is resolved in its workspace (`images.resolve`): a live custom image of that name
first, else an operator image of that id. So `monoid-relay` names the workspace's image, while a service still on an
operator image id from before keeps it.

## Configure and check a relay

Change one relay at a time, through the L4ES service that runs it (`sbx_cp service get|update|start|stop WORKSPACE
NAME`, L4ES's managed services). A service can move to another node and get a new public address: check the running
service's `endpoints` before you publish its address.

1. Record the service's image, labels, public address and port mappings.
2. Choose a node with direct public IPv4 ingress. Map TCP port 80 to guest port 80 for ACME HTTP-01, and the public
   relay port to guest port 443.
3. `stillfail-relay-start` derives the public IPv4 address and listen port from the platform's `SBX_ENDPOINTS`
   (`target=443`, and it checks that `80->80` is exposed). `RELAY_PUBLIC_IP` is a fallback only for environments
   without `SBX_ENDPOINTS`. If the cloud lists the relay by DNS name, set `RELAY_HOSTNAME` to that name.
4. Set `RELAY_ACCESS` to `observe` during rollout and `RELAY_TOKEN_KEYS` to the target cloud's comma-separated Ed25519
   public `x` values. The default access mode is `off`; `observe` and `enforce` both need `RELAY_TOKEN_KEYS`.
5. Load reporting and endpoint moves (monoid cloud):
   - The image carries `stillfail-relay-load.{service,timer}` (`/usr/libexec/stillfail/relay-load`, which is
     `cloud/relay-load.sh`, and `relay-load-run`). With no `/run/sbx/secrets/RELAY_SECRET` (a standalone relay) the
     timer does nothing and asks the cloud nothing.
   - To enroll a relay or rotate its secret, mint a one-time enroll token in the cloud and run
     `POST /v1/relays/enroll` (`cloud/relay-enroll.sh`) from an operator machine to obtain `RELAY_SECRET`.
   - Keep `RELAY_SECRET` in the service's `secrets`, never on the guest's disk. A service spec's `secrets` replaces the
     whole set (leaving it out keeps it), so include the others when you update it. Set `RELAY_CLOUD` in `env` only
     for another cloud (a strict `https://<host>[:<port>]` origin; `https://app.still.fail` by default).
   - Order for a relay already running: deploy the cloud first; stop the service and wait for the node to confirm,
     then set the new image (`image: "monoid-relay"`) and `secrets.RELAY_SECRET`, keeping its data disk; start it and
     check that load samples arrive.
   - A row listed by DNS name (`RELAY_HOSTNAME`) keeps its URL across node moves (update DNS to the new node; no
     `move_to`, which non-IP URLs refuse). A bare-IP row may get `move_to` (comma-separated allowed ingress IPv4 or
     `IPv4:port`) through `POST /v1/admin/relays/put` once its reports are clean. Include its own address to let it
     move back, and add a new ingress IP before migrating to it. With `move_to` set, the cloud needs
     `x-stillfail-relay-now` and `cf-connecting-ip` equal to the declared host on every report.
   - On a guest upgraded from manual timers, remove them once the built-in one reports:
     `systemctl disable --now relay-load.timer; rm -f /etc/systemd/system/relay-load.{timer,service}
     /usr/local/bin/relay-load /etc/iroh-relay/load.env; systemctl daemon-reload`.
6. Stop the service and wait for the node to confirm before you change its image or boot configuration. Keep its data
   disk, which holds the ACME account and TLS keys.
7. Start it. Check the endpoint, certificate, relay process and load samples before you move to the next relay.
8. From an external network, verify TLS and the `/relay` WebSocket upgrade, and connect with a client.
9. Check the token counters before you set `RELAY_ACCESS=enforce`.

Per-client ingress is limited by iroh-relay's `[limits.client.rx]`: `RELAY_CLIENT_RX_BYTES_PER_SECOND` (default
`4194304`, at least `10`: tokens refill every 100 ms in whole bytes) and `RELAY_CLIENT_RX_MAX_BURST_BYTES` (default
`8388608`, at least `1`). QUIC address discovery (UDP `7842`) stays off: L4ES `expose` forwards TCP only.

Certbot checks for renewal twice a day (from `/run/stillfail-relay.env`, written at start), and the relay reloads its
certificate every 24 hours without closing connections. On a move to another node, the service gets a certificate for
the new `SBX_ENDPOINTS` address and moves its cloud registration once the old URL has been quiet for 150 seconds
(within its `move_to`). If a node's public IP changes without a restart, restart the service there so `SBX_ENDPOINTS`
and the certificate follow (the cloud's source-IP check shows the mismatch as missing samples).

## The TCP entry

Run it as a service whose image is `monoid-entry`, exposing a public port to guest port 443, for example
`{"name":"regional-entry","image":"monoid-entry","labels":["eu"],"vcpus":1,"mem_mib":256,"expose":[{"listen":24443,"target":443}]}`.
It needs a node with direct public IPv4 ingress. A new node gives it a new address, which clients find through the
cloud.

## Recover

| Symptom | Action |
| --- | --- |
| The image download fails (HTTP 404, digest mismatch) | Check the workspace's image record (`ssh _.WS@host image`). Put the same file again under its address, or build, put and register a new one and point the service at it. Keep the data disk. |
| The sandbox runs but the relay is unreachable | Check the node's public port mappings, the TLS certificate and the guest's relay process, from outside the node. |
| Clients connect but the cloud shows no load samples | Check the relay's enrollment and the reporter's target cloud. Keep enrollment and reporting credentials out of logs. |
| A stop after an L4ES database restore stays in `stopping` | That is L4ES's to reconcile (its GKE recovery procedure); wait for the node's stop acknowledgment before changing the service. |
