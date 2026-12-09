// Black-box HTTP member-door parity tests (Batch 8C): /logins routes
// (POST /logins, POST /logins/:id/code, DELETE /logins/:id, and GET /overview logins projection:
// viewer 403 RBAC, invalid JSON / unknown runtime 400 validation, unknown login 404,
// starting a fresh login with a fake runtime CLI, positive w1 overview visibility + non-waiting
// POST /logins/:id/code 400 vs cross-workspace isolation returning 404 & hiding from w2 overview,
// and clean DELETE /logins/:id cancellation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

function fakeLoginBin(): string {
  const dir = fresh("fake-login-bin");
  const script = [
    "#!/bin/sh",
    'echo "https://login.example.test/oauth?code=fixture"',
    "read line || true",
    "exit 0",
  ].join("\n") + "\n";
  for (const name of ["claude", "codex"]) {
    const p = join(dir, name);
    writeFileSync(p, script);
    chmodSync(p, 0o755);
  }
  return `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
}

test("blackbox HTTP: /logins start, code, delete, RBAC, validation & cross-workspace isolation", { skip, timeout: 60000 }, async () => {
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
    PATH: fakeLoginBin(),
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

    // 1. Read-only viewer is refused 403 on POST /logins & DELETE /logins/:id.
    assert.equal((await ask(homeViewer, "POST", "/logins", { runtime: "claude" })).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/logins/login-nope")).status, 403);

    // 2. Validation: bad JSON & unknown runtime -> 400; unknown login id -> 404.
    assert.equal((await ask(homeOwner, "POST", "/logins", "{bad-json")).status, 400);
    const badRt = await ask(homeOwner, "POST", "/logins", { runtime: "unknown-rt" });
    assert.equal(badRt.status, 400, badRt.text);
    assert.equal((await ask(homeOwner, "DELETE", "/logins/login-does-not-exist")).status, 404);
    assert.equal((await ask(homeOwner, "POST", "/logins/login-does-not-exist/code", { code: "1234" })).status, 404);

    // 3. Start a fresh claude login in w1.
    const started = await ask(homeOwner, "POST", "/logins", { runtime: "claude" });
    assert.equal(started.status, 200, started.text);
    const loginId = (started.json?.id ?? started.json?.job?.id) as string;
    assert.ok(typeof loginId === "string" && loginId.startsWith("login-"), started.text);

    // 4. Positive anchor in w1 overview + own-workspace code submission check, then cross-workspace
    //    isolation: w2 cannot see w1's login in overview, nor submit code or delete it (404).
    const w1Ov = await ask(homeOwner, "GET", "/overview");
    assert.equal(w1Ov.status, 200, w1Ov.text);
    assert.ok(w1Ov.text.includes(loginId), `w1 overview must expose own login ${loginId}: ${w1Ov.text}`);

    const w1Code = await ask(homeOwner, "POST", `/logins/${encodeURIComponent(loginId)}/code`, { code: "abcd" });
    assert.equal(w1Code.status, 400, `own login not awaiting code must return 400: ${w1Code.text}`);

    const w2Del = await ask(joinedOwner, "DELETE", `/logins/${encodeURIComponent(loginId)}`);
    assert.equal(w2Del.status, 404, `w2 must not delete w1 login: ${w2Del.text}`);
    const w2Code = await ask(joinedOwner, "POST", `/logins/${encodeURIComponent(loginId)}/code`, { code: "abcd" });
    assert.equal(w2Code.status, 404, `w2 must not submit code to w1 login: ${w2Code.text}`);

    const w2Ov = await ask(joinedOwner, "GET", "/overview");
    assert.equal(w2Ov.status, 200, w2Ov.text);
    assert.ok(!w2Ov.text.includes(loginId), `w2 overview must not expose w1 login: ${w2Ov.text}`);

    // 5. Home owner cancels the pending login cleanly -> 200, and second delete -> 404.
    const del1 = await ask(homeOwner, "DELETE", `/logins/${encodeURIComponent(loginId)}`);
    assert.equal(del1.status, 200, del1.text);
    const del2 = await ask(homeOwner, "DELETE", `/logins/${encodeURIComponent(loginId)}`);
    assert.equal(del2.status, 404, del2.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
