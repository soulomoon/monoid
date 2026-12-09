// Black-box HTTP member-door parity tests (Batch 8B): usage & workload routes
// (GET /usage, GET /usage/calls/:session, GET /usage/workload: seeded usage & host_15m rows,
// exact ms window & cursorInteger validation 400s, history range validation 400s,
// workspace isolation across home/joined workspaces, SSE accept:text/event-stream on GET /usage,
// and viewer read access) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /usage, /usage/calls/:session, /usage/workload enforce validation, bounds, workspace scoping & SSE", { skip, timeout: 60000 }, async () => {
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

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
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

    const ask = async (c: typeof homeOwner, method: string, path: string, extraHeaders: Record<string, string> = {}) => {
      const r = await adminRaw(c.conn, method, path, {
        "stillfail-lang": "en",
        ...extraHeaders,
      });
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json, headers: r.headers };
    };

    // Create one home session (w1) and one joined session (w2) so sessions table has both.
    const mkSession = async (c: typeof homeOwner, title: string) => {
      const body = Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc", model: "claude-opus-5-5", title }));
      const r = await adminRaw(c.conn, "POST", "/sessions", {
        "content-type": "application/json",
        "content-length": String(body.length),
        "stillfail-lang": "en",
      }, body);
      assert.equal(r.status, 200, r.body.toString("utf8"));
      return JSON.parse(r.body.toString("utf8")) as { key: string; thread?: number | { id?: number } };
    };
    const s1 = await mkSession(homeOwner, "Home Usage Chat");
    const s2 = await mkSession(joinedOwner, "Joined Usage Chat");
    const t1Id = typeof s1.thread === "number" ? s1.thread : (s1.thread?.id ?? null);
    const t2Id = typeof s2.thread === "number" ? s2.thread : (s2.thread?.id ?? null);

    // Seed usage rows and a 15m host_15m workload bucket directly in stillfail.db so the test stays
    // deterministic without invoking a live LLM API or waiting 15 minutes for a host_15m roll-up beat.
    const QUARTER = 900_000;
    const baseQuarter = Math.floor((Date.now() - 3600_000) / QUARTER) * QUARTER;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare(`
        INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls, context, context_window)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 0, ?, 1, 1000, 200000)
      `).run("u-home-1", baseQuarter + 10_000, s1.key, "t1", t1Id, "w1@example.com", "cc", "claude", "claude-opus-5-5", 1200, 300, 50, 400);
      db.prepare(`
        INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls, context, context_window)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 0, ?, 1, 2000, 200000)
      `).run("u-joined-1", baseQuarter + 20_000, s2.key, "t2", t2Id, "w2@example.com", "cc", "claude", "claude-opus-5-5", 2500, 100, 25, 800);
      db.prepare(`
        INSERT OR REPLACE INTO host_15m (quarter, cpu_last_at, cpu_up_ms, cpu_core_ms, cpu_peak_milli, mem_last_at, mem_up_ms, mem_kib_ms, mem_peak_kib, cpus, mem_total_kib)
        VALUES (?, ?, 60000, 30000, 1500, ?, 60000, 61440000, 1048576, 4, 8388608)
      `).run(baseQuarter, baseQuarter + 60_000, baseQuarter + 60_000);
    } finally {
      db.close();
    }

    // 1. GET /usage returns workspace-scoped usage for home viewer & joined owner.
    const uHome = await ask(homeViewer, "GET", `/usage?from=${baseQuarter}&to=${baseQuarter + QUARTER}`);
    assert.equal(uHome.status, 200, uHome.text);
    assert.ok(uHome.text.includes("claude-opus-5-5"), uHome.text);
    assert.ok(!uHome.text.includes(s2.key), `w1 usage must not leak w2 session: ${uHome.text}`);

    const uJoined = await ask(joinedOwner, "GET", `/usage?from=${baseQuarter}&to=${baseQuarter + QUARTER}`);
    assert.equal(uJoined.status, 200, uJoined.text);
    assert.ok(!uJoined.text.includes(s1.key), `w2 usage must not leak w1 session: ${uJoined.text}`);

    // 2. GET /usage with accept: text/event-stream returns SSE `event: usage`.
    const uSse = await ask(homeViewer, "GET", `/usage?from=${baseQuarter}&to=${baseQuarter + QUARTER}`, {
      accept: "text/event-stream",
    });
    assert.equal(uSse.status, 200, uSse.text);
    assert.ok(uSse.text.includes("event: usage\ndata: "), uSse.text);

    // 3. GET /usage validation errors -> 400 (non-integer remoteFrom, unpaired historyFrom, reversed history range).
    assert.equal((await ask(homeOwner, "GET", "/usage?remoteFrom=abc")).status, 400);
    assert.equal((await ask(homeOwner, "GET", "/usage?historyFrom=60000")).status, 400);
    assert.equal((await ask(homeOwner, "GET", "/usage?historyFrom=172800000&historyTo=86400000")).status, 400);

    // 4. GET /usage/calls/:session returns rows for own workspace, 400 on bad cursor, and empty/404 for foreign workspace.
    const cHome = await ask(homeViewer, "GET", `/usage/calls/${encodeURIComponent(s1.key)}?from=${baseQuarter}&to=${baseQuarter + QUARTER}`);
    assert.equal(cHome.status, 200, cHome.text);
    assert.ok(Array.isArray(cHome.json?.rows) && cHome.json.rows.length === 1, cHome.text);
    assert.equal(cHome.json.rows[0].input, 1200);
    assert.equal(cHome.json.rows[0].output, 400);

    const cBadCursor = await ask(homeOwner, "GET", `/usage/calls/${encodeURIComponent(s1.key)}?beforeAt=notanint`);
    assert.equal(cBadCursor.status, 400, cBadCursor.text);

    // Joined workspace querying home session's calls must return 200 with empty rows (strict workspace scoping).
    const cCross = await ask(joinedOwner, "GET", `/usage/calls/${encodeURIComponent(s1.key)}?from=${baseQuarter}&to=${baseQuarter + QUARTER}`);
    assert.equal(cCross.status, 200, cCross.text);
    assert.deepEqual(cCross.json, { rows: [], next: null }, cCross.text);

    // 5. GET /usage/workload positive + 400 validation errors.
    const wlMissing = await ask(homeOwner, "GET", "/usage/workload");
    assert.equal(wlMissing.status, 400, wlMissing.text);
    const wlBadStep = await ask(homeOwner, "GET", `/usage/workload?from=${baseQuarter}&to=${baseQuarter + QUARTER}&stepMs=1000`);
    assert.equal(wlBadStep.status, 400, wlBadStep.text);
    const wlBadRange = await ask(homeOwner, "GET", `/usage/workload?from=${baseQuarter + QUARTER}&to=${baseQuarter}&stepMs=${QUARTER}`);
    assert.equal(wlBadRange.status, 400, wlBadRange.text);
    const wlTooMany = await ask(homeOwner, "GET", `/usage/workload?from=${baseQuarter}&to=${baseQuarter + QUARTER * 200}&stepMs=${QUARTER}`);
    assert.equal(wlTooMany.status, 400, wlTooMany.text);

    const wlOk = await ask(homeViewer, "GET", `/usage/workload?from=${baseQuarter}&to=${baseQuarter + QUARTER * 2}&stepMs=${QUARTER}`);
    assert.equal(wlOk.status, 200, wlOk.text);
    assert.ok(Array.isArray(wlOk.json?.buckets) && wlOk.json.buckets.length === 2, wlOk.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
