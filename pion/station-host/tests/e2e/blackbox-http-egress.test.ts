// Black-box HTTP member-door parity tests (Batch 10): egress host sample & workspaces routes
// (corresponds to station/test/egress.test.ts: GET /host omits egress when unknown, GET /workspaces
// lists home & joined workspaces, POST /workspaces/join enforces owner/admin RBAC & payload validation)
// against `stillfail-station-pion`.
//
// Cloudflare's trace (`egressOf`, `EgressLook`) is read through the station's own HTTPS_PROXY: a CONNECT proxy of the
// test's answers `www.cloudflare.com:443` with TLS under a CA given as SSL_CERT_FILE, so the real look (host_upkeep
// `EgressLook::default_cloudflare`) is what is tested, its parse included, through the local admin `/admin-api/host` and
// the members' `GET /host`: followed from the start (egress.ts `follow`), asked of nobody's request.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { makeCa, makeLeaf, pem } from "../../../../station/src/secret-run/x509.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, closers, http as local } from "./fault-replica-retire-harness.ts";

const TRACE = "fl=29f\nh=www.cloudflare.com\nip=203.0.113.7\nts=1795373061.8\nvisit_scheme=https\ncolo=SEA\nloc=US\ntls=TLSv1.3\n";

type TraceAnswer = { status: number; body: string } | "refuse";

