// A workspace's scheduling policy between two real hosts (host_sessions scheduling_door.pion, scheduling_sync.pion,
// host_mesh hub_sched.pion): written by an owner's device on one, kept level on the other with no clock, over loopback
// iroh alone and through a hub of the test's that keeps the stations' `scheduling_policy` STATE records; and what the
// policy then decides over the two stations as they really describe themselves (their accounts' sessions counted by
// real turns under way): a chat stays on the main station while it has a session free, goes to the standby once it is
// full or away, and is refused rather than run across egress groups; and a Slack connect's real mentions, each
// begun as a real chat on the station the policy places it on and the account the policy picks there. Under
// scripts/native.ts run (mesh runner), as ways-told.test.ts.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, closers, fresh, given, http, launch, type Launched, readJson, rows, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
setupRetireHarness();

const KIND = "scheduling_policy";
const policyOf = (rule: string) => ({
  version: 1, mode: "enforce",
  pools: [{ name: "edge", labels: { zone: "edge" } }],
  rules: [{ id: rule, match: { kind: "chat_placement" }, tiers: [{ name: "edge", pool: "edge" }, { name: "any" }], spilloverOn: ["any"] }],
});

type Item = { kind: string; key: string; from: string; seq: number; value: any; deleted: boolean };

/// The control plane of the test's and, at `/hub`, a hub that keeps STATE as Monoid Hub does for this kind: a put is
/// kept under its key, answered with its sequence and told to the workspace's other stations; a sync answers what was
/// kept after a sequence. A station's ask of another is carried to it and its reply back, and one asked of every
/// station at once (`fanout.ask`: the directory's `describe`) answered once each replied, as the hub carries them.
async function plane(stateOf: (station: string) => object, withHub: boolean) {
  const presence = new Map<WebSocket, string>();
  const hubs = new Map<WebSocket, string>();
  const items = new Map<string, Item>();
  const puts: Item[] = [];
  // (each put's hub connection, by the welcome that opened it: a station welcomed again puts its describe again)
  const welcomed = new Map<WebSocket, number>();
  const putOn = new Map<Item, number>();
  let welcomes = 0;
  const syncs: { station: string; kinds: string[]; afterSeq: number }[] = [];
  const asked = new Map<string, { from: WebSocket; id: string; fan?: { id: string; answers: Record<string, object>; left: number }; station?: string }>();
  let seq = 0;
  let asks = 0;
  let hubUrl = "";
  const server = httpServer(async (req, res) => {
    for await (const _ of req) void _;
    if (req.method === "POST" && req.url === "/v1/stations/hub/token") {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        hub_url: hubUrl, token: "test-hub-token", expires_at: Math.floor(Date.now() / 1000) + 1200, workspaces: ["w1"],
      }));
    }
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const wss = new WebSocketServer({ noServer: true });
  const state = (station: string) => ({ type: "state", relay_urls: [], revocations: [], ...stateOf(station), ...(withHub ? { hub: { url: hubUrl, workspaces: ["w1"] } } : {}) });
  const send = (ws: WebSocket, station: string) => { if (ws.readyState === 1) ws.send(JSON.stringify(state(station))); };
  server.on("upgrade", (req, socket, head) => {
    if (req.url?.startsWith("/v1/stations/connect")) {
      const station = String(req.headers["x-stillfail-station"] ?? "");
      return void wss.handleUpgrade(req, socket, head, (ws) => {
        presence.set(ws, station);
        ws.on("close", () => presence.delete(ws));
        ws.on("error", () => presence.delete(ws));
        ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
        send(ws, station);
      });
    }
    if (!withHub || !req.url?.startsWith("/hub")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("close", () => hubs.delete(ws));
      ws.on("error", () => hubs.delete(ws));
      ws.on("message", (m, bin) => {
        if (bin) return;
        const f = JSON.parse(String(m));
        const say = (frame: object) => { if (ws.readyState === 1) ws.send(JSON.stringify(frame)); };
        if (f.type === "hello") {
          hubs.set(ws, f.station);
          welcomed.set(ws, ++welcomes);
          say({ type: "welcome", protocol: 1, hubId: "test", station: f.station, epoch: f.epoch, caps: ["streams-v1"] });
        } else if (f.type === "ping") say({ type: "pong", id: f.id });
        else if (f.type === "state.sync") {
          syncs.push({ station: hubs.get(ws) ?? "", kinds: f.kinds ?? [], afterSeq: f.afterSeq });
          const kept = [...items.values()].filter((i) => i.seq > f.afterSeq && (f.kinds ?? []).includes(i.kind));
          say({ type: "state.sync.ok", id: f.id, workspace: f.workspace, full: f.full === true, headSeq: seq, items: kept });
        } else if (f.type === "state.put") {
          const from = hubs.get(ws) ?? "";
          const item: Item = { kind: f.kind, key: f.key, from, seq: ++seq, value: f.value, deleted: false };
          items.set(`${f.kind}\n${f.key}`, item);
          puts.push(item);
          putOn.set(item, welcomed.get(ws) ?? 0);
          say({ type: "state.put.ok", id: f.id, seq: item.seq });
          for (const [other] of hubs) if (other !== ws && other.readyState === 1) other.send(JSON.stringify({ type: "state.event", workspace: f.workspace, ...item }));
        } else if (f.type === "ask") {
          const to = [...hubs].find(([, st]) => st === f.to)?.[0];
          if (to === undefined || to.readyState !== 1) return say({ type: "ask.err", id: f.id, code: "no_link", error: "not linked to that station" });
          const id = `q${++asks}`;
          asked.set(id, { from: ws, id: f.id });
          to.send(JSON.stringify({ type: "ask.in", id, workspace: f.workspace, from: hubs.get(ws) ?? "", request: f.request }));
        } else if (f.type === "fanout.ask") {
          const others = [...hubs].filter(([other]) => other !== ws && other.readyState === 1);
          const fan = { id: f.id as string, answers: {} as Record<string, object>, left: others.length };
          if (others.length === 0) return say({ type: "fanout.ask.ok", id: f.id, answers: {} });
          for (const [other, station] of others) {
            const id = `q${++asks}`;
            asked.set(id, { from: ws, id: f.id, fan, station });
            other.send(JSON.stringify({ type: "ask.in", id, workspace: f.workspace, from: hubs.get(ws) ?? "", request: f.request }));
          }
        } else if (f.type === "reply") {
          const q = asked.get(f.id);
          asked.delete(f.id);
          if (q === undefined || q.from.readyState !== 1) return;
          if (q.fan !== undefined) {
            q.fan.answers[q.station!] = f.error === undefined ? { ok: f.result } : { error: String(f.error) };
            if (--q.fan.left === 0) q.from.send(JSON.stringify({ type: "fanout.ask.ok", id: q.fan.id, answers: q.fan.answers }));
          } else q.from.send(JSON.stringify(f.error === undefined ? { type: "ask.ok", id: q.id, result: f.result } : { type: "ask.err", id: q.id, code: "refused", error: String(f.error) }));
        } else if (f.type === "tell") say({ type: "tell.err", id: f.id, code: "no_link", error: "not linked to that station" });
      });
      ws.send(JSON.stringify({ type: "challenge", nonce: `sched-${randomBytes(6).toString("hex")}` }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const authority = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  hubUrl = `ws://${authority}/hub`;
  closers.push(() => {
    for (const s of [...presence.keys(), ...hubs.keys()]) s.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  const push = () => { for (const [ws, st] of presence) send(ws, st); };
  const recordsOf = (station: string) => puts.filter((i) => i.kind === KIND && i.key === station);
  /// What `station` said of itself to the hub, each time it changed: its `describe` records.
  const describesOf = (station: string) => puts.filter((i) => i.kind === "describe" && i.key === station).map((i) => i.value);
  /// Those, each with the hub connection it was put on.
  const describedOn = (station: string) => puts.filter((i) => i.kind === "describe" && i.key === station).map((i) => ({ value: i.value, conn: putOn.get(i) ?? 0 }));
  return { origin: `http://${authority}`, state, push, puts, syncs, recordsOf, describesOf, describedOn, onHub: (station: string) => [...hubs.values()].includes(station) };
}

/// A fake Claude Code whose every turn stays under way until `<out>/release` is there (then ends as answered), or, while
/// `<out>/fail` is there, ends at once as its provider's 503. Each turn it begins is said in `<out>/started`: its
/// station and the account's home it was started on.
function heldClaude(dir: string) {
  writeFileSync(join(dir, "claude"), `#!/bin/sh
sid=""; cfg=""; listed=0
while [ $# -gt 0 ]; do case "$1" in --session-id|--resume) sid="$2"; shift ;; --mcp-config) cfg="$2"; shift ;; esac; shift; done
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
[ -z "$url" ] && [ -f "$cfg" ] && url=$(/usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p' "$cfg")
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  if [ "$listed" = "0" ] && [ -n "$url" ] && [ -n "$STILLFAIL_MCP_TOKEN" ]; then
    listed=1
    /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' >/dev/null 2>&1 || true
  fi
  echo "$FAKE_STATION \${CLAUDE_CONFIG_DIR##*/}" >> "$FAKE_OUT/started"
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  if [ -f "$FAKE_OUT/fail" ]; then
    printf '%s\\n' '{"type":"result","subtype":"success","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"API Error: 503 Service Unavailable"}'
    continue
  fi
  while [ ! -f "$FAKE_OUT/release" ]; do sleep 0.1; done
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"done"}'
done
`);
  chmodSync(join(dir, "claude"), 0o755);
}

/// Two hosts of workspace w1 and an owner's device, with what a test does to them. `configs`: each station's
/// config.json; `held`: their turns stay under way until released; `env`: more of each station's environment.
async function workspace(withHub: boolean, configs: [object, object] = [{}, {}], held = false, env: [Record<string, string>, Record<string, string>] = [{}, {}]) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en", ...configs[0] }), stationDir({ language: "en", ...configs[1] })];
  const out = fresh("out");
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const p = await plane((st) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys }), withHub);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    const { type: _type, ...kept } = p.state(s.id) as Record<string, unknown>;
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", ...kept }));
  }
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const device = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const running: Launched[] = [];
  const start = async (s: typeof a) => {
    const name = s === a ? "a" : "b";
    const bin = binOf(`${name}-reply`);
    if (held) heldClaude(bin);
    const up = await launch(s.data, s.app, { PATH: bin, FAKE_OUT: out, FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", ...env[s === a ? 0 : 1] });
    running.push(up);
    const port = await given(`${name}'s mesh`, () => up.meshPort(), up.err);
    peers[s === a ? 0 : 1]!.ips = [`127.0.0.1:${port}`];
    p.push();
    await given(`${name} online at the plane`, () => readJson(join(s.data, "run", "presence.json"))?.online === true, up.err);
    return { up, port };
  };
  /// A member's connection to a station: an owner's unless `role` says otherwise.
  const door = async (s: typeof a, port: number, role = "owner") => {
    const to = await openAdminConn(device, s.id, `127.0.0.1:${port}`, signMemberJwt("w1", device.id(), role));
    assert.ok(to.helloReply.ok, JSON.stringify(to.helloReply));
    return to.conn;
  };
  const stopAll = async () => {
    await device.close();
    for (const up of running) await up.stop();
  };
  return { a, b, p, out, start, door, stopAll, detail: () => running.map((up, i) => `[${i}] ${up.err()}`).join("\n") };
}

const kept = async (conn: Connection) => {
  const r = await adminCall(conn, "GET", "/scheduling/policy");
  assert.equal(r.status, 200, r.body);
  return JSON.parse(r.body) as { epoch: number; policyHash: string; policy: any };
};
const write = (conn: Connection, policy: object, expectedEpoch?: number) =>
  adminCall(conn, "PUT", "/scheduling/policy", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ policy, ...(expectedEpoch === undefined ? {} : { expectedEpoch }) })));

test("a scheduling policy an owner writes on one station stands on the other, and a station back from a stop catches up (iroh alone)", { skip, timeout: 90_000 }, async () => {
  const w = await workspace(false);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    assert.deepEqual([(await kept(toA)).epoch, (await kept(toB)).epoch], [0, 0], "none kept at first");
    // Only an owner or admin writes it.
    const member = await w.door(w.a, ra.port, "member");
    assert.equal((await write(member, policyOf("first"))).status, 403);

    const put = await write(toA, policyOf("first"));
    assert.equal(put.status, 200, put.body);
    const first = JSON.parse(put.body);
    assert.equal(first.epoch, 1);
    assert.match(first.policyHash, /^[0-9a-f]{64}$/);
    const onB = await given("B keeps A's policy", async () => { const k = await kept(toB); return k.epoch === 1 ? k : null; }, w.detail);
    assert.deepEqual([onB.policyHash, onB.policy], [first.policyHash, first.policy], "the same policy by epoch and hash");
    // A write that read an older epoch is refused, whichever station it is made on.
    const stale = await write(toB, policyOf("stale"), 0);
    assert.equal(stale.status, 409, stale.body);

    // B stops; the policy is written again on A meanwhile; B, started again, is brought level.
    await rb.up.stop();
    const again = await write(toA, policyOf("second"), 1);
    assert.equal(again.status, 200, again.body);
    const second = JSON.parse(again.body);
    assert.equal(second.epoch, 2);
    const rb2 = await w.start(w.b);
    const toB2 = await w.door(w.b, rb2.port);
    assert.equal((await kept(toB2)).epoch <= 2, true);
    const caught = await given("B caught up after its stop", async () => { const k = await kept(toB2); return k.epoch === 2 ? k : null; }, w.detail, 40_000);
    assert.deepEqual([caught.policyHash, caught.policy.rules[0].id], [second.policyHash, "second"]);
    // And the other way: a write on B stands on A.
    const third = JSON.parse((await write(toB2, policyOf("third"), 2)).body);
    assert.equal(third.epoch, 3);
    await given("A keeps B's policy", async () => (await kept(toA)).policyHash === third.policyHash, w.detail);
  } finally {
    await w.stopAll();
  }
});

