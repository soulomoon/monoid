// Black-box HTTP member-door parity tests (Batch 6G): control-plane.test.ts
// (default still.fail cloud.json online state in GET /status & GET /overview, and read-only viewer
// own-marks read/hidden/muted vs 403 shared mutations with owner 200 positive controls)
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

test("blackbox HTTP: still.fail control plane admits owner/viewer, enforces own-mark vs 403 mutations, and exposes online state", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  // cloud.json without explicit `provider` defaults to still.fail cloud.
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Both owner and viewer can read GET /overview & GET /status; control-plane online state is exposed.
    const st = await ask(owner, "GET", "/status");
    assert.equal(st.status, 200, st.text);
    assert.ok(st.json !== null && typeof st.json === "object", st.text);
    assert.equal(st.json.station, a.id, st.text);
    assert.equal(st.json.origin, p.origin, st.text);
    assert.equal(st.json.workspace, "w1", st.text);
    assert.equal(st.json.enrolled, true, st.text);
    assert.equal(st.json.reached, true, st.text);
    assert.equal(st.json.edge?.sessionsHost?.phase, "ready", st.text);

    const ovOwner = await ask(owner, "GET", "/overview");
    const ovViewer = await ask(viewer, "GET", "/overview");
    assert.equal(ovOwner.status, 200, ovOwner.text);
    assert.equal(ovViewer.status, 200, ovViewer.text);
    assert.equal(ovOwner.json.mesh?.workspaceId, "w1", ovOwner.text);
    assert.equal(ovOwner.json.mesh?.state, "running", ovOwner.text);
    assert.equal(ovOwner.json.viewer?.role, "owner", ovOwner.text);
    assert.equal(ovViewer.json.viewer?.role, "viewer", ovViewer.text);

    // 2. Owner creates a session (positive control 200); read-only viewer refused 403 on POST /sessions.
    assert.equal((await ask(viewer, "POST", "/sessions", { runtime: "claude", profile: "cc" })).status, 403);
    const made = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "ViewerMarksTest" });
    assert.equal(made.status, 200, made.text);
    const threadId = made.json.thread.id as number;
    const key = made.json.key as string;

    // 3. Read-only viewer MAY read and set their own marks (read, hidden, muted),
    //    and is refused 403 on shared mutations (keep, title, delete) where owner succeeds (200).
    assert.equal((await ask(viewer, "PUT", `/threads/${threadId}/read`, { n: 1 })).status, 200);
    assert.deepEqual((await ask(viewer, "PUT", `/threads/${threadId}/hidden`, { hidden: true })).json, { hidden: true });
    assert.deepEqual((await ask(viewer, "PUT", `/threads/${threadId}/muted`, { muted: true })).json, { muted: true });

    assert.equal((await ask(viewer, "PUT", `/threads/${threadId}/keep`, { keep: true })).status, 403);
    assert.equal((await ask(owner, "PUT", `/threads/${threadId}/keep`, { keep: true })).status, 200);

    assert.equal((await ask(viewer, "PUT", `/threads/${threadId}/title`, { title: "Hijacked" })).status, 403);
    assert.equal((await ask(owner, "PUT", `/threads/${threadId}/title`, { title: "OwnerRenamed" })).status, 200);

    assert.equal((await ask(viewer, "DELETE", `/sessions/${encodeURIComponent(key)}`)).status, 403);
    assert.equal((await ask(owner, "DELETE", `/sessions/${encodeURIComponent(key)}`)).status, 200);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
