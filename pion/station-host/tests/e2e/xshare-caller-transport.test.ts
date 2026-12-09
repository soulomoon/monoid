// Live multi-station E2E tests for cross-workspace sharing (`xshare.test.ts` & `xshare-caller.test.ts` live transport,
// Plane outside-routing, and XWork worker boundaries) over real loopback iroh (`stillfail/station/2` & `stillfail/admin/1`).
// Covers:
// 1. Multi-workspace host (w1 + w3) sharing to guest workspace w2, untrusted stranger/workspace refusal, peer vouch
//    (`xshare.trusts`), guest roster update (`xshare.roster`) removing departing peer and catching up an offline joining
//    peer, and selective unshare preserving sibling workspace chats.
// 2. Multi-workspace caller isolation (w2 never borrows w4's share), wire header fail-closed checks (`as`, `toWorkspace`,
//    non-string types), reply-grant workspace binding, `session.put` non-refresh vs `session.message` refresh, reply-grant-only
//    restart persistence (no `hosts` entry) through real `Plane::outside_request` / `peer_stream.pion` / `run_xwork`, and
//    handover `movedError` workspace scoping without leaking destination to unauthorized workspaces.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Endpoint } from "../../../../station/src/mesh/endpoint.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, chat, closers, fresh, given, launch, plane, readJson, rows, setupRetireHarness, skip, stationDir, type Launched } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const PEER_ALPN = Buffer.from("stillfail/station/2");

type Answer = { status: number; text: string; json: any };

function http(port: number, path: string, o: { method?: string; body?: unknown; token?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try { json = text === "" ? null : JSON.parse(text); } catch {}
        resolve({ status: res.statusCode!, text, json });
      });
    });
    req.on("error", reject);
    req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
  });
}