test("each station puts the policy it keeps on the hub under its own id, and one started while the writer is away reads it from the hub", { skip, timeout: 90_000 }, async () => {
  const w = await workspace(true);
  try {
    // A alone, on the hub: the policy an owner writes is put under A's id, as `sched.policy` carries it.
    const ra = await w.start(w.a);
    await given("A on the hub", () => w.p.onHub(w.a.id), w.detail);
    const toA = await w.door(w.a, ra.port);
    const first = JSON.parse((await write(toA, policyOf("hub-first"))).body);
    assert.equal(first.epoch, 1);
    const recA = await given("A's record on the hub", () => w.p.recordsOf(w.a.id)[0], w.detail);
    assert.deepEqual([recA.from, recA.value.epoch, recA.value.policyHash], [w.a.id, 1, first.policyHash]);
    assert.deepEqual(recA.value.policy, first.policy, "the normalized policy as the station keeps it");
    assert.deepEqual(Object.keys(recA.value), ["epoch", "policyHash", "policy"]);
    assert.ok(w.p.syncs.some((s) => s.station === w.a.id && s.kinds.includes(KIND)), "a welcome's sync asks for the kind");

    // A stops. B starts with nobody to ask over iroh: the hub's STATE alone brings it level, and it puts its own record.
    await ra.up.stop();
    const rb = await w.start(w.b);
    const toB = await w.door(w.b, rb.port);
    const onB = await given("B took the policy from the hub", async () => { const k = await kept(toB); return k.epoch === 1 ? k : null; }, w.detail, 40_000);
    assert.deepEqual([onB.policyHash, onB.policy], [first.policyHash, first.policy]);
    const recB = await given("B's own record on the hub", () => w.p.recordsOf(w.b.id)[0], w.detail);
    assert.deepEqual([recB.from, recB.value.epoch, recB.value.policyHash], [w.b.id, 1, first.policyHash]);

    // B writes the next one while A is away; A, back, puts what it kept on its new connection, reads B's newer record
    // and puts that one.
    const second = JSON.parse((await write(toB, policyOf("hub-second"), 1)).body);
    assert.equal(second.epoch, 2);
    await given("B's second record", () => w.p.recordsOf(w.b.id).some((r) => r.value.epoch === 2), w.detail);
    const ra2 = await w.start(w.a);
    const toA2 = await w.door(w.a, ra2.port);
    const caught = await given("A caught up", async () => { const k = await kept(toA2); return k.epoch === 2 ? k : null; }, w.detail, 40_000);
    assert.equal(caught.policyHash, second.policyHash);
    await given("A's record of the second", () => w.p.recordsOf(w.a.id).some((r) => r.value.epoch === 2 && r.value.policyHash === second.policyHash), w.detail);
    // No loop: a station puts a policy once a connection, however many records of it the hub tells it.
    const marks = (station: string) => w.p.recordsOf(station).map((r) => r.value.epoch);
    assert.deepEqual(marks(w.b.id), [1, 2], `B's puts: ${JSON.stringify(marks(w.b.id))}`);
    assert.deepEqual(marks(w.a.id).filter((e) => e === 2), [2], `A's puts: ${JSON.stringify(marks(w.a.id))}`);
    assert.ok(marks(w.a.id).filter((e) => e === 1).length <= 2, "A's first policy: once on each of its two connections at most");
    assert.ok(w.p.puts.every((i) => i.kind !== KIND || i.key === i.from), "never under another station's key");
  } finally {
    await w.stopAll();
  }
});

