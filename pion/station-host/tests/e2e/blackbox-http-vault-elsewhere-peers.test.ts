// Black-box parity of station/test/vault-elsewhere.test.ts (vault-elsewhere-stations.ts' cedar): secrets.ts `heard`
// and `#runOn` against stations of w1 the test plays on loopback iroh. Only the station a command was sent to says how
// it ended or renews it, its use renewing the idle grant here; one from before timed grants is asked to update; a
// command sent with a secret that holds no value is refused as heard. The same Node test's other cases:
// blackbox-http-vault-elsewhere.test.ts, blackbox-http-vault-elsewhere-back.test.ts,
// blackbox-http-vault-elsewhere-isolation.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { makeGrantKeysAndSigner } from "./member-door.ts";
import { Cloud } from "../../../../station/src/cloud/state.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, peerCall, servePeer } from "../../../../station/src/mesh/peer.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip, cloudJson } from "./fault-replica-retire-harness.ts";
import { chatOn, profile, TOKEN } from "./vault-elsewhere-stations.ts";

setupRetireHarness();

/// A station of w1 the test plays on loopback iroh (secrets.ts' peer side): it answers what cedar asks it with `answer`
/// and asks cedar (`ask`) as that station.
async function fakeStation(name: string, answer: (request: any) => unknown) {
  const ep = await loadAddon([process.env.STILLFAIL_MESH_NATIVE!]).bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [PEER_BYTES_ALPN, PEER_ALPN], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const sock = ep.sockets().find((x: string) => x.startsWith("127.0.0.1:"))!;
  const peers: { id: string; name: string; ips: string[] }[] = [];
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "w1", workspace_name: "团队", name, station: ep.id(), peers, revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    relays: () => [],
  });
  const conns: Connection[] = [];
  void (async () => {
    for (;;) {
      const conn = await ep.accept();
      if (!conn) return;
      conns.push(conn);
      // (a station is described as it is named: station_list, and where secret_use's `station` is)
      void servePeer(conn, cloud, { handle: async (_ws: string, _peer: string, req: any) => (req.method === "describe" ? { protocol: 1, version: "0.1.99", tasks: false, peerPool: true } : answer(req)) } as any).catch(() => {});
    }
  })();
  const call = peerCall(ep, cloud, (id) => ({ id, ips: peers.find((p) => p.id === id)?.ips ?? [] }));
  const ask = (station: string, request: Record<string, unknown>) => call(station, "w1", { workspace: "w1", ...request }) as Promise<any>;
  const close = async () => {
    call.close?.();
    for (const c of conns) c.close(0, "");
    await ep.close();
  };
  return { id: ep.id() as string, name, ips: [sock], peers, ask, close };
}

