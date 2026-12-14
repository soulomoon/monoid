// Black-box HTTP member-door parity tests (Batch 9B): model catalog & overview projection
// (corresponds to station/test/model-catalog.test.ts: GET /overview exposes models & providers
// from catalog, ETag caching across restart, and revalidation when cloud advertises a new catalog)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: model catalog ETag fetch, overview models/providers projection & restart persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };

  let catalogHits = 0;
  let etag304Hits = 0;
  const catalogBody = JSON.stringify({
    version: 1,
    models: {
      "claude-opus-5-5": { maker: "anthropic", context: 200000, image: true, price: { input: 5, output: 25 } },
    },
  });

  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/v1/models" || path === "/releases/models.json" || path.includes("models")) {
        catalogHits++;
        if (req.headers["if-none-match"] === '"cat-v1"') {
          etag304Hits++;
          res.writeHead(304, { etag: '"cat-v1"' }).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json", etag: '"cat-v1"' }).end(catalogBody);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...membership, workspaces: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const ep = await bound();
  let station2: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    // 1. Wait for the station to fetch /v1/models and persist model-catalog.json with ETag "cat-v1".
    await given("catalog fetched", () => catalogHits >= 1, station.err);
    await given(
      "model-catalog.json persisted with etag",
      () => readJson(join(a.data, "model-catalog.json"))?.etag === '"cat-v1"',
      station.err,
    );
    const savedCat = readJson(join(a.data, "model-catalog.json"));
    assert.equal(savedCat?.etag, '"cat-v1"');
    assert.equal(savedCat?.models?.["claude-opus-5-5"]?.maker, "anthropic");

    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);

    const r = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
    assert.equal(r.status, 200);
    const ov = JSON.parse(r.body.toString("utf8"));
    assert.ok(Array.isArray(ov.profiles), "overview.profiles must be array");
    const cc = ov.profiles.find((p: any) => p.id === "cc");
    assert.ok(cc, "cc profile present in overview");
    assert.ok(Array.isArray(cc.models) && cc.models.includes("claude-opus-5-5"), `models missing claude-opus-5-5: ${JSON.stringify(cc)}`);
    assert.ok(Array.isArray(ov.apiProviders), "overview.apiProviders must be array");

    // 2. Restart the station on the same data directory: it must send If-None-Match: "cat-v1"
    //    and receive 304 Not Modified while preserving model-catalog.json.
    await station.stop();
    station2 = await launch(a.data, a.app, env);
    await given("station2 mesh listening", () => station2!.meshPort(), station2.err);
    await given("catalog 304 revalidated on restart", () => etag304Hits >= 1, station2.err);
    assert.ok(etag304Hits >= 1, `expected >= 1 304 hit on restart, got ${etag304Hits}`);
    assert.equal(readJson(join(a.data, "model-catalog.json"))?.etag, '"cat-v1"');
  } finally {
    await ep.close();
    if (station2) await station2.stop();
    else await station.stop();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// The catalog's word as the station's reads say it: the usage page's prices and costs (of calls kept before it came and
// after it changed), the overview's makers, the cloud's word that it changed, and the profiles of a maker it names a
// new model of checked again.
// (a profile keeps one spelling of a model: config.ts `hubConfig` keeps each once by model-key.ts `key`, its first
// spelling, so a profile naming both `glm-5.3` and `zai/glm-5.3` runs `glm-5.3` alone)
const PI_MODELS = ["glm-5.3", "glm-5.3-air", "deepseek-v4-pro", "kimi-k3", "broken", "gemini-4-hydrogen-high"];

test("blackbox HTTP: the catalog prices the usage page and names the overview's makers, asked again by the etag the cloud says, its new models' makers' profiles checked again", { skip, timeout: 60000 }, async () => {
  const MODELS: Record<string, unknown> = {
    "claude-haiku-5-5": { name: "Claude Haiku 5.5", input: ["text", "image"], cost: { input: 0.1, output: 0.5, cacheRead: 0.005 } },
    "glm-5.3": { input: ["text", "image"], context: 200_000 },
    "glm-5.3-air": { context: 128_000, output: 32_000 },
    "deepseek-v4-pro": { input: ["text"], cost: { input: 0.5, output: 2 } },
    "gpt-6-astra": { cost: { input: 12, output: 60, cacheRead: 1.2 } },
    broken: { input: "text", cost: { input: "free" } },
    "custom-model": { cost: { input: 1, output: 2 } },
    "custom-model-high": { cost: { input: 3, output: 6 } },
    "muse-spark-1.3": { name: "Muse Spark 1.3", maker: "meta", makerName: "Meta", family: "Muse" },
    "step-5-preview": { maker: "stepfun" },
    "claude-opus-5-5": { maker: "anthropic", makerName: "Anthropic", family: "Claude Opus" },
    odd: { maker: 3, family: "" },
  };
  let catalog: Record<string, unknown> = MODELS;
  let etag = '"one"';
  let down = false;
  const asked: { url: string; since: string | null }[] = [];
  let providerAsked = 0;
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const peers: { id: string; name: string; ips: string[] }[] = [];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const url = req.url ?? "";
      if (url.startsWith("/prov/v1/models")) {
        providerAsked++;
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }] }));
      }
      if (url.startsWith("/v1/models")) {
        asked.push({ url, since: (req.headers["if-none-match"] as string | undefined) ?? null });
        if (down) return void res.writeHead(502).end("down");
        if (req.headers["if-none-match"] === etag) return void res.writeHead(304, { etag }).end();
        return void res.writeHead(200, { "content-type": "application/json", etag }).end(JSON.stringify({ models: catalog }));
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const sockets = new Set<import("ws").WebSocket>();
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...membership, workspaces: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["muse-spark-1.3", "step-5-preview", "my-own-model"] },
      { id: "cc2", name: "Claude 2", runtime: "claude", home: "homes/cc2", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["anthropic/claude-opus-5-5[1m]", "odd", "step-5-preview"] },
      { id: "prov", name: "Prov", home: "homes/prov", access: { kind: "api-provider", provider: "custom", key: "k", endpoint: `${origin}/prov/v1`, protocol: "chat_completions" } },
      { id: "pi", name: "Pi", runtime: "pi", home: "homes/pi", access: { kind: "api-provider", provider: "custom", key: "k", endpoint: `${origin}/pi/v1`, protocol: "chat_completions" }, models: PI_MODELS },
      { id: "pi-zai", name: "Pi Z.ai", runtime: "pi", home: "homes/pi-zai", access: { kind: "api-provider", provider: "custom", key: "k", endpoint: `${origin}/pi/v1`, protocol: "chat_completions" }, models: ["zai/glm-5.3"] },
      { id: "pi-both", name: "Pi both", runtime: "pi", home: "homes/pi-both", access: { kind: "api-provider", provider: "custom", key: "k", endpoint: `${origin}/pi/v1`, protocol: "chat_completions" }, models: ["glm-5.3", "zai/glm-5.3"] },
    ],
  });
  peers.push({ id: a.id, name: "a", ips: [] });
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin, revocations: [] }));
  // A stand-in Pi saying what provider the station gave it (STILLFAIL_PI_SETUP), its model by `--model`.
  const piOut = fresh("pi");
  const piBin = fresh("pibin");
  writeFileSync(join(piBin, "pi"), `#!/bin/sh\nm=""; while [ $# -gt 0 ]; do [ "$1" = --model ] && m="$2"; shift; done\nf="${piOut}/$(echo "$m" | tr '/' '_')"\nprintf '%s\\n' "$STILLFAIL_PI_SETUP" > "$f.$$.tmp" && mv "$f.$$.tmp" "$f"\nexit 3\n`, { mode: 0o755 });
  const env = { PATH: `${piBin}:${binOf("a-reply")}`, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, env);
  let restarted: Awaited<ReturnType<typeof launch>> | null = null;
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("catalog kept", () => readJson(join(a.data, "model-catalog.json"))?.etag === '"one"', station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    // What a Pi session is given for its model: images where the model reads them (checked by hand, or its maker
    // says so), its window and most output as the catalog says them, nothing of an entry that says it wrongly.
    // (`runs`: the model Pi is started on, the profile's spelling of the one asked: actor.ts `openOptions`)
    const piGiven = async (model: string, profile = "pi", runs = model) => {
      const out = (m: string) => join(piOut, `stillfail_${m}`.replace(/\//g, "_"));
      rmSync(out(runs), { force: true });
      rmSync(out(model), { force: true });
      const made = await ask("POST", "/sessions", { runtime: "pi", profile, model, title: model });
      assert.equal(made.status, 200, made.text);
      const said = await ask("POST", `/threads/${made.json.thread?.id ?? made.json.threadId}/messages`, { text: "hi" });
      assert.ok(said.status === 200 || said.status === 202, said.text);
      const file = out(runs);
      await given(`pi started on ${runs}`, () => existsSync(file), station.err);
      if (runs !== model) assert.ok(!existsSync(out(model)), `pi not started on ${model} as asked`);
      return JSON.parse(readFileSync(file, "utf8")).provider.models[0];
    };
    const shape = (e: any) => [e.input, e.contextWindow, e.maxTokens];
    assert.deepEqual(shape(await piGiven("glm-5.3")), [["text", "image"], 200_000, undefined], "its maker says it reads images; its window");
    assert.deepEqual(shape(await piGiven("zai/glm-5.3", "pi-zai")), [["text", "image"], 200_000, undefined], "however a profile spells it");
    assert.deepEqual(shape(await piGiven("zai/glm-5.3", "pi-both", "glm-5.3")), [["text", "image"], 200_000, undefined], "a profile naming both spellings runs its first");
    assert.deepEqual(shape(await piGiven("glm-5.3-air")), [["text"], 128_000, 32_000], "its most output where it leaves room");
    assert.deepEqual(shape(await piGiven("deepseek-v4-pro")), [["text"], undefined, undefined], "text only, as its maker says");
    assert.deepEqual(shape(await piGiven("kimi-k3")), [["text", "image"], undefined, undefined], "checked by hand: images whatever the catalog says");
    assert.deepEqual(shape(await piGiven("broken")), [["text"], undefined, undefined], "an entry that says it wrongly says nothing");
    const s = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "muse-spark-1.3", title: "Prices" });
    assert.equal(s.status, 200, s.text);
    const key = s.json.key as string;
    const thread = (s.json.thread?.id ?? s.json.threadId) as number;
    const now = Date.now();
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const ins = db.prepare("INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls) VALUES (?, ?, ?, 't', ?, 'o@example.com', 'cc', 'claude', ?, 0, 0, 1000000, ?, 0, 0, 0, 1)");
      const models = ["anthropic/claude-haiku-5-5-20261001[1m]", "gpt-6-astra", "claude-opus-5-5", "deepseek-v4-pro", "gemini-4-hydrogen", "gemini-4-hydrogen-high", "claude-opus-5-5-medium", "custom-model-high", "unknown-model"];
      models.forEach((m, i) => ins.run(`u${i}`, now - 1000 - i, key, thread, m, m === "deepseek-v4-pro" ? 1000000 : 0));
    } finally {
      db.close();
    }
    const usage = async () => {
      const r = await ask("GET", "/usage");
      assert.equal(r.status, 200, r.text);
      const cost = (m: string) => r.json.rows.find((x: any) => x.model === m)?.cost;
      const priced = (m: string) => r.json.prices.rows.find((x: any) => x.model === m);
      return { cost, priced, json: r.json };
    };
    // Prices take the catalog's word, and the station's own table where it says nothing; a model however spelt.
    const first = await usage();
    assert.equal(first.cost("anthropic/claude-haiku-5-5-20261001[1m]"), 0.1);
    assert.equal(first.cost("gpt-6-astra"), 12, "newer than the station's table");
    assert.equal(first.cost("claude-opus-5-5"), 4, "named without a price: the table's");
    assert.equal(first.cost("deepseek-v4-pro"), 1, "named without a cache price: cached input at the input's");
    assert.equal(first.cost("custom-model-high"), 3, "an exact entry ending with a tier word wins over stripping");
    assert.equal(first.cost("claude-opus-5-5-medium"), 4, "a tiered id at its base model's");
    assert.equal(first.cost("gemini-4-hydrogen"), null);
    assert.equal(first.cost("gemini-4-hydrogen-high"), null);
    assert.equal(first.cost("unknown-model"), null);
    // The page's table: the station's own and those its rows name.
    assert.deepEqual([first.priced("claude-haiku-5-5")?.input, first.priced("claude-haiku-5-5")?.cacheWrite], [0.1, 0.125]);
    assert.ok(first.priced("claude-opus-5-5"));
    assert.equal(first.priced("unknown-model"), undefined);
    assert.deepEqual([first.priced("claude-opus-5-5-medium")?.input, first.priced("claude-opus-5-5-medium")?.cacheWrite], [4, 5]);

    // The overview says who made each model its profiles run, however a profile spells it; none for one unnamed.
    const ov = await ask("GET", "/overview");
    assert.deepEqual(ov.json.modelMakers, {
      "muse-spark-1.3": { maker: "meta", makerName: "Meta", family: "Muse" },
      "step-5-preview": { maker: "stepfun" },
      "anthropic/claude-opus-5-5[1m]": { maker: "anthropic", makerName: "Anthropic", family: "Claude Opus" },
    });

    // The cloud saying the catalog changed to the one held asks nothing; to another, asks by it with the one held.
    const checked = await ask("POST", "/profiles/prov/check", {});
    assert.deepEqual((checked.json.check ?? checked.json).models, ["claude-opus-5-5"], checked.text);
    // A catalog where none was kept tells no model new: the profile is not checked again for it.
    const told = (e: string) => { for (const ws of sockets) ws.send(JSON.stringify({ type: "models", etag: e })); };
    rmSync(join(a.data, "model-catalog.json"));
    etag = '"zero"';
    told('"zero"');
    await given("catalog zero kept", () => readJson(join(a.data, "model-catalog.json"))?.etag === '"zero"', station.err);
    const checkedOnce = providerAsked;
    // A session whose kept usage had calls of a model no price was known for, and one priced already.
    const rp = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "muse-spark-1.3", title: "Reprice" });
    assert.equal(rp.status, 200, rp.text);
    const rpKey = rp.json.key as string;
    const keptUsage = (k: string) => {
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      try { return JSON.parse((db.prepare("SELECT usage FROM session_usage WHERE session = ?").get(k) as { usage: string }).usage); } finally { db.close(); }
    };
    {
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      try {
        db.prepare("INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls) VALUES ('rp1', ?, ?, 't', ?, 'o@example.com', 'cc', 'claude', 'gemini-4-carbon', 0, 0, 1000000, 0, 0, 0, 0, 1)").run(now - 500, rpKey, rp.json.thread?.id ?? rp.json.threadId);
        db.prepare("INSERT OR REPLACE INTO session_usage (session, usage) VALUES (?, ?)").run(rpKey, JSON.stringify({ modelCalls: 1, inputTokens: 1000000, cachedTokens: 0, outputTokens: 0, cost: 0, unpricedCalls: 1 }));
      } finally {
        db.close();
      }
    }
    const before = asked.length;
    catalog = { ...MODELS, "gemini-4-carbon": { name: "Gemini 4 Carbon", cost: { input: 2, output: 10, cacheRead: 0.1 } }, "gemini-4-hydrogen": { name: "Gemini 4 Hydrogen", input: ["text", "image"], cost: { input: 1.5, output: 7.5, cacheRead: 0.075 } }, "claude-fable-5-2": { maker: "anthropic" } };
    etag = '"two"';
    told('"zero"');
    told('"two"');
    await given("catalog two kept", () => readJson(join(a.data, "model-catalog.json"))?.etag === '"two"', station.err);
    assert.deepEqual(asked.slice(before), [{ url: "/v1/models?v=%22two%22", since: '"zero"' }]);
    // The session's kept usage repriced once the catalog names its model.
    await given("kept usage repriced", () => keptUsage(rpKey).unpricedCalls === 0, station.err);
    assert.deepEqual([keptUsage(rpKey).cost, keptUsage(rpKey).unpricedCalls], [2, 0]);
    // Its new model's maker's profile is checked again.
    await given("the anthropic profile checked again", () => providerAsked > checkedOnce, station.err);
    assert.equal(providerAsked, checkedOnce + 1, "checked again once, for the catalog naming a model new");
    // A read after it changed prices by it (the tiered id at its base's).
    const second = await usage();
    assert.equal(second.cost("gemini-4-hydrogen"), 1.5);
    assert.equal(second.cost("gemini-4-hydrogen-high"), 1.5);
    // A tiered Antigravity id is its base model's: images and all.
    assert.deepEqual((await piGiven("gemini-4-hydrogen-high")).input, ["text", "image"]);
    const tiered = second.priced("gemini-4-hydrogen-high");
    assert.deepEqual([tiered?.input, tiered?.cacheRead, tiered?.output], [1.5, 0.075, 7.5]);
    // Changed again (no new model): the reads follow it.
    catalog = { ...catalog, "gemini-4-hydrogen": { cost: { input: 2.5, output: 10, cacheRead: 0.1 } } };
    etag = '"three"';
    told('"three"');
    await given("catalog three kept", () => readJson(join(a.data, "model-catalog.json"))?.etag === '"three"', station.err);
    assert.equal((await usage()).cost("gemini-4-hydrogen-high"), 2.5);
    // (no model new there: only the next catalog naming one checks the profile again, once)
    const settled = providerAsked;
    catalog = { ...catalog, "claude-fable-5-3": { maker: "anthropic" } };
    etag = '"four"';
    told('"four"');
    await given("checked again for four", () => providerAsked > settled, station.err);
    assert.equal(providerAsked, checkedOnce + 2, "none for a catalog naming nothing new");
    // The cloud failing changes nothing.
    down = true;
    const beforeDown = asked.length;
    told('"five"');
    await given("asked for five", () => asked.length > beforeDown, station.err);
    assert.equal(readJson(join(a.data, "model-catalog.json"))?.etag, '"four"');
    assert.equal((await usage()).cost("gemini-4-hydrogen"), 2.5);
    // Kept unpriced again before a restart: the kept catalog reprices it as the station opens (the cloud down).
    {
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      try { db.prepare("UPDATE session_usage SET usage = ? WHERE session = ?").run(JSON.stringify({ modelCalls: 1, inputTokens: 1000000, cachedTokens: 0, outputTokens: 0, cost: 0, unpricedCalls: 1 }), rpKey); } finally { db.close(); }
    }
    await station.stop();
    restarted = await launch(a.data, a.app, env);
    await given("repriced at open", () => keptUsage(rpKey).unpricedCalls === 0, restarted.err);
    assert.equal(keptUsage(rpKey).cost, 2);
  } finally {
    await ep.close();
    if (restarted) await restarted.stop();
    else await station.stop();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
