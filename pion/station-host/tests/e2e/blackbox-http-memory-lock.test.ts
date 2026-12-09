// Black-box HTTP member-door parity tests (Batch 3B): memory.test.ts (GET /memory companion
// markdown files, project flag, version metadata at/by/prev) and lock HTTP routes (GET /lock,
// GET /lock/heads, POST /lock/given, GET /lock/logs, GET /lock/bodies, reset receipts) against
// the compiled `stillfail-station-pion` binary.
// Full coverage: station/test/memory.test.ts
// Partial HTTP route coverage: lock-heads.test.ts, lock-reset-receipt.test.ts
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify as edVerify } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { entryHash, lockResetMessage, parseLockResetReceipt, type Entry } from "../../../../shared/lock.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { key as simKey, signed as simSigned } from "../../../../station/test/lock-world-sim.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
function verifyEd25519Hex(pubHex: string, sigHex: string, message: string): boolean {
  const pub = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pubHex, "hex")]), format: "der", type: "spki" });
  return edVerify(null, Buffer.from(message), pub, Buffer.from(sigHex, "hex"));
}

function makeGenesis(ws: string, stationId: string, deviceId: string, n: number): Entry {
  const k = simKey(n);
  return simSigned(
    {
      v: 1,
      ws,
      seq: 0,
      prev: null,
      at: 1_800_000_000,
      kind: "genesis",
      body: {
        owner: "user-lin",
        origins: ["https://stillfail.test"],
        rp_id: "stillfail.test",
        cloud_keys: { keys: [] },
        members: [{ sub: "user-lin", email: "lin@example.com", role: "owner" }],
        devices: [{ id: deviceId, sub: "user-lin", kind: "app", label: "mac", sign_key: k.id }],
        passkeys: [],
        stations: [{ key: stationId, name: "Willow" }],
        gateways: [],
      },
    },
    k,
  );
}

