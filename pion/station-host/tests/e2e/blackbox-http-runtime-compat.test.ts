// Black-box HTTP member-door parity tests: runtime compatibility projection
// (corresponds to station/test/runtime-compat.test.ts: older clients without `stillfail-runtimes`
// or with a narrow runtime header have unsupported profiles/sessions omitted from /overview,
// /sessions, /changed/sessions, receive 426 on GET /sessions/:key and inside POST /batch,
// have unknown authorRuntime/agentIdentity stripped from /threads/:id/entries while preserving
// user text, and negotiated modern clients receive the full payload) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { RUNTIME_KINDS } from "../../../../station/src/agents/runtime.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { digest } from "../../../../station/test/reference/digest.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: runtime-compat filters /overview, /sessions, /batch (426), /changed/sessions & /threads/:id/entries by stillfail-runtimes", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "hm", name: "Hermes", runtime: "hermes", home: "homes/hm", access: { kind: "openai-api", key: "sk-hm-fixture-key", baseUrl: "http://127.0.0.1:1/v1" }, models: ["hermes-3"] },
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
  const eps = [await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);

    const modernHeaders = { "stillfail-runtimes": RUNTIME_KINDS.join(","), "stillfail-profile-services": "1" };
    const narrowHeaders = { "stillfail-runtimes": "claude,codex" };

    const ask = async (method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...extraHeaders,
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. /overview filters out unsupported hermes profile for legacy/narrow readers, keeps both for modern readers.
    const ovLegacy = await ask("GET", "/overview");
    const ovNarrow = await ask("GET", "/overview", undefined, narrowHeaders);
    const ovModern = await ask("GET", "/overview", undefined, modernHeaders);
    assert.equal(ovLegacy.status, 200, ovLegacy.text);
    assert.equal(ovNarrow.status, 200, ovNarrow.text);
    assert.equal(ovModern.status, 200, ovModern.text);
    assert.ok(!ovLegacy.json.profiles.some((pr: any) => pr.id === "hm"), `legacy overview should omit hermes: ${ovLegacy.text}`);
    assert.ok(ovLegacy.json.profiles.some((pr: any) => pr.id === "cc"));
    assert.ok(!ovNarrow.json.profiles.some((pr: any) => pr.id === "hm"));
    assert.ok(ovModern.json.profiles.some((pr: any) => pr.id === "hm"), `modern overview should include hermes: ${ovModern.text}`);

    // 2. Create one claude session and one hermes session.
    const sClaude = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Claude Chat" }, modernHeaders);
    assert.equal(sClaude.status, 200, sClaude.text);
    const ccKey = sClaude.json.key as string;
    const ccTid = (sClaude.json.thread?.id ?? sClaude.json.threadId) as number;

    const sHermes = await ask("POST", "/sessions", { runtime: "hermes", profile: "hm", model: "hermes-3", title: "Hermes Chat" }, modernHeaders);
    assert.equal(sHermes.status, 200, sHermes.text);
    const hmKey = sHermes.json.key as string;

    // 3. GET /sessions omits hermes for legacy/narrow clients, includes both for modern.
    const listLegacy = await ask("GET", "/sessions");
    assert.equal(listLegacy.status, 200, listLegacy.text);
    const legacyRows = Array.isArray(listLegacy.json) ? listLegacy.json : listLegacy.json?.sessions ?? [];
    assert.ok(legacyRows.some((s: any) => s.key === ccKey));
    assert.ok(!legacyRows.some((s: any) => s.key === hmKey), `legacy /sessions should omit hermes: ${listLegacy.text}`);

    const listModern = await ask("GET", "/sessions", undefined, modernHeaders);
    assert.equal(listModern.status, 200, listModern.text);
    const modernRows = Array.isArray(listModern.json) ? listModern.json : listModern.json?.sessions ?? [];
    assert.ok(modernRows.some((s: any) => s.key === ccKey));
    assert.ok(modernRows.some((s: any) => s.key === hmKey));

    // 4. GET /sessions/:key returns 426 for hermes on legacy client, 200 on modern client.
    const hmLegacy = await ask("GET", `/sessions/${encodeURIComponent(hmKey)}`);
    assert.equal(hmLegacy.status, 426, `expected 426 for unsupported runtime session, got ${hmLegacy.status}: ${hmLegacy.text}`);
    const hmModern = await ask("GET", `/sessions/${encodeURIComponent(hmKey)}`, undefined, modernHeaders);
    assert.equal(hmModern.status, 200, hmModern.text);

    // 5. POST /batch applies runtime-compat per sub-answer (200 for claude, 426 for hermes).
    const batchLegacy = await ask("POST", "/batch", { gets: [`/sessions/${encodeURIComponent(ccKey)}`, `/sessions/${encodeURIComponent(hmKey)}`] });
    assert.equal(batchLegacy.status, 200, batchLegacy.text);
    assert.equal(batchLegacy.json.answers?.[0]?.status, 200);
    assert.equal(batchLegacy.json.answers?.[1]?.status, 426);

    const batchModern = await ask("POST", "/batch", { gets: [`/sessions/${encodeURIComponent(ccKey)}`, `/sessions/${encodeURIComponent(hmKey)}`] }, modernHeaders);
    assert.equal(batchModern.status, 200, batchModern.text);
    assert.equal(batchModern.json.answers?.[0]?.status, 200);
    assert.equal(batchModern.json.answers?.[1]?.status, 200);

    // 6. POST /changed/sessions omits hermes for narrow client, includes hermes for modern client.
    const chNarrow = await ask("POST", "/changed/sessions", { held: {} }, narrowHeaders);
    assert.equal(chNarrow.status, 200, chNarrow.text);
    assert.ok(chNarrow.json.order.includes(ccKey));
    assert.ok(!chNarrow.json.order.includes(hmKey), `narrow /changed/sessions should omit hermes: ${chNarrow.text}`);

    const chModern = await ask("POST", "/changed/sessions", { held: {} }, modernHeaders);
    assert.equal(chModern.status, 200, chModern.text);
    assert.ok(chModern.json.order.includes(ccKey));
    assert.ok(chModern.json.order.includes(hmKey));

    // 7. Seed an entry with hermes runtime & text mentioning hermes; narrow strips authorRuntime/agentIdentity, preserves text; modern keeps it.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const maxRow = db.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(ccTid) as { m: number };
      const nextN = Number(maxRow.m) + 1;
      db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at, runtime, profile) VALUES (?, ?, 'message', ?, 'agent', 'Hermes', ?, ?, 'hermes', 'hm')")
        .run(ccTid, nextN, "9.1", '{"runtime":"hermes"}', Date.now());
    } finally {
      db.close();
    }
    const entNarrow = await ask("GET", `/threads/${ccTid}/entries`, undefined, narrowHeaders);
    assert.equal(entNarrow.status, 200, entNarrow.text);
    const targetNarrow = entNarrow.json.entries.find((e: any) => e.text === '{"runtime":"hermes"}');
    assert.ok(targetNarrow, `seeded entry missing: ${entNarrow.text}`);
    assert.equal(targetNarrow.authorRuntime, undefined, "narrow client must not receive unsupported authorRuntime");
    assert.equal(targetNarrow.agentIdentity, undefined, "narrow client must not receive unsupported agentIdentity");
    assert.equal(targetNarrow.text, '{"runtime":"hermes"}', "user/message text must remain untouched");

    const entModern = await ask("GET", `/threads/${ccTid}/entries`, undefined, modernHeaders);
    assert.equal(entModern.status, 200, entModern.text);
    const targetModern = entModern.json.entries.find((e: any) => e.text === '{"runtime":"hermes"}');
    assert.ok(targetModern, `seeded entry missing in modern: ${entModern.text}`);
    assert.equal(targetModern.text, '{"runtime":"hermes"}');
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

