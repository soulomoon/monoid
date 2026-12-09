// Black-box HTTP member-door parity tests (Batch 5E): preset-projects.test.ts
// (GET/PUT /preset-projects validation, rev/at LWW merge, reset to null, per-user isolation,
// POST /projects/rename watermark rewrite on preset_projects, and joined-workspace isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET/PUT /preset-projects validate, merge by rev/at, isolate per user/workspace, and follow project rename", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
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
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const alice = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-alice", email: "alice@example.com" }));
    const bob = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-bob", email: "bob@example.com" }));
    const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-alice", email: "alice@example.com" }));
    assert.ok(alice.helloReply.ok && bob.helloReply.ok && joined.helloReply.ok);

    const ask = async (c: typeof alice, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Initial GET -> {}.
    const g0 = await ask(alice, "GET", "/preset-projects");
    assert.equal(g0.status, 200, g0.text);
    assert.deepEqual(g0.json, { presetProjects: {} });

    // 2. Validation: project > 80 chars -> 400; invalid preset id -> 400; exact 80 chars -> 200.
    assert.equal((await ask(alice, "PUT", "/preset-projects", { presetProjects: { "p-1": { project: "x".repeat(81), rev: 1, at: 100 } } })).status, 400);
    assert.equal((await ask(alice, "PUT", "/preset-projects", { presetProjects: { "bad id": { project: null, rev: 1, at: 0 } } })).status, 400);
    const ok80 = await ask(alice, "PUT", "/preset-projects", { presetProjects: { "p-80": { project: "x".repeat(80), rev: 1, at: 100 } } });
    assert.equal(ok80.status, 200, ok80.text);
    assert.equal(ok80.json.presetProjects["p-80"]?.project?.length, 80);

    // 3. Valid PUT merges entries, stale rev/at loses, rev 2 reset to null wins and retains key.
    const put1 = await ask(alice, "PUT", "/preset-projects", {
      presetProjects: {
        "p-1": { project: "Alpha", rev: 1, at: 100 },
        "p-2": { project: "", rev: 1, at: 100 },
      },
    });
    assert.equal(put1.status, 200, put1.text);
    assert.deepEqual(put1.json.presetProjects["p-1"], { project: "Alpha", rev: 1, at: 100 });
    assert.deepEqual(put1.json.presetProjects["p-2"], { project: "", rev: 1, at: 100 });

    const stale = await ask(alice, "PUT", "/preset-projects", {
      presetProjects: { "p-1": { project: "Stale", rev: 1, at: 50 } },
    });
    assert.equal(stale.status, 200, stale.text);
    assert.equal(stale.json.presetProjects["p-1"].project, "Alpha", "older at must not overwrite");

    const reset = await ask(alice, "PUT", "/preset-projects", {
      presetProjects: { "p-2": { project: null, rev: 2, at: 200 } },
    });
    assert.equal(reset.status, 200, reset.text);
    assert.deepEqual(reset.json.presetProjects["p-2"], { project: null, rev: 2, at: 200 });

    // 4. Per-user and per-workspace isolation: bob in w1 and alice in w2 both see {}.
    assert.deepEqual((await ask(bob, "GET", "/preset-projects")).json, { presetProjects: {} });
    assert.deepEqual((await ask(joined, "GET", "/preset-projects")).json, { presetProjects: {} });

    // 5. Project rename updates Alice's preset_projects binding from Alpha -> Beta.
    assert.equal((await ask(alice, "PUT", "/projects/info", { name: "Alpha", note: "orig" })).status, 200);
    assert.equal((await ask(alice, "POST", "/projects/rename", { from: "Alpha", to: "Beta" })).status, 200);
    const afterRename = await ask(alice, "GET", "/preset-projects");
    assert.equal(afterRename.status, 200, afterRename.text);
    assert.equal(afterRename.json.presetProjects["p-1"]?.project, "Beta", afterRename.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
