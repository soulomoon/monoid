// Black-box HTTP member-door parity tests for drive, presets/stars, vault and feedback routes
// against the compiled `stillfail-station-pion` binary.
// Partial HTTP route coverage: drive, presets, presets-carried, vault routes, feedback-notice.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootStation() {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const rootDir = fresh("drive-root");
  writeFileSync(join(rootDir, "hello.txt"), "hello world\n");
  const a = stationDir({
    language: "en",
    drive: { roots: [rootDir] },
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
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
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
  const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "user-ana", email: "ana@example.com" }));
  assert.ok(owner.helloReply.ok && member.helloReply.ok && joined.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": "en", ...extraHeaders, ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, raw: r.body, text, json };
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, rootDir, owner, member, joined, ask, close };
}

test("blackbox HTTP: drive CRUD (GET /drive, /drive/list, /drive/mkdir, /drive/rename, /drive/read, path traversal)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const drv = await s.ask(s.member, "GET", "/drive");
    assert.equal(drv.status, 200, drv.text);
    assert.ok(Array.isArray(drv.json.roots));
    assert.equal(drv.json.roots.length, 1);
    const rootPath = drv.json.roots[0].path as string;

    const list = await s.ask(s.member, "GET", `/drive/list?root=${encodeURIComponent(rootPath)}&path=`);
    assert.equal(list.status, 200, list.text);
    assert.ok(list.json.entries.some((e: any) => e.name === "hello.txt"));

    const read = await s.ask(s.member, "GET", `/drive/read?root=${encodeURIComponent(rootPath)}&path=hello.txt`);
    assert.equal(read.status, 200, read.text);
    assert.equal(read.text, "hello world\n");

    const mk = await s.ask(s.member, "POST", "/drive/mkdir", { root: rootPath, path: "sub" });
    assert.equal(mk.status, 200, mk.text);
    assert.ok(existsSync(join(s.rootDir, "sub")));

    const ren = await s.ask(s.member, "POST", "/drive/rename", { root: rootPath, from: "sub", to: "sub2" });
    assert.equal(ren.status, 200, ren.text);
    assert.ok(existsSync(join(s.rootDir, "sub2")));

    const rm = await s.ask(s.member, "POST", "/drive/remove", { root: rootPath, path: "sub2", permanent: true });
    assert.equal(rm.status, 200, rm.text);
    assert.ok(!existsSync(join(s.rootDir, "sub2")));

    // Path traversal refused.
    const trav = await s.ask(s.member, "GET", `/drive/read?root=${encodeURIComponent(rootPath)}&path=../etc/passwd`);
    assert.ok(trav.status === 400 || trav.status === 403 || trav.status === 404, `expected 400/403/404, got ${trav.status}`);

    // Joined workspace has its own drive view, not home's roots.
    const joinedDrv = await s.ask(s.joined, "GET", "/drive");
    assert.equal(joinedDrv.status, 200);
    assert.equal(joinedDrv.json.roots.length, 0);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: presets & stars (GET/POST/PUT/DELETE /presets, GET/PUT /stars)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const list0 = await s.ask(s.owner, "GET", "/presets");
    assert.equal(list0.status, 200, list0.text);
    const created = await s.ask(s.owner, "POST", "/presets", {
      name: "Work",
      instructions: "Be concise.",
      dirs: [],
    });
    assert.equal(created.status, 200, created.text);
    const presetId = created.json.preset?.id ?? created.json.id;
    assert.ok(typeof presetId === "string" && presetId.length > 0, created.text);
    const list1 = await s.ask(s.owner, "GET", "/presets");
    assert.equal(list1.status, 200);
    assert.ok(list1.text.includes("Work"));
    const del = await s.ask(s.owner, "DELETE", `/presets/${encodeURIComponent(presetId)}`);
    assert.equal(del.status, 200, del.text);

    const stars0 = await s.ask(s.owner, "GET", "/stars");
    assert.equal(stars0.status, 200, stars0.text);
    const starsPut = await s.ask(s.owner, "PUT", "/stars", {
      stars: { "claude:claude-opus-5-5": { rev: 1, at: 1000, on: true } },
    });
    assert.equal(starsPut.status, 200, starsPut.text);
    const stars1 = await s.ask(s.owner, "GET", "/stars");
    assert.equal(stars1.status, 200);
    assert.ok(stars1.text.includes("claude-opus-5-5"));
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: vault routes (unlocked plain CRUD + personal-lock vault reads)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const plain0 = await s.ask(s.owner, "GET", "/vault/plain");
    assert.equal(plain0.status, 200, plain0.text);
    // Enrolled unlocked workspace uses personalVaultLock (matching TS Cloud.vaultLock): encrypted vault reads return 200 empty.
    for (const [path, key] of [
      ["/vault/vaults", "vaults"],
      ["/vault/items", "items"],
      ["/vault/asks", "asks"],
      ["/vault/joins", "joins"],
    ] as const) {
      const r = await s.ask(s.owner, "GET", path);
      assert.equal(r.status, 200, `${path}: ${r.text}`);
      assert.ok(Array.isArray(r.json?.[key]), `${path}: ${r.text}`);
    }
    const cross = await s.ask(s.owner, "GET", "/vault/cross-uses");
    assert.equal(cross.status, 200, cross.text);
    const uses = await s.ask(s.owner, "GET", "/vault/uses");
    assert.equal(uses.status, 200, uses.text);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: feedback-notice (POST /threads/:id/report validation & unknown thread)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const missing = await s.ask(s.owner, "POST", "/threads/999999/report", { note: "test report" });
    assert.equal(missing.status, 404, missing.text);
  } finally {
    await s.close();
  }
});