type Sse = { id?: string; event?: string; data?: string };

/// A member's GET /events as it comes over the mesh, its bytes decoded as one stream (a character split between two
/// pieces read whole).
async function events(conn: any, path: string, headers: Record<string, string>) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api" + path, headers: { "stillfail-lang": "en", ...headers } });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, JSON.stringify(head));
  const seen: Sse[] = [];
  let raw = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let closed = false;
  let failure: Error | null = null;
  const pump = (async () => {
    try {
      for (;;) {
        const chunk = await reader.chunk();
        if (chunk === null) break;
        raw += decoder.decode(chunk, { stream: true });
        for (;;) {
          const at = raw.indexOf("\n\n");
          if (at < 0) break;
          const block = raw.slice(0, at);
          raw = raw.slice(at + 2);
          const ev: Sse = {};
          for (const line of block.split("\n")) {
            if (line.startsWith("id: ")) ev.id = line.slice(4);
            else if (line.startsWith("event: ")) ev.event = line.slice(7);
            else if (line.startsWith("data: ")) ev.data = ev.data === undefined ? line.slice(6) : `${ev.data}\n${line.slice(6)}`;
          }
          seen.push(ev);
        }
      }
    } catch (e) {
      failure = e as Error;
    }
    closed = true;
  })();
  const wait = (what: string, pick: (e: Sse) => boolean) => given(what, () => seen.find(pick) ?? (closed ? Promise.reject(new Error(`stream ended (${failure?.message ?? "by the station"})`)) : null), () => `seen ${JSON.stringify(seen.map((x) => x.event))}, held ${raw.length} chars`);
  /// (an event stream ends with its connection: the endpoint closed first, then its reader let go)
  const close = () => pump;
  return { seen, wait, close };
}

