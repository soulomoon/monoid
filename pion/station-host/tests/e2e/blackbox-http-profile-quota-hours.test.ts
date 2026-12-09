// Black-box HTTP member-door parity tests (Batch 6B): profile-quota-hours.test.ts
// (GET /profiles/pace workspace scoping with withheld exclusion, seeded profile_quota_hours
// projection, and v1 vs ?v=2 rev/sinceRev unchanged + incremental delta after quota mutation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /profiles/pace scopes by workspace, projects profile_quota_hours, and serves v2 unchanged + delta", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "p-shared", name: "Shared Claude", runtime: "claude", home: "homes/p-shared", access: { kind: "subscription" }, models: ["claude-opus-5-5"] },
      { id: "p-home-only", name: "Home Only", runtime: "claude", home: "homes/p-home-only", access: { kind: "subscription" }, models: ["claude-opus-5-5"], withheld: ["w2"] },
      { id: "p-minimax", name: "MiniMax", runtime: "claude", home: "homes/p-minimax", access: { kind: "api-provider", provider: "minimax-cn", key: "sk-cp-fixture-key" } },
      { id: "p-glm", name: "GLM", runtime: "claude", home: "homes/p-glm", access: { kind: "api-provider", provider: "zai-coding-cn", key: "glm-fixture-key" } },
      { id: "p-api", name: "API", runtime: "claude", home: "homes/p-api", access: { kind: "anthropic-api", key: "sk-ant-fixture" } },
    ],
  });
  const quotaMock = createServer((req, res) => {
    const url = req.url ?? "";
    res.setHeader("content-type", "application/json");
    if (url.startsWith("/minimax")) {
      const now = Date.now();
      res.writeHead(200);
      res.end(JSON.stringify({ base_resp: { status_code: 0 }, model_remains: [{ model_name: "general", current_interval_remaining_percent: 75, start_time: now, end_time: now + 300 * 60_000 }] }));
      return;
    }
    if (url.startsWith("/glm")) {
      res.writeHead(200);
      res.end(JSON.stringify({ code: 200, data: { limits: [{ type: "TOKENS_LIMIT", percentage: 33, number: 5, unit: 3, nextResetTime: Date.now() + 7200_000 }] } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => quotaMock.listen(0, "127.0.0.1", () => resolve()));
  const quotaOrigin = `http://127.0.0.1:${(quotaMock.address() as AddressInfo).port}`;
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_MINIMAX_QUOTA_URL: `${quotaOrigin}/minimax`,
    STILLFAIL_GLM_QUOTA_URL: `${quotaOrigin}/glm`,
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const home = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-home", email: "home@example.com" }));
    const joined = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-join", email: "join@example.com" }));
    assert.ok(home.helloReply.ok && joined.helloReply.ok);

    const ask = async (c: typeof home, method: string, path: string) => {
      const r = await adminRaw(c.conn, method, path, { "stillfail-lang": "en" });
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // Seed profile_quota_hours for both profiles in stillfail.db at a recent UTC hour.
    const hourMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const prevHourMs = hourMs - 3_600_000;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare(
      "INSERT OR REPLACE INTO profile_quota_hours (profile, hour, windows_json, at) VALUES (?, ?, ?, ?)",
    ).run("p-shared", prevHourMs, JSON.stringify([{ label: "5h", kind: "session", used: 42, resetsAt: prevHourMs + 5 * 3_600_000 }]), prevHourMs + 60_000);
    db.prepare(
      "INSERT OR REPLACE INTO profile_quota_hours (profile, hour, windows_json, at) VALUES (?, ?, ?, ?)",
    ).run("p-home-only", prevHourMs, JSON.stringify([{ label: "5h", kind: "session", used: 88, resetsAt: prevHourMs + 5 * 3_600_000 }]), prevHourMs + 60_000);
    db.close();

    // 1. v1 GET /profiles/pace: home sees both profiles; joined (w2) sees p-shared only, NOT p-home-only.
    const homeV1 = await ask(home, "GET", "/profiles/pace");
    assert.equal(homeV1.status, 200, homeV1.text);
    assert.ok(homeV1.json.profiles && typeof homeV1.json.profiles === "object", homeV1.text);
    assert.ok(Array.isArray(homeV1.json.speedHours) && Array.isArray(homeV1.json.speedQuarters), homeV1.text);
    assert.ok("p-shared" in homeV1.json.profiles, `home must see p-shared: ${homeV1.text}`);
    assert.ok("p-home-only" in homeV1.json.profiles, `home must see p-home-only: ${homeV1.text}`);
    const sharedQuotas = homeV1.json.profiles["p-shared"].quotas as any[];
    const sharedPrev = sharedQuotas.find((h) => h.hour === prevHourMs);
    assert.ok(sharedPrev, `expected seeded hour ${prevHourMs} in ${homeV1.text}`);
    assert.equal(sharedPrev.windows?.[0]?.used, 42, homeV1.text);
    const homeOnlyPrev = (homeV1.json.profiles["p-home-only"].quotas as any[]).find((h) => h.hour === prevHourMs);
    assert.equal(homeOnlyPrev?.windows?.[0]?.used, 88, homeV1.text);

    const joinedV1 = await ask(joined, "GET", "/profiles/pace");
    assert.equal(joinedV1.status, 200, joinedV1.text);
    assert.ok("p-shared" in joinedV1.json.profiles, `joined w2 must see p-shared: ${joinedV1.text}`);
    assert.ok(!("p-home-only" in joinedV1.json.profiles), `joined w2 must NOT see withheld p-home-only: ${joinedV1.text}`);

    // 2. v2 GET /profiles/pace?v=2 returns non-empty rev token, and sinceRev returns unchanged: true.
    const v2a = await ask(home, "GET", "/profiles/pace?v=2");
    assert.equal(v2a.status, 200, v2a.text);
    assert.equal(typeof v2a.json.rev, "string");
    assert.ok(v2a.json.rev.length >= 16, v2a.text);
    assert.ok("p-shared" in v2a.json.profiles && "p-home-only" in v2a.json.profiles);

    const v2Same = await ask(home, "GET", `/profiles/pace?v=2&sinceRev=${encodeURIComponent(v2a.json.rev)}`);
    assert.equal(v2Same.status, 200, v2Same.text);
    assert.equal(v2Same.json.unchanged, true, v2Same.text);
    assert.equal(v2Same.json.rev, v2a.json.rev);

    // 3. Mutate profile_quota_hours for p-shared -> v2 with old sinceRev returns changed rev with updated hours.
    const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db2.prepare(
      "INSERT OR REPLACE INTO profile_quota_hours (profile, hour, windows_json, at) VALUES (?, ?, ?, ?)",
    ).run("p-shared", hourMs, JSON.stringify([{ label: "5h", kind: "session", used: 67, resetsAt: hourMs + 5 * 3_600_000 }]), hourMs + 120_000);
    db2.close();

    const v2After = await ask(home, "GET", `/profiles/pace?v=2&sinceRev=${encodeURIComponent(v2a.json.rev)}`);
    assert.equal(v2After.status, 200, v2After.text);
    assert.notEqual(v2After.json.unchanged, true, "mutation must produce non-unchanged v2 response");
    assert.equal(typeof v2After.json.rev, "string");
    assert.notEqual(v2After.json.rev, v2a.json.rev, "rev must advance after quota_hours update");
    assert.ok(v2After.json.profiles && "p-shared" in v2After.json.profiles, v2After.text);
    const deltaQuotas = v2After.json.profiles["p-shared"].quotas as any[];
    const addedHour = deltaQuotas.find((h) => h.hour === hourMs);
    assert.ok(addedHour, `expected mutated hour ${hourMs} in delta: ${v2After.text}`);
    assert.equal(addedHour.windows?.[0]?.used, 67, v2After.text);

    // 4. Live HTTP POST /profiles/:id/quota polling through real Pion station for MiniMax, GLM, and unsupported API-key.
    const qMm = await ask(home, "POST", "/profiles/p-minimax/quota");
    assert.equal(qMm.status, 200, qMm.text);
    assert.equal(qMm.json.state, "ok", qMm.text);
    assert.equal(qMm.json.windows?.[0]?.usedPercent, 25, `MiniMax 100-75=25% used: ${qMm.text}`);

    const qGlm = await ask(home, "POST", "/profiles/p-glm/quota");
    assert.equal(qGlm.status, 200, qGlm.text);
    assert.equal(qGlm.json.state, "ok", qGlm.text);
    assert.equal(qGlm.json.windows?.[0]?.usedPercent, 33, `GLM 33% used: ${qGlm.text}`);

    const qApi = await ask(home, "POST", "/profiles/p-api/quota");
    assert.equal(qApi.status, 200, qApi.text);
    assert.equal(qApi.json.state, "unsupported", qApi.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await new Promise<void>((resolve) => quotaMock.close(() => resolve()));
  }
});
