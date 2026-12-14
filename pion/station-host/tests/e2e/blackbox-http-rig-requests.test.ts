// Black-box HTTP member-door parity tests (Batch 10): rigs & rig request approval/revocation routes
// (corresponds to station/test/rig-requests.test.ts: GET /rigs, GET /rigs/:id/log,
// POST /rigs/:id/{add,devices,full,join,settings}, POST /rigs/requests/:id/{decide,revoke},
// RBAC, validation, 404 & cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { signedBytes } from "../../../../shared/rig-form.ts";
import { type Entry, endpointBytes, entryHash } from "../../../../shared/lock.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, peerCall, servePeer } from "../../../../station/src/mesh/peer.ts";
import { Cloud } from "../../../../station/src/cloud/state.ts";
import { LineReader, adminRaw, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { FakeCommaServer } from "./fake-comma.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, toldAgent, type Launched } from "./fault-replica-retire-harness.ts";
import { Log, ed as movedEd, signed as movedSigned } from "../../../../station/test/lock-moved-world.ts";

setupRetireHarness();

// The suites' cases of several stations each run in four lanes from the start (one after another within a lane), each
// case's test awaiting its own: they share nothing, and one after another they would pass the suite's 90 s.
type Lane = "A" | "B" | "C" | "D";
const lanes: Record<Lane, Promise<unknown>> = { A: Promise.resolve(), B: Promise.resolve(), C: Promise.resolve(), D: Promise.resolve() };
const inLane = (l: Lane) => (body: () => Promise<void>): Promise<void> => {
  if (skip) return Promise.resolve();
  const run = lanes[l].then(body);
  lanes[l] = run.catch(() => {});
  run.catch(() => {});
  return run;
};
const laneA = inLane("A");
const laneB = inLane("B");
const laneC = inLane("C");
const laneD = inLane("D");

test("blackbox HTTP: /rigs & /rigs/requests/:id/{decide,revoke} enforce RBAC, validation, 404 & workspace isolation", { skip, timeout: 60000 }, async () => {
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

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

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

    // 1. GET /rigs succeeds for owner, viewer, and joined workspace.
    assert.equal((await ask(homeOwner, "GET", "/rigs")).status, 200);
    assert.equal((await ask(homeViewer, "GET", "/rigs")).status, 200);
    assert.equal((await ask(joinedOwner, "GET", "/rigs")).status, 200);

    // 2. Viewer refused 403 on all rig mutation & request decision routes.
    for (const sub of ["add", "devices", "full", "join", "settings"]) {
      assert.equal((await ask(homeViewer, "POST", `/rigs/no-such/${sub}`, {})).status, 403, `viewer /rigs/:id/${sub}`);
    }
    assert.equal((await ask(homeViewer, "POST", "/rigs/requests/no-such/decide", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/rigs/requests/no-such/revoke", {})).status, 403);

    // 3. Unknown rig/request returns 404/400/422 for owner & joined workspace.
    const logMissing = await ask(homeOwner, "GET", "/rigs/no-such/log");
    assert.ok(logMissing.status === 404 || logMissing.status === 200, logMissing.text);
    const badDec = await ask(homeOwner, "POST", "/rigs/requests/no-such/decide", "{bad");
    assert.ok(badDec.status === 400 || badDec.status === 422, badDec.text);
    const decMissing = await ask(homeOwner, "POST", "/rigs/requests/no-such/decide", { decision: "deny" });
    assert.ok(decMissing.status === 404 || decMissing.status === 400 || decMissing.status === 422, decMissing.text);
    const revMissing = await ask(homeOwner, "POST", "/rigs/requests/no-such/revoke", {});
    assert.ok(revMissing.status === 404 || revMissing.status === 400 || revMissing.status === 422, revMissing.text);
    const jDec = await ask(joinedOwner, "POST", "/rigs/requests/no-such/decide", { decision: "deny" });
    assert.ok(jDec.status === 404 || jDec.status === 400 || jDec.status === 422, jDec.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

// A chat's request for a rig (rigs/requests.ts) on one station, the rig (a tasks-only station of the workspace, as the
// control plane lists it) not reached: asked by the agent's station_use, its card to the rig's person, decided by what
// their device signed (Ed25519 over rig-form.ts's bytes), refused, taken back, handed back and ended with its chat.
const RIG_ID = "aa".repeat(32);
const edKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  return { id: `ed25519:${hex}`, sign: (bytes: Uint8Array) => nodeSign(null, bytes, privateKey).toString("hex") };
};
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

test("blackbox: station_use asks the rig's person on a card; only they decide, on what they signed for it; refused, taken back, handed back and ended with its chat", { skip, timeout: 120000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const rigs = [{ id: RIG_ID, name: "build-box", owner: "pat", owner_email: "Pat@Example.com", owner_name: "Pat" }];
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, rigs, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const eps = [await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }), await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" })];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const lee = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "lee", email: "lee@example.com" }));
    const pat = await openAdminConn(eps[1]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "pat", email: "pat@example.com" }));
    const ask = async (c: typeof lee, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const made = await ask(lee, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "GPU chat" });
    assert.equal(made.status, 200, made.text);
    const session = made.json.key as string;
    const tid = made.json.thread.id as number;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(session) as { token: string }).token;
    db.close();
    const use = async (args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "station_use", arguments: args } }),
      });
      const j: any = await res.json();
      return { error: j.error?.message ?? (j.result?.isError ? String(j.result?.content?.[0]?.text ?? "") : null), text: String(j.result?.content?.[0]?.text ?? ""), raw: j };
    };
    const entriesOf = async (thread = tid) => (await ask(lee, "GET", `/threads/${thread}/entries`)).json.entries as any[];
    const cardsOf = async (rid: string, thread = tid) => (await entriesOf(thread)).filter((e) => e.card?.rig?.request === rid);
    // (what the station tells the agent is its station notice, hub.ts `notify`: never an entry of its chat)
    const toldIs = (re: RegExp) => given(`the agent told ${re}`, () => toldAgent(out, re), station.err);
    const noneInChat = async () => assert.deepEqual((await entriesOf()).filter((e) => e.authorKind === "station" && /^Your (request|grant) rq_/.test(e.text)).map((e) => e.text), []);
    const idOf = (text: string) => /request (rq_[0-9a-f]+)/.exec(text)![1]!;

    // 1. Asked: the card goes to the rig's person (not whoever started the chat), with what their device signs; the
    //    agent told it waits on them. Asked again while it is open: the same request, no second card.
    const first = await use({ station: "build-box", reason: "run the GPU benchmark" });
    assert.equal(first.error, null, JSON.stringify(first.raw));
    assert.match(first.text, /waits for its owner pat@example\.com to approve it on the card/);
    const id = idOf(first.text);
    const [card] = await cardsOf(id);
    assert.equal(card.text, "Request to use station “build-box”: run the GPU benchmark");
    assert.deepEqual(card.card.options, [
      { label: "Allow", detail: "This chat's agent can run tasks on this station", recommended: true },
      { label: "Refuse", detail: "The agent is told it was refused" },
    ]);
    assert.equal(card.card.assignee, "pat@example.com");
    const rig = card.card.rig;
    assert.deepEqual({ ...rig, chat: undefined }, { request: id, rig: RIG_ID, name: "build-box", owner: "pat", reason: "run the GPU benchmark", timeout: { kind: "idle", seconds: 3600 }, ws: "w1", station: a.id, session, chat: undefined, title: "GPU chat", by: "lee@example.com" });
    assert.match(rig.chat, /^CHAT\//);
    assert.equal(idOf((await use({ station: "build-box", reason: "again" })).text), id);
    assert.equal((await cardsOf(id)).length, 1);

    // 2. Only its person decides, and only for what was asked.
    const key = edKey();
    const secs = () => Math.floor(Date.now() / 1000);
    const grant = (rq: { id: string; chat: string; timeout: { kind: string; seconds: number } }, more: Record<string, unknown> = {}, timeout = rq.timeout) => {
      const b = { v: 1, sub: "pat", ws: "w1", rig: RIG_ID, station: a.id, session, chat: rq.chat, request: rq.id, title: "GPU chat", by: "lee@example.com", timeout, at: secs(), exp: secs() + timeout.seconds, ...more };
      return { body: b, sig: { key: key.id, sig: key.sign(signedBytes("grant", b, sha256)) } };
    };
    const decide = (c: typeof lee, rid: string, op: unknown) => ask(c, "POST", `/rigs/requests/${rid}/decide`, op);
    const one = { id, chat: rig.chat, timeout: rig.timeout };
    const refusedWith = async (c: typeof lee, rid: string, op: unknown, why: RegExp, key?: string) => {
      const r = await decide(c, rid, op);
      assert.equal(r.status, 422, r.text);
      assert.match(r.json?.error ?? "", why, r.text);
      // (the words say what they said; their code is beside them, and only the words a table knows have one)
      assert.equal(r.json?.errorCode?.key, key, r.text);
    };
    await refusedWith(lee, id, { allow: true, signed: grant(one) }, /^only the rig's owner decides who uses it$/, "station.refused.rig.ownerOnly");
    await refusedWith(pat, id, { allow: true, signed: grant(one, { session: "other" }) }, /^signed for something else than this request$/);
    await refusedWith(pat, id, { allow: true, signed: grant(one, { exp: secs() + 40 * 86400 }) }, /^not a rig's grant$/);
    await refusedWith(pat, id, { allow: true, signed: { body: {}, sig: {} } }, /^not a rig's grant$/);
    assert.equal((await cardsOf(id))[0].card.rig.outcome, undefined, "still asked");

    // 3. Approved for two hours fixed (their own choice) while the rig is not reached: the grant waits here, the agent
    //    told it is brought when the rig is back; decided again, refused.
    const ok = await decide(pat, id, { allow: true, signed: grant(one, {}, { kind: "fixed", seconds: 7200 }) });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual([ok.json.request.status, ok.json.request.delivered], ["granted", false]);
    assert.deepEqual((await cardsOf(id))[0].card.rig.outcome, { status: "granted", timeout: { kind: "fixed", seconds: 7200 }, delivered: false, until: ok.json.request.until });
    await toldIs(new RegExp(`Your request ${id} for the tasks-only station build-box was approved by pat@example\\.com, but it is not reached now`));
    await refusedWith(pat, id, { allow: true, signed: grant(one) }, /^the request is granted already$/, "station.refused.request.granted");

    // 4. Taken back by its person, on what they signed: only theirs, only for this grant.
    const revoke = (rid: string) => { const b = { v: 1, sub: "pat", ws: "w1", rig: RIG_ID, request: rid, at: secs() }; return { body: b, sig: { key: key.id, sig: key.sign(signedBytes("revoke", b, sha256)) } }; };
    const revokes = async (c: typeof lee, op: unknown) => ask(c, "POST", `/rigs/requests/${id}/revoke`, op);
    for (const [c, op, why, key] of [[lee, { signed: revoke(id) }, /^only the rig's owner takes a grant of it back$/, "station.refused.rig.ownerOnly"], [pat, { signed: revoke("other") }, /^signed for something else than this grant$/, undefined], [pat, {}, /^not a rig's revoke$/, undefined]] as const) {
      const r = await revokes(c, op);
      assert.equal(r.status, 422, r.text);
      assert.match(r.json?.error ?? "", why, r.text);
      assert.equal(r.json?.errorCode?.key, key, r.text);
    }
    const back = await revokes(pat, { signed: revoke(id) });
    assert.equal(back.status, 200, back.text);
    assert.deepEqual([back.json.request.status, back.json.request.why], ["ended", "所有者已收回"]);
    assert.deepEqual((await cardsOf(id))[0].card.rig.outcome, { status: "ended", why: "所有者已收回" });
    await toldIs(new RegExp(`Your grant ${id} of the tasks-only station build-box ended \\(所有者已收回\\)`));

    // 5. Refused (no signature needed): the agent told so.
    const two = idOf((await use({ station: "build-box", reason: "two" })).text);
    const no = await decide(pat, two, { allow: false });
    assert.equal(no.status, 200, no.text);
    assert.equal(no.json.request.status, "denied");
    assert.equal((await cardsOf(two))[0].card.rig.outcome?.status, "denied");
    await toldIs(new RegExp(`Your request ${two} for the tasks-only station build-box was refused\\.`));

    await noneInChat();

    // 6. station_use's own refusals: a station named, a reason, a vault's timeout (idle or fixed, whole minutes, a
    //    minute to 30 days).
    assert.equal((await use({ reason: "x" })).error, "station is required (its name from station_list)");
    assert.equal((await use({ station: "build-box", reason: " " })).error, "say what you will run on that station and why (reason)");
    for (const timeout of [{ kind: "idle", seconds: 30 }, { kind: "idle", seconds: 90 }, { kind: "fixed", seconds: 31 * 86400 }, { kind: "always", seconds: 600 }]) {
      assert.match((await use({ station: "build-box", reason: "x", timeout })).error ?? "", /^timeout must be idle or fixed/, JSON.stringify(timeout));
    }

    // 7. Handed back by its agent (station_use done): what was asked or granted let go, the agent told by the answer.
    const three = idOf((await use({ station: "build-box", reason: "three", timeout: { kind: "fixed", seconds: 86400 } })).text);
    assert.equal((await cardsOf(three))[0].card.rig.timeout.seconds, 86400);
    assert.equal((await use({ done: true })).text, `Handed back: build-box (${three}). What this chat ran there is stopped.`);
    assert.equal((await use({ done: true })).text, "This chat holds no grant of a tasks-only station and asks for none.");

    // 8. Its chat archived: a grant given back, a request still asked dropped; an archived chat asks for nothing.
    const four = idOf((await use({ station: "build-box", reason: "four" })).text);
    const fourCard = (await cardsOf(four))[0].card.rig;
    assert.equal((await decide(pat, four, { allow: true, signed: grant({ id: four, chat: fourCard.chat, timeout: fourCard.timeout }) })).status, 200);
    const other = await ask(lee, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Other chat" });
    assert.equal(other.status, 200, other.text);
    const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const token2 = (db2.prepare("SELECT token FROM sessions WHERE key = ?").get(other.json.key) as { token: string }).token;
    db2.close();
    const use2 = async (args: Record<string, unknown>) => {
      const j: any = await (await fetch(`http://127.0.0.1:${station.door}/mcp`, {
        method: "POST", headers: { authorization: `Bearer ${token2}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "station_use", arguments: args } }),
      })).json();
      return { error: j.error?.message ?? (j.result?.isError ? String(j.result?.content?.[0]?.text ?? "") : null), text: String(j.result?.content?.[0]?.text ?? ""), raw: j };
    };
    const five = idOf((await use2({ station: "build-box", reason: "five" })).text);
    assert.equal((await ask(lee, "POST", `/threads/${tid}/archive`, {})).status, 200);
    assert.equal((await ask(lee, "POST", `/threads/${other.json.thread.id}/archive`, {})).status, 200);
    await given("the grant ended with its chat", async () => (await cardsOf(four))[0].card.rig.outcome?.status === "ended", station.err);
    assert.deepEqual((await cardsOf(four))[0].card.rig.outcome, { status: "ended", why: "对话已归档" });
    await given("the request dropped with its chat", async () => (await cardsOf(five, other.json.thread.id))[0].card.rig.outcome?.status === "denied", station.err);
    assert.deepEqual((await cardsOf(five, other.json.thread.id))[0].card.rig.outcome, { status: "denied", why: "对话已归档" });
    // (its agent's door is shut to an archived chat: refused before any request is made, no card posted)
    const cardsBefore = (await entriesOf(other.json.thread.id)).filter((e) => e.card?.rig).length;
    const six = await use2({ station: "build-box", reason: "six" });
    assert.ok(six.raw.error !== undefined || six.raw.result?.isError === true, JSON.stringify(six.raw));
    assert.equal((await entriesOf(other.json.thread.id)).filter((e) => e.card?.rig).length, cardsBefore);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

/// A full station `a` (and with `withC` another, `c`) and a tasks-only station `b` (a rig) of workspace w1, the rig
/// pat's: pinned to pat's own lock (`rig.person`, its genesis), listed to the full stations by the control plane with
/// its address. `start`/`stop` each. `extra`: more stations the full ones take as the workspace's (the test's own).
async function rigPair(pat: Log, withC = false, extra: { id: string; name: string; ips: string[] }[] = [], extraRigs: { id: string; name: string; ips: string[] }[] = []) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }];
  const a = stationDir({ language: "en", profiles });
  const b = stationDir({ language: "en" });
  const c = withC ? stationDir({ language: "en", profiles }) : null;
  const peerA = { id: a.id, name: "a", ips: [] as string[] };
  const peerC = c === null ? null : { id: c.id, name: "c", ips: [] as string[] };
  const fulls = () => [peerA, ...(peerC === null ? [] : [peerC]), ...extra];
  const rigOfB = { id: b.id, name: "build-box", owner: "pat", owner_email: "Pat@Example.com", owner_name: "Pat", ips: [] as string[] };
  const stateOf = (station: string) => station === b.id
    ? { workspace: "w1", workspace_name: "Home", name: "build-box", peers: fulls(), grant_keys: grantKeys, rig: { owner: "pat", owner_email: "pat@example.com", owner_name: "Pat", person: pat.genesis } }
    : { workspace: "w1", workspace_name: "Home", name: station === a.id ? "a" : "c", peers: fulls(), grant_keys: grantKeys, rigs: [rigOfB, ...extraRigs.map((r) => ({ ...r, owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" }))], joined: [], workspaces: [] };
  const p = await plane(stateOf);
  for (const s of [a, b, ...(c === null ? [] : [c])]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ ...stateOf(s.id), station: s.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  }
  const out = fresh("out");
  const live: Record<"a" | "b" | "c", Launched | null> = { a: null, b: null, c: null };
  const start = async (which: "a" | "b" | "c") => {
    const s = which === "a" ? a : which === "b" ? b : c!;
    const st = await launch(s.data, s.app, { PATH: binOf(`${which}-reply`), FAKE_OUT: out, FAKE_STATION: which, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    live[which] = st;
    const port = await given(`${which} mesh listening`, () => st.meshPort(), st.err);
    (which === "a" ? peerA : which === "b" ? rigOfB : peerC!).ips = [`127.0.0.1:${port}`];
    p.push();
    await given(`${which} online`, () => readJson(join(s.data, "run", "presence.json"))?.online === true, st.err);
    return st;
  };
  const stop = async (which: "a" | "b" | "c") => { await live[which]?.stop(); live[which] = null; };
  return { a, b, c, start, stop, live, signMemberJwt, out, push: () => p.push() };
}

const grantOf = (by: { id: string; sign: (b: Buffer) => string }, body: Record<string, unknown>) =>
  ({ body, sig: { key: by.id, sig: by.sign(Buffer.from(signedBytes("grant", body, sha256))) } });

const rigTakes = laneB(async () => {
  const pat = new Log("pat");
  const w = await rigPair(pat);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bind(), await bind()];
  try {
    await w.start("b");
    const station = await w.start("a");
    const port = station.meshPort()!;
    const lee = await openAdminConn(eps[0]!, w.a.id, `127.0.0.1:${port}`, w.signMemberJwt("w1", eps[0]!.id(), "member", { sub: "lee", email: "lee@example.com" }));
    const patDoor = await openAdminConn(eps[1]!, w.a.id, `127.0.0.1:${port}`, w.signMemberJwt("w1", eps[1]!.id(), "member", { sub: "pat", email: "pat@example.com" }));
    const ask = async (c: typeof lee, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    /// A chat of lee's, its agent's station_use, its entries and what the station told its agent.
    const chat = async (title: string) => {
      const made = await ask(lee, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title });
      assert.equal(made.status, 200, made.text);
      const session = made.json.key as string;
      const tid = made.json.thread.id as number;
      const db = new DatabaseSync(join(w.a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(session) as { token: string }).token;
      db.close();
      const use = async (args: Record<string, unknown>) => {
        const j: any = await (await fetch(`http://127.0.0.1:${w.live.a!.door}/mcp`, {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "station_use", arguments: args } }),
        })).json();
        return { error: j.error?.message ?? (j.result?.isError ? String(j.result?.content?.[0]?.text ?? "") : null), text: String(j.result?.content?.[0]?.text ?? ""), raw: j };
      };
      const entriesOf = async () => (await ask(lee, "GET", `/threads/${tid}/entries`)).json.entries as any[];
      const cardOf = async (rid: string) => (await entriesOf()).find((e) => e.card?.rig?.request === rid)!.card.rig;
      // (told as its station notice, hub.ts `notify`: never an entry of its chat)
      const told = (re: RegExp) => given(`the agent told ${re}`, () => toldAgent(w.out, re), w.live.a!.err);
      const request = async (reason: string, timeout?: unknown) => {
        const r = await use({ station: "build-box", reason, ...(timeout ? { timeout } : {}) });
        assert.equal(r.error, null, JSON.stringify(r.raw));
        const id = /request (rq_[0-9a-f]+)/.exec(r.text)![1]!;
        return { id, rig: await cardOf(id), session };
      };
      return { session, use, cardOf, told, request };
    };
    const secs = () => Math.floor(Date.now() / 1000);
    const signedFor = (rq: { id: string; rig: any; session: string }, by: { id: string; sign: (b: Buffer) => string }, timeout = rq.rig.timeout) =>
      grantOf(by, { v: 1, sub: "pat", ws: "w1", rig: w.b.id, station: w.a.id, session: rq.session, chat: rq.rig.chat, request: rq.id, title: rq.rig.title, by: rq.rig.by, timeout, at: secs(), exp: secs() + timeout.seconds });
    const decide = (rid: string, op: unknown) => ask(patDoor, "POST", `/rigs/requests/${rid}/decide`, op);

    // 1. Approved for two hours fixed with pat's device key, their own lock brought with it: the rig takes it.
    const c1 = await chat("GPU chat");
    const { cardOf, told } = c1;
    const exact = (t: string) => new RegExp("^" + t.replace(/[.*+?^$|()[\]{}\\]/g, "\\$&") + "$");
    const one = await c1.request("run the GPU benchmark");
    const ok = await decide(one.id, { allow: true, signed: signedFor(one, pat.app.key, { kind: "fixed", seconds: 7200 }), chain: pat.entries });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual([ok.json.request.status, ok.json.request.delivered, ok.json.request.until], ["granted", true, ok.json.request.exp]);
    assert.deepEqual(await cardOf(one.id).then((r) => r.outcome), { status: "granted", timeout: { kind: "fixed", seconds: 7200 }, delivered: true, until: ok.json.request.until });
    await told(new RegExp(`Your request ${one.id} for the tasks-only station build-box was granted by pat@example\\.com \\(for 2 h\\): use it as any station, by its name, with station_task`));

    // 2. Another chat request signed with a key that is not on pat's own lock: the rig refuses it, so it ends refused.
    const stranger = movedEd();
    const c2 = await chat("Test chat");
    const two = await c2.request("a test run");
    const no = await decide(two.id, { allow: true, signed: signedFor(two, stranger), chain: pat.entries });
    const refusedThere = "这台 station 拒绝了这份授权：signed by a key that is not on this rig's person's own lock";
    assert.equal(no.status, 200, no.text);
    assert.deepEqual([no.json.request.status, no.json.request.why], ["denied", refusedThere]);
    assert.deepEqual((await c2.cardOf(two.id)).outcome, { status: "denied", why: refusedThere });
    await c2.told(exact(`Your request ${two.id} for the tasks-only station build-box was refused (${refusedThere}).`));

    // 3. The rig away: approved, the grant waits here; the rig back, it is brought, and the agent told then.
    await w.stop("b");
    const c3 = await chat("Build chat");
    const three = await c3.request("a build");
    const away = await decide(three.id, { allow: true, signed: signedFor(three, pat.app.key), chain: pat.entries });
    assert.equal(away.status, 200, away.text);
    assert.deepEqual([away.json.request.status, away.json.request.delivered], ["granted", false]);
    await c3.told(new RegExp(`Your request ${three.id} .*was approved by pat@example\\.com, but it is not reached now`));
    await w.start("b");
    await given("the grant brought once the rig is back", async () => (await c3.cardOf(three.id)).outcome?.delivered === true, w.live.a!.err, 120_000);
    await c3.told(new RegExp(`Your request ${three.id} for the tasks-only station build-box was granted by pat@example\\.com \\(until this chat has used it for nothing for 1 h`));

    // 4. A grant the rig ends there: pat takes the phone that signed it off their own lock, and the rig, brought that
    //    lock with another grant, ends what the phone signed. Said in that chat's card and to its agent, the rig not
    //    told back.
    const phone = { key: movedEd(), signer: movedEd(), base: movedEd() };
    pat.add("device", { key: phone.key.id, id: phone.base.hex, label: "phone", sign_key: phone.signer.id });
    const c4 = await chat("Phone chat");
    const four = await c4.request("signed on the phone");
    const byPhone = await decide(four.id, { allow: true, signed: signedFor(four, phone.key), chain: pat.entries });
    assert.deepEqual([byPhone.status, byPhone.json?.request?.delivered], [200, true], byPhone.text);
    pat.add("device.remove", { key: phone.key.id });
    const c5 = await chat("Later chat");
    const five = await c5.request("after the phone");
    const later = await decide(five.id, { allow: true, signed: signedFor(five, pat.app.key), chain: pat.entries });
    assert.deepEqual([later.status, later.json?.request?.delivered], [200, true], later.text);
    await given("the rig's end told here", async () => (await c4.cardOf(four.id)).outcome?.status === "ended", w.live.a!.err, 60_000);
    // (a device's removal is no reason module.ts words: the rig's end said as over)
    assert.deepEqual((await c4.cardOf(four.id)).outcome, { status: "ended", why: "已结束" });
    await c4.told(new RegExp(`Your grant ${four.id} of the tasks-only station build-box ended \\(已结束\\)`));
    assert.equal((await c5.cardOf(five.id)).outcome?.status, "granted", "the other grant stands");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await w.stop("a");
    await w.stop("b");
  }
});
test("blackbox: what the rig's person signed is brought to the rig, which takes it; a key not on their lock it refuses; away, the grant is brought when it is back; its end there is told here", { skip, timeout: 420000 }, () => rigTakes);

// A request nobody decides for a day is let go (requests.ts: denied, 一天内无人处理): the request's own `at` a day back in
// the store, as a station restarted a day later finds it.
const dayOld = laneB(async () => {
  const pat = new Log("pat");
  const w = await rigPair(pat);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    let station = await w.start("a");
    const door = async () => openAdminConn(ep, w.a.id, `127.0.0.1:${station.meshPort()!}`, w.signMemberJwt("w1", ep.id(), "member", { sub: "lee", email: "lee@example.com" }));
    let lee = await door();
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(lee.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      return { status: r.status, text: r.body.toString("utf8"), json: (() => { try { return JSON.parse(r.body.toString("utf8")); } catch { return null; } })() };
    };
    const made = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Day chat" });
    assert.equal(made.status, 200, made.text);
    const dbPath = join(w.a.data, "stillfail.db");
    const ro = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    const token = (ro.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
    ro.close();
    const use = async (args: Record<string, unknown>) => {
      const j: any = await (await fetch(`http://127.0.0.1:${station.door}/mcp`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "station_use", arguments: args } }),
      })).json();
      return String(j.result?.content?.[0]?.text ?? JSON.stringify(j));
    };
    const cardOf = async (rid: string) => ((await ask("GET", `/threads/${made.json.thread.id}/entries`)).json.entries as any[]).find((e) => e.card?.rig?.request === rid)!.card.rig;
    const first = /request (rq_[0-9a-f]+)/.exec(await use({ station: "build-box", reason: "a long wait" }))![1]!;
    assert.equal((await cardOf(first)).outcome, undefined);
    await w.stop("a");
    const rw = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      const row = rw.prepare("SELECT body FROM rig_requests WHERE id = ?").get(first) as { body: string };
      const body = JSON.parse(row.body);
      body.at -= 86_401;
      rw.prepare("UPDATE rig_requests SET body = ? WHERE id = ?").run(JSON.stringify(body), first);
    } finally {
      rw.close();
    }
    station = await w.start("a");
    lee = await door();
    await given("the day-old request let go", async () => (await cardOf(first)).outcome?.status === "denied", station.err);
    assert.deepEqual((await cardOf(first)).outcome, { status: "denied", why: "一天内无人处理" });
    const again = /request (rq_[0-9a-f]+)/.exec(await use({ station: "build-box", reason: "again" }))![1]!;
    assert.notEqual(again, first, "a new request, the old one gone");
  } finally {
    await ep.close();
    await w.stop("a");
  }
});
test("blackbox: a request nobody decided within a day is let go, its card closed; asked again, a new one", { skip, timeout: 120000 }, () => dayOld);