const mainFirst = {
  version: 1, mode: "enforce",
  pools: [{ name: "main", labels: { role: "main" } }, { name: "standby", labels: { role: "standby" } }],
  rules: [{ id: "main-first", match: { kind: "chat_placement" }, tiers: [{ name: "main", pool: "main" }, { name: "standby", pool: "standby" }], spilloverOn: ["any"] }],
};
test("a station whose scheduling is changed by PUT /scheduling/station tells the others at once: a login lent to it by a share selector is taken back when it no longer matches, and lent again when it does", { skip, timeout: 90_000 }, async () => {
  // Station A shares a key by a selector for the east's label; B says that label in its scheduling.
  const shared = { id: "acct-key", name: "Key", access: { kind: "api-provider", provider: "deepseek", key: "sk-test" }, home: "homes/acct-key", env: {}, share: { id: "sh-0123456789", allow: null, selector: { matchLabels: { zone: "east" } } } };
  const w = await workspace(false, [{ profiles: [shared] }, { scheduling: { labels: { zone: "east" } } }]);
  try {
    await w.start(w.a);
    const rb = await w.start(w.b);
    const toB = await w.door(w.b, rb.port);
    const copies = () => ((readJson(join(w.b.data, "config.json"))?.profiles ?? []) as any[]).filter((p) => p?.share?.id === "sh-0123456789" && p?.share?.borrowed === true).length;
    const says = (scheduling: object) => adminCall(toB, "PUT", "/scheduling/station", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ scheduling })));
    await given("B, of the east, has its copy", () => copies() === 1, w.detail);
    // B's owner moves it out of the east. Nothing else happens on either station: the PUT alone wakes B's share,
    // which tells A, and A takes the copy back.
    const out = await says({ labels: { zone: "west" } });
    assert.equal(out.status, 200, out.body);
    await given("B's copy is taken back", () => copies() === 0, w.detail);
    // And back into the east: lent again.
    assert.equal((await says({ labels: { zone: "east" } })).status, 200);
    await given("B has its copy again", () => copies() === 1, w.detail);
  } finally {
    await w.stopAll();
  }
});

const subscription = (id: string) => ({ id, name: id, runtime: "claude", home: `homes/${id}`, access: { kind: "subscription" }, maxConcurrentSessions: 8, egressGroup: "egress-east", models: ["claude-opus-5-5"] });
const stationOf = (role: string, account: string) => ({ maxNudges: 0, scheduling: { labels: { role }, egressGroup: "egress-east" }, profiles: [subscription(account)] });

