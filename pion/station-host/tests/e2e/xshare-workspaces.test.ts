// Chats shared with other workspaces (station/src/xshare/index.ts, mesh/peer.ts `answerPeerRequest`) between three
// hosts on loopback iroh: A of workspace w1 hosts a chat; B and C of workspace w2 take chats from it (B because a member
// said so, C because B vouches: `xshare.trusts`); all three also meet in a workspace w0, which gives their addresses
// alone. A station of no workspace here (the test's own endpoint, X) is a guest of w9. What each may ask is checked: a
// station of another workspace reaches only what is shared with the workspace it says it asks for, reads it, writes
// to it where it may, is answered by a session that wrote to it, is refused once the share lapsed (six hours unused) or
// is no more. Under scripts/native.ts run (mesh runner), as ways-told.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Endpoint } from "../../../../station/src/mesh/endpoint.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { LineReader, writeLine } from "./member-door.ts";
import { binOf, chat, closers, fresh, given, launch, plane, readJson, rows, setupRetireHarness, skip, stationDir, type Launched } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const PEER_ALPN = Buffer.from("stillfail/station/2");
const SIX_HOURS = 6 * 60 * 60_000;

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

/// An agent's tool through the agents' door, as the session the bearer names: its text and whether it is an error.
async function tool(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  const r = await http(port, "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.error, undefined, r.text);
  return { text: r.json.result.content.map((c: any) => c.text ?? "").join("\n"), error: r.json.result.isError === true };
}

/// A request of the test's endpoint to a station over `stillfail/station/2`, in `workspace`: what it answered.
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

test("a chat shared with other workspaces is reached by their stations alone, for what is shared with each, until it lapses or is no more", { skip, timeout: 150_000 }, async () => {
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-xshare-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", profiles, maxNudges: 0 };
  const [a, b, c] = [stationDir(config), stationDir(config), stationDir(config)];
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const x = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  closers.push(() => void x.close());
  const peer = (id: string, name: string) => ({ id, name, ips: [] as string[] });
  const [pa, pb, pc] = [peer(a.id, "a"), peer(b.id, "b"), peer(c.id, "c")];
  const bridge = (name: string) => [{ workspace: "w0", workspace_name: "Bridge", name, peers: [pa, pb, pc], revocations: [] }];
  const placeOf = (st: string) =>
    st === a.id
      ? { workspace: "w1", workspace_name: "Hosts", name: "a", peers: [pa], workspaces: bridge("a") }
      : { workspace: "w2", workspace_name: "Guests", name: st === b.id ? "b" : "c", peers: [pb, pc], workspaces: bridge(st === b.id ? "b" : "c") };
  const p = await plane(placeOf);
  for (const s of [a, b, c]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    const { workspaces, ...home } = placeOf(s.id);
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...home, joined: workspaces }));
  }
  const out = fresh("out");
  const env = (name: string) => ({ PATH: binOf(`${name}-reply`), FAKE_OUT: out, FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const [sa, sb, sc]: Launched[] = [await launch(a.data, a.app, env("a")), await launch(b.data, b.app, env("b")), await launch(c.data, c.app, env("c"))];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}\nC ${sc.err()}`;
  for (const [s, pp] of [[sa, pa], [sb, pb], [sc, pc]] as const) pp.ips = [`127.0.0.1:${await given("mesh listening", () => s.meshPort(), detail)}`];
  p.push();
  for (const s of [a, b, c]) {
    await given("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
    await given("its peers' addresses", () => (readJson(join(s.data, "mesh", "cloud.json"))?.joined?.[0]?.peers ?? []).every((q: any) => q.ips?.length === 1), detail);
  }
  const store = (data: string) => {
    const s = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
    closers.push(() => s.close());
    return s;
  };
  const [storeA, storeB, storeC] = [store(a.data), store(b.data), store(c.data)];
  const atA = pa.ips[0]!;
  const linkOf = (ws: string, st: string, key: string) => `${p.origin}/o/${ws}/${st}/${encodeURIComponent(key)}`;
  const tokenOf = (s: Store, key: string) => (s.getSession(key) as any).token as string;
  const borrowedOf = (data: string) => Object.values(readJson(join(data, "xshare", "state.json"))?.borrowed ?? {}) as any[];

  try {
    const shared = await chat(sa.door, storeA, "cc", "the plan, said in w1", detail);
    const kept = await chat(sa.door, storeA, "cc", "a chat of w1 alone", detail);
    const link = linkOf("w1", a.id, shared.key);

    // ── a station of no workspace here: nothing but what is open to other workspaces, and that for none yet ──
    assert.equal((await ask(x, a.id, atA, "w1", { method: "task.list", session: "s" })).error, "peer not admitted");
    assert.match((await ask(x, a.id, atA, "w1", { method: "xshare.list" })).error ?? "", /requires the caller's workspace/);
    assert.equal((await ask(x, a.id, atA, "w1", { method: "xshare.list", as: "w9" })).error, "this station shares no chat with your workspace");
    // (nor is a file of its kept, before a byte is written)
    const file = { method: "session.put", as: "w9", session: "x1", to: kept.key, toWorkspace: "w1", id: "f1", name: "a.txt", size: 5 };
    assert.equal((await ask(x, a.id, atA, "w1", file, Buffer.from("hello"))).error, "this station shares no chat with your workspace");

    // ── shared with w2 (B and C) and w9 (X), to read only ──
    const targets = [
      { workspace: "w2", name: "Guests", stations: [{ id: b.id, name: "b" }, { id: c.id, name: "c" }] },
      { workspace: "w9", name: "Far", stations: [{ id: x.id(), name: "x" }] },
    ];
    const put = await http(sa.door, `/admin-api/sessions/${shared.key}/xshare`, { method: "PUT", body: { to: targets, write: false } });
    assert.equal(put.status, 200, put.text);
    assert.deepEqual(put.json.xshare.to, [{ workspace: "w2", name: "Guests" }, { workspace: "w9", name: "Far" }]);
    assert.equal(put.json.xshare.write, false);
    // (its own workspace is never one it is shared with)
    assert.equal((await http(sa.door, `/admin-api/sessions/${shared.key}/xshare`, { method: "PUT", body: { to: [{ workspace: "w1", name: "x", stations: [{ id: b.id, name: "b" }] }] } })).status, 400);

    // X, a guest of w9: the chat listed, read, nothing sent to it; another chat of A's not reached
    const listed = await ask(x, a.id, atA, "w1", { method: "xshare.list", as: "w9" });
    assert.deepEqual(listed.result?.chats?.map((h: any) => [h.chat, h.link, h.write]), [[shared.key, link, false]], JSON.stringify(listed));
    assert.equal(listed.result.fromName, "Hosts");
    const read = await ask(x, a.id, atA, "w1", { method: "session.read", as: "w9", session: "x1", tool: "chat_read", args: { chat: link } });
    assert.match(read.result?.text ?? "", /the plan, said in w1/, JSON.stringify(read));
    assert.equal((await ask(x, a.id, atA, "w1", { method: "session.read", as: "w9", session: "x1", tool: "chat_read", args: { chat: linkOf("w1", a.id, kept.key) } })).error, "that chat is not shared with your workspace");
    assert.equal((await ask(x, a.id, atA, "w1", { method: "session.read", as: "w9", session: "x1", tool: "session_history", args: { chat: link } })).error, "that chat is not shared with your workspace");
    assert.match((await ask(x, a.id, atA, "w1", { method: "session.message", as: "w9", session: "x1", to: shared.key, toWorkspace: "w1", text: "from w9" })).error ?? "", /to read only/);
    assert.match((await ask(x, a.id, atA, "w1", { method: "session.message", as: "w9", session: "x1", to: shared.key, text: "no target" })).error ?? "", /requires a target workspace/);
    // (w9 reaches only what is shared with w9: asking as w2 it is no station of, nothing)
    assert.equal((await ask(x, a.id, atA, "w1", { method: "xshare.list", as: "w2" })).error, "this station shares no chat with your workspace");

    // ── B takes chats from A as a member said; C as B vouches (`xshare.trusts`) ──
    const trust = await http(sb.door, "/admin-api/xshare/hosts", { method: "PUT", body: { workspace: "w1", name: "Hosts", station: a.id, stationName: "a" } });
    assert.equal(trust.status, 200, trust.text);
    for (const [s, what] of [[b, "B"], [c, "C"]] as const) {
      const got = await given(`${what} borrows the chat`, () => borrowedOf(s.data).find((r) => r.chat === shared.key), detail, 30_000);
      assert.deepEqual([got.workspace, got.station, got.link, got.write, got.as], ["w1", a.id, link, false, "w2"]);
    }
    assert.ok(Object.keys(readJson(join(c.data, "xshare", "state.json")).hosts).includes(`w2/${a.id}/w1`), "C keeps A as a host B vouched for");
    // (A keeps w2's stations as B told them: `xshare.roster`)
    await given("A told w2's roster", () => readJson(join(a.data, "xshare", "state.json"))?.roster !== undefined && Object.keys(readJson(join(b.data, "xshare", "state.json"))?.roster ?? {}).length > 0, detail);

    // B's agent: the chat listed among those shared with w2, read; not sent to while it is to read only
    const mineB = await chat(sb.door, storeB, "cc", "a chat of w2", detail);
    const tokB = tokenOf(storeB, mineB.key);
    const list = await tool(sb.door, tokB, "chat_list", {});
    assert.ok(list.text.includes(`- ${link} (shared from workspace "Hosts", read only)`), list.text);
    const readB = await tool(sb.door, tokB, "chat_read", { chat: link });
    assert.equal(readB.error, false, readB.text);
    assert.match(readB.text, /the plan, said in w1/);
    const refused = await tool(sb.door, tokB, "session_send", { to: link, text: "not while read only" });
    assert.equal(refused.error, true, refused.text);
    assert.match(refused.text, /to read only/);

    // ── shared to write: B's agent writes to it, and A's answers B's session (a reply grant) but no other's ──
    assert.equal((await http(sa.door, `/admin-api/sessions/${shared.key}/xshare`, { method: "PUT", body: { to: targets, write: true } })).status, 200);
    await given("B told it may write", () => borrowedOf(b.data).find((r) => r.chat === shared.key)?.write === true, detail, 30_000);
    // X, a guest of w9 now let write: a file staged for the chat, then a message naming it
    const staged = await ask(x, a.id, atA, "w1", { ...file, to: shared.key }, Buffer.from("hello"));
    assert.equal(staged.result?.bytes, 5, JSON.stringify(staged));
    const told = await ask(x, a.id, atA, "w1", { method: "session.message", as: "w9", session: "x1", to: shared.key, toWorkspace: "w1", text: "a file from w9", files: [{ id: "f1", name: "a.txt" }], from: { title: "Far chat", link: null } });
    assert.ok(told.result !== undefined, JSON.stringify(told));
    const sent = await tool(sb.door, tokB, "session_send", { to: link, text: "a word from w2" });
    assert.equal(sent.error, false, sent.text);
    // (a letter to the chat's agent, headed with where it comes from: messages.ts `postFrom`)
    const lettersOf = (data: string) => rows<{ thread: number; author: string; text: string }>(data, "SELECT thread, author, text FROM letters ORDER BY rowid");
    const word = await given("the word in A's chat", () => lettersOf(a.data).find((l) => l.text.includes("a word from w2")), detail);
    assert.deepEqual([word.thread, word.author], [shared.thread, `${b.id}/${mineB.key}`]);
    const far = lettersOf(a.data).find((l) => l.text.includes("a file from w9"));
    assert.deepEqual([far?.thread, far?.author], [shared.thread, `${x.id()}/x1`], JSON.stringify(lettersOf(a.data)));
    const kept_ = rows<{ attachments: string }>(a.data, "SELECT attachments FROM letters WHERE text LIKE '%a file from w9%'")[0]!;
    assert.match(kept_.attachments ?? "", /a\.txt/);
    const grants = readJson(join(b.data, "xshare", "state.json")).replies[mineB.key];
    assert.deepEqual(grants, [`w1/${a.id}`], "B lets A answer that session, for w1 alone");
    const tokA = tokenOf(storeA, shared.key);
    const answered = await tool(sa.door, tokA, "session_send", { to: linkOf("w2", b.id, mineB.key), text: "an answer from w1" });
    assert.equal(answered.error, false, answered.text);
    const answer = await given("the answer in B's chat", () => lettersOf(b.data).find((l) => l.text.includes("an answer from w1")), detail);
    assert.deepEqual([answer.thread, answer.author], [mineB.thread, `${a.id}/${shared.key}`]);
    const mineC = await chat(sc.door, storeC, "cc", "a chat of w2 that wrote nowhere", detail);
    const unasked = await tool(sa.door, tokA, "session_send", { to: linkOf("w2", c.id, mineC.key), text: "not asked for" });
    assert.equal(unasked.error, true, unasked.text);
    assert.match(unasked.text, /shares no chat with your workspace/);

    // ── six hours unused: w9's share lapsed, said so; w2's goes on ──
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.exec("PRAGMA busy_timeout = 5000;");
    const row = db.prepare("SELECT shared FROM chat_shares WHERE session = ?").get(shared.key) as { shared: string };
    const lapsed = JSON.parse(row.shared).map((t: any) => (t.workspace === "w9" ? { ...t, used: Date.now() - SIX_HOURS - 1000 } : t));
    db.prepare("UPDATE chat_shares SET shared = ? WHERE session = ?").run(JSON.stringify(lapsed), shared.key);
    db.close();
    assert.match((await ask(x, a.id, atA, "w1", { method: "session.read", as: "w9", session: "x1", tool: "chat_read", args: { chat: link } })).error ?? "", /lapsed, unused for 6 hours/);
    assert.match((await tool(sb.door, tokB, "chat_read", { chat: link })).text, /the plan, said in w1/);

    // ── no longer shared: its stations told, nothing of it reached ──
    assert.equal((await http(sa.door, `/admin-api/sessions/${shared.key}/xshare`, { method: "PUT", body: { to: [] } })).status, 200);
    for (const [s, what] of [[b, "B"], [c, "C"]] as const) await given(`${what} told it is no more`, () => borrowedOf(s.data).every((r) => r.chat !== shared.key), detail, 30_000);
    const after = await tool(sb.door, tokB, "chat_read", { chat: link });
    assert.equal(after.error, true, after.text);
    assert.match(after.text, /not shared with your workspace/);
  } finally {
    await x.close();
    await sa.stop();
    await sb.stop();
    await sc.stop();
  }
});