// ---- Security mode (rigs/adds.ts): a rig the control plane lists is the workspace's only once its person signed for
// it with a key the workspace's lock knows as theirs. The lock in mesh/lock.json; each person's device the lock's. ----
const RIG_SEC = "cc".repeat(32);
/// An Ed25519 key from its 32-byte seed (the seed an iroh endpoint is bound with), signing as lock-moved-world.ts' keys.
function seedKey(seed: Buffer) {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}
const addOf = (by: { id: string; sign: (b: Buffer) => string }, more: Record<string, unknown> = {}) => {
  const body = { v: 1, sub: "pat", ws: "w1", rig: RIG_SEC, at: Math.floor(Date.now() / 1000), ...more };
  return { body, sig: { key: by.id, sig: by.sign(Buffer.from(signedBytes("add", body, sha256))) } };
};

const securityAdds = laneC(async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  // pat's device: its endpoint bound with its base key's seed, as an app's, so their own lock can name it.
  const patSeed = randomBytes(32);
  const patBase = seedKey(patSeed);
  const [aliceEp, patEp] = [await bind(), await addon.bind({ secretKey: patSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" })];
  const aliceKey = movedEd(), patKey = movedEd();
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const rigs = [{ id: RIG_SEC, name: "build-box", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, rigs, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const genesisBody = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: grantKeys,
    members: [{ sub: "alice", email: "alice@example.com", role: "owner" }, { sub: "pat", email: "pat@example.com", role: "member" }],
    devices: [{ id: aliceEp.id(), sub: "alice", kind: "app", label: "alice", sign_key: aliceKey.id }, { id: patEp.id(), sub: "pat", kind: "app", label: "pat", sign_key: patKey.id }],
    passkeys: [], stations: [{ key: a.id, name: "a" }], gateways: [],
  };
  const entries = [movedSigned({ v: 1, ws: "w1", seq: 0, prev: null, at: 1000, kind: "genesis", body: genesisBody } as never, aliceKey)];
  writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries }));
  let station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const pat = await openAdminConn(patEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", patEp.id(), "member", { sub: "pat", email: "pat@example.com" }));
    assert.ok(pat.helloReply.ok, JSON.stringify(pat.helloReply));
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(pat.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const rigNow = async (c = pat) => {
      const r = await adminRaw(c.conn, "GET", "/rigs", { "stillfail-lang": "en" });
      const j = JSON.parse(r.body.toString("utf8"));
      const it = j.rigs.find((x: any) => x.id === RIG_SEC);
      return { waiting: it.waiting, vouched: it.vouched };
    };
    // Listed by the control plane, not signed for: waiting, not the workspace's.
    assert.deepEqual(await rigNow(), { waiting: true, vouched: false });
    // The owner of the workspace does not sign for another's rig; a stranger's key signs for nothing; for this rig, in
    // this workspace, by the person the control plane says it is of; a signature that holds.
    const refused = async (signed: unknown, why: string) => {
      const r = await ask("POST", `/rigs/${RIG_SEC}/add`, { signed });
      assert.deepEqual([r.status, r.json?.error], [422, why], r.text);
    };
    const notOwn = "signed by a key the workspace's lock does not know as that member's own";
    await refused(addOf(aliceKey), notOwn);
    await refused(addOf(movedEd()), notOwn);
    await refused(addOf(patKey, { rig: "dd".repeat(32) }), "signed for another rig or workspace");
    await refused(addOf(patKey, { ws: "other" }), "signed for another rig or workspace");
    await refused(addOf(aliceKey, { sub: "alice" }), "not signed by the person this rig is said to be of");
    await refused({ ...addOf(patKey), sig: { key: patKey.id, sig: "00".repeat(64) } }, "the signature does not hold");
    // A device on pat's own lock, while the workspace's lock does not bind pat to it: not the workspace's word.
    const patLog = new Log("pat", { key: movedEd(), signer: movedEd(), base: patBase });
    await refused(addOf(patLog.app.signer), notOwn);
    assert.deepEqual(await rigNow(), { waiting: true, vouched: false });
    const good = await ask("POST", `/rigs/${RIG_SEC}/add`, { signed: addOf(patKey) });
    assert.deepEqual([good.status, good.json], [200, { vouched: true }], good.text);
    assert.deepEqual(await rigNow(), { waiting: false, vouched: true });

    // The lock binds pat to their own lock: a device on it signs for their rig as well.
    const restart = async (more: Entry[]) => {
      await station.stop();
      entries.push(...more);
      writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries }));
      writeFileSync(join(a.data, "mesh", "person-chains.json"), JSON.stringify({ chains: { [patLog.genesis]: patLog.entries }, heard: { [patLog.genesis]: ["w1"] } }));
      station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
      const port2 = await given("mesh listening again", () => station.meshPort(), station.err);
      await given("online again", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      return port2;
    };
    const bound = movedSigned({ v: 1, ws: "w1", seq: 1, prev: entryHash(entries[0]!), at: 2000, kind: "person", body: { sub: "pat", person: patLog.genesis } } as never, patKey);
    let port2 = await restart([bound]);
    // (pat's hello names their device by its base key with its proof for this endpoint, as an app's does)
    const conn = await patEp.connect({ id: a.id, relays: [], ips: [`127.0.0.1:${port2}`] }, Buffer.from("stillfail/admin/1"));
    const ctrl = await conn.openBi();
    await writeLine(ctrl, { credential: signMemberJwt("w1", patEp.id(), "member", { sub: "pat", email: "pat@example.com" }), lock: { device: patBase.hex, proof: patBase.sign(endpointBytes("w1", patEp.id())) } });
    const pat2 = { conn, helloReply: await new LineReader(ctrl).line() };
    assert.ok(pat2.helloReply.ok, JSON.stringify(pat2.helloReply));
    const viaOwn = await adminRaw(pat2.conn, "POST", `/rigs/${RIG_SEC}/add`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: addOf(patLog.app.signer) })));
    assert.equal(viaOwn.status, 200, viaOwn.body.toString("utf8"));
    assert.deepEqual(await rigNow(pat2 as never), { waiting: false, vouched: true });

    // Out of the workspace, their rigs go with them: the rig is waiting again, as alice sees it.
    const removed = movedSigned({ v: 1, ws: "w1", seq: 2, prev: entryHash(bound), at: 2500, kind: "member.remove", body: { sub: "pat" } } as never, aliceKey);
    port2 = await restart([removed]);
    const alice = await openAdminConn(aliceEp, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", aliceEp.id(), "owner", { sub: "alice", email: "alice@example.com" }));
    assert.ok(alice.helloReply.ok, JSON.stringify(alice.helloReply));
    assert.deepEqual(await rigNow(alice), { waiting: true, vouched: false });
  } finally {
    await aliceEp.close(); await patEp.close();
    await station.stop();
  }
});
test("blackbox: in security mode a rig is the workspace's once its person signed for it with a key the lock knows as theirs; out of the workspace, their rigs go with them", { skip, timeout: 180000 }, () => securityAdds);