test("a chat is placed on the main station while its account has a session free, on the standby once it is full or away, and nowhere across egress groups", { skip, timeout: 120_000 }, async () => {
  const w = await workspace(true, [stationOf("main", "acct-main"), stationOf("standby", "acct-standby")], true);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    assert.equal((await write(toA, mainFirst)).status, 200);
    await given("the standby keeps the policy", async () => (await kept(toB)).epoch === 1, w.detail);
    // What the standby station's scheduler decides for a new chat, over the stations as they describe themselves now.
    const decide = async (conn: Connection = toB) => {
      const r = await adminCall(conn, "POST", "/scheduling/explain", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ request: { kind: "chat_placement", runtime: "claude", key: "chat-1" } })));
      assert.equal(r.status, 200, r.body);
      return JSON.parse(r.body) as { decision: { action: string; selected: null | { targetId: string; accountId: string } }; trace: { filteredOut: { targetId: string; accountId: string | null; code: string; detail: string }[] } };
    };
    const placed = async (conn: Connection = toB) => (await decide(conn)).decision.selected?.targetId ?? "(none)";
    const summaryOf = (station: string) => w.p.describesOf(station).at(-1)?.scheduling?.accountSummary;
    // Each station says its accounts by a summary with no account's id: one subscription of the east that keeps to one
    // model, none of its 8 sessions taken.
    const idle = [{ runtime: "claude", billing: "prepaid", egressGroup: "egress-east", models: ["claude-opus-5-5"], usableCount: 1, maxConcurrent: 8, activeSessions: 0 }];
    assert.deepEqual(await given("the main station's summary", () => summaryOf(w.a.id), w.detail), idle);
    assert.deepEqual(await given("the standby's summary", () => summaryOf(w.b.id), w.detail), idle);
    assert.ok(!JSON.stringify(w.p.describesOf(w.a.id)).includes("acct-main"), "no account id leaves the station");
    await given("placed on the main station", async () => (await placed()) === w.a.id, w.detail);
    assert.equal(await placed(toA), w.a.id, "the main station decides the same");

    // Seven chats on the main station, their turns under way: 7 of 8, the chat still goes there.
    const begin = async () => {
      const made = await http(ra.up.door, "/admin-api/sessions", { body: { runtime: "claude", profile: "acct-main" } });
      assert.equal(made.status, 200, made.text);
      const thread: number = made.json.thread?.id ?? made.json.thread?.thread?.id;
      const sent = await http(ra.up.door, `/admin-api/threads/${thread}/messages`, { body: { text: "hold a session" } });
      assert.ok(sent.status < 300, sent.text);
    };
    const running = () => rows<{ n: number }>(w.a.data, "SELECT COUNT(*) AS n FROM sessions WHERE running = 1")[0]!.n;
    // (what the main station said before its first turn: counted below from the idle summary on)
    const before = w.p.describesOf(w.a.id).length;
    for (let i = 0; i < 7; i++) await begin();
    await given("seven turns under way", () => running() === 7, w.detail);
    await given("7 of 8 said", () => summaryOf(w.a.id)?.[0]?.activeSessions === 7, () => `${JSON.stringify(summaryOf(w.a.id))}\n${w.detail()}`);
    assert.equal(await placed(), w.a.id, "7 of 8: the chat stays on the main station, the busier one");

    // The eighth: full. The next chat goes to the standby, the main station refused for its account's cap.
    await begin();
    await given("8 of 8 said", () => summaryOf(w.a.id)?.[0]?.activeSessions === 8, () => `${JSON.stringify(summaryOf(w.a.id))}\n${w.detail()}`);
    const spilled = await given("placed on the standby", async () => { const d = await decide(); return d.decision.selected?.targetId === w.b.id ? d : null; }, w.detail);
    const why = spilled.trace.filteredOut.find((f) => f.code === "GLOBAL_CAP_REACHED");
    assert.ok(why !== undefined && why.detail.startsWith("8/8 "), JSON.stringify(spilled.trace.filteredOut));
    assert.equal(await placed(toA), w.b.id, "the main station itself sends the chat away");
    // (told to the hub as the count changed, turns begun together told together: never more than once a turn, and
    // never the same count twice). A describe is the station's whole word: on one hub connection never put twice the
    // same, its load apart (a load "first sample pending" is no moment's load); put again only as the connection is
    // welcomed again, or for another of its fields. From the idle summary before the first turn on, the summary changes
    // only by a count higher than the last, up to 8.
    const said = w.p.describedOn(w.a.id);
    const word = (d: any) => { const { load, ...rest } = d; return JSON.stringify(load?.unavailable === undefined ? rest : d); };
    const summary = (d: any) => JSON.stringify(d.scheduling?.accountSummary ?? null);
    const others = (d: any) => { const { scheduling, ...rest } = JSON.parse(word(d)); const { accountSummary: _s, ...sched } = scheduling ?? {}; return JSON.stringify([rest, sched]); };
    const twice = said.findIndex((d, i) => i > 0 && d.conn === said[i - 1]!.conn && word(d.value) === word(said[i - 1]!.value));
    assert.equal(twice, -1, `a describe put twice the same on one hub connection: ${JSON.stringify(said.slice(twice - 1, twice + 1))}`);
    const counts: unknown[] = [said[before - 1]?.value.scheduling?.accountSummary?.[0]?.activeSessions];
    for (let i = before; i < said.length; i++) {
      const [d, last] = [said[i]!, said[i - 1]!];
      if (summary(d.value) !== summary(last.value)) counts.push(d.value.scheduling?.accountSummary?.[0]?.activeSessions);
      else assert.ok(d.conn !== last.conn || others(d.value) !== others(last.value), `a describe put again with nothing new: ${JSON.stringify([last, d])}`);
    }
    assert.ok(counts[0] === 0 && counts.at(-1) === 8 && counts.every((n, i) => typeof n === "number" && (i === 0 || n > (counts[i - 1] as number))), `each describe a new count, rising to 8: ${JSON.stringify(counts)}`);

    // The standby moves to another egress group while its account stays bound to the east: no station may run the
    // chat, and it is refused rather than run across egress groups.
    const moved = await adminCall(toB, "PUT", "/scheduling/station", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ scheduling: { labels: { role: "standby" }, egressGroup: "egress-west" } })));
    assert.equal(moved.status, 200, moved.body);
    const refused = await given("refused across egress groups", async () => { const d = await decide(); return d.decision.action === "reject" ? d : null; }, w.detail);
    assert.equal(refused.decision.selected, null);
    assert.ok(refused.trace.filteredOut.some((f) => f.targetId === w.b.id && f.code === "EGRESS_MISMATCH"), JSON.stringify(refused.trace.filteredOut));
    const back = await adminCall(toB, "PUT", "/scheduling/station", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ scheduling: { labels: { role: "standby" }, egressGroup: "egress-east" } })));
    assert.equal(back.status, 200, back.body);
    await given("the standby again, back in the east", async () => (await placed()) === w.b.id, w.detail);

    // The turns end: the main station has its sessions back and takes chats again.
    writeFileSync(join(w.out, "release"), "1");
    await given("the turns ended", () => running() === 0, w.detail);
    await given("placed on the main station again", async () => (await placed()) === w.a.id, w.detail);

    // The main station away: the standby.
    await ra.up.stop();
    await given("placed on the standby while the main station is away", async () => (await placed()) === w.b.id, w.detail, 40_000);
  } finally {
    await w.stopAll();
  }
});

