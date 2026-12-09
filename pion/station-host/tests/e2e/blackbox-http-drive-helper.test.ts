// Black-box HTTP member-door parity tests (Batch 10): drive extended routes
// (corresponds to station/test/drive-helper.test.ts: GET /drive/folders, GET /drive/stat,
// PUT /drive/roots, PUT /drive/upload, POST /drive/remove, POST /drive/zip, POST /drive/stage,
// path traversal rejection, viewer 403 RBAC & joined-workspace isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /drive/{folders,stat,roots,upload,remove,zip,stage} enforce CRUD, traversal guard, RBAC & workspace isolation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const rootDir = fresh("drive-helper-root");
  const extraRoot = fresh("drive-helper-extra");
  writeFileSync(join(rootDir, "alpha.txt"), "alpha-bytes\n");
  mkdirSync(join(rootDir, "sub"), { recursive: true });
  writeFileSync(join(rootDir, "sub", "nested.txt"), "nested-bytes\n");

  const a = stationDir({
    language: "en",
    drive: { roots: [rootDir] },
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
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown, contentType = "application/json") => {
      const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": contentType,
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET /drive/stat positive, traversal 400/403, joined workspace denied (not in w2 roots).
    const st = await ask(homeOwner, "GET", `/drive/stat?root=${encodeURIComponent(rootDir)}&path=alpha.txt`);
    assert.equal(st.status, 200, st.text);
    assert.equal(st.json?.size, 12, st.text);
    const trav = await ask(homeOwner, "GET", `/drive/stat?root=${encodeURIComponent(rootDir)}&path=../etc/passwd`);
    assert.ok(trav.status === 400 || trav.status === 403 || trav.status === 404, trav.text);
    const joinedStat = await ask(joinedOwner, "GET", `/drive/stat?root=${encodeURIComponent(rootDir)}&path=alpha.txt`);
    assert.ok(joinedStat.status === 403 || joinedStat.status === 404, joinedStat.text);

    // 2. GET /drive/folders: home owner allowed, viewer & joined workspace refused 403.
    const folders = await ask(homeOwner, "GET", `/drive/folders?path=${encodeURIComponent(rootDir)}`);
    assert.equal(folders.status, 200, folders.text);
    assert.equal((await ask(homeViewer, "GET", `/drive/folders?path=${encodeURIComponent(rootDir)}`)).status, 403);
    assert.equal((await ask(joinedOwner, "GET", `/drive/folders?path=${encodeURIComponent(rootDir)}`)).status, 403);

    // 3. PUT /drive/upload + POST /drive/stage + POST /drive/zip + POST /drive/remove (permanent).
    const upBody = Buffer.from("hello-upload");
    assert.equal((await ask(homeViewer, "PUT", `/drive/upload?id=up-v&offset=0&total=2&root=${encodeURIComponent(rootDir)}&path=v.txt`, Buffer.from("no"), "application/octet-stream")).status, 403);
    assert.equal((await ask(homeOwner, "PUT", `/drive/upload?root=${encodeURIComponent(rootDir)}&path=no-id.txt`, Buffer.from("no"), "application/octet-stream")).status, 400);
    const up = await ask(homeOwner, "PUT", `/drive/upload?id=up-1&offset=0&total=${upBody.length}&root=${encodeURIComponent(rootDir)}&path=uploaded.txt`, upBody, "application/octet-stream");
    assert.equal(up.status, 200, up.text);
    assert.equal(readFileSync(join(rootDir, "uploaded.txt"), "utf8"), "hello-upload");

    const staged = await ask(homeOwner, "POST", "/drive/stage", { root: rootDir, path: "uploaded.txt" });
    assert.equal(staged.status, 200, staged.text);
    assert.equal(typeof staged.json?.path, "string", staged.text);
    assert.equal(staged.json?.size, 12, staged.text);

    const zipped = await ask(homeOwner, "POST", "/drive/zip", { root: rootDir, path: "sub" });
    assert.equal(zipped.status, 200, zipped.text);
    assert.equal(typeof zipped.json?.root, "string", zipped.text);

    assert.equal((await ask(homeViewer, "POST", "/drive/remove", { root: rootDir, path: "uploaded.txt", permanent: true })).status, 403);
    const rem = await ask(homeOwner, "POST", "/drive/remove", { root: rootDir, path: "uploaded.txt", permanent: true });
    assert.equal(rem.status, 200, rem.text);
    assert.equal(existsSync(join(rootDir, "uploaded.txt")), false);

    // 4. PUT /drive/roots: viewer 403, joined owner 403, home owner updates roots.
    assert.equal((await ask(homeViewer, "PUT", "/drive/roots", { roots: [rootDir, extraRoot] })).status, 403);
    assert.equal((await ask(joinedOwner, "PUT", "/drive/roots", { roots: [extraRoot] })).status, 403);
    const putRoots = await ask(homeOwner, "PUT", "/drive/roots", { roots: [rootDir, extraRoot] });
    assert.equal(putRoots.status, 200, putRoots.text);
    const drvAfter = await ask(homeOwner, "GET", "/drive");
    assert.equal(drvAfter.status, 200, drvAfter.text);
    assert.equal(drvAfter.json?.roots?.length, 2, drvAfter.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