// A lock moved to its people's logs (lock-moved-world.ts): a rig's add held by the state in force, and let go when a
// body changes it (carol admitted again by bob, an admin, as a viewer, who adds no rigs), the root log's head the same.
const movedAdds = laneC(async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const ws = "01HMOVEDRIGSRIGSRIGSRIGSRI";
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const carolSeed = randomBytes(32);
  const carolBase = seedKey(carolSeed);
  const carolEp = await addon.bind({ secretKey: carolSeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const alice = new Log("alice"), bob = new Log("bob"), carol = new Log("carol", { key: movedEd(), signer: movedEd(), base: carolBase });
  const settings = { origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: grantKeys };
  const body = {
    ...settings, owner: "alice",
    members: [["alice", "owner"], ["bob", "admin"], ["carol", "member"]].map(([sub, role]) => ({ sub, email: `${sub}@x.com`, role })),
    devices: [alice, bob, carol].map((l) => ({ id: l.app.base.hex, sub: l.sub, kind: "app", label: l.sub, sign_key: l.app.signer.id })),
    passkeys: [], stations: [{ key: a.id, name: "a" }], gateways: [],
  };
  const first = movedSigned({ v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as never, alice.app.signer);
  const moved = movedSigned({ v: 1, ws, seq: 1, prev: entryHash(first), at: 1000, kind: "moved", body: { root: alice.genesis } } as never, alice.app.signer);
  alice.say("open", { ...settings, email: "alice@x.com" }, ws);
  alice.say("member", { sub: "bob", email: "bob@x.com", lock: bob.genesis, role: "admin" }, ws);
  const carolAdmit = alice.say("member", { sub: "carol", email: "carol@x.com", lock: carol.genesis, role: "member" }, ws);
  alice.say("station", { key: a.id }, ws);
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const rigs = [{ id: RIG_SEC, name: "build-box", owner: "carol", owner_email: "carol@x.com", owner_name: "Carol" }];
  const membership = { workspace: ws, workspace_name: "Moved", name: "a", peers, grant_keys: grantKeys, rigs, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh", "locks"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries: [first, moved] }));
  const keepLogs = () => {
    writeFileSync(join(a.data, "mesh", "person-chains.json"), JSON.stringify({
      chains: Object.fromEntries([alice, bob, carol].map((l) => [l.genesis, l.entries])),
      heard: Object.fromEntries([alice, bob, carol].map((l) => [l.genesis, [ws]])),
    }));
    writeFileSync(join(a.data, "mesh", "locks", `${ws}.bodies.json`), JSON.stringify({ bodies: [alice, bob, carol].flatMap((l) => [...l.bodies.values()]) }));
  };
  keepLogs();
  let station: Launched | null = null;
  const up = async () => {
    station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const st = station;
    const port = await given("mesh listening", () => st.meshPort(), st.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, st.err);
    const conn = await carolEp.connect({ id: a.id, relays: [], ips: [`127.0.0.1:${port}`] }, Buffer.from("stillfail/admin/1"));
    const ctrl = await conn.openBi();
    await writeLine(ctrl, { credential: signMemberJwt(ws, carolEp.id(), "member", { sub: "carol", email: "carol@x.com" }), lock: { device: carolBase.hex, proof: carolBase.sign(endpointBytes(ws, carolEp.id())) } });
    const hello = await new LineReader(ctrl).line();
    assert.ok(hello.ok, JSON.stringify(hello));
    return conn;
  };
  const rigNow = async (conn: any) => {
    const r = await adminRaw(conn, "GET", "/rigs", { "stillfail-lang": "en" });
    const it = JSON.parse(r.body.toString("utf8")).rigs.find((x: any) => x.id === RIG_SEC);
    return { waiting: it.waiting, vouched: it.vouched };
  };
  try {
    let conn = await up();
    assert.deepEqual(await rigNow(conn), { waiting: true, vouched: false });
    const add = (by: { id: string; sign: (b: Buffer) => string }) => {
      const b = { v: 1, sub: "carol", ws, rig: RIG_SEC, at: Math.floor(Date.now() / 1000) };
      return { body: b, sig: { key: by.id, sig: by.sign(Buffer.from(signedBytes("add", b, sha256))) } };
    };
    const taken = await adminRaw(conn, "POST", `/rigs/${RIG_SEC}/add`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: add(carol.app.signer) })));
    assert.equal(taken.status, 200, taken.body.toString("utf8"));
    assert.deepEqual(await rigNow(conn), { waiting: false, vouched: true });
    // bob, an admin, takes carol's admit back and admits her again as a viewer: bodies of his change the state, the
    // root log's head the same.
    await station!.stop();
    bob.say("member.remove", { sub: "carol", cancels: [carolAdmit.h] }, ws);
    bob.say("member", { sub: "carol", email: "carol@x.com", lock: carol.genesis, role: "viewer" }, ws);
    keepLogs();
    conn = await up();
    assert.deepEqual(await rigNow(conn), { waiting: true, vouched: false }, "a viewer's rig is not held");
  } finally {
    await carolEp.close();
    await station?.stop();
  }
});
test("blackbox: on a lock moved to its people's logs a rig's add is held by the state in force, and let go when a body changes it", { skip, timeout: 180000 }, () => movedAdds);

