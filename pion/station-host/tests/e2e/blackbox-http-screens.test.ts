// Black-box HTTP member-door parity tests (Batch 9A): /screens routes
// (corresponds to station/test/screens.test.ts: GET /screens returns array shape,
// POST /screens/browser & browser screen actions (/open-url, /reload, /back, /forward, /close)
// enforce viewer 403 RBAC, 404 on unknown browser tab id, 400 on invalid URL/payload,
// and desktop screen route handling) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /screens list & browser/desktop actions enforce RBAC, 404 unknown screen & payload validation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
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

    // 1. GET /screens succeeds for both owner and viewer, returning { screens: [...] } with drop: { folder, reveal }.
    const ls1 = await ask(owner, "GET", "/screens");
    assert.equal(ls1.status, 200, ls1.text);
    const screens1 = Array.isArray(ls1.json) ? ls1.json : ls1.json?.screens;
    assert.ok(Array.isArray(screens1) && screens1.length >= 1, `expected screens array: ${ls1.text}`);
    const desk = screens1.find((s: any) => s.id === "desktop");
    assert.ok(desk, `expected desktop screen in GET /screens: ${ls1.text}`);
    assert.equal(desk.reveal, undefined, "must not emit top-level reveal");
    assert.ok(desk.drop && typeof desk.drop.folder === "string" && desk.drop.folder.length > 0, `expected drop.folder: ${ls1.text}`);
    assert.equal(desk.drop.reveal, process.platform === "darwin" || process.platform === "win32", `unexpected drop.reveal: ${ls1.text}`);

    const ls2 = await ask(viewer, "GET", "/screens");
    assert.equal(ls2.status, 200, ls2.text);

    // 2. Read-only viewer is refused 403 on browser screen mutations.
    assert.equal((await ask(viewer, "POST", "/screens/browser", { url: "https://example.com" })).status, 403);
    assert.equal((await ask(viewer, "POST", "/screens/browser%3AtabA/open-url", { url: "https://example.com" })).status, 403);
    assert.equal((await ask(viewer, "POST", "/screens/browser%3AtabA/reload", {})).status, 403);
    assert.equal((await ask(viewer, "POST", "/screens/browser%3AtabA/close", {})).status, 403);

    // 3. Unknown browser tab id returns 404 on open-url / reload / back / forward / close.
    for (const action of ["open-url", "reload", "back", "forward", "close"]) {
      const r = await ask(owner, "POST", `/screens/browser%3Anope/${action}`, action === "open-url" ? { url: "https://example.com" } : {});
      assert.equal(r.status, 404, `expected 404 for unknown tab ${action}, got ${r.status}: ${r.text}`);
    }

    // 4. Unknown simulator / android close returns 404.
    const simClose = await ask(owner, "POST", "/screens/android%3Aemu-9999/close", {});
    assert.ok(simClose.status === 404 || simClose.status === 400, `unexpected status ${simClose.status}: ${simClose.text}`);

    // 5. POST /screens/browser with invalid JSON or no Chrome available fails cleanly (400/502/503, never 500/crash).
    const badJson = await ask(owner, "POST", "/screens/browser", "{bad-json");
    assert.ok(badJson.status === 400 || badJson.status === 502 || badJson.status === 503, badJson.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