async function memberAsk(conn: any, method: string, path: string, body?: unknown): Promise<Answer> {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const r = await adminRaw(conn, method, path, {
    "content-type": "application/json",
    "stillfail-lang": "en",
    ...(bytes ? { "content-length": String(bytes.length) } : {}),
  }, bytes);
  const text = r.body.toString("utf8");
  let json: any = null;
  try { json = text === "" ? null : JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}

async function memberChat(conn: any, store: Store, profile: string, text: string, detail: () => string): Promise<{ key: string; thread: number }> {
  const made = await memberAsk(conn, "POST", "/sessions", { runtime: "claude", profile });
  assert.equal(made.status, 200, made.text);
  const key: string = made.json.key;
  const thread: number = made.json.thread?.id ?? made.json.thread?.thread?.id;
  const sent = await memberAsk(conn, "POST", `/threads/${thread}/messages`, { text });
  assert.ok(sent.status < 300, sent.text);
  await given(`${key}'s first turn ended`, () => store.listTurns(key).some((t) => t.summary.endedAt != null), detail);
  return { key, thread };
}

async function tool(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  const r = await http(port, "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.error, undefined, r.text);
  return { text: r.json.result.content.map((c: any) => c.text ?? "").join("\n"), error: r.json.result.isError === true };
}

async function ask(ep: Endpoint, station: string, addr: string, workspace: string, req: object, bytes?: Buffer): Promise<{ result?: any; error?: string }> {
  const conn = await ep.connect({ id: station, relays: [], ips: [addr] }, PEER_ALPN);
  try {
    const stream = await conn.openBi();
    await writeLine(stream, bytes === undefined ? { workspace, request: req } : { workspace, request: req, bytes: true });
    if (bytes !== undefined) await stream.write(bytes).catch(() => undefined);
    await stream.finish().catch(() => undefined);
    return await new LineReader(stream).line();
  } finally {
    conn.close(0, "");
  }
}

const openStore = (data: string) => {
  const s = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  closers.push(() => s.close());
  return s;
};
const tokenOf = (s: Store, key: string) => (s.getSession(key) as any).token as string;
const borrowedOf = (data: string) => Object.values(readJson(join(data, "xshare", "state.json"))?.borrowed ?? {}) as any[];
const lettersOf = (data: string) => rows<{ thread: number; author: string; text: string }>(data, "SELECT thread, author, text FROM letters ORDER BY rowid");

test("xshare live multi-station: multi-workspace host, untrusted rejection, guest roster update and offline catchup", { skip, timeout: 150_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-xshare-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", profiles, maxNudges: 0 };
  const [a, b, c, d] = [stationDir(config), stationDir(config), stationDir(config), stationDir(config)];
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const stranger = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const adminEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  closers.push(() => void stranger.close(), () => void adminEp.close());

  const peer = (id: string, name: string) => ({ id, name, ips: [] as string[] });
  const [pa, pb, pc, pd] = [peer(a.id, "a"), peer(b.id, "b"), peer(c.id, "c"), peer(d.id, "d")];
  let w2Peers = [pb, pc];
  const bridge = (name: string) => ({ workspace: "w0", workspace_name: "Bridge", name, peers: [pa, pb, pc, pd], revocations: [], grant_keys: grantKeys });
  const placeOf = (st: string) => {
    if (st === a.id) {
      return {
        workspace: "w1", workspace_name: "Alpha", name: "a", peers: [pa], grant_keys: grantKeys,
        workspaces: [{ workspace: "w3", workspace_name: "Beta", name: "a", peers: [pa], revocations: [], grant_keys: grantKeys }, bridge("a")],
      };
    }
    const nm = st === b.id ? "b" : st === c.id ? "c" : "d";
    return { workspace: "w2", workspace_name: "Guests", name: nm, peers: w2Peers, grant_keys: grantKeys, workspaces: [bridge(nm)] };
  };

  const p = await plane(placeOf);
  const seedCloud = (s: typeof a) => {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    const { workspaces, ...home } = placeOf(s.id);
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...home, joined: workspaces }));
  };
  for (const s of [a, b, c, d]) seedCloud(s);

  const out = fresh("out");
  const env = (name: string) => ({ PATH: binOf(`${name}-reply`), FAKE_OUT: out, FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const [sa, sb, sc]: Launched[] = [await launch(a.data, a.app, env("a")), await launch(b.data, b.app, env("b")), await launch(c.data, c.app, env("c"))];
  let sd: Launched | null = null;
  const detail = () => `A ${sa.err()}\nB ${sb.err()}\nC ${sc.err()}\nD ${sd ? sd.err() : "(not started)"}`;

  try {
    for (const [s, pp] of [[sa, pa], [sb, pb], [sc, pc]] as const) pp.ips = [`127.0.0.1:${await given("mesh listening", () => s.meshPort(), detail)}`];
    p.push();
    for (const s of [a, b, c]) {
      await given("online", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
      await given("peer addresses", () => (readJson(join(s.data, "mesh", "cloud.json"))?.joined?.find((j: any) => j.workspace === "w0")?.peers ?? []).filter((q: any) => q.id !== d.id).every((q: any) => q.ips?.length === 1), detail);
    }

    const [storeA, storeB] = [openStore(a.data), openStore(b.data)];
    const atA = pa.ips[0]!;
    const atB = pb.ips[0]!;
    const linkOf = (ws: string, st: string, key: string) => `${p.origin}/o/${ws}/${st}/${encodeURIComponent(key)}`;

    // Create c1 in w1 (home) and c3 in w3 (joined) on multi-workspace host A.
    const c1 = await chat(sa.door, storeA, "cc", "secret from alpha w1", detail);
    const aW3 = await openAdminConn(adminEp, a.id, atA, signMemberJwt("w3", adminEp.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(aW3.helloReply.ok);
    const c3 = await memberChat(aW3.conn, storeA, "cc", "secret from beta w3", detail);
    const link1 = linkOf("w1", a.id, c1.key);
    const link3 = linkOf("w3", a.id, c3.key);

    // Stranger cannot push xshare.changed to B.
    const evilPush = await ask(stranger, b.id, atB, "w2", { method: "xshare.changed", chat: "evil", from: "w9", link: linkOf("w9", stranger.id(), "evil"), version: 1 });
    assert.match(evilPush.error ?? "", /no member of this workspace said to take chats/);
    assert.deepEqual(borrowedOf(b.data), []);

    // Share c1 (w1, read-only) and c3 (w3, read-write) with w2 ([B, C]).
    const w2Target = [{ workspace: "w2", name: "Guests", stations: [{ id: b.id, name: "b" }, { id: c.id, name: "c" }] }];
    assert.equal((await http(sa.door, `/admin-api/sessions/${c1.key}/xshare`, { method: "PUT", body: { to: w2Target, write: false } })).status, 200);
    assert.equal((await memberAsk(aW3.conn, "PUT", `/sessions/${encodeURIComponent(c3.key)}/xshare`, { to: w2Target, write: true })).status, 200);
    aW3.conn.close(0, "");

    // B trusts A for BOTH w1 and w3; C learns both via B's peer vouch (`xshare.trusts`).
    assert.equal((await http(sb.door, "/admin-api/xshare/hosts", { method: "PUT", body: { workspace: "w1", name: "Alpha", station: a.id, stationName: "a" } })).status, 200);
    assert.equal((await http(sb.door, "/admin-api/xshare/hosts", { method: "PUT", body: { workspace: "w3", name: "Beta", station: a.id, stationName: "a" } })).status, 200);
    for (const [s, nm] of [[b, "B"], [c, "C"]] as const) {
      await given(`${nm} borrows both w1/c1 and w3/c3`, () => {
        const rowsB = borrowedOf(s.data);
        return rowsB.some((r) => r.workspace === "w1" && r.chat === c1.key && r.write === false) &&
          rowsB.some((r) => r.workspace === "w3" && r.chat === c3.key && r.write === true);
      }, detail, 30_000);
    }

    // Real cross-workspace reads and writes from B to multi-workspace host A through Plane + XWork.
    const mineB = await chat(sb.door, storeB, "cc", "caller in w2", detail);
    const tokB = tokenOf(storeB, mineB.key);
    const read1 = await tool(sb.door, tokB, "chat_read", { chat: link1 });
    assert.equal(read1.error, false, read1.text);
    assert.match(read1.text, /secret from alpha w1/);
    const read3 = await tool(sb.door, tokB, "chat_read", { chat: link3 });
    assert.equal(read3.error, false, read3.text);
    assert.match(read3.text, /secret from beta w3/);
    const roWrite = await tool(sb.door, tokB, "session_send", { to: link1, text: "blocked on ro" });
    assert.equal(roWrite.error, true, roWrite.text);
    assert.match(roWrite.text, /to read only/);
    const rwWrite = await tool(sb.door, tokB, "session_send", { to: link3, text: "hello beta w3 from w2" });
    assert.equal(rwWrite.error, false, rwWrite.text);
    const delivered = await given("w3 letter delivered on A", () => lettersOf(a.data).find((l) => l.text.includes("hello beta w3 from w2")), detail);
    assert.deepEqual([delivered.thread, delivered.author], [c3.thread, `${b.id}/${mineB.key}`]);

    // Roster change on w2: C leaves w2, D joins w2 (D is still offline!). B pushes `xshare.roster` to A.
    w2Peers = [pb, pd];
    p.push();
    await given("C told c1 and c3 gone after leaving w2", () => borrowedOf(c.data).length === 0, detail, 30_000);
    // Launch D (offline catchup): D receives c1 and c3 via A's reconcile + B's `xshare.trusts` vouch!
    sd = await launch(d.data, d.app, env("d"));
    pd.ips = [`127.0.0.1:${await given("D mesh listening", () => sd!.meshPort(), detail)}`];
    p.push();
    await given("D online", () => readJson(join(d.data, "run", "presence.json"))?.online === true, detail);
    await given("D catches up c1 and c3", () => {
      const rowsD = borrowedOf(d.data);
      return rowsD.some((r) => r.workspace === "w1" && r.chat === c1.key) && rowsD.some((r) => r.workspace === "w3" && r.chat === c3.key);
    }, detail, 40_000);

    // Unshare c1 only -> B and D drop c1 while keeping c3 intact.
    assert.equal((await http(sa.door, `/admin-api/sessions/${c1.key}/xshare`, { method: "PUT", body: { to: [] } })).status, 200);
    for (const [s, nm] of [[b, "B"], [d, "D"]] as const) {
      await given(`${nm} dropped c1 and kept c3`, () => {
        const rowsS = borrowedOf(s.data);
        return !rowsS.some((r) => r.chat === c1.key) && rowsS.some((r) => r.workspace === "w3" && r.chat === c3.key);
      }, detail, 30_000);
    }
  } finally {
    await stranger.close();
    await adminEp.close();
    await sa.stop();
    await sb.stop();
    await sc.stop();
    if (sd) await sd.stop();
  }
});

test("xshare-caller live multi-station: multi-ws caller isolation, wire headers, reply-grant restart and handover movedError", { skip, timeout: 150_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-xshare-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", profiles, maxNudges: 0 };
  const [h, a] = [stationDir(config), stationDir(config)];
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const probe = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const adminEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  closers.push(() => void probe.close(), () => void adminEp.close());

  const peer = (id: string, name: string) => ({ id, name, ips: [] as string[] });
  const [ph, pa] = [peer(h.id, "h"), peer(a.id, "a")];
  const bridge = (name: string) => ({ workspace: "w0", workspace_name: "Bridge", name, peers: [ph, pa], revocations: [], grant_keys: grantKeys });
  const placeOf = (st: string) =>
    st === h.id
      ? { workspace: "w1", workspace_name: "HostOne", name: "h", peers: [ph], grant_keys: grantKeys, workspaces: [{ workspace: "w3", workspace_name: "HostThree", name: "h", peers: [ph], revocations: [], grant_keys: grantKeys }, bridge("h")] }
      : { workspace: "w2", workspace_name: "CallerTwo", name: "a", peers: [pa], grant_keys: grantKeys, workspaces: [{ workspace: "w4", workspace_name: "CallerFour", name: "a", peers: [pa], revocations: [], grant_keys: grantKeys }, bridge("a")] };

  const p = await plane(placeOf);
  for (const s of [h, a]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    const { workspaces, ...home } = placeOf(s.id);
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...home, joined: workspaces }));
  }

  const out = fresh("out");
  const env = (name: string) => ({ PATH: binOf(`${name}-reply`), FAKE_OUT: out, FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const sh = await launch(h.data, h.app, env("h"));
  let sa = await launch(a.data, a.app, env("a"));
  const detail = () => `H ${sh.err()}\nA ${sa.err()}`;

  try {
    ph.ips = [`127.0.0.1:${await given("H mesh", () => sh.meshPort(), detail)}`];
    pa.ips = [`127.0.0.1:${await given("A mesh", () => sa.meshPort(), detail)}`];
    p.push();
    for (const s of [h, a]) {
      await given("online", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
      await given("peer addresses", () => (readJson(join(s.data, "mesh", "cloud.json"))?.joined?.find((j: any) => j.workspace === "w0")?.peers ?? []).every((q: any) => q.ips?.length === 1), detail);
    }

    const [storeH, storeA] = [openStore(h.data), openStore(a.data)];
    const atH = ph.ips[0]!;
    let atA = pa.ips[0]!;
    const linkOf = (ws: string, st: string, key: string) => `${p.origin}/o/${ws}/${st}/${encodeURIComponent(key)}`;

    // Host H creates c_ro (shared RO with w2) and c_rw (shared RW with w4).
    const cRo = await chat(sh.door, storeH, "cc", "read only for w2", detail);
    const cRw = await chat(sh.door, storeH, "cc", "read write for w4", detail);
    assert.equal((await http(sh.door, `/admin-api/sessions/${cRo.key}/xshare`, { method: "PUT", body: { to: [{ workspace: "w2", name: "CallerTwo", stations: [{ id: a.id, name: "a" }] }], write: false } })).status, 200);
    assert.equal((await http(sh.door, `/admin-api/sessions/${cRw.key}/xshare`, { method: "PUT", body: { to: [{ workspace: "w4", name: "CallerFour", stations: [{ id: a.id, name: "a" }] }], write: true } })).status, 200);

    // Caller A trusts H/w1 for w2 (via local admin) and for w4 (via member door).
    assert.equal((await http(sa.door, "/admin-api/xshare/hosts", { method: "PUT", body: { workspace: "w1", name: "HostOne", station: h.id, stationName: "h" } })).status, 200);
    const aW4 = await openAdminConn(adminEp, a.id, atA, signMemberJwt("w4", adminEp.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(aW4.helloReply.ok);
    assert.equal((await memberAsk(aW4.conn, "PUT", "/xshare/hosts", { workspace: "w1", name: "HostOne", station: h.id, stationName: "h" })).status, 200);
    await given("A borrowed c_ro in w2 and c_rw in w4", () => {
      const rowsA = borrowedOf(a.data);
      return rowsA.some((r) => r.as === "w2" && r.chat === cRo.key) && rowsA.some((r) => r.as === "w4" && r.chat === cRw.key);
    }, detail, 30_000);

    // 1. Wire header fail-closed checks over real loopback iroh (`stillfail/station/2`).
    for (const req of [
      { method: "session.message", session: "s-old", to: cRw.key, toWorkspace: "w1", text: "old" },
      { method: "session.put", session: "s-old", to: cRw.key, toWorkspace: "w1", id: "f1", offset: 0, data: "", final: true },
      { method: "session.read", session: "s-old", tool: "chat_read", args: { chat: cRo.key } },
      { method: "session.file", chat: cRo.key, path: "x" },
      { method: "describe" },
      { method: "xshare.list" },
      { method: "xshare.roster", stations: [{ id: probe.id(), name: "p" }] },
    ]) {
      assert.match((await ask(probe, h.id, atH, "w1", req)).error ?? "", /caller's workspace: update this station/, req.method);
    }
    assert.match((await ask(probe, h.id, atH, "w1", { method: "session.put", as: "w4", session: "s-old", to: cRw.key, id: "f1", offset: 0, data: "", final: true })).error ?? "", /requires a target workspace/);
    assert.match((await ask(probe, h.id, atH, "w1", { method: "xshare.list", as: 123 })).error ?? "", /invalid caller workspace/);
    assert.match((await ask(probe, h.id, atH, "w1", { method: "session.message", as: "w4", to: cRw.key, toWorkspace: 123, text: "bad" })).error ?? "", /invalid target workspace/);

    // 2. Multi-workspace caller isolation: w2 session CANNOT borrow w4's share (read or write); w4 writes cleanly.
    const sW2 = await chat(sa.door, storeA, "cc", "caller session in w2", detail);
    const sW4 = await memberChat(aW4.conn, storeA, "cc", "caller session in w4", detail);
    aW4.conn.close(0, "");
    const tokW2 = tokenOf(storeA, sW2.key);
    const tokW4 = tokenOf(storeA, sW4.key);
    const linkRo = linkOf("w1", h.id, cRo.key);
    const linkRw = linkOf("w1", h.id, cRw.key);

    assert.equal((await tool(sa.door, tokW2, "chat_read", { chat: linkRo })).error, false);
    const w2ReadRw = await tool(sa.door, tokW2, "chat_read", { chat: linkRw });
    assert.equal(w2ReadRw.error, true, w2ReadRw.text);
    assert.match(w2ReadRw.text, /not shared with your workspace/);
    const w2SendRw = await tool(sa.door, tokW2, "session_send", { to: linkRw, text: "from w2 blocked" });
    assert.equal(w2SendRw.error, true, w2SendRw.text);
    assert.equal(lettersOf(h.data).filter((l) => l.thread === cRw.thread).length, 0, "nothing from w2 reaches c_rw");

    const w4SendRw = await tool(sa.door, tokW4, "session_send", { to: linkRw, text: "legit from w4" });
    assert.equal(w4SendRw.error, false, w4SendRw.text);
    await given("w4 letter delivered to H's c_rw", () => lettersOf(h.data).some((l) => l.thread === cRw.thread && l.text.includes("legit from w4")), detail);
    assert.deepEqual(readJson(join(a.data, "xshare", "state.json"))?.replies?.[sW4.key], [`w1/${h.id}`]);

    // 3. Reply-grant workspace binding: H answering s_w4 as w3 (wrong ws) is refused; as w1 succeeds through real XWork!
    const hW3 = await openAdminConn(adminEp, h.id, atH, signMemberJwt("w3", adminEp.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(hW3.helloReply.ok);
    const cW3 = await memberChat(hW3.conn, storeH, "cc", "host chat in w3", detail);
    hW3.conn.close(0, "");
    const linkSW4 = linkOf("w4", a.id, sW4.key);
    const badReply = await tool(sh.door, tokenOf(storeH, cW3.key), "session_send", { to: linkSW4, text: "wrong ws w3" });
    assert.equal(badReply.error, true, badReply.text);
    assert.equal(lettersOf(a.data).filter((l) => l.thread === sW4.thread).length, 0);

    const okReply = await tool(sh.door, tokenOf(storeH, cRw.key), "session_send", { to: linkSW4, text: "answer as w1" });
    assert.equal(okReply.error, false, okReply.text);
    await given("H w1 answer delivered to A's s_w4", () => lettersOf(a.data).some((l) => l.thread === sW4.thread && l.text.includes("answer as w1")), detail);

    // 4. Restart A with reply-grant-only state.json (NO hosts entry!) -> H's reply message AND streamed `session.put`
    //    must both succeed through real `Plane::outside_request` + `peer_stream.pion` + `run_xwork` + `Plane::answered`!
    await sa.stop();
    const statePath = join(a.data, "xshare", "state.json");
    const stripped = readJson(statePath);
    stripped.hosts = {};
    stripped.borrowed = {};
    writeFileSync(statePath, JSON.stringify(stripped, null, 2));
    sa = await launch(a.data, a.app, env("a"));
    pa.ips = [`127.0.0.1:${await given("A mesh restarted", () => sa.meshPort(), detail)}`];
    atA = pa.ips[0]!;
    p.push();
    await given("A restarted online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, detail);

    const attPath = join(fresh("att"), "note.txt");
    writeFileSync(attPath, "reply-attachment");
    const afterRestartReply = await tool(sh.door, tokenOf(storeH, cRw.key), "session_send", { to: linkSW4, text: "reply after hosts-stripped restart", files: [attPath] });
    assert.equal(afterRestartReply.error, false, afterRestartReply.text);
    await given("post-restart reply delivered to A", () => lettersOf(a.data).some((l) => l.thread === sW4.thread && l.text.includes("reply after hosts-stripped restart")), detail);
    const attRow = rows<{ attachments: string }>(a.data, "SELECT attachments FROM letters WHERE text LIKE '%reply after hosts-stripped restart%'")[0]!;
    assert.match(attRow.attachments ?? "", /note\.txt/);

    // 5. Handover movedError workspace scoping: H as w1 learns destination; H as w3 does NOT!
    const destId = "d".repeat(64);
    const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    dbA.exec("PRAGMA busy_timeout = 5000;");
    dbA.prepare("INSERT INTO handed_over (session, station, ws, at) VALUES (?, ?, 'w4', 1)").run(sW4.key, destId);
    dbA.close();
    const movedW3 = await tool(sh.door, tokenOf(storeH, cW3.key), "session_send", { to: linkSW4, text: "moved probe w3" });
    assert.equal(movedW3.error, true, movedW3.text);
    assert.ok(!movedW3.text.includes(destId) && !movedW3.text.includes("moved to"), `w3 must not learn moved dest: ${movedW3.text}`);
    const movedW1 = await tool(sh.door, tokenOf(storeH, cRw.key), "session_send", { to: linkSW4, text: "moved probe w1" });
    assert.equal(movedW1.error, true, movedW1.text);
    assert.match(movedW1.text, new RegExp(`moved to ${destId}; send again to .*/o/w4/${destId}/${encodeURIComponent(sW4.key)}`));
  } finally {
    await probe.close();
    await adminEp.close();
    await sh.stop();
    await sa.stop();
  }
});