// secrets.ts `heard` and `#runOn` against stations the test plays: elm, the station a timed grant's commands run on
// (one from before timed grants at first), and rogue, another station of the workspace. Only the station a command
// was sent to says how it ended or renews it; that station's use renews the idle grant here; a command sent with a
// secret that holds no value is refused as it is heard.
test("blackbox: only the station a command was sent to says how it ended; one from before is asked to update; its use renews an idle grant", { skip, timeout: 120_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  let elmOld = true;
  let sent: (request: any) => void = () => {};
  const elm = await fakeStation("elm", (req) => {
    if (req.method === "vault.capabilities") {
      if (elmOld) throw new Error("unknown method vault.capabilities");
      return { timeouts: true };
    }
    if (req.method === "vault.run") { sent(req); return { started: true }; }
    throw new Error(`unknown method ${req.method}`);
  });
  const rogue = await fakeStation("rogue", (req) => { throw new Error(`unknown method ${req.method}`); });
  const a = stationDir({ language: "zh", profiles: [profile], connects: [] });
  const peers = [{ id: a.id, name: "cedar", ips: [] as string[] }, { id: elm.id, name: "elm", ips: elm.ips }, { id: rogue.id, name: "rogue", ips: rogue.ips }];
  for (const f of [elm, rogue]) f.peers.push(peers[0]!);
  const p = await plane(() => ({ workspace: "w1", workspace_name: "团队", name: "cedar", peers, grant_keys: grantKeys }));
  cloudJson(a.data, { origin: p.origin, id: a.id, name: "cedar", peers, grantKeys });
  const cedar = await launch(a.data, a.app, { PATH: binOf("cedar-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "cedar", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  let s: Awaited<ReturnType<typeof chatOn>> | null = null;
  try {
    const port = await given("cedar's mesh listening", () => cedar.meshPort(), cedar.err);
    peers[0]!.ips = [`127.0.0.1:${port}`];
    p.push();
    await given("cedar online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, cedar.err);
    s = await chatOn(cedar, a.id, a.data, signMemberJwt);
    await s.keepToken();
    const id = await s.granted({ command: "true", station: "elm" }, true);
    const run = () => s!.mcp("secret_run", { grant: id, command: 'echo "token=$ROUTER_TOKEN"' });

    // A station from before timed grants answers the question as a method it does not know.
    const old = await run();
    assert.equal(old.isError, true, old.text);
    assert.match(old.text, /elm needs an update before a timed grant can run there/);

    // Updated, it is sent the command with the grant's secret and how long it lasts.
    elmOld = false;
    const heard = new Promise<any>((resolve) => (sent = resolve));
    const running = run();
    const req = await heard;
    assert.match(req.id, /^x_[0-9A-Z]{26}$/);
    assert.equal(req.grant, id);
    assert.equal(req.secret.fields.value, TOKEN);
    assert.deepEqual(req.grantTimeout, { kind: "idle", seconds: 3600 });
    const untilOf = () => { const b = JSON.parse((s!.db.prepare("SELECT body FROM vault_grants WHERE id = ?").get(id) as { body: string }).body); return (b.until ?? b.grant.exp) as number; };
    assert.equal(req.expires, untilOf());

    // Only the station a command was sent to says how it ended, or renews it.
    await assert.rejects(rogue.ask(a.id, { method: "vault.done", id: req.id, result: { code: 0, signal: null, output: "forged", cut: false, timedOut: false } }), /no such command/);
    await assert.rejects(rogue.ask(a.id, { method: "vault.used", id: req.id }), /no such command/);
    // Its use there renews the idle grant here: an idle hour from now.
    const sent0 = req.expires as number;
    await given("a second past the grant's renewal", () => Math.floor(Date.now() / 1000) + 3600 > sent0);
    const before = Math.floor(Date.now() / 1000);
    const used = await elm.ask(a.id, { method: "vault.used", id: req.id });
    const after = Math.floor(Date.now() / 1000);
    assert.ok(used.until > sent0 && used.until >= before + 3600 && used.until <= after + 3600, `renewed to an idle hour from now: ${JSON.stringify(used)} (sent with ${sent0})`);
    assert.equal(untilOf(), used.until, "the grant kept here renewed");
    // And how it ended.
    assert.deepEqual(await elm.ask(a.id, { method: "vault.done", id: req.id, result: { code: 0, signal: null, output: "ran on elm\n", cut: false, timedOut: false, used: true } }), { ok: true });
    const out = await running;
    assert.equal(out.isError, false, out.text);
    assert.match(out.text, /^exit code 0/);
    assert.ok(out.text.includes("ran on elm"), out.text);
    // Said once.
    await assert.rejects(elm.ask(a.id, { method: "vault.done", id: req.id, result: {} }), /no such command/);

    // A command sent here with a secret that holds no value is refused as it is heard.
    await assert.rejects(
      rogue.ask(a.id, { method: "vault.run", id: "x_01HZZZZZZZZZZZZZZZZZZZZZZZ", session: s.key, command: "true", mode: "env", grant: "r_1", secret: { kind: "token", fields: {} } }),
      /holds no value/,
    );
  } finally {
    await s?.close();
    await cedar.stop().catch(() => {});
    await elm.close();
    await rogue.close();
  }
});