test("an account whose provider fails three turns is said open by its station: a chat goes to the standby for circuit_open alone, and back once one turn tried it", { skip, timeout: 120_000 }, async () => {
  const w = await workspace(true, [stationOf("main", "acct-main"), stationOf("standby", "acct-standby")], true);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    // Spills over on an open circuit alone; three failures open it, for 6 s give or take a fifth, and one success closes it.
    const policy = {
      ...mainFirst, rules: [{ ...mainFirst.rules[0]!, spilloverOn: ["circuit_open"] }],
      accountResilience: { circuitOpenAfterFailures: 3, circuitHalfOpenAfterMs: 6000, circuitCloseAfterSuccesses: 1 },
    };
    const put = await write(toA, policy);
    assert.equal(put.status, 200, put.body);
    await given("the standby keeps the policy", async () => (await kept(toB)).epoch === 1, w.detail);
    const decide = async () => {
      const r = await adminCall(toB, "POST", "/scheduling/explain", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ request: { kind: "chat_placement", runtime: "claude", key: "chat-1" } })));
      assert.equal(r.status, 200, r.body);
      return JSON.parse(r.body) as { decision: { selected: null | { targetId: string } }; trace: { evaluatedTiers: { name: string; spilloverReason?: string }[]; filteredOut: { code: string }[] } };
    };
    const on = (what: string, station: string) => given(what, async () => { const d = await decide(); return d.decision.selected?.targetId === station ? d : null; }, w.detail);
    const said = () => (w.p.describesOf(w.a.id).at(-1)?.scheduling?.accountSummary ?? [])[0];
    const says = (circuit: string | undefined) => given(`the main station says its circuit ${circuit ?? "closed"}`, () => said() !== undefined && said().circuit === circuit, () => `${JSON.stringify(said())}\n${w.detail()}`);
    const begin = async () => {
      const made = await http(ra.up.door, "/admin-api/sessions", { body: { runtime: "claude", profile: "acct-main" } });
      assert.equal(made.status, 200, made.text);
      const sent = await http(ra.up.door, `/admin-api/threads/${made.json.thread?.id ?? made.json.thread?.thread?.id}/messages`, { body: { text: "go" } });
      assert.ok(sent.status < 300, sent.text);
    };
    const failed = () => rows<{ n: number }>(w.a.data, "SELECT COUNT(*) AS n FROM turns WHERE outcome = 'failed'")[0]!.n;
    await on("placed on the main station", w.a.id);

    writeFileSync(join(w.out, "fail"), "1");
    for (let i = 1; i <= 3; i++) {
      assert.equal(said().circuit, undefined, `${i - 1} failures: closed`);
      await begin();
      await given(`${i} turns failed`, () => failed() === i, w.detail);
    }
    await says("open");
    const spilled = await on("placed on the standby", w.b.id);
    assert.equal(spilled.trace.evaluatedTiers[0]!.spilloverReason, "circuit_open", JSON.stringify(spilled.trace));
    assert.ok(spilled.trace.filteredOut.some((f) => f.code === "CIRCUIT_OPEN"), JSON.stringify(spilled.trace.filteredOut));
    assert.deepEqual(said(), { runtime: "claude", billing: "prepaid", egressGroup: "egress-east", models: ["claude-opus-5-5"], circuit: "open", usableCount: 1, maxConcurrent: 8, activeSessions: 0 });

    // Nothing happens on the main station: it says itself that its account may be tried, and takes the chat again.
    await says("half_open");
    await on("placed on the main station to try it", w.a.id);
    // One turn tries it, and while it is under way the others go to the standby. It is answered: closed.
    rmSync(join(w.out, "fail"));
    await begin();
    await says("open");
    await on("placed on the standby while it is tried", w.b.id);
    writeFileSync(join(w.out, "release"), "1");
    await says(undefined);
    await on("placed on the main station again", w.a.id);
    assert.equal(failed(), 3);
    assert.ok(!JSON.stringify(w.p.describesOf(w.a.id)).includes("acct-main"), "no account id leaves the station");
  } finally {
    await w.stopAll();
  }
});

