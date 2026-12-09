// Black-box HTTP member-door parity tests (Batch 7H): device-builds.test.ts
// (pinned-lock GET /lock and GET /lock/person `serves` including `builds`, monotonic per-device
// stillfail-build tracking with no downgrade and -1 for absent header, and restart persistence)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Entry } from "../../../../shared/lock.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { key as simKey, signed as simSigned } from "../../../../station/test/lock-world-sim.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

function makeGenesis(ws: string, stationId: string, ownerDeviceId: string, memberDeviceId: string, grantKeys: { keys: unknown[] }): Entry {
  const kOwner = simKey(11);
  const kMember = simKey(12);
  return simSigned(
    {
      v: 1,
      ws,
      seq: 0,
      prev: null,
      at: 1_800_000_000,
      kind: "genesis",
      body: {
        owner: "u-own",
        origins: ["https://stillfail.test"],
        rp_id: "stillfail.test",
        cloud_keys: grantKeys,
        members: [
          { sub: "u-own", email: "owner@example.com", role: "owner" },
          { sub: "u-bob", email: "bob@example.com", role: "member" },
        ],
        devices: [
          { id: ownerDeviceId, sub: "u-own", kind: "app", label: "owner-app", sign_key: kOwner.id },
          { id: memberDeviceId, sub: "u-bob", kind: "app", label: "bob-app", sign_key: kMember.id },
        ],
        passkeys: [],
        stations: [{ key: stationId, name: "a" }],
        gateways: [],
      },
    },
    kOwner,
  );
}

test("blackbox HTTP: pinned-lock GET /lock advertises builds, tracks monotonic stillfail-build per device, and persists across restart", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ownerKey = randomBytes(32);
  const memberKey = randomBytes(32);
  const bindWith = (secretKey: Buffer) => addon.bind({ secretKey, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  let station = await launch(a.data, a.app, env);
  let eps = [await bindWith(ownerKey), await bindWith(memberKey)];
  let initialSince = 0;
  const ownerDevId = eps[0]!.id();
  const memberDevId = eps[1]!.id();
  try {
    const port = await given("mesh listening (phase 1)", () => station.meshPort(), station.err);
    await given("online (phase 1)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", ownerDevId, "owner", { sub: "u-own", email: "owner@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", memberDevId, "member", { sub: "u-bob", email: "bob@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...headers,
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // Pin a real signed genesis lock naming both ownerDevId and memberDevId.
    const genesis = makeGenesis("w1", a.id, ownerDevId, memberDevId, grantKeys);
    const pin = await ask(owner, "POST", "/lock", {}, { entries: [genesis] });
    assert.equal(pin.status, 200, pin.text);

    // 1. Reconnect after pinning so admission resolves lockId, then send stillfail-build headers.
    await Promise.all(eps.map((e) => e.close()));
    eps = [await bindWith(ownerKey), await bindWith(memberKey)];
    const ownerLocked = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", ownerDevId, "owner", { sub: "u-own", email: "owner@example.com" }));
    const memberLocked = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", memberDevId, "member", { sub: "u-bob", email: "bob@example.com" }));
    assert.ok(ownerLocked.helloReply.ok && memberLocked.helloReply.ok);

    const lock1 = await ask(ownerLocked, "GET", "/lock", { "stillfail-build": "0.1.9007" });
    assert.equal(lock1.status, 200, lock1.text);
    assert.ok(Array.isArray(lock1.json.serves) && lock1.json.serves.includes("builds"), lock1.text);
    assert.ok(typeof lock1.json.builds?.since === "number" && lock1.json.builds.since > 0, lock1.text);
    initialSince = lock1.json.builds.since;
    assert.equal(lock1.json.builds.devices[ownerDevId]?.build, 9007, lock1.text);

    // Higher build rises to 9008; lower build 9007 does not downgrade.
    const lock2 = await ask(ownerLocked, "GET", "/lock", { "stillfail-build": "0.2.9008" });
    assert.equal(lock2.status, 200, lock2.text);
    assert.equal(lock2.json.builds.devices[ownerDevId]?.build, 9008, lock2.text);

    const lock3 = await ask(ownerLocked, "GET", "/lock", { "stillfail-build": "0.1.9007" });
    assert.equal(lock3.status, 200, lock3.text);
    assert.equal(lock3.json.builds.devices[ownerDevId]?.build, 9008, "lower build must not downgrade recorded max");

    // Device with no stillfail-build header is recorded as -1.
    const memberNoBuild = await ask(memberLocked, "GET", "/lock");
    assert.equal(memberNoBuild.status, 200, memberNoBuild.text);
    assert.equal(memberNoBuild.json.builds.devices[memberDevId]?.build, -1, memberNoBuild.text);

    // GET /lock/person advertises logs + device-keys.
    const person = await ask(memberLocked, "GET", "/lock/person");
    assert.equal(person.status, 200, person.text);
    assert.ok(Array.isArray(person.json.serves) && person.json.serves.includes("logs"), person.text);

    // 2. Restart station on the same SQLite database: builds.since and max build persist.
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();

    station = await launch(a.data, a.app, env);
    eps = [await bindWith(ownerKey)];
    const port2 = await given("mesh listening (phase 2)", () => station.meshPort(), station.err);
    await given("online (phase 2)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const ownerAfter = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", ownerDevId, "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(ownerAfter.helloReply.ok);

    const afterRestart = await ask(ownerAfter, "GET", "/lock");
    assert.equal(afterRestart.status, 200, afterRestart.text);
    assert.equal(afterRestart.json.builds?.since, initialSince, "builds.since must persist across restart");
    assert.equal(afterRestart.json.builds?.devices?.[ownerDevId]?.build, 9008, "highest device build must persist across restart");
    assert.equal(afterRestart.json.builds?.devices?.[memberDevId]?.build, -1, "no-build device (-1) must persist across restart");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