test("blackbox HTTP: runtime-compat on GET /events (session-removed under its id, multi-byte thread entries whole, overview and overview-patch as GET /overview says them) and on POST /changed/sessions digests", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "hm", name: "Hermes", runtime: "hermes", home: "homes/hm", access: { kind: "openai-api", key: "sk-hm-fixture-key", baseUrl: "http://127.0.0.1:1/v1" }, models: ["hermes-3"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const ep = await bind();
  const eps = [ep];
  const streams: { close: () => Promise<void> }[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const modern = { "stillfail-runtimes": RUNTIME_KINDS.join(","), "stillfail-profile-services": "1" };
    const narrow = { "stillfail-runtimes": "claude,codex" };
    const ask = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...headers, ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // The streams: an older core (no header), one naming two runtimes, a current one; one older and one current
    // reading overview patches.
    // (each a device of its own: a device keeps one event stream)
    const device = async () => {
      const e = await bind();
      eps.push(e);
      const c = await openAdminConn(e, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", e.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      assert.ok(c.helloReply.ok);
      return c.conn;
    };
    const old = await events(await device(), "/events", {});
    const few = await events(await device(), "/events", narrow);
    const now = await events(await device(), "/events", modern);
    const oldPatched = await events(await device(), "/events?overviewPatch=1", narrow);
    const nowPatched = await events(await device(), "/events?overviewPatch=1", modern);
    streams.push(old, few, now, oldPatched, nowPatched);
    // (a stream opened afresh is told the overview as it next is, events.ts `open`: the device reads GET /overview first)
    const oldBase = (await ask("GET", "/overview", undefined, narrow)).json;
    const nowBase = (await ask("GET", "/overview", undefined, modern)).json;
    assert.deepEqual(oldBase.profiles.map((x: any) => x.id), ["cc"]);
    assert.deepEqual(nowBase.profiles.map((x: any) => x.id).sort(), ["cc", "hm"]);

    // A Hermes session: the current stream told it, the older ones told it is gone, under the same id.
    const hm = await ask("POST", "/sessions", { runtime: "hermes", profile: "hm", model: "hermes-3", title: "Hermes Chat" }, modern);
    assert.equal(hm.status, 200, hm.text);
    const hmKey = hm.json.key as string;
    const told = await now.wait("the Hermes session told", (e) => e.event === "session" && JSON.parse(e.data!).key === hmKey);
    assert.equal(JSON.parse(told.data!).runtime, "hermes");
    for (const [who, s] of [["old", old], ["narrow", few]] as const) {
      const gone = await s.wait(`${who}: the Hermes session gone`, (e) => e.id === told.id);
      assert.equal(gone.event, "session-removed", `${who}: ${JSON.stringify(gone)}`);
      assert.equal(gone.data, JSON.stringify({ key: hmKey }));
      assert.ok(!s.seen.some((e) => e.event === "session" && (e.data ?? "").includes(hmKey)), `${who} never told the session itself`);
    }

    // A person's words in its thread (multi-byte, long enough to cross the stream's pieces): told every stream under
    // one id, whole.
    const words = "你好，世界 🌏 — Grüße ".repeat(200);
    const said = await ask("POST", `/threads/${hm.json.thread?.id ?? hm.json.threadId}/messages`, { text: words }, modern);
    assert.equal(said.status, 200, said.text);
    const withWords = (e: Sse) => e.event === "thread" && (e.data ?? "").includes("你好，世界 🌏");
    const nowThread = await now.wait("the current stream's thread event", withWords);
    assert.equal(JSON.parse(nowThread.data!).entries[0].text, words.trimEnd());
    for (const [who, s] of [["old", old], ["narrow", few]] as const) {
      const ev = await s.wait(`${who}'s thread event`, (e) => e.id === nowThread.id);
      assert.equal(ev.event, "thread", who);
      assert.equal(JSON.parse(ev.data!).entries[0].text, JSON.parse(nowThread.data!).entries[0].text, `${who}: words whole`);
    }

    // An overview change: told every stream in its reader's runtimes, whole (`overview`) or as a patch on what that
    // stream was told (`overview-patch`), either way what GET /overview says to that reader.
    assert.equal((await ask("PUT", "/agent-env", { env: { RUNTIME_COMPAT_MARK: "1" } })).status, 200);
    const marked = (e: Sse) => (e.event === "overview" || e.event === "overview-patch") && (e.data ?? "").includes("RUNTIME_COMPAT_MARK");
    const as = (base: any, s: Awaited<ReturnType<typeof events>>) => {
      let next = { ...base };
      for (const e of s.seen) {
        if (e.event === "overview") next = JSON.parse(e.data!);
        else if (e.event === "overview-patch") {
          const patch = JSON.parse(e.data!);
          for (const [k, v] of Object.entries(patch.set ?? {})) next[k] = v;
          for (const k of patch.del ?? []) delete next[k];
        }
      }
      return next;
    };
    for (const [who, s, base, headers] of [["old", old, oldBase, {}], ["narrow", few, oldBase, narrow], ["current", now, nowBase, modern], ["narrow patched", oldPatched, oldBase, narrow], ["current patched", nowPatched, nowBase, modern]] as const) {
      await s.wait(`${who}: the agent environment told`, marked);
      const told = as(base, s);
      const full = (await ask("GET", "/overview", undefined, headers)).json;
      assert.deepEqual(told.profiles, full.profiles, `${who}: profiles as the full overview says them`);
      assert.deepEqual(told.agentEnv, full.agentEnv, who);
      if (who !== "current" && who !== "current patched") {
        assert.deepEqual(told.profiles.map((x: any) => x.id), ["cc"], who);
        assert.ok(!s.seen.some((e) => (e.event === "overview" || e.event === "overview-patch") && (e.data ?? "").includes('"runtime":"hermes"')), `${who}: nothing told names Hermes`);
      }
    }
    assert.ok(oldPatched.seen.some((e) => e.event === "overview-patch") || oldPatched.seen.some((e) => e.event === "overview"), "the patched narrow stream told");

    // POST /changed/sessions with every row held: nothing to send again, its order the reader's runtimes'.
    const cc = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Claude Chat" }, modern);
    assert.equal(cc.status, 200, cc.text);
    const all = await ask("POST", "/changed/sessions", { held: {} }, modern);
    assert.equal(all.status, 200, all.text);
    const held = Object.fromEntries((all.json.rows as any[]).map((r) => [r.key, digest(r)]));
    assert.ok(cc.json.key in held && hmKey in held, JSON.stringify(Object.keys(held)));
    const heldOld = await ask("POST", "/changed/sessions", { held });
    assert.deepEqual(heldOld.json, { order: all.json.order.filter((k: string) => k !== hmKey), rows: [] });
    const heldNow = await ask("POST", "/changed/sessions", { held }, modern);
    assert.deepEqual(heldNow.json, { order: all.json.order, rows: [] });
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await Promise.all(streams.map((s) => s.close()));
    await station.stop();
  }
});