/// Slack as a station's connect reaches it: the Web API a station calls (every call kept) and the Socket Mode socket
/// its events come on.
async function slack() {
  const calls: { url: string; form: URLSearchParams }[] = [];
  let client: WebSocket | null = null;
  let posts = 0;
  const server = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    req.on("end", () => {
      const port = (server.address() as AddressInfo).port;
      const url = req.url ?? "";
      const answer = url.endsWith("/apps.connections.open") ? { ok: true, url: `ws://127.0.0.1:${port}/sock` }
        : url.endsWith("/auth.test") ? { ok: true, team: "Example", team_id: "T1", user_id: "UBOT" }
        : url.endsWith("/users.info") ? { ok: true, user: { id: "U1", profile: { display_name: "Lin" } } }
        : url.endsWith("/chat.postMessage") ? { ok: true, ts: `1760000000.9${String(++posts).padStart(5, "0")}` }
        : { ok: true, ts: "1760000000.900000" };
      calls.push({ url, form: new URLSearchParams(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (c: WebSocket) => { client = c; c.send(JSON.stringify({ type: "hello" })); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  let sent = 0;
  /// A person mentions the bot in a new thread of `channel`: its root. `model`: the model the message names for its
  /// chat (which then keeps to no account its connect binds).
  const mention = (model?: string) => {
    const root = `1760000000.${String(++sent).padStart(6, "0")}`;
    const named = model === undefined ? {} : { model: { runtime: "claude", model } };
    client!.send(JSON.stringify({ type: "events_api", envelope_id: `m-${sent}`, payload: { team_id: "T1", event: { type: "app_mention", user: "U1", channel: "CTEAM", ts: root, thread_ts: root, text: "<@UBOT> take this up", ...named } } }));
    return root;
  };
  /// What the bot said in a thread, of the station's own notices.
  const said = (root: string) => calls.filter((c) => c.url.endsWith("/chat.postMessage") && c.form.get("thread_ts") === root).map((c) => c.form.get("text") ?? "");
  return { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, connected: () => client !== null, mention, said };
}

// The main station first; its chats spill to the standby where its accounts are full or it is away, and for nothing else.
test("a policy in shadow places nothing: a chat asked of a station is made where it was to be made, and what the policy would have done there is counted and its last divergences said by GET /scheduling/policy", { skip, timeout: 90_000 }, async () => {
  const w = await workspace(true, [stationOf("main", "acct-main"), stationOf("standby", "acct-standby")]);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    assert.equal((await write(toA, { ...mainFirst, mode: "shadow" })).status, 200);
    await given("the standby keeps the policy", async () => (await kept(toB)).epoch === 1, w.detail);
    const place = async (conn: Connection) => {
      const r = await adminCall(conn, "POST", "/scheduling/place", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ request: { kind: "chat", runtime: "claude" } })));
      assert.equal(r.status, 200, r.body);
      return JSON.parse(r.body) as { mode: string; decision?: { selected: null | { targetId: string } } };
    };
    type Stats = { evaluated: number; diverged: number; lastDivergences: { kind: string; atMs: number; actualStation: string; shadowStation: string; reason: string }[] };
    const stats = async (conn: Connection) => ((await kept(conn)) as unknown as { shadowStats: Stats }).shadowStats;
    // Asked of the standby: the chat is made there (the core keeps its station in shadow), the policy would have put
    // it on the main station once it says its accounts.
    await given("the policy would put it on the main station", async () => (await place(toB)).decision?.selected?.targetId === w.a.id, w.detail);
    const onB = await stats(toB);
    const last = onB.lastDivergences.at(-1)!;
    assert.ok(onB.evaluated >= 1 && onB.diverged >= 1 && onB.lastDivergences.length <= 20, JSON.stringify(onB));
    assert.deepEqual([last.kind, last.actualStation, last.shadowStation], ["chat", w.b.id, w.a.id], JSON.stringify(last));
    assert.ok(last.atMs > 0 && last.reason !== "", JSON.stringify(last));
    // Asked of the main station itself: where the policy would put it, counted and kept as no divergence.
    const before = await stats(toA);
    assert.equal((await place(toA)).decision?.selected?.targetId, w.a.id);
    const after = await stats(toA);
    assert.deepEqual([after.evaluated - before.evaluated, after.diverged - before.diverged], [1, 0]);
    // Nothing made anywhere, nothing of who asked kept.
    for (const s of [w.a, w.b]) assert.equal(rows<{ n: number }>(s.data, "SELECT COUNT(*) AS n FROM sessions")[0]!.n, 0);
    assert.ok(!JSON.stringify(onB).includes("@"), "no person in what is kept");
  } finally {
    await w.stopAll();
  }
});

const mainFirstStrict = { ...mainFirst, rules: [{ ...mainFirst.rules[0]!, spilloverOn: ["offline", "capacity"] }] };
const account = (id: string, egressGroup: string) => ({ id, name: id, runtime: "claude", home: `homes/${id}`, access: { kind: "subscription" }, maxConcurrentSessions: 8, egressGroup });

test("a connect's mentions are begun as real chats where the policy places them, each on the account the policy picks there: the main station to its eighth session, then the standby, the standby while the main is away, and nowhere when no account may run them", { skip, timeout: 240_000 }, async () => {
  const chat = await slack();
  // On each station the first account of the runtime (the one a chat is made on with no pick) is of another egress
  // group than the station: only the second may run there. The connect is the standby's, so the main station's chats
  // are handed to it (`connect.event`) and the standby's begin on the connect's own station.
  const connect = { id: "sl-team", kind: "slack", workspace: "w1", enabled: true, autoStation: true, slack: { botToken: "xoxb-test", appToken: "xapp-test" }, bind: { runtime: "claude" } };
  const main = { maxNudges: 0, acceptAutoChats: true, scheduling: { labels: { role: "main" }, egressGroup: "egress-east" }, profiles: [account("acct-main-west", "egress-west"), account("acct-main", "egress-east")] };
  const standby = { maxNudges: 0, acceptAutoChats: true, scheduling: { labels: { role: "standby" }, egressGroup: "egress-east" }, profiles: [account("acct-standby-west", "egress-west"), account("acct-standby", "egress-east")], connects: [connect] };
  const w = await workspace(true, [main, standby], true, [{}, { STILLFAIL_SLACK_API: chat.api }]);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    await given("the connect's socket", () => chat.connected(), w.detail);
    assert.equal((await write(toA, mainFirstStrict)).status, 200);
    await given("the standby keeps the policy", async () => (await kept(toB)).epoch === 1, w.detail);
    // The sessions a station made, by the account each runs on; the turns under way there; the processes begun.
    const sessions = (data: string) => rows<{ profile: string }>(data, "SELECT profile FROM sessions ORDER BY created_at, key").map((r) => r.profile);
    const running = (data: string) => rows<{ n: number }>(data, "SELECT COUNT(*) AS n FROM sessions WHERE running = 1")[0]!.n;
    const started = () => (existsSync(join(w.out, "started")) ? readFileSync(join(w.out, "started"), "utf8").trim().split("\n") : []);
    const east = (station: string) => (w.p.describesOf(station).at(-1)?.scheduling?.accountSummary as any[] | undefined)?.find((b) => b.egressGroup === "egress-east");
    const state = () => `main ${JSON.stringify(sessions(w.a.data))} standby ${JSON.stringify(sessions(w.b.data))} started ${JSON.stringify(started())}\n${w.detail()}`;
    await given("each station said its accounts", () => east(w.a.id)?.activeSessions === 0 && east(w.b.id)?.activeSessions === 0, state);

    // Seven mentions, one after another: each is handed to the main station and begun there as a real chat, on its
    // account of the east, never on the first of its runtime; its turn starts there.
    for (let i = 1; i <= 7; i++) {
      chat.mention();
      await given(`chat ${i} under way on the main station`, () => running(w.a.data) === i, state);
    }
    assert.deepEqual(sessions(w.a.data), Array(7).fill("acct-main"), "seven chats on the main station, each on the account the policy picked");
    assert.deepEqual(sessions(w.b.data), [], "none begun on the standby, whose connect it is");
    await given("7 of 8 said", () => east(w.a.id)?.activeSessions === 7, state);
    // The eighth: one session is still free, so it stays on the main station though that is by far the busier.
    chat.mention();
    await given("the eighth under way on the main station", () => running(w.a.data) === 8, state);
    assert.deepEqual([sessions(w.a.data).length, sessions(w.b.data).length], [8, 0], "7 of 8: the chat stayed on the main station");
    await given("8 of 8 said", () => east(w.a.id)?.activeSessions === 8, state);

    // Full: the ninth is begun on the standby, on its account of the east.
    chat.mention();
    await given("the ninth under way on the standby", () => running(w.b.data) === 1, state);
    assert.deepEqual([sessions(w.a.data), sessions(w.b.data)], [Array(8).fill("acct-main"), ["acct-standby"]], "8 of 8: the next chat began on the standby, on the account the policy picked there");
    // (a turn is under way in the store before its process has read its first message: wait for the nine to say so)
    await given("nine processes took their first message", () => started().length === 9, state);
    assert.deepEqual(started().sort(), [...Array(8).fill("a acct-main"), "b acct-standby"].sort(), "the processes really started: eight on the main station's east account, one on the standby's");

    // No account may run a chat anywhere (the main station full, the standby moved to an egress group none of its
    // accounts is of): the mention begins nothing on either station, and its thread is told so.
    const moved = await adminCall(toB, "PUT", "/scheduling/station", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ scheduling: { labels: { role: "standby" }, egressGroup: "egress-north" } })));
    assert.equal(moved.status, 200, moved.body);
    await given("the standby says its new egress group", () => w.p.describesOf(w.b.id).at(-1)?.scheduling?.egressGroup === "egress-north", state);
    const refusedRoot = chat.mention();
    const notice = await given("the refused mention's thread is told", () => chat.said(refusedRoot)[0], state);
    assert.match(notice, /can't be reached right now/, notice);
    assert.deepEqual([sessions(w.a.data).length, sessions(w.b.data).length, started().length], [8, 1, 9], "refused: no session made and no process started on either station");
    const back = await adminCall(toB, "PUT", "/scheduling/station", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ scheduling: { labels: { role: "standby" }, egressGroup: "egress-east" } })));
    assert.equal(back.status, 200, back.body);
    await given("the standby back in the east", () => w.p.describesOf(w.b.id).at(-1)?.scheduling?.egressGroup === "egress-east", state);

    // The turns end: the main station has its sessions back, and the next mention is begun there again.
    writeFileSync(join(w.out, "release"), "1");
    await given("the turns ended", () => running(w.a.data) === 0 && running(w.b.data) === 0, state);
    await given("the main station says its sessions free", () => east(w.a.id)?.activeSessions === 0, state);
    chat.mention();
    await given("begun on the main station again", () => sessions(w.a.data).length === 9, state);
    assert.deepEqual([sessions(w.a.data).at(-1), sessions(w.b.data).length], ["acct-main", 1]);

    // The main station away: the rule spills over on "offline", and the mention is begun on the standby. (The main
    // station is still of the main pool to the policy, by the labels it last said: left out, the rule would refuse.)
    await ra.up.stop();
    const awayRoot = chat.mention();
    await given("begun on the standby while the main station is away", () => sessions(w.b.data).length === 2, () => `${JSON.stringify(chat.said(awayRoot))}\n${state()}`);
    assert.deepEqual(sessions(w.b.data), ["acct-standby", "acct-standby"], "on the standby's account of the east");
    assert.deepEqual(chat.said(awayRoot).filter((t) => /can't be reached/.test(t)), [], "and its thread is not told the station is away");
  } finally {
    await w.stopAll();
  }
});