/// A station of w1 the test plays on loopback iroh (rigs/module.ts' peer side): it answers what it is asked with
/// `answer` and asks (`ask`) as that station.
async function fakeStation(name: string, answer: (request: any) => unknown = (r) => { throw new Error(`unknown method ${r.method}`); }) {
  const ep = await loadAddon([process.env.STILLFAIL_MESH_NATIVE!]).bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [PEER_BYTES_ALPN, PEER_ALPN], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const sock = ep.sockets().find((x: string) => x.startsWith("127.0.0.1:"))!;
  const peers: { id: string; name: string; ips: string[] }[] = [];
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "w1", workspace_name: "Home", name, station: ep.id(), peers, revocations: [], joined: [] },
    lock: null, peersCurrent: true, relays: () => [],
  });
  const conns: any[] = [];
  void (async () => {
    for (;;) {
      const conn = await ep.accept();
      if (!conn) return;
      conns.push(conn);
      void servePeer(conn, cloud, { handle: async (_ws: string, _peer: string, req: any) => (req.method === "describe" ? { protocol: 1, version: "0.1.99", tasks: false, peerPool: true } : answer(req)) } as any).catch(() => {});
    }
  })();
  const call = peerCall(ep, cloud, (id) => ({ id, ips: peers.find((p) => p.id === id)?.ips ?? [] }));
  const ask = (station: string, request: Record<string, unknown>) => call(station, "w1", { workspace: "w1", ...request }) as Promise<any>;
  const close = async () => { call.close?.(); for (const c of conns) c.close(0, ""); await ep.close(); };
  return { id: ep.id() as string, name, ips: [sock], peers, ask, close };
}

