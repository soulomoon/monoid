// Black-box HTTP member-door parity tests (Batch 9B): model tiers & autoModels overview
// (corresponds to station/test/model-tiers.test.ts: PUT /connects/:id with bind.auto
// validates tier definitions & decisionModel, rejects invalid tier/decisionModel with 400,
// persists bind.auto in config.json, and exposes overview.autoModels) against
// `stillfail-station-pion`.
//
// The rest runs a decision model the station verified itself (its profile's check kept in `profile_status` with the
// decision fingerprint decisions_engine.pion computes) against a Jev endpoint of the test's, and Slack as a connect
// reaches a station (its Web API at STILLFAIL_SLACK_API and its Socket Mode socket): PUT /connects/:id's automatic
// runs as model-tiers.test.ts puts them, and a Slack conversation's first message asked for its tier.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip, closers, rows } from "./fault-replica-retire-harness.ts";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");

setupRetireHarness();

test("blackbox HTTP: PUT /connects/:id bind.auto tier validation, persistence & overview.autoModels", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
    ],
    connects: [
      {
        id: "cl",
        kind: "slack",
        name: "Slack Auto",
        workspace: "w1",
        enabled: false,
        slack: { appToken: "xapp-1-fixture", botToken: "xoxb-fixture" },
        bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
      },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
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

    // 1. Overview exposes autoModels array on each connect.
    const ov = await ask(owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    const clConn = (ov.json?.connects ?? []).find((c: any) => c.id === "cl");
    assert.ok(clConn && Array.isArray(clConn.autoModels), `expected connect.autoModels array: ${ov.text}`);

    // 2. Viewer is refused 403 on PUT /connects/cl.
    assert.equal((await ask(viewer, "PUT", "/connects/cl", { bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" } })).status, 403);

    // 3. Invalid bind.auto (unknown decisionModel or malformed tiers) is rejected 400.
    const badDec = await ask(owner, "PUT", "/connects/cl", {
      bind: {
        runtime: "claude",
        profile: "cc",
        model: "claude-opus-5-5",
        auto: { decisionModel: "no-such-decision-model", tiers: { simple: { model: "claude-sonnet-5-5" }, medium: { model: "claude-opus-5-5" }, complex: { model: "claude-opus-5-5" } } },
      },
    });
    assert.equal(badDec.status, 400, badDec.text);

    // 4. Without a verified decision model in profile_statuses, bind.auto with tiers is refused 400
    //    with a clear message ("Choose a decision model verified on an existing Profile"), leaving config unchanged.
    const unverifiedAuto = await ask(owner, "PUT", "/connects/cl", {
      bind: {
        runtime: "claude",
        profile: "cc",
        model: "claude-opus-5-5",
        auto: {
          simple: { runtime: "claude", profile: "cc", model: "claude-sonnet-5-5" },
          medium: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
          complex: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
        },
      },
    });
    assert.equal(unverifiedAuto.status, 400, unverifiedAuto.text);
    assert.match(String(unverifiedAuto.json?.error ?? ""), /decision model/i);

    // 5. Updating non-auto bind succeeds 200 and persists cleanly in config.json.
    const goodBind = await ask(owner, "PUT", "/connects/cl", {
      bind: { runtime: "claude", profile: "cc", model: "claude-sonnet-5-5" },
    });
    assert.equal(goodBind.status, 200, goodBind.text);
    const savedConnect = readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "cl");
    assert.equal(savedConnect?.bind?.model, "claude-sonnet-5-5");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

const TIER_QUESTION = "tier";
const jevAnswer = (tier: string) => ({ answers: { [TIER_QUESTION]: { type: "choice", probabilities: { high: tier === "high" ? 0.9 : 0.05, low: tier === "low" ? 0.9 : 0.05, medium: tier === "medium" ? 0.9 : 0.05 } } } });

/// A Jev decision endpoint (`/systemone`): every request kept, answered by `answer` (its status and body).
async function jev(answer: (body: any) => { status: number; body: unknown }) {
  const asked: { url: string; body: any }[] = [];
  const server = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: any = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
      asked.push({ url: req.url ?? "", body });
      const out = answer(body);
      res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { asked, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/// Slack's Web API and Socket Mode socket, as connects reach them.
async function slack() {
  let client: WebSocket | null = null;
  let posts = 0;
  const server = httpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const port = (server.address() as AddressInfo).port;
      const url = req.url ?? "";
      const answer = url.endsWith("/apps.connections.open") ? { ok: true, url: `ws://127.0.0.1:${port}/sock` }
        : url.endsWith("/auth.test") ? { ok: true, team: "Example", team_id: "T1", user_id: "UBOT" }
        : url.endsWith("/users.info") ? { ok: true, user: { id: "U1", profile: { display_name: "Lin" } } }
        : url.endsWith("/chat.postMessage") ? { ok: true, ts: `1760000000.9${String(++posts).padStart(5, "0")}` }
        : { ok: true, ts: "1760000000.900000" };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (c: WebSocket) => {
    client = c;
    c.send(JSON.stringify({ type: "hello" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  let sent = 0;
  const event = (e: Record<string, unknown>) => client!.send(JSON.stringify({ type: "events_api", envelope_id: `m-${++sent}`, payload: { team_id: "T1", event: { type: "app_mention", user: "U1", channel: "CTEAM", ...e } } }));
  /// A person mentions the bot in a new thread: its root.
  const mention = (text: string, model?: { runtime: string; model: string | null }) => {
    const root = `1760000001.${String(sent + 1).padStart(6, "0")}`;
    event({ ts: root, thread_ts: root, text: `<@UBOT> ${text}`, ...(model ? { model } : {}) });
    return root;
  };
  const reply = (root: string, ts: string, text: string) => event({ ts, thread_ts: root, text: `<@UBOT> ${text}` });
  return { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, connected: () => client !== null, mention, reply };
}

const MODELS = ["claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-5"];
const TIERS = {
  low: { runtime: "claude", model: "claude-haiku-4-5" },
  medium: { runtime: "claude", model: "claude-sonnet-4-5" },
  high: { runtime: "claude", model: "claude-opus-4-5", effort: "high" },
};

/// A station whose profile `p-dec` is a Jev decision model at `deciderBase`, verified once `verify()` keeps its check
/// as the station's own refresh does (`unverify()` takes it back), with `connects` and an owner at its member door.
async function tierStation(deciderBase: string, connects: object[], env: Record<string, string> = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const decHome = fresh("dec-home");
  const dec = { id: "p-dec", name: "Decider", runtime: "codex", runtimes: ["codex"], home: decHome, env: { JEV_API_KEY: "jk-test", TYPESAFE_BASE_URL: deciderBase }, models: ["decider-mini"] };
  const a = stationDir({
    language: "en",
    maxNudges: 0,
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: MODELS },
      { id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "openai-api", key: "sk-fixture" }, models: ["gpt-mini"] },
      dec,
    ],
    connects,
  });
  const fingerprint = createHash("sha256").update(JSON.stringify([dec.id, "subscription", dec.home, dec.models, [], null, [deciderBase, "jk-test", "jev"]])).digest("hex");
  const check = { state: "ok", decision: { state: "ready", detail: "", reason: "found", model: "decider-mini", provider: "jev", models: ["decider-mini"], fingerprint } };
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", ...env });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "lin@example.com" }));
  assert.ok(owner.helloReply.ok);
  const ask = async (method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const write = (sql: string, ...params: (string | number)[]) => {
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try { db.prepare(sql).run(...params); } finally { db.close(); }
  };
  const verify = () => write("INSERT OR REPLACE INTO profile_status(profile,check_json,checked_at) VALUES('p-dec',?,?)", JSON.stringify(check), Date.now());
  const unverify = () => write("DELETE FROM profile_status WHERE profile = 'p-dec'");
  const saved = (id: string) => readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === id);
  const stop = async () => {
    await ep.close();
    await station.stop();
  };
  /// How many agent processes began (each new chat's first turn, which starts once its tier is put).
  const begun = () => (existsSync(join(out, "started")) ? readFileSync(join(out, "started"), "utf8").split("\n").filter(Boolean).length : 0);
  /// The session of the Slack thread `root`, once its first turn began: `n` turns begun in all.
  const ran = async (root: string, n: number) => {
    await given(`${root}: its first turn began (${n} in all)`, () => begun() >= n, station.err);
    return slackSession(a.data, root);
  };
  return { a, station, ask, verify, unverify, saved, stop, ran };
}

const slackConnect = (bind: object, enabled = false) => ({ id: "cl", kind: "slack", name: "Slack", workspace: "w1", enabled, slack: { appToken: "xapp-1-fixture", botToken: "xoxb-fixture" }, bind });

test("blackbox HTTP: PUT /connects/:id takes an automatic run of a verified decision model, its medium what older stations read", { skip, timeout: 60000 }, async () => {
  const d = await jev(() => ({ status: 200, body: jevAnswer("medium") }));
  const s = await tierStation(d.base, [slackConnect({ runtime: "claude", profile: "cc", model: "claude-sonnet-4-5" })]);
  try {
    s.verify();
    const shownAuto = await given("the decision model offered", async () => {
      const ov = await s.ask("GET", "/overview");
      const cl = (ov.json?.connects ?? []).find((c: any) => c.id === "cl");
      return cl?.autoModels?.length ? cl.autoModels : null;
    }, s.station.err);
    assert.deepEqual(shownAuto, [{ id: "decider-mini", name: "decider-mini" }]);
    const put = (body: unknown) => s.ask("PUT", "/connects/cl", body);
    // Refused: a decision model the station has not verified; none verified now; a tier without its runtime; an
    // unknown runtime; a profile of another runtime. Nothing refused is kept.
    assert.equal((await put({ bind: { auto: { decisionModel: "other", tiers: TIERS } } })).status, 400);
    s.unverify();
    assert.equal((await put({ bind: { auto: { decisionModel: "decider-mini", tiers: TIERS } } })).status, 400, "none verified now");
    s.verify();
    assert.equal((await put({ bind: { auto: { decisionModel: "decider-mini", tiers: { ...TIERS, low: { model: "x" } } } } })).status, 400, "a tier names its runtime");
    assert.equal((await put({ bind: { auto: { decisionModel: "decider-mini", tiers: { ...TIERS, high: { runtime: "nope" } } } } })).status, 400);
    assert.equal((await put({ bind: { auto: { decisionModel: "decider-mini", tiers: { ...TIERS, high: { runtime: "claude", profile: "cx" } } } } })).status, 400, "each tier checked as a bind is");
    assert.equal(s.saved("cl").bind.auto, undefined, "nothing refused is kept");

    // Taken: the run is its medium tier's, whatever else the bind said.
    const taken = await put({ bind: { runtime: "codex", model: "ignored", auto: { decisionModel: "decider-mini", tiers: TIERS } } });
    assert.equal(taken.status, 200, taken.text);
    assert.deepEqual(s.saved("cl").bind, { runtime: "claude", model: "claude-sonnet-4-5", auto: { decisionModel: "decider-mini", tiers: TIERS } });
    const ov = await s.ask("GET", "/overview");
    assert.equal(ov.json.connectAutoTiers, undefined, "no flag: each connect says its autoModels");
    const shown = ov.json.connects.find((c: any) => c.id === "cl").bind;
    assert.equal(shown.model, "claude-sonnet-4-5");
    assert.equal(shown.auto.decisionModel, "decider-mini");
    assert.equal(shown.auto.tiers.high.model, "claude-opus-4-5");
    assert.equal(shown.auto.tiers.high.effort, "high");
    assert.equal(shown.auto.tiers.low.model, "claude-haiku-4-5");

    // An app from before changing its model or anything else keeps the automatic run, its medium what it set.
    assert.equal((await put({ enabled: false })).status, 200);
    assert.deepEqual(s.saved("cl").bind.auto.tiers, TIERS);
    assert.equal((await put({ bind: { model: "claude-haiku-4-5" } })).status, 200);
    assert.equal(s.saved("cl").bind.model, "claude-haiku-4-5");
    assert.deepEqual(s.saved("cl").bind.auto.tiers.medium, { runtime: "claude", model: "claude-haiku-4-5" });
    assert.deepEqual(s.saved("cl").bind.auto.tiers.high, TIERS.high);
    // A decision model named alone keeps the tiers it had.
    assert.equal((await put({ bind: { auto: { decisionModel: "decider-mini" } } })).status, 200);
    assert.deepEqual(s.saved("cl").bind.auto.tiers.high, TIERS.high);
    // Cleared by null: as it ran before.
    assert.equal((await put({ bind: { auto: null } })).status, 200);
    assert.equal(s.saved("cl").bind.auto, undefined);
    assert.equal(s.saved("cl").bind.model, "claude-haiku-4-5");
    // Turned on by naming its decision model alone: every tier the run it had.
    assert.equal((await put({ bind: { auto: { decisionModel: "decider-mini" } } })).status, 200);
    const was = { runtime: "claude", model: "claude-haiku-4-5" };
    const bind = s.saved("cl").bind;
    assert.deepEqual({ runtime: bind.runtime, model: bind.model, auto: bind.auto }, { ...was, auto: { decisionModel: "decider-mini", tiers: { low: was, medium: was, high: was } } });
    assert.equal(d.asked.length, 0, "putting a run asks the decision model nothing");
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: a tier changed alone is put on the run as it is then: two changes at once both stand; the decision model kept stands unverified, another must be verified", { skip, timeout: 60000 }, async () => {
  const d = await jev(() => ({ status: 200, body: jevAnswer("medium") }));
  const s = await tierStation(d.base, [slackConnect({ runtime: "claude", profile: "cc", model: "claude-sonnet-4-5" })]);
  try {
    s.verify();
    assert.equal((await s.ask("PUT", "/connects/cl", { bind: { auto: { decisionModel: "decider-mini", tiers: TIERS } } })).status, 200);
    const high = { runtime: "claude", model: "claude-opus-4-5", effort: "medium" };
    const low = { runtime: "claude", model: "claude-haiku-4-5", effort: "low" };
    const both = await Promise.all([
      s.ask("PUT", "/connects/cl", { bind: { auto: { decisionModel: "decider-mini", tiers: { high } } } }),
      s.ask("PUT", "/connects/cl", { bind: { auto: { tiers: { low } } } }),
    ]);
    assert.deepEqual(both.map((r) => r.status), [200, 200], both.map((r) => r.text).join("\n"));
    const bind = s.saved("cl").bind;
    assert.deepEqual({ runtime: bind.runtime, model: bind.model, auto: bind.auto }, { ...TIERS.medium, auto: { decisionModel: "decider-mini", tiers: { low, medium: TIERS.medium, high } } });
    s.unverify();
    const edited = await s.ask("PUT", "/connects/cl", { bind: { auto: { decisionModel: "decider-mini", tiers: { low: { runtime: "claude", model: "claude-sonnet-4-5" } } } } });
    assert.equal(edited.status, 200, edited.text);
    assert.equal(s.saved("cl").bind.auto.tiers.low.model, "claude-sonnet-4-5");
    assert.equal((await s.ask("PUT", "/connects/cl", { bind: { auto: { decisionModel: "other", tiers: { low } } } })).status, 400);
    assert.equal(s.saved("cl").bind.auto.decisionModel, "decider-mini");
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: a Comma connect's Workers take an automatic run of their own; another kind takes no workerBind", { skip, timeout: 60000 }, async () => {
  const d = await jev(() => ({ status: 200, body: jevAnswer("medium") }));
  const s = await tierStation(d.base, [
    slackConnect({ runtime: "claude", profile: "cc", model: "claude-sonnet-4-5" }),
    { id: "cm", kind: "comma", name: "Comma", workspace: "w1", enabled: false, comma: { server: "http://127.0.0.1:1", token: "salix_conn_t" }, bind: { runtime: "claude", model: "claude-opus-4-5" } },
  ]);
  try {
    s.verify();
    const w = await s.ask("PUT", "/connects/cm", { workerBind: { auto: { decisionModel: "decider-mini", tiers: TIERS } } });
    assert.equal(w.status, 200, w.text);
    const cm = s.saved("cm");
    assert.equal(cm.bind.auto, undefined);
    assert.deepEqual(cm.workerBind, { runtime: "claude", model: "claude-sonnet-4-5", auto: { decisionModel: "decider-mini", tiers: TIERS } });
    assert.equal((await s.ask("PUT", "/connects/cl", { workerBind: { auto: { decisionModel: "decider-mini", tiers: TIERS } } })).status, 400);
    assert.equal(s.saved("cl").workerBind, undefined);
    // Workers with no run of their own turned on: every tier the Router's run.
    assert.equal((await s.ask("PUT", "/connects/cm", { workerBind: null })).status, 200);
    assert.equal(s.saved("cm").workerBind, undefined);
    assert.equal((await s.ask("PUT", "/connects/cm", { workerBind: { auto: { decisionModel: "decider-mini" } } })).status, 200);
    const router = { runtime: "claude", model: "claude-opus-4-5" };
    assert.deepEqual(s.saved("cm").workerBind, { ...router, auto: { decisionModel: "decider-mini", tiers: { low: router, medium: router, high: router } } });
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: config.json from before, or an automatic run not whole, runs as the connect's own run, the decision model unasked", { skip, timeout: 90000 }, async () => {
  const d = await jev(() => ({ status: 200, body: jevAnswer("high") }));
  const own = { runtime: "claude", profile: "cc", model: "claude-opus-4-5" };
  const binds = {
    "a tier without its model": { ...own, auto: { decisionModel: "decider-mini", tiers: { low: { runtime: "claude" } } } },
    "no decision model": { ...own, auto: { tiers: TIERS } },
  };
  const runs = await Promise.all(Object.entries(binds).map(async ([name, bind]) => {
    const chat = await slack();
    const s = await tierStation(d.base, [slackConnect(bind, true)], { STILLFAIL_SLACK_API: chat.api });
    return { name, chat, s };
  }));
  try {
    await Promise.all(runs.map(async ({ name, chat, s }) => {
      s.verify();
      await given(`${name}: Slack's socket`, () => chat.connected(), s.station.err);
      const root = chat.mention("design the whole storage layer again");
      const made = await s.ran(root, 1);
      assert.deepEqual(made, { runtime: "claude", model: "claude-opus-4-5", effort: null }, name);
    }));
    assert.equal(d.asked.length, 0, "neither asked the decision model");
  } finally {
    await Promise.all(runs.map((r) => r.s.stop()));
  }
});

/// The session a Slack thread of channel CTEAM rooted at `root` runs as.
const slackSession = (data: string, root: string) => {
  const r = rows<{ runtime: string; model: string | null; effort: string | null }>(data,
    "SELECT s.runtime, s.model, s.effort FROM sessions s JOIN thread_sessions ts ON ts.session = s.key JOIN threads t ON t.id = ts.thread WHERE t.channel = 'CTEAM' AND t.thread_ts = ?", root)[0];
  return r ? { runtime: r.runtime, model: r.model, effort: r.effort } : undefined;
};

test("blackbox HTTP: a Slack conversation runs on its first message's tier, asked once and kept; a long message shown cut; a model the message names wins unasked; a failing or unverified decision model starts it on medium", { skip, timeout: 120000 }, async () => {
  let failing = false;
  const d = await jev((body) => (failing ? { status: 500, body: {} } : { status: 200, body: jevAnswer(String(body?.state ?? "").includes("design") ? "high" : "low") }));
  const chat = await slack();
  const s = await tierStation(d.base, [slackConnect({ runtime: "claude", profile: "cc", model: "claude-sonnet-4-5", auto: { decisionModel: "decider-mini", tiers: TIERS } }, true)], { STILLFAIL_SLACK_API: chat.api });
  try {
    s.verify();
    await given("Slack's socket", () => chat.connected(), s.station.err);
    const tierAsks = () => d.asked.filter((x) => x.url === "/systemone");

    // A demanding first message: its tier high, asked once, the evidence in the state and never in the instructions.
    const hard = chat.mention("design the whole storage layer again");
    const first = await s.ran(hard, 1);
    assert.deepEqual(first, { runtime: "claude", model: "claude-opus-4-5", effort: "high" });
    assert.equal(tierAsks().length, 1);
    const body = tierAsks()[0]!.body;
    assert.deepEqual(Object.keys(body.questions), [TIER_QUESTION]);
    assert.deepEqual(JSON.parse(body.state), { message: "<@UBOT> design the whole storage layer again" }, "a short message whole, not said cut");
    assert.ok(!JSON.stringify(body.questions[TIER_QUESTION]).includes("storage layer"), "evidence stays out of the instructions");
    // What follows goes on where it started, the decision not asked again.
    chat.reply(hard, "1760000002.000200", "thanks, hi");
    await given("the reply delivered", () => rows<{ n: number }>(s.a.data, "SELECT COUNT(*) AS n FROM entries e JOIN threads t ON t.id = e.thread WHERE t.thread_ts = ? AND e.text LIKE '%thanks, hi%'", hard)[0]!.n > 0, s.station.err);
    assert.deepEqual(slackSession(s.a.data, hard), first);
    assert.equal(tierAsks().length, 1);
    // Another conversation is its own.
    const easy = chat.mention("hi");
    assert.deepEqual(await s.ran(easy, 2), { runtime: "claude", model: "claude-haiku-4-5", effort: null });
    assert.equal(tierAsks().length, 2);
    // A long first message is shown cut (16000 UTF-16 units), and says so.
    const long = chat.mention("x".repeat(16_010));
    await s.ran(long, 3);
    assert.equal(tierAsks().length, 3);
    const cut = JSON.parse(tierAsks()[2]!.body.state);
    assert.equal(cut.cut, true);
    assert.equal(cut.message.length, 16_000);
    assert.equal(cut.message, ("<@UBOT> " + "x".repeat(16_010)).slice(0, 16_000));

    // A model the message names wins over the automatic run, which is not asked.
    const named = chat.mention("design it", { runtime: "claude", model: "claude-sonnet-4-5" });
    const n = (await s.ran(named, 4))!;
    assert.equal(n.model, "claude-sonnet-4-5");
    assert.equal(tierAsks().length, 3);

    // A decision provider that fails: medium, asked once, its message delivered.
    failing = true;
    const failed = chat.mention("design it after a failure");
    const f = (await s.ran(failed, 5))!;
    assert.equal(f.model, "claude-sonnet-4-5");
    assert.equal(tierAsks().length, 4);
    await given("its message delivered", () => rows<{ n: number }>(s.a.data, "SELECT COUNT(*) AS n FROM entries e JOIN threads t ON t.id = e.thread WHERE t.thread_ts = ? AND e.text LIKE '%after a failure%'", failed)[0]!.n > 0, s.station.err);

    // No decision model usable: medium, unasked.
    failing = false;
    s.unverify();
    const unverified = chat.mention("design it unverified");
    assert.equal((await s.ran(unverified, 6))!.model, "claude-sonnet-4-5");
    assert.equal(tierAsks().length, 4);
  } finally {
    await s.stop();
  }
});