/// A CONNECT proxy answering only `www.cloudflare.com:443`, with TLS under its own CA, each trace asked answered by
/// `answer` once `gate` lets it go. `asked` counts the trace requests; `served` those whose answer went out whole.
async function traceProxy(answer: () => TraceAnswer, gate: Promise<void> = Promise.resolve()) {
  const ca = makeCa(Date.now(), "egress test ca");
  const leaf = makeLeaf(ca, "egress test ca", "www.cloudflare.com", Date.now());
  const caFile = join(fresh("egress-ca"), "ca.pem");
  writeFileSync(caFile, pem(ca.cert));
  const seen = { connects: [] as string[], asked: [] as string[], served: 0, refused: 0 };
  const tls = https.createServer({ key: leaf.key.export({ format: "pem", type: "pkcs8" }), cert: pem(leaf.cert) }, (req, res) => {
    seen.asked.push(`${req.method} ${req.headers.host} ${req.url}`);
    void gate.then(() => {
      const a = answer();
      if (a === "refuse") {
        seen.refused++;
        req.socket.destroy();
        return;
      }
      res.on("finish", () => seen.served++);
      res.writeHead(a.status, { "content-type": "text/plain", connection: "close" }).end(a.body);
    });
  });
  const proxy = http.createServer((_q, r) => r.writeHead(405).end());
  proxy.on("connect", (q, socket: net.Socket, head: Buffer) => {
    seen.connects.push(q.url ?? "");
    if (q.url !== "www.cloudflare.com:443") return void socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) socket.unshift(head);
    tls.emit("connection", socket);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  closers.push(() => {
    proxy.closeAllConnections();
    proxy.close();
    tls.close();
  });
  const port = (proxy.address() as net.AddressInfo).port;
  return { seen, env: { HTTPS_PROXY: `http://127.0.0.1:${port}`, SSL_CERT_FILE: caFile, NO_PROXY: "127.0.0.1,localhost" } };
}

/// A station with its local admin door, its traffic leaving through the trace proxy.
async function stationThrough(proxyEnv: Record<string, string>) {
  const a = stationDir({ language: "en" });
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", ...proxyEnv });
  const host = async () => {
    const r = await local(station.door, "/admin-api/host");
    assert.equal(r.status, 200, r.text);
    return r.json as Record<string, unknown>;
  };
  return { station, host };
}

setupRetireHarness();

test("blackbox HTTP: GET /host egress omission, GET /workspaces & POST /workspaces/join enforce RBAC and validation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  // (where it leaves never known: every look at the trace refused)
  const refusing = await traceProxy(() => "refuse");
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", ...refusing.env };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const homeViewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET /host omits egress when unknown (its look, made as it started, refused).
    await given("the trace looked at as the station started", () => refusing.seen.refused === 1, station.err);
    const host = await ask(homeOwner, "GET", "/host");
    assert.equal(host.status, 200, host.text);
    assert.equal("egress" in (host.json ?? {}), false, `egress should be absent when unknown: ${host.text}`);

    // 2. GET /workspaces returns home & joined workspace list for home owner/viewer and scopes for joined workspace.
    const wsOwner = await ask(homeOwner, "GET", "/workspaces");
    assert.equal(wsOwner.status, 200, wsOwner.text);
    assert.ok(wsOwner.json && typeof wsOwner.json === "object", wsOwner.text);
    const wsViewer = await ask(homeViewer, "GET", "/workspaces");
    assert.equal(wsViewer.status, 200, wsViewer.text);
    const wsJoined = await ask(joinedOwner, "GET", "/workspaces");
    assert.equal(wsJoined.status, 200, wsJoined.text);

    // 3. POST /workspaces/join: viewer & member refused 403; bad JSON / missing token -> 400; joined owner passes RBAC (validates payload).
    assert.equal((await ask(homeViewer, "POST", "/workspaces/join", { token: "tok" })).status, 403);
    assert.equal((await ask(homeMember, "POST", "/workspaces/join", { token: "tok" })).status, 403);
    assert.equal((await ask(joinedOwner, "POST", "/workspaces/join", {})).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/workspaces/join", "{bad-json")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/workspaces/join", {})).status, 400);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // 4. An isolated recording (STILLFAIL_TEST_HOST=1, host.ts `egress` none) never looks at the trace, though it would be
  // answered, and says no egress to members or on its local page: the same station started again as one.
  const answering = await traceProxy(() => ({ status: 200, body: TRACE }));
  const recording = await launch(a.data, a.app, { ...env, STILLFAIL_TEST_HOST: "1", ...answering.env });
  const ep = await bound();
  try {
    const port = await given("mesh listening (recording)", () => recording.meshPort(), recording.err);
    await given("online (recording)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, recording.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    assert.ok(owner.helloReply.ok);
    const r = await adminRaw(owner.conn, "GET", "/host", { "stillfail-lang": "en" });
    assert.equal(r.status, 200);
    const sample = JSON.parse(r.body.toString("utf8"));
    assert.equal(sample.hostname, "test-station", "the recording's made-up machine");
    assert.equal("egress" in sample, false, `no egress said in a recording: ${JSON.stringify(sample)}`);
    const page = await local(recording.door, "/admin-api/host");
    assert.equal(page.status, 200, page.text);
    assert.equal("egress" in page.json, false, `no egress on the recording's local page: ${page.text}`);
    assert.equal(refusing.seen.refused, 1, "the first station's one look, none since");
    // (its other traffic, runtimes' registries, goes through the proxy too: only Cloudflare's is the trace)
    assert.deepEqual(answering.seen.connects.filter((c) => c.includes("cloudflare")), [], "the recording never reached Cloudflare");
    assert.deepEqual({ asked: answering.seen.asked, served: answering.seen.served, refused: answering.seen.refused }, { asked: [], served: 0, refused: 0 }, "the recording asked nothing of the trace");
  } finally {
    await ep.close();
    await recording.stop();
  }
});

test("blackbox HTTP: the machine's sample says nothing of its egress before Cloudflare's trace is read, then where it leaves, looked at once", { skip, timeout: 60000 }, async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const proxy = await traceProxy(() => ({ status: 200, body: TRACE }), gate);
  const { station, host } = await stationThrough(proxy.env);
  try {
    // The look starts with the station, before anyone asks, and is held at the proxy: a sample answers meanwhile, egress
    // unsaid.
    await given("the trace asked as the station started", () => proxy.seen.asked.length === 1, station.err);
    const first = await host();
    assert.equal(typeof first.hostname, "string");
    assert.equal("egress" in first, false, `egress said before it was known: ${JSON.stringify(first)}`);
    await given("the trace asked through the proxy", () => proxy.seen.asked.length === 1, station.err);
    const cf = () => proxy.seen.connects.filter((c) => c.includes("cloudflare"));
    assert.deepEqual(cf(), ["www.cloudflare.com:443"]);
    assert.deepEqual(proxy.seen.asked, ["GET www.cloudflare.com /cdn-cgi/trace"]);
    assert.equal("egress" in (await host()), false, "still unsaid while the trace is held");
    release();
    const said = await given("the sample says where it leaves", async () => {
      const h = await host();
      return "egress" in h ? h : null;
    }, station.err);
    assert.deepEqual(said.egress, { country: "US", colo: "SEA" });
    // Kept, and not looked at again on every sample (one look every half hour).
    for (let i = 0; i < 3; i++) assert.deepEqual((await host()).egress, { country: "US", colo: "SEA" });
    assert.equal(proxy.seen.asked.length, 1, JSON.stringify(proxy.seen));
    assert.deepEqual(cf(), ["www.cloudflare.com:443"]);
  } finally {
    await station.stop();
  }
});