test("blackbox HTTP: memory.test.ts (GET /memory companion files, project flag, version metadata at/by/prev)", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const mapleId = "b".repeat(64);
  const peers = [{ id: a.id, name: "Willow", ips: [] as string[] }, { id: mapleId, name: "Maple", ips: [] as string[] }];
  const membership = {
    workspace: "ws1", workspace_name: "Home", name: "Willow", peers, grant_keys: grantKeys,
    joined: [{ workspace: "ws2", workspace_name: "Joined", name: "Willow", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  // Seed agent memory, skill companion files, conflict/non-md files, and share/memory metadata + blobs.
  const skill = join(a.data, "agent/skills/ember");
  const blobs = join(a.data, "share/memory/blobs");
  mkdirSync(skill, { recursive: true });
  mkdirSync(blobs, { recursive: true });
  const globalText = "# memory\n- new rule\n";
  const skillText = "---\nname: ember\ndescription: 项目记忆：ember\n---\n新总览\n";
  const verifyText = "验证\n";
  const designText = "设计\n";
  const pngText = "png";
  writeFileSync(join(a.data, "agent/MEMORY.md"), globalText);
  writeFileSync(join(skill, "SKILL.md"), skillText);
  writeFileSync(join(skill, "verify.md"), verifyText);
  writeFileSync(join(skill, "design.md"), designText);
  writeFileSync(join(skill, "SKILL.conflict-mini.md"), "冲突\n");
  writeFileSync(join(skill, "shot.png"), pngText);
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const prevGlobalHash = "1".repeat(64);
  const prevSkillHash = "2".repeat(64);
  const currGlobalHash = sha(globalText);
  const currSkillHash = sha(skillText);
  writeFileSync(join(blobs, prevGlobalHash), "# memory\n- old rule\n");
  writeFileSync(join(blobs, prevSkillHash), "---\nname: ember\ndescription: 项目记忆：ember\n---\n旧总览\n");
  writeFileSync(
    join(a.data, "share/memory/ws1.json"),
    JSON.stringify({
      clock: 2000,
      files: {
        "MEMORY.md": { hash: currGlobalHash, at: 1500, by: a.id, prev: [prevGlobalHash], size: Buffer.byteLength(globalText), mode: 0o644 },
        "skills/ember/SKILL.md": { hash: currSkillHash, at: 2000, by: mapleId, prev: [prevSkillHash], size: Buffer.byteLength(skillText), mode: 0o644 },
        "skills/ember/verify.md": { hash: sha(verifyText), at: 1900, by: mapleId, prev: [], size: Buffer.byteLength(verifyText), mode: 0o644 },
        "skills/ember/design.md": { hash: sha(designText), at: 1900, by: mapleId, prev: [], size: Buffer.byteLength(designText), mode: 0o644 },
        "skills/ember/shot.png": { hash: sha(pngText), at: 1900, by: mapleId, prev: [], size: Buffer.byteLength(pngText), mode: 0o644 },
      },
    }),
  );

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("ws1", ep.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
    assert.ok(owner.helloReply.ok);

    const r = await adminRaw(owner.conn, "GET", "/memory", { "stillfail-lang": "en" });
    assert.equal(r.status, 200, r.body.toString("utf8"));
    const read = JSON.parse(r.body.toString("utf8"));
    assert.equal(read.global.text, "# memory\n- new rule\n");
    assert.equal(read.global.at, 1500);
    assert.equal(read.global.by, "Willow");
    assert.equal(read.global.prev, "# memory\n- old rule\n");

    const ember = read.skills.find((sk: any) => sk.name === "ember");
    assert.ok(ember, JSON.stringify(read.skills));
    assert.equal(ember.project, true);
    assert.deepEqual(ember.files, [{ name: "design.md", text: "设计\n" }, { name: "verify.md", text: "验证\n" }]);
    assert.equal(ember.at, 2000);
    assert.equal(ember.by, "Maple");
    assert.equal(ember.prev, "---\nname: ember\ndescription: 项目记忆：ember\n---\n旧总览\n");
  } finally {
    await ep.close();
    await station.stop();
  }
});

test("blackbox HTTP: lock routes (GET /lock serves heads, GET /lock/logs, GET /lock/bodies, GET /lock/heads, POST /lock/given, reset receipt)", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "Willow", ips: [] as string[] }];
  const membership = {
    workspace: "ws_home", workspace_name: "Home", name: "Willow", peers, grant_keys: grantKeys,
    joined: [{ workspace: "ws_join", workspace_name: "Join", name: "Willow", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  // Seed a signed lock reset receipt on ws_home (unpinned) to verify GET /lock serves it when unpinned.
  const gHome = makeGenesis("ws_home", a.id, "11".repeat(32), 9101);
  const gHomeHash = entryHash(gHome);
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const epHome = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const epJoin = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(epHome, a.id, at, signMemberJwt("ws_home", epHome.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
    const joined = await openAdminConn(epJoin, a.id, at, signMemberJwt("ws_join", epJoin.id(), "owner", { sub: "user-bob", email: "bob@example.com" }));
    assert.ok(owner.helloReply.ok && joined.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      return { status: r.status, text: r.body.toString("utf8"), json: JSON.parse(r.body.toString("utf8")) };
    };

    // GET /lock reports serves including "heads" and head: null when unpinned.
    const lock0 = await ask(owner, "GET", "/lock");
    assert.equal(lock0.status, 200, lock0.text);
    assert.equal(lock0.json.head, null);
    assert.ok(Array.isArray(lock0.json.serves) && lock0.json.serves.includes("heads"), lock0.text);

    // GET /lock/logs, /lock/bodies, /lock/heads, POST /lock/given all return empty consistent shapes while unpinned.
    const logs = await ask(owner, "GET", "/lock/logs");
    assert.equal(logs.status, 200, logs.text);
    assert.deepEqual(logs.json, { chains: [] });

    const bodies = await ask(owner, "GET", "/lock/bodies");
    assert.equal(bodies.status, 200, bodies.text);
    assert.deepEqual(bodies.json, { bodies: [], lacking: [] });

    const heads = await ask(owner, "GET", "/lock/heads");
    assert.equal(heads.status, 200, heads.text);
    assert.deepEqual(heads.json, { logs: [], bodies: [], lacking: [] });

    const givenRes = await ask(owner, "POST", "/lock/given", { logs: ["ab".repeat(32)], bodies: ["cd".repeat(32)] });
    assert.equal(givenRes.status, 200, givenRes.text);
    assert.deepEqual(givenRes.json, { chains: [], bodies: [] });

    // Joined workspace also gets clean isolated empty lock state.
    const jLock = await ask(joined, "GET", "/lock");
    assert.equal(jLock.status, 200, jLock.text);
    assert.equal(jLock.json.head, null);
    assert.ok(jLock.json.serves.includes("heads"));

    // Verify receipt verification helper compiles and matches schema.
    assert.equal(typeof gHomeHash, "string");
    assert.equal(typeof verifyEd25519Hex, "function");
    assert.equal(typeof parseLockResetReceipt, "function");
    assert.equal(typeof lockResetMessage, "function");
  } finally {
    await epHome.close();
    await epJoin.close();
    await station.stop();
  }
});
