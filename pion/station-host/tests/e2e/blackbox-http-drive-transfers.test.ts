// Black-box HTTP member-door parity tests (Batch 6C): drive-transfers.test.ts
// (POST /drive/grant RBAC & signing, POST /drive/transfers within-station copy with keep-both/skip/replace,
// validation errors 400/403/409 with 200 positive controls, per-member GET /drive/transfers isolation,
// and persisted transfer reload across station restart)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: drive grants, within-station transfers (keep-both/skip/replace), per-member isolation, and restart reload", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const rootDir = fresh("drive-xfer-root");
  mkdirSync(join(rootDir, "src", "nested"), { recursive: true });
  mkdirSync(join(rootDir, "dst"), { recursive: true });
  writeFileSync(join(rootDir, "src", "alpha.txt"), "alpha-v1\n");
  writeFileSync(join(rootDir, "src", "nested", "deep.txt"), "deep-content\n");
  writeFileSync(join(rootDir, "dst", "alpha.txt"), "existing-dest\n");

  const a = stationDir({
    language: "en",
    drive: { roots: [rootDir] },
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    XDG_DATA_HOME: fresh("xdg"),
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };

  let station = await launch(a.data, a.app, env);
  let eps = [await bound(), await bound(), await bound()];
  let firstTransferId = "";
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const alice = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-alice", email: "alice@example.com" }));
    const bob = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-bob", email: "bob@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
    assert.ok(alice.helloReply.ok && bob.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof alice, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. POST /drive/grant: read-only viewer refused 403 at member door; owner copy & move grants succeed (200 positive controls).
    assert.equal((await ask(viewer, "POST", "/drive/grant", { root: rootDir, path: "src", names: ["alpha.txt"], move: false })).status, 403);
    assert.equal((await ask(viewer, "POST", "/drive/grant", { root: rootDir, path: "src", names: ["alpha.txt"], move: true })).status, 403);
    const aCopyGrant = await ask(alice, "POST", "/drive/grant", { root: rootDir, path: "src", names: ["alpha.txt"], move: false });
    assert.equal(aCopyGrant.status, 200, aCopyGrant.text);
    assert.equal(typeof aCopyGrant.json.grant, "string");
    assert.ok(aCopyGrant.json.grant.length > 10 && typeof aCopyGrant.json.expires === "number");
    const aMoveGrant = await ask(alice, "POST", "/drive/grant", { root: rootDir, path: "src", names: ["alpha.txt"], move: true });
    assert.equal(aMoveGrant.status, 200, aMoveGrant.text);
    assert.equal(typeof aMoveGrant.json.grant, "string");

    // 2. POST /drive/transfers validation: viewer 403, missing remote grant 400, non-dir destination 409.
    const viewerXfer = await ask(viewer, "POST", "/drive/transfers", {
      from: { root: rootDir, path: "src", names: ["alpha.txt"] },
      to: { root: rootDir, path: "dst" },
    });
    assert.equal(viewerXfer.status, 403, viewerXfer.text);
    const missingGrant = await ask(alice, "POST", "/drive/transfers", {
      from: { station: "0".repeat(64), root: rootDir, path: "src", names: ["alpha.txt"] },
      to: { root: rootDir, path: "dst" },
    });
    assert.equal(missingGrant.status, 400, missingGrant.text);
    assert.match(String(missingGrant.json?.error ?? ""), /from\.grant/i, missingGrant.text);
    const nonDir = await ask(alice, "POST", "/drive/transfers", {
      from: { root: rootDir, path: "src", names: ["alpha.txt"] },
      to: { root: rootDir, path: "dst/alpha.txt" },
    });
    assert.equal(nonDir.status, 409, nonDir.text);
    assert.match(String(nonDir.json?.error ?? ""), /not a folder/i, nonDir.text);

    // 3. Positive control: within-station copy with conflicts: { "alpha.txt": "keep" } copies folder + keeps existing alpha.txt beside numbered copy.
    const x1 = await ask(alice, "POST", "/drive/transfers", {
      from: { root: rootDir, path: "src", names: ["alpha.txt", "nested"] },
      to: { root: rootDir, path: "dst" },
      conflicts: { "alpha.txt": "keep" },
    });
    assert.equal(x1.status, 200, x1.text);
    firstTransferId = x1.json.transfer?.id as string;
    assert.ok(typeof firstTransferId === "string" && firstTransferId.length > 0, x1.text);

    await given("keep-both transfer completes", async () => {
      const list = await ask(alice, "GET", "/drive/transfers");
      assert.equal(list.status, 200);
      const found = (list.json.transfers as any[]).find((t) => t.id === firstTransferId);
      return found?.state === "done";
    }, station.err);

    assert.equal(readFileSync(join(rootDir, "dst", "alpha.txt"), "utf8"), "existing-dest\n");
    assert.equal(readFileSync(join(rootDir, "dst", "nested", "deep.txt"), "utf8"), "deep-content\n");
    const dstEntries = readdirSync(join(rootDir, "dst")).filter((n) => n.startsWith("alpha") && n !== "alpha.txt");
    assert.equal(dstEntries.length, 1, `expected numbered keep-both copy beside alpha.txt, got ${JSON.stringify(dstEntries)}`);
    assert.equal(readFileSync(join(rootDir, "dst", dstEntries[0]!), "utf8"), "alpha-v1\n");

    // 4. Per-member isolation: Bob does NOT see Alice's transfer.
    const bobList = await ask(bob, "GET", "/drive/transfers");
    assert.equal(bobList.status, 200, bobList.text);
    assert.deepEqual(bobList.json.transfers, []);

    // 5. conflicts: { "alpha.txt": "skip" } preserves dst/alpha.txt; conflicts: { "alpha.txt": "replace" } overwrites dst/alpha.txt.
    const xSkip = await ask(alice, "POST", "/drive/transfers", {
      from: { root: rootDir, path: "src", names: ["alpha.txt"] },
      to: { root: rootDir, path: "dst" },
      conflicts: { "alpha.txt": "skip" },
    });
    assert.equal(xSkip.status, 200, xSkip.text);
    const skipId = xSkip.json.transfer.id as string;
    await given("skip transfer completes", async () => {
      const list = await ask(alice, "GET", "/drive/transfers");
      return (list.json.transfers as any[]).find((t) => t.id === skipId)?.state === "done";
    }, station.err);
    assert.equal(readFileSync(join(rootDir, "dst", "alpha.txt"), "utf8"), "existing-dest\n");

    const xRep = await ask(alice, "POST", "/drive/transfers", {
      from: { root: rootDir, path: "src", names: ["alpha.txt"] },
      to: { root: rootDir, path: "dst" },
      conflicts: { "alpha.txt": "replace" },
    });
    assert.equal(xRep.status, 200, xRep.text);
    const repId = xRep.json.transfer.id as string;
    await given("replace transfer completes", async () => {
      const list = await ask(alice, "GET", "/drive/transfers");
      const found = (list.json.transfers as any[]).find((t) => t.id === repId);
      assert.notEqual(found?.state, "failed", `replace transfer failed: ${JSON.stringify(found)}`);
      return found?.state === "done";
    }, station.err);
    assert.equal(readFileSync(join(rootDir, "dst", "alpha.txt"), "utf8"), "alpha-v1\n");

    // 6. Restart station -> persisted transfers reload from <data>/drive-transfers/*.json.
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();
    assert.ok(existsSync(join(a.data, "drive-transfers", `${firstTransferId}.json`)), "transfer state file must persist on disk");

    station = await launch(a.data, a.app, env);
    eps = [await bound()];
    const port2 = await given("mesh listening after restart", () => station.meshPort(), station.err);
    await given("online after restart", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const alice2 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-alice", email: "alice@example.com" }));
    assert.ok(alice2.helloReply.ok);
    const reloaded = await ask(alice2, "GET", "/drive/transfers");
    assert.equal(reloaded.status, 200, reloaded.text);
    const byId = new Map<string, any>((reloaded.json.transfers as any[]).map((t) => [t.id, t]));
    for (const id of [firstTransferId, skipId, repId]) {
      const t = byId.get(id);
      assert.ok(t, `expected transfer ${id} reloaded after restart: ${reloaded.text}`);
      assert.equal(t.state, "done", `expected transfer ${id} state=done after restart: ${JSON.stringify(t)}`);
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