const ledChild = laneA(async () => {
  const pat = new Log("pat");
  const rogue = await fakeStation("rogue");
  const rogueRig = await fakeStation("rogue-rig");
  const w = await rigPair(pat, true, [{ id: rogue.id, name: "rogue", ips: rogue.ips }], [{ id: rogueRig.id, name: "rogue-rig", ips: rogueRig.ips }]);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const ep2 = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    await w.start("b");
    await w.start("c");
    const st = await w.start("a");
    for (const [id, l] of [[w.a.id, w.live.a!], [w.c!.id, w.live.c!]] as const) for (const f of [rogue, rogueRig]) f.peers.push({ id, name: id === w.a.id ? "a" : "c", ips: [`127.0.0.1:${l.meshPort()}`] });
    const lee = await openAdminConn(ep, w.a.id, `127.0.0.1:${st.meshPort()}`, w.signMemberJwt("w1", ep.id(), "member", { sub: "lee", email: "lee@example.com" }));
    const patDoor = await openAdminConn(ep2, w.a.id, `127.0.0.1:${st.meshPort()}`, w.signMemberJwt("w1", ep2.id(), "member", { sub: "pat", email: "pat@example.com" }));
    const ask = async (c: typeof lee, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const made = await ask(lee, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Parent" });
    assert.equal(made.status, 200, made.text);
    const parent = made.json.key as string;
    const tid = made.json.thread.id as number;
    const ro = new DatabaseSync(join(w.a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const token = (ro.prepare("SELECT token FROM sessions WHERE key = ?").get(parent) as { token: string }).token;
    ro.close();
    const tool = async (name: string, args: Record<string, unknown>) => {
      const j: any = await (await fetch(`http://127.0.0.1:${w.live.a!.door}/mcp`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      })).json();
      return { error: j.error?.message ?? (j.result?.isError ? String(j.result?.content?.[0]?.text ?? "") : null), text: String(j.result?.content?.[0]?.text ?? ""), raw: j };
    };
    const opened = async (args: Record<string, unknown>) => {
      const r = await tool("chat_create", { for: "me", text: "build", runtime: "claude", model: "claude-opus-5-5", ...args });
      assert.equal(r.error, null, JSON.stringify(r.raw));
      return /^Opened (\S+);/.exec(r.text)![1]!;
    };
    await opened({ key: "same-kid", title: "Same Kid" });
    const farLink = await opened({ key: "far-kid", title: "Far Kid", station: "c" });
    const secs = () => Math.floor(Date.now() / 1000);
    const cardsOf = async () => ((await ask(lee, "GET", `/threads/${tid}/entries`)).json.entries as any[]).filter((e) => e.card?.rig).map((e) => e.card.rig);
    // (told as its station notice, hub.ts `notify`: never an entry of its chat)
    const told = (re: RegExp) => given(`the agent told ${re}`, () => toldAgent(w.out, re), w.live.a!.err);
    const grantFor = (rig: any, station: string) => grantOf(pat.app.key, { v: 1, sub: "pat", ws: "w1", rig: w.b.id, station, session: rig.session, chat: rig.chat, request: rig.request, title: rig.title, by: rig.by, timeout: rig.timeout, at: secs(), exp: secs() + rig.timeout.seconds });
    const decide = (rid: string, op: unknown) => ask(patDoor, "POST", `/rigs/requests/${rid}/decide`, op);

    // (a card that never came says where its words went: every rig card here, the parent's threads, what it was told)
    const whereCards = (asked: { text: string }) => {
      const db = new DatabaseSync(join(w.a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const cards = db.prepare("SELECT e.thread, e.n, e.author, json_extract(e.card, '$.rig.request') AS request FROM entries e WHERE e.card LIKE '%\"rig\"%' ORDER BY e.thread, e.n").all();
        const threads = db.prepare("SELECT ts.thread, ts.left_at, t.surface, (SELECT MAX(d.rowid) FROM deliveries d WHERE d.session = ts.session AND d.thread = ts.thread) AS last_delivery FROM thread_sessions ts JOIN threads t ON t.id = ts.thread WHERE ts.session = ?").all(parent);
        return `asked: ${asked.text}\nrig cards: ${JSON.stringify(cards)}\nparent's threads (card asked in ${tid}): ${JSON.stringify(threads)}`;
      } finally { db.close(); }
    };
    // 1. A child on this station, asked for by its parent: the card on the parent's chat, the grant the child's.
    const sameAsk = await tool("station_use", { station: "build-box", reason: "build child", chat: "same-kid" });
    assert.equal(sameAsk.error, null, JSON.stringify(sameAsk.raw));
    assert.match(sameAsk.text, /^Your request rq_[0-9a-f]+ for child chat “Same Kid” \(chat:[^)]+\) to use build-box waits for its owner pat@example\.com to approve it on the card in your chat\./);
    const sameCard = (await given("the card of sameCard", async () => (await cardsOf()).find((c) => c.title === "Same Kid") ?? null, async () => `${whereCards(sameAsk)}\n${await w.live.a!.err()}`))!;
    assert.notEqual(sameCard.session, parent, "the grant is the child's");
    assert.deepEqual([sameCard.station, sameCard.targetStation], [w.a.id, undefined]);
    const sameOk = await decide(sameCard.request, { allow: true, signed: grantFor(sameCard, w.a.id), chain: pat.entries });
    assert.deepEqual([sameOk.status, sameOk.json?.request?.status, sameOk.json?.request?.delivered], [200, "granted", true], sameOk.text);
    // (the parent's own grant beside it)
    const ownAsk = await tool("station_use", { station: "build-box", reason: "parent own" });
    assert.equal(ownAsk.error, null, JSON.stringify(ownAsk.raw));
    const ownCard = (await given("the card of ownCard", async () => (await cardsOf()).find((c) => c.session === parent) ?? null, async () => `${whereCards(ownAsk)}\n${await w.live.a!.err()}`))!;
    assert.match(ownAsk.text, new RegExp(ownCard.request));
    assert.equal((await decide(ownCard.request, { allow: true, signed: grantFor(ownCard, w.a.id), chain: pat.entries })).json?.request?.delivered, true);

    // 2. Which child: by key, by link; another's chat is no child; a key two children share is said so.
    assert.equal((await tool("station_use", { station: "build-box", reason: "x", chat: "stranger" })).error, "chat is not a direct child chat you opened (give the link, key, or session id from chat_create)");
    await opened({ key: "twin", title: "Twin Here" });
    await opened({ key: "twin", title: "Twin There", station: "c" });
    assert.equal((await tool("station_use", { station: "build-box", reason: "x", chat: "twin" })).error, "multiple direct child chats match \"twin\": give the chat link or session id");

    // 3. A child on another station: the card names that station; an app from before signing for this one is told to
    //    update; the rig away, the grant waits (undelivered, not ended by what the rig says as it comes back) and is
    //    brought through the child's station once the rig is back.
    const farAsk = await tool("station_use", { station: "build-box", reason: "remote child build", chat: farLink });
    assert.equal(farAsk.error, null, JSON.stringify(farAsk.raw));
    assert.match(farAsk.text, /for child chat “Far Kid” \(chat:[^)]+\) to use build-box waits for its owner/);
    const farCard = (await given("the card of farCard", async () => (await cardsOf()).find((c) => c.title === "Far Kid") ?? null, async () => `${whereCards(farAsk)}\n${await w.live.a!.err()}`))!;
    assert.deepEqual([farCard.station, farCard.targetStation], [w.c!.id, w.c!.id]);
    const oldApp = await decide(farCard.request, { allow: true, signed: grantFor(farCard, w.a.id), chain: pat.entries });
    assert.equal(oldApp.status, 422, oldApp.text);
    assert.match(oldApp.json?.error ?? "", /update the app/);
    await w.stop("b");
    const farOk = await decide(farCard.request, { allow: true, signed: grantFor(farCard, w.c!.id), chain: pat.entries });
    assert.deepEqual([farOk.status, farOk.json?.request?.status, farOk.json?.request?.delivered], [200, "granted", false], farOk.text);
    await told(new RegExp(`Your request ${farCard.request} for child chat “Far Kid” \\(chat:[^)]+\\) to use build-box was approved by pat@example\\.com, but could not be delivered yet`));
    await w.start("b");
    await given("brought through the child's station", async () => (await cardsOf()).find((c) => c.request === farCard.request)?.outcome?.delivered === true, w.live.a!.err, 60_000);
    assert.equal((await cardsOf()).find((c) => c.request === farCard.request)?.outcome?.status, "granted");
    await told(new RegExp(`Your request ${farCard.request} for child chat “Far Kid” \\(chat:[^)]+\\) to use build-box was granted by pat@example\\.com`));

    // 4. Handed back for a child (here and there): that child's alone, the parent's own grant standing.
    assert.equal((await tool("station_use", { done: true, chat: "same-kid" })).text, `Handed back for child chat Same Kid: build-box (${sameCard.request}). What it ran there is stopped.`);
    assert.equal((await tool("station_use", { done: true, chat: "far-kid" })).text, `Handed back for child chat Far Kid: build-box (${farCard.request}). What it ran there is stopped.`);
    assert.equal((await tool("station_use", { done: true, chat: "same-kid" })).text, "Child chat Same Kid holds no grant of a tasks-only station and asks for none.");
    assert.equal((await cardsOf()).find((c) => c.request === ownCard.request)?.outcome?.status, "granted", "the parent's own grant stands");

    // 5. On the child's station: only its parent station asks for a child (a tasks-only station not at all); a grant
    //    adopted there for its child, its id never another request's, one grant a child; released by its id alone.
    const epC = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    try {
      const leeC = await openAdminConn(epC, w.c!.id, `127.0.0.1:${w.live.c!.meshPort()}`, w.signMemberJwt("w1", epC.id(), "member", { sub: "lee", email: "lee@example.com" }));
      const kids: { key: string; chat: string; tid: number }[] = [];
      for (const t of ["Kid One", "Kid Two"]) {
        const m = await ask(leeC, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: t });
        assert.equal(m.status, 200, m.text);
        kids.push({ key: m.json.key, chat: `CHAT/${m.json.key}`, tid: m.json.thread.id });
      }
      const refusedAs = (p: Promise<unknown>) => p.then((x) => assert.fail(`taken: ${JSON.stringify(x)}`), (e) => String((e as Error).message ?? e));
      assert.match(await refusedAs(rogue.ask(w.c!.id, { method: "rig.delegate.grant", request: { id: "r-x", session: kids[0]!.key }, signed: {} })), /not the parent station of this child chat/);
      const dbC = new DatabaseSync(join(w.c!.data, "stillfail.db"), { timeout: 10000 });
      for (const [i, k] of kids.entries()) dbC.prepare("INSERT INTO opened_chats(child_station, child, parent_station, parent, key, title, created_at, led) VALUES ('', ?, ?, 'rogue-parent', ?, ?, 1, 1)").run(k.key, rogue.id, `kid-${i}`, `Kid ${i}`);
      dbC.close();
      const adopt = (id: string, kid: { key: string; chat: string }) => {
        const timeout = { kind: "idle", seconds: 3600 };
        const signed = grantOf(pat.app.key, { v: 1, sub: "pat", ws: "w1", rig: w.b.id, station: w.c!.id, session: kid.key, chat: kid.chat, request: id, title: "Kid", by: "lee@example.com", timeout, at: secs(), exp: secs() + 3600 });
        const meta = { id, rig: w.b.id, rigName: "build-box", owner: "pat", ownerEmail: "pat@example.com", session: kid.key, chat: kid.chat, title: "Kid", by: "lee@example.com", reason: "remote child build", timeout, at: secs() };
        return rogue.ask(w.c!.id, { method: "rig.delegate.grant", request: meta, signed, chain: pat.entries });
      };
      const adopted = await adopt("r-adopted", kids[0]!);
      assert.equal(adopted.delivered, true, JSON.stringify(adopted));
      assert.match(await refusedAs(adopt("r-adopted", kids[1]!)), /grant id belongs to another request/);
      assert.match(await refusedAs(adopt("r-adopted-2", kids[0]!)), /already holds grant r-adopted/);
      assert.equal((await adopt("r-sibling", kids[1]!)).delivered, true);
      // (a tasks-only station is no station that asks for chats here: refused before any child is looked at)
      assert.match(await refusedAs(rogueRig.ask(w.c!.id, { method: "rig.delegate.grant", request: { id: "r-y", session: kids[1]!.key }, signed: {} })), /^tasks-only stations cannot delegate rig requests$/);
      const released = await rogue.ask(w.c!.id, { method: "rig.delegate.release", session: kids[0]!.key, rig: w.b.id, request: "r-adopted" });
      assert.deepEqual(released.requests.map((r: any) => [r.id, r.status]), [["r-adopted", "ended"]]);
      const rows = new DatabaseSync(join(w.c!.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const sib = rows.prepare("SELECT status FROM rig_requests WHERE id = 'r-sibling'").get() as { status: string };
      rows.close();
      assert.equal(sib.status, "granted", "its sibling's grant stands");
      // (a child the store keeps in another workspace: none of this one's)
      const moveKid = new DatabaseSync(join(w.c!.data, "stillfail.db"), { timeout: 10000 });
      moveKid.prepare("UPDATE sessions SET ws = 'w2' WHERE key = ?").run(kids[0]!.key);
      moveKid.close();
      assert.match(await refusedAs(adopt("r-elsewhere", kids[0]!)), /child chat is in another workspace/);
      // (an archived child: nothing asked for it)
      assert.equal((await ask(leeC, "POST", `/threads/${kids[1]!.tid}/archive`, {})).status, 200);
      assert.match(await refusedAs(adopt("r-late", kids[1]!)), /child chat is archived or gone/);
    } finally {
      await epC.close();
    }
  } finally {
    await ep.close(); await ep2.close(); await rogue.close(); await rogueRig.close();
    await w.stop("a"); await w.stop("c"); await w.stop("b");
  }
});
test("blackbox: a led child chat's request: the card on its parent; a child on another station named on it, an old app's signature refused, its grant adopted there; only the parent station asks for its child; a grant handed back alone", { skip, timeout: 240000 }, () => ledChild);

// A request from a chat of a Comma task (rigs/requests.ts `post`): the words said in the Comma task as plain text, the
// card where the rig's person decides it, in the session's own still.fail chat (made, then used again); a hidden one
// none, the words alone. The Comma the station dials is the test's (fake-comma.ts): what it was sent is what the task
// shows. The words are the station's language's (`station.rig.card.*`), English, then Chinese.
const commaTask = laneD(async () => {
  const fake = await FakeCommaServer.start();
  fake.answer = (req) => (req.method === "task.post" ? { seq: fake.posts().length + 100 } : {});
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [{ id: "cm", kind: "comma", enabled: true, bind: { runtime: "claude", profile: "cc" }, comma: { server: fake.base, token: "salix_conn_rig" }, createdBy: { id: "pat@example.com", name: "Pat" } }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const rigs = [{ id: RIG_ID, name: "build-box", owner: "pat", owner_email: "pat@example.com", owner_name: "Pat" }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, rigs, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  let station = await launch(a.data, a.app, env);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    let port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    await given("Comma dialed", () => fake.socket !== null, station.err);
    const inv = await fake.request("task.invite", { task: "cnv_rig", start: { requester: "u_pat", title: "Build iOS", runtime: "claude", model: "claude-opus-5-5" } });
    const session = inv.result.session as string;
    await fake.request("task.put", { task: "cnv_rig", through: 1, messages: [{ seq: 1, author: { kind: "person", id: "u_pat", name: "Pat" }, text: "Run iOS build" }] });
    const ro = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const token = await given("the task's session", () => (ro.prepare("SELECT token FROM sessions WHERE key = ?").get(session) as { token: string } | undefined)?.token ?? null, station.err);
    const useOf = async (args: Record<string, unknown>) => {
      const j: any = await (await fetch(`http://127.0.0.1:${station.door}/mcp`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "station_use", arguments: args } }),
      })).json();
      return { text: String(j.result?.content?.[0]?.text ?? JSON.stringify(j)), isError: j.result?.isError === true };
    };
    const use = async (args: Record<string, unknown>) => (await useOf(args)).text;
    const patJwt = signMemberJwt("w1", ep.id(), "member", { sub: "pat", email: "pat@example.com" });
    let pat = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, patJwt);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(pat.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      return { status: r.status, text: r.body.toString("utf8") };
    };
    // (the Task's thread is no session's own, store.ts `openThread`: the session's threads are those it is in)
    const threads = () => ro.prepare("SELECT t.id, t.surface, t.channel || '/' || t.thread_ts AS chat, t.hidden_at FROM threads t JOIN thread_sessions m ON m.thread = t.id WHERE m.session = ? ORDER BY t.id").all(session) as { id: number; surface: string; chat: string; hidden_at: number | null }[];
    const cardsIn = (thread: number) => (ro.prepare("SELECT text, card FROM entries WHERE thread = ? AND card IS NOT NULL").all(thread) as { text: string; card: string }[]).map((e) => ({ text: e.text, card: JSON.parse(e.card) }));
    const commaThread = threads().find((t) => t.surface === "comma:cm")!;
    assert.equal(commaThread.chat, inv.result.thread);
    const idOf = (text: string) => /request (rq_[0-9a-f]+)/.exec(text)![1]!;
    const signedFor = (rig: any) => {
      const body = { v: 1, sub: "pat", ws: "w1", rig: RIG_ID, station: a.id, session, chat: rig.chat, request: rig.request, title: rig.title, by: rig.by, timeout: rig.timeout, at: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + rig.timeout.seconds };
      return { body, sig: { key: patKey.id, sig: patKey.sign(Buffer.from(signedBytes("grant", body, sha256))) } };
    };
    const patKey = movedEd();
    // What the Comma task was sent of a rig (task.post), and what its chat keeps of it.
    // (the agent's own posts, the fake runtime's, say what station_use answered: those are left out)
    const hint = { en: "\n\nIts owner pat@example.com must approve it in the still.fail app.", zh: "\n\n请它的所有者 pat@example.com 在 still.fail app 中批准。" };
    const isNotice = (text: unknown) => typeof text === "string" && (text.endsWith(hint.en) || text.endsWith(hint.zh));
    const notices = () => fake.posts().filter((q: any) => q.task === "cnv_rig" && isNotice(q.text)) as any[];
    const kept = () => (ro.prepare("SELECT author_kind AS kind, text, card FROM entries WHERE thread = ? ORDER BY n").all(commaThread.id) as any[]).filter((e) => isNotice(e.text)).map((e) => [e.kind, e.text, e.card]);

    // 1. No still.fail chat yet: the session's own is made and the card goes there; the Comma task's chat carries no
    //    card (the words beside it, which say its owner approves it in the still.fail app).
    const first = idOf(await use({ station: "build-box", reason: "run iOS signing" }));
    const homes = threads().filter((t) => t.surface === "chat");
    assert.equal(homes.length, 1, JSON.stringify(threads()));
    const home = homes[0]!;
    assert.deepEqual(cardsIn(commaThread.id), [], "the Comma task's chat carries no card");
    const title1 = "Request to use station “build-box”: run iOS signing";
    assert.deepEqual(notices().map((q) => q.text), [title1 + hint.en], "the task was told in words");
    assert.ok(notices().every((q) => q.question === undefined), "no card sent to the task");
    assert.deepEqual(kept(), [["agent", title1 + hint.en, null]], "the task's chat keeps what it was sent");
    const [c1] = cardsIn(home.id);
    assert.equal(c1!.text, title1);
    assert.deepEqual(c1!.card.options, [
      { label: "Allow", detail: "This chat's agent can run tasks on this station", recommended: true },
      { label: "Refuse", detail: "The agent is told it was refused" },
    ]);
    assert.equal(c1!.card.assignee, "pat@example.com");
    assert.deepEqual([c1!.card.rig.request, c1!.card.rig.chat], [first, inv.result.thread]);
    // Approved: the card in the still.fail chat settled.
    const ok = await ask("POST", `/rigs/requests/${first}/decide`, { allow: true, signed: signedFor(c1!.card.rig) });
    assert.equal(ok.status, 200, ok.text);
    await given("the card settled", () => cardsIn(home.id).find((c) => c.card.rig.request === first)?.card.rig.outcome?.status === "granted", station.err);
    await use({ done: true });

    // 2. Asked again, the station's language now Chinese: the same still.fail chat; refused, its card settled there.
    //    (no route changes a station's language: its config is written with the station stopped, never beside its
    //    own writers, and the station started again on the same data)
    await station.stop();
    const cfg = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    writeFileSync(join(a.data, "config.json"), JSON.stringify({ ...cfg, language: "zh" }));
    const dialed = fake.socket;
    station = await launch(a.data, a.app, env);
    port = await given("mesh listening again", () => station.meshPort(), station.err);
    await given("online again", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    await given("Comma dialed again", () => fake.socket !== null && fake.socket !== dialed, station.err);
    pat = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, patJwt);
    const second = idOf(await use({ station: "build-box", reason: "run second build" }));
    assert.equal(threads().filter((t) => t.surface === "chat").length, 1, "the same still.fail chat");
    const title2 = "申请使用 station「build-box」：run second build";
    assert.deepEqual(notices().map((q) => q.text), [title1 + hint.en, title2 + hint.zh]);
    const c2 = cardsIn(home.id).find((c) => c.card.rig.request === second)!;
    assert.equal(c2.text, title2);
    assert.deepEqual(c2.card.options, [{ label: "允许", detail: "这个对话的 agent 可以在这台 station 上运行任务", recommended: true }, { label: "拒绝", detail: "通知 agent 已拒绝" }]);
    assert.equal((await ask("POST", `/rigs/requests/${second}/decide`, { allow: false })).status, 200);
    await given("its card settled", () => cardsIn(home.id).find((c) => c.card.rig.request === second)?.card.rig.outcome?.status === "denied", station.err);

    // 3. That chat hidden by hand: no card goes into it, the words alone.
    const rw = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    rw.prepare("UPDATE threads SET hidden_at = ?, hidden_by = 'manual' WHERE id = ?").run(Date.now(), home.id);
    rw.close();
    const cardsBefore = cardsIn(home.id).length;
    const third = idOf(await use({ station: "build-box", reason: "hidden fallback" }));
    assert.equal(cardsIn(home.id).length, cardsBefore, "no card in the hidden chat");
    assert.equal(threads().filter((t) => t.surface === "chat").length, 1, "no other chat made");
    assert.ok(third !== second);
    const title3 = "申请使用 station「build-box」：hidden fallback";
    assert.deepEqual(notices().map((q) => q.text), [title1 + hint.en, title2 + hint.zh, title3 + hint.zh], "the words alone");
    assert.deepEqual(cardsIn(commaThread.id), [], "the Comma task's chat carries no card");
    assert.deepEqual(kept().map((e) => e[1]), [title1 + hint.en, title2 + hint.zh, title3 + hint.zh]);

    // 4. Comma refuses the words: station_use answers what it said, as Node's ask throws what postCard threw (the
    //    request stays asked), and the station logs it; nothing is kept in the task's chat.
    fake.answer = (req) => (req.method === "task.post" ? Promise.reject(new Error("task cnv_rig is closed")) : {});
    assert.equal((await ask("POST", `/rigs/requests/${third}/decide`, { allow: false })).status, 200);
    const refusedPost = await useOf({ station: "build-box", reason: "comma refuses" });
    assert.equal(refusedPost.isError, true, refusedPost.text);
    assert.match(refusedPost.text, /task cnv_rig is closed/);
    assert.equal(kept().length, 3, "nothing kept of a post Comma refused");
    await given("the refused notice logged", () => /rigs: the notice of .* was not posted to .*task cnv_rig is closed/.test(station.said()), station.err);
    ro.close();
  } finally {
    await ep.close();
    await station.stop();
    await fake.close();
  }
});
test("blackbox: a Comma task's chat asks for a rig: the words in the task as plain text, the card in its still.fail chat, made then used again, none in a hidden one", { skip, timeout: 120000 }, () => commaTask);
