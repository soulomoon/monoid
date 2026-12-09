# LAN connections behind an outbound firewall

Set `STILLFAIL_MESH_BIND_ADDR=0.0.0.0:4770` in the station service's environment to keep its IPv4 QUIC listener on UDP
port 4770 across restarts. Choose an unused port. The default remains an OS-assigned port. An invalid or occupied
explicit address fails to bind; it does not silently choose another port. The startup `mesh listening` log records
the actual sockets. An IPv4 bind does not disable the separate IPv6 listener: retain the IPv6 firewall policy too.
This setting does not change the loopback HTTP listeners or device authentication.

For a macOS VM whose outbound traffic is blocked by PF, permit incoming LAN traffic to that one UDP port with
`keep state`. Replies can then use that state without granting the VM permission to initiate arbitrary LAN traffic.
For example, adapt the interface, subnet and port to the machine, within its existing firewall anchor:

```pf
pass in quick on en0 inet proto udp from 192.0.2.0/24 to (en0) port 4770 keep state
```

If clients discover the station through mDNS, also allow its announcements and responses. Place these exceptions
after the existing outbound block rule (which must not be `quick`), or otherwise integrate them into the policy:

```pf
pass out quick on en0 inet proto udp from (en0) port 5353 to 224.0.0.251 port 5353 keep state
pass out quick on en0 inet proto udp from (en0) port 5353 to 192.0.2.0/24 port 5353 keep state
```

These are packet restrictions, not process authentication. Any process able to bind these local ports can use their
exceptions. mDNS publishes discovery information to the LAN; it does not grant access to station data. Clients on
another subnet need a separate discovery mechanism or an explicitly configured address. Inbound-only QUIC permits
a LAN client to initiate a connection, but does not promise that all peer-initiated hole-punching paths will work.
Keep the existing outbound default block and relay/proxy exceptions; do not allow the whole LAN or public UDP range.

A station publishes which relays it is on to the Mainline DHT, and devices look it up there. Where a company's filter
marks the DHT as risky (its bootstrap names, such as `router.bittorrent.com`, or BitTorrent UDP traffic), set
`STILLFAIL_NO_DHT=1` in the station service's environment: the station then neither publishes to the DHT nor looks
stations up there, and mDNS stays on. Devices still reach it through still.fail's relays; one that fell back to
iroh's public relays (none of still.fail's answering) is found only through the DHT, so it is not found then.

Back up the anchor, validate with `pfctl -nf`, and reload only the affected anchor. Do not flush unrelated states.
Verify a real QUIC stream from a second LAN machine reports a direct path, then repeat after a station restart.
Also verify that arbitrary LAN connections and unapproved public TCP/UDP destinations remain blocked and that the
existing relay and proxy still work. Restore the saved anchor if validation fails.

# Marking the mesh's packets (DSCP)

Set `STILLFAIL_MESH_DSCP=<1–63>` (a Monoid Machine's station image sets `43`) to mark every iroh and Monoid Hub packet
of the station with that DSCP: its QUIC and Mainline DHT datagrams, its connections to the relays (the TCP dial, its
first SYN included, and the relays' UDP way), and its outbound WebSocket connection to Monoid Hub (the TCP dial, its
first SYN included). `stillfail-rescue` honors the same `STILLFAIL_MESH_DSCP` variable for its iroh QUIC and relay TCP
traffic. Because `stillfail-rescue` runs as its own OS service (`stillfail-rescue.service` on Linux,
`fail.still.rescue` on macOS), it does not inherit a `stillfail-station.service` drop-in, so configure
`STILLFAIL_MESH_DSCP` in `stillfail-rescue`'s own service environment as well.
A router that expects the mark can then send them their own way, e.g. a Monoid Machine's `edge` lets them past its proxy
and clears the mark on the way out. Unset, nothing is marked. A value outside 1–63, or one on a system where packets
cannot be marked (Linux and macOS can), fails the bind and refuses to open the Hub connection; it is never silently
ignored. It is read when the station starts, so a change needs the station's service restarted, as for
`STILLFAIL_MESH_BIND_ADDR`.

Set it only for a router that expects it. Any network that honours DSCP (a provider's, an office's QoS) may queue,
reprioritise, re-mark or drop marked packets differently from the rest. The station's other traffic (still.fail cloud,
including Hub JWT requests to `POST /v1/stations/hub/token`, DNS lookups including Hub hostnames, and the relays' HTTPS
latency probes) is not marked.