test("blackbox HTTP: a trace says the country and data centre it was seen from; no country, a refusal or a failed look says nothing", { skip, timeout: 90000 }, async () => {
  // (each a station of its own: a station looks once every half hour)
  const cases: { name: string; answer: TraceAnswer; want: { country: string; colo: string | null } | null }[] = [
    { name: "lower-case country, empty colo", answer: { status: 200, body: "loc=jp\ncolo=\n" }, want: { country: "JP", colo: null } },
    { name: "no country", answer: { status: 200, body: "colo=SEA\n" }, want: null },
    { name: "XX", answer: { status: 200, body: "loc=XX\ncolo=SEA\n" }, want: null },
    { name: "Tor (T1)", answer: { status: 200, body: "loc=T1\n" }, want: null },
    { name: "an HTML block page", answer: { status: 200, body: "<html>blocked</html>" }, want: null },
    { name: "a refusal (HTTP 503) naming a country", answer: { status: 503, body: "loc=US\ncolo=SEA\n" }, want: null },
    { name: "a connection cut before an answer", answer: "refuse", want: null },
  ];
  const runs = await Promise.all(cases.map(async (c) => {
    const proxy = await traceProxy(() => c.answer);
    const s = await stationThrough(proxy.env);
    return { c, proxy, ...s };
  }));
  try {
    await Promise.all(runs.map(async ({ c, proxy, station, host }) => {
      await given(`${c.name}: the trace answered`, () => proxy.seen.served + proxy.seen.refused === 1, station.err);
      if (c.want === null) {
        // The look is over once its connection is gone; three samples after it still say nothing.
        await given(`${c.name}: the proxy's connection closed`, () => proxy.seen.asked.length === 1, station.err);
        for (let i = 0; i < 3; i++) assert.equal("egress" in (await host()), false, `${c.name}: ${JSON.stringify(await host())}`);
      } else {
        const said = await given(`${c.name}: egress said`, async () => {
          const h = await host();
          return "egress" in h ? h : null;
        }, station.err);
        assert.deepEqual(said.egress, c.want, c.name);
      }
      assert.equal(proxy.seen.asked.length, 1, `${c.name}: ${JSON.stringify(proxy.seen)}`);
    }));
  } finally {
    await Promise.all(runs.map((r) => r.station.stop()));
  }
});

test("blackbox HTTP: a member's GET /host says where the machine's traffic leaves once the trace was read, as its local page does", { skip, timeout: 60000 }, async () => {
  const proxy = await traceProxy(() => ({ status: 200, body: "loc=de\ncolo=FRA\n" }));
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", ...proxy.env });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    // Asked as it started, with no request of anyone's.
    await given("the trace answered", () => proxy.seen.served === 1, station.err);
    const viewer = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(viewer.helloReply.ok);
    const sample = await given("the member's sample says where it leaves", async () => {
      const r = await adminRaw(viewer.conn, "GET", "/host", { "stillfail-lang": "en" });
      assert.equal(r.status, 200);
      const j = JSON.parse(r.body.toString("utf8"));
      return "egress" in j ? j : null;
    }, station.err);
    assert.deepEqual(sample.egress, { country: "DE", colo: "FRA" });
    assert.deepEqual(Object.keys(sample).slice(-2), ["gpus", "egress"], "said after the GPUs, as Host.sample says it");
    const page = await local(station.door, "/admin-api/host");
    assert.deepEqual(page.json.egress, { country: "DE", colo: "FRA" }, "the local page reads the same look");
    assert.equal(proxy.seen.asked.length, 1, "one look for both, every half hour");
  } finally {
    await ep.close();
    await station.stop();
  }
});
