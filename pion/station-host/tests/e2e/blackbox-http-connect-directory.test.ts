// Black-box HTTP member-door parity tests (Batch 10): connect directory & movement routes
// (corresponds to station/test/connect-directory.test.ts: POST /connects/takeover, POST /connects/drain,
// POST /connects/:id/move, POST /connects/:id/reconnect, POST /connects/:id/session RBAC, validation,
// 404 unknown connect & cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, pair, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /connects/{takeover,drain,:id/move,:id/reconnect,:id/session} enforce RBAC, validation & workspace isolation", { skip, timeout: 60000 }, async () => {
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

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const homeViewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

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

    // 1. Viewer & non-manager member refused 403 on takeover & drain; viewer refused on move/reconnect/session.
    assert.equal((await ask(homeViewer, "POST", "/connects/takeover", {})).status, 403);
    assert.equal((await ask(homeMember, "POST", "/connects/takeover", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/connects/drain", {})).status, 403);
    assert.equal((await ask(homeMember, "POST", "/connects/drain", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/connects/missing/move", { to: "other" })).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/connects/missing/reconnect", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/connects/missing/session", {})).status, 403);

    // 2. Owner validation & 404 on takeover, drain, move, reconnect, session.
    assert.equal((await ask(homeOwner, "POST", "/connects/takeover", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/connects/takeover", {})).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/connects/drain", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/connects/drain", {})).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/connects/missing/move", { to: "other" })).status, 400);
    const missRec = await ask(homeOwner, "POST", "/connects/missing/reconnect", {});
    assert.ok(missRec.status === 200 || missRec.status === 404, missRec.text);
    const missSess = await ask(homeOwner, "POST", "/connects/missing/session", {});
    assert.equal(missSess.status, 404, missSess.text);
    assert.equal(missSess.json?.error, "unknown connect missing", missSess.text);

    // 3. Create a connect in w1; w2 owner sees 404 on move/reconnect/session.
    const c1 = await ask(homeOwner, "PUT", "/connects/dir-w1", {
      kind: "comma",
      url: "https://comma.example.com",
      token: "tok-dir",
      bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
    });
    assert.equal(c1.status, 200, c1.text);
    const jMove = await ask(joinedOwner, "POST", "/connects/dir-w1/move", { to: "other" });
    assert.ok(jMove.status === 404 || jMove.status === 400, jMove.text);
    assert.equal((await ask(joinedOwner, "POST", "/connects/dir-w1/reconnect", {})).status, 404);
    assert.equal((await ask(joinedOwner, "POST", "/connects/dir-w1/session", {})).status, 404);

    // w1 owner reconnect on existing connect succeeds.
    const rec = await ask(homeOwner, "POST", "/connects/dir-w1/reconnect", {});
    assert.equal(rec.status, 200, rec.text);
    assert.equal((await ask(homeOwner, "DELETE", "/connects/dir-w1")).status, 200);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // blackbox HTTP: two-station live mesh connect move & drain preserve config across peers
  {
    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const { a, b, stations: [stA, stB] } = await pair(
      ["a", "b"],
      [
        {
          language: "en",
          profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
          connects: [
            {
              id: "sl-move",
              kind: "slack",
              name: "Moveable Slack",
              workspace: "w1",
              enabled: false,
              slack: { appToken: "xapp-1-move-token", botToken: "xoxb-move-token" },
              bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
            },
          ],
        },
        {
          language: "en",
          profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
          connects: [],
        },
      ],
      [{}, {}],
      [false, false],
      grantKeys,
    );
    const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
    const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const eps = [await bound(), await bound()];
    try {
      const portA = await given("station a mesh", () => stA.meshPort(), stA.err);
      const portB = await given("station b mesh", () => stB.meshPort(), stB.err);
      const connA = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${portA}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      const connB = await openAdminConn(eps[1]!, b.id, `127.0.0.1:${portB}`, signMemberJwt("w1", eps[1]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      assert.ok(connA.helloReply.ok && connB.helloReply.ok);

      const ask = async (c: typeof connA, method: string, path: string, body?: unknown) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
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

      // 1. Move connect sl-move from station a to station b.
      const moved = await ask(connA, "POST", "/connects/sl-move/move", { station: b.id });
      assert.equal(moved.status, 200, moved.text);
      await given("connect leaves station a", () => readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.slack?.botToken === "xoxb-move-token") === undefined, stA.err);
      const onB = await given("connect arrives on station b", () => readJson(join(b.data, "config.json"))?.connects?.find((c: any) => c.slack?.botToken === "xoxb-move-token"), stB.err);
      assert.ok(onB, "connect must arrive on station b");

      // 2. Drain station b back to station a.
      const drained = await ask(connB, "POST", "/connects/drain", { to: a.id });
      assert.equal(drained.status, 200, drained.text);
      await given("connect drains off station b", () => readJson(join(b.data, "config.json"))?.connects?.find((c: any) => c.slack?.botToken === "xoxb-move-token") === undefined, stB.err);
      const backOnA = await given("connect returns to station a", () => readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.slack?.botToken === "xoxb-move-token"), stA.err);
      assert.ok(backOnA, "connect must return to station a");
    } finally {
      await Promise.all(eps.map((e) => e.close()));
      await stA.stop();
      await stB.stop();
    }
  }
});
