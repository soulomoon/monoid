// Black-box HTTP member-door parity tests (Batch 5A): runtime-uninstall.test.ts
// (POST /updates/uninstall RBAC, not-installed & non-runtime 400 refusal, non-uninstallable runtime
// refusal, fake-npm uninstall success + GET /overview state transition, and still-found failure path)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

function sh(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

function makeFakeRuntimePath(removes: boolean) {
  const dir = fresh("uninstall-world");
  const node = join(dir, "node");
  const pkg = join(node, "lib/node_modules/@xai-official/grok");
  sh(join(pkg, "bin/grok"), "#!/bin/sh\necho 'grok 1.0.62 (1474f9cb)'\n");
  mkdirSync(join(node, "bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@xai-official/grok/bin/grok", join(node, "bin/grok"));
  const asked = join(dir, "npm-asked");
  sh(join(node, "bin/npm"), `#!/bin/sh
echo "$*" >> "${asked}"
${removes ? `if [ "$1" = uninstall ]; then rm -rf "${pkg}" "${node}/bin/grok"; echo "removed 1 package"; fi` : ""}
exit 0
`);
  sh(join(dir, "bin/agy"), "#!/bin/sh\necho 'agy 1.0.0'\n");
  return {
    dir,
    node,
    asked,
    pathEnv: `${join(node, "bin")}:${join(dir, "bin")}:/usr/bin:/bin`,
  };
}

test("blackbox HTTP: POST /updates/uninstall enforces RBAC, refuses invalid/non-uninstallable targets, and uninstalls npm runtime", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const world = makeFakeRuntimePath(true);
  const a = stationDir({ language: "zh", profiles: [] });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: world.pathEnv,
    HOME: world.dir,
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
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-mem", email: "member@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "zh", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const grokEntry = async () => {
      const ov = await ask(owner, "GET", "/overview");
      assert.equal(ov.status, 200, ov.text);
      return (ov.json.updates as any[]).find((u) => u.id === "grok");
    };

    // Wait for initial software check to discover fake grok & agy.
    await given("grok discovered in overview.updates", async () => {
      const g = await grokEntry();
      return g?.installed === true && g?.uninstallable === true;
    }, station.err);

    const ov0 = await ask(owner, "GET", "/overview");
    const agy0 = (ov0.json.updates as any[]).find((u) => u.id === "agy");
    const st0 = (ov0.json.updates as any[]).find((u) => u.id === "station");
    assert.equal(agy0?.installed, true);
    assert.equal(agy0?.uninstallable, false);
    assert.equal(st0?.uninstallable, false);

    // 1. Member role refused (403).
    const memDenied = await ask(member, "POST", "/updates/uninstall", { id: "grok" });
    assert.equal(memDenied.status, 403, memDenied.text);

    // 2. Not-installed runtime & non-runtime ("station") & non-uninstallable ("agy") refused (400).
    const noCodex = await ask(owner, "POST", "/updates/uninstall", { id: "codex" });
    assert.equal(noCodex.status, 400, noCodex.text);
    const noStation = await ask(owner, "POST", "/updates/uninstall", { id: "station" });
    assert.equal(noStation.status, 400, noStation.text);
    const noAgy = await ask(owner, "POST", "/updates/uninstall", { id: "agy" });
    assert.equal(noAgy.status, 400, noAgy.text);

    // 3. Real uninstall of fake npm-installed grok -> 200, npm invoked with exact prefix, overview flips installed=false.
    const un = await ask(owner, "POST", "/updates/uninstall", { id: "grok" });
    assert.equal(un.status, 200, un.text);

    await given("grok uninstalled and overview updated", async () => {
      const g = await grokEntry();
      return g?.state === "idle" && g?.installed === false && g?.uninstallable === false;
    }, station.err);

    assert.equal(existsSync(world.asked), true, "fake npm should have been invoked");
    const askedText = readFileSync(world.asked, "utf8");
    assert.ok(askedText.includes("uninstall -g @xai-official/grok --prefix"), `unexpected npm args: ${askedText}`);

    // 4. Uninstalling again after removal -> 400 (not installed).
    const again = await ask(owner, "POST", "/updates/uninstall", { id: "grok" });
    assert.equal(again.status, 400, again.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox HTTP: POST /updates/uninstall reports failed when binary remains on PATH after exit 0", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const world = makeFakeRuntimePath(false);
  const a = stationDir({ language: "zh", profiles: [] });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: world.pathEnv,
    HOME: world.dir,
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(owner.helloReply.ok);

    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "zh", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const grokEntry = async () => {
      const ov = await ask("GET", "/overview");
      assert.equal(ov.status, 200, ov.text);
      return (ov.json.updates as any[]).find((u) => u.id === "grok");
    };

    await given("grok discovered", async () => (await grokEntry())?.installed === true, station.err);

    const un = await ask("POST", "/updates/uninstall", { id: "grok" });
    assert.equal(un.status, 200, un.text);

    await given("grok uninstall fails because binary remains", async () => {
      const g = await grokEntry();
      return g?.state === "failed" && g?.installed === true;
    }, station.err);

    const finalGrok = await grokEntry();
    assert.equal(finalGrok.installed, true);
    assert.equal(finalGrok.state, "failed");
    assert.ok(typeof finalGrok.message === "string" && finalGrok.message.includes("grok"), JSON.stringify(finalGrok));
  } finally {
    await ep.close();
    await station.stop();
  }
});