test("a connect on the main station itself keeps its chats there to the eighth session and hands the next to the standby: two threads at once on the last free session, then a full station said as capacity, never as no station, and a chat of a model its full account turned off refused, not spilled", { skip, timeout: 120_000 }, async () => {
  const chat = await slack();
  // The connect is the main station's own: its chats begin there with no hand-off, and the ones past its accounts'
  // sessions are handed to the standby (`connect.event`), which picks its own account for them. It binds a model,
  // which each chat runs on whichever station begins it.
  const connect = { id: "sl-team", kind: "slack", workspace: "w1", enabled: true, autoStation: true, slack: { botToken: "xoxb-test", appToken: "xapp-test" }, bind: { runtime: "claude", model: "claude-sonnet-5-5" } };
  // The main station's account of the east lists no models and turned one off: it takes any model but that one
  // (and runs its own for a chat that names none).
  const main = { maxNudges: 0, acceptAutoChats: true, scheduling: { labels: { role: "main" }, egressGroup: "egress-east" }, profiles: [account("acct-main-west", "egress-west"), { ...account("acct-main", "egress-east"), model: "claude-opus-5-5", disabledModels: ["model-off-here"] }], connects: [connect] };
  const standby = { maxNudges: 0, acceptAutoChats: true, scheduling: { labels: { role: "standby" }, egressGroup: "egress-east" }, profiles: [account("acct-standby-west", "egress-west"), account("acct-standby", "egress-east")] };
  const w = await workspace(true, [main, standby], true, [{ STILLFAIL_SLACK_API: chat.api }, {}]);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    await given("the connect's socket", () => chat.connected(), w.detail);
    assert.equal((await write(toA, mainFirstStrict)).status, 200);
    await given("the standby keeps the policy", async () => (await kept(toB)).epoch === 1, w.detail);
    const sessions = (data: string) => rows<{ profile: string }>(data, "SELECT profile FROM sessions ORDER BY created_at, key").map((r) => r.profile);
    const running = (data: string) => rows<{ n: number }>(data, "SELECT COUNT(*) AS n FROM sessions WHERE running = 1")[0]!.n;
    const started = () => (existsSync(join(w.out, "started")) ? readFileSync(join(w.out, "started"), "utf8").trim().split("\n") : []);
    const east = (station: string) => (w.p.describesOf(station).at(-1)?.scheduling?.accountSummary as any[] | undefined)?.find((b) => b.egressGroup === "egress-east");
    const state = () => `main ${JSON.stringify(sessions(w.a.data))} standby ${JSON.stringify(sessions(w.b.data))} started ${JSON.stringify(started())}\n${w.detail()}`;
    await given("each station said its accounts", () => east(w.a.id)?.activeSessions === 0 && east(w.b.id)?.activeSessions === 0, state);
    assert.deepEqual([east(w.a.id)?.models, east(w.a.id)?.disabledModels, east(w.b.id)?.disabledModels], [undefined, ["model-off-here"], undefined], "the main station says the model its account turned off, beside no list of models");
    // Seven mentions begin on the connect's own station, each on its account of the east, never the first of its
    // runtime.
    for (let i = 1; i <= 7; i++) {
      chat.mention();
      await given(`chat ${i} under way on the main station`, () => running(w.a.data) === i, state);
    }
    assert.deepEqual([sessions(w.a.data), sessions(w.b.data)], [Array(7).fill("acct-main"), []], "seven chats on the connect's own station, on the account the policy picked");
    await given("7 of 8 said", () => east(w.a.id)?.activeSessions === 7, state);
    // Two more at once, with one session free. Each is placed while the station says 7 of 8, or the second after the
    // first took the last session: either way one begins on the main station and the other on the standby (the one
    // that finds no session left is placed again, not told that a station is away), and the account never runs nine.
    const [eighth, ninth] = [chat.mention(), chat.mention()];
    await given("one of the two under way on each station", () => running(w.a.data) === 8 && running(w.b.data) === 1, () => `${JSON.stringify([chat.said(eighth), chat.said(ninth)])}\n${state()}`);
    assert.deepEqual([sessions(w.a.data), sessions(w.b.data)], [Array(8).fill("acct-main"), ["acct-standby"]], "the last free session taken once, the other chat begun on the standby");
    assert.deepEqual([...chat.said(eighth), ...chat.said(ninth)].filter((t) => /can't be reached/.test(t)), [], "neither thread is told a station is away");
    await given("8 of 8 said", () => east(w.a.id)?.activeSessions === 8, state);
    // The next, with the station saying 8 of 8: full, which the rule spills over on. It is handed to the standby and
    // begun there; its thread is told nothing of a station away.
    const tenth = chat.mention();
    await given("the tenth under way on the standby", () => running(w.b.data) === 2, () => `${JSON.stringify(chat.said(tenth))}\n${state()}`);
    assert.deepEqual([sessions(w.a.data).length, sessions(w.b.data)], [8, ["acct-standby", "acct-standby"]], "8 of 8 on the connect's own station: the next chat began on the standby");
    await given("ten processes took their first message", () => started().length === 10, state);
    assert.deepEqual(started().sort(), [...Array(8).fill("a acct-main"), "b acct-standby", "b acct-standby"].sort());
    assert.deepEqual(chat.said(tenth).filter((t) => /can't be reached/.test(t)), [], "the full station is not said to be away");
    const runs = (data: string) => rows<{ profile: string; model: string | null }>(data, "SELECT profile, model FROM sessions ORDER BY created_at, key").map((r) => [r.profile, r.model]);
    assert.deepEqual([runs(w.a.data), runs(w.b.data)], [Array(8).fill(["acct-main", "claude-sonnet-5-5"]), Array(2).fill(["acct-standby", "claude-sonnet-5-5"])], "each chat on the model its connect binds, those handed to the standby too, never the account's own");
    // A message that names the model the main station's account turned off, with that account at 8 of 8: the main
    // station has no account for it at all, which is not being full, and the rule spills over on capacity and
    // offline alone. The chat is begun nowhere (never on the standby as though a session were short) and its thread
    // is told.
    const off = chat.mention("model-off-here");
    await given("the thread of the model turned off is told", () => chat.said(off).some((t) => /can't be reached/.test(t)), state);
    assert.deepEqual([sessions(w.a.data).length, sessions(w.b.data).length, started().length], [8, 2, 10], "no chat was begun for it, on either station");
  } finally {
    await w.stopAll();
  }
});

test("a chat the policy places on its connect's own station, which then has no account for it or no session left of its own cap, is placed again and begun on the standby", { skip, timeout: 90_000 }, async () => {
  const chat = await slack();
  // The connect binds its chats to the account `acct-bound`. On its own station that account is of another egress
  // group; the station's other account is of its own, so what the station says of itself (which names no account)
  // reads as room for the chat, and the policy places it there. The station caps its own sessions at 1.
  const connect = { id: "sl-team", kind: "slack", workspace: "w1", enabled: true, autoStation: true, slack: { botToken: "xoxb-test", appToken: "xapp-test" }, bind: { runtime: "claude", profiles: ["acct-bound"] } };
  const main = { maxNudges: 0, acceptAutoChats: true, scheduling: { labels: { role: "main" }, egressGroup: "egress-east", maxSessions: 1 }, profiles: [account("acct-bound", "egress-west"), account("acct-main", "egress-east")], connects: [connect] };
  const standby = { maxNudges: 0, acceptAutoChats: true, scheduling: { labels: { role: "standby" }, egressGroup: "egress-east" }, profiles: [account("acct-bound", "egress-east")] };
  const w = await workspace(true, [main, standby], true, [{ STILLFAIL_SLACK_API: chat.api }, {}]);
  try {
    const [ra, rb] = [await w.start(w.a), await w.start(w.b)];
    const [toA, toB] = [await w.door(w.a, ra.port), await w.door(w.b, rb.port)];
    await given("the connect's socket", () => chat.connected(), w.detail);
    assert.equal((await write(toA, mainFirst)).status, 200);
    await given("the standby keeps the policy", async () => (await kept(toB)).epoch === 1, w.detail);
    const made = (data: string) => rows<{ profile: string }>(data, "SELECT profile FROM sessions ORDER BY created_at, key").map((r) => r.profile);
    const running = (data: string) => rows<{ n: number }>(data, "SELECT COUNT(*) AS n FROM sessions WHERE running = 1")[0]!.n;
    const started = () => (existsSync(join(w.out, "started")) ? readFileSync(join(w.out, "started"), "utf8").trim().split("\n") : []);
    const east = (station: string) => (w.p.describesOf(station).at(-1)?.scheduling?.accountSummary as any[] | undefined)?.find((b) => b.egressGroup === "egress-east");
    const state = () => `main ${JSON.stringify(made(w.a.data))} standby ${JSON.stringify(made(w.b.data))} started ${JSON.stringify(started())}\n${w.detail()}`;
    await given("each station said its accounts", () => east(w.a.id)?.activeSessions === 0 && east(w.b.id)?.activeSessions === 0, state);
    // The mention is placed on the main station, whose own pick keeps to the account the connect binds and finds it
    // of another egress group: the same job asks the policy again without this station and hands the chat to the
    // standby, where the bound account is of the station's group. Nothing is begun on the main station, and the
    // thread is not told a station is away.
    const bound = chat.mention();
    await given("begun on the standby", () => running(w.b.data) === 1, () => `${JSON.stringify(chat.said(bound))}\n${state()}`);
    assert.deepEqual([made(w.a.data), made(w.b.data)], [[], ["acct-bound"]], "placed again: on the standby's account of that name");
    assert.match(ra.up.err(), /has no account for it; asking the policy again/, "the main station said it asked the policy again");
    assert.deepEqual(chat.said(bound).filter((t) => /can't be reached/.test(t)), [], "its thread is not told a station is away");
    // Two messages at once that name their model (so they keep to no account the connect binds): the main station
    // has an account for them with 8 sessions free, and a cap of 1 session of its own. Each is placed while the
    // station says 0 of 1, or the second after the first took its one session: either way one begins on the main
    // station and the other on the standby (the one that finds the station full is placed again), and the main
    // station never runs two.
    const [first, second] = [chat.mention("claude-opus-5-5"), chat.mention("claude-opus-5-5")];
    await given("one of the two under way on each station", () => running(w.a.data) === 1 && running(w.b.data) === 2, () => `${JSON.stringify([chat.said(first), chat.said(second)])}\n${state()}`);
    assert.deepEqual([made(w.a.data), made(w.b.data)], [["acct-main"], ["acct-bound", "acct-bound"]], "the station's one session taken once, the other chat begun on the standby");
    assert.deepEqual([...chat.said(first), ...chat.said(second)].filter((t) => /can't be reached/.test(t)), [], "neither thread is told a station is away");
    await given("three processes took their first message", () => started().length === 3, state);
    assert.deepEqual(started().sort(), ["a acct-main", "b acct-bound", "b acct-bound"], "one process on the main station, never two");
  } finally {
    await w.stopAll();
  }
});
