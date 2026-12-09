// Black-box HTTP member-door parity tests (Batch 9D): /vault/plain/{saves,grants,denials,described,removed} & locked decision endpoints
// (corresponds to station/test/vault-save.test.ts: POST /vault/plain/{saves,grants,denials,described,removed}
// validate unknown request IDs with 409 vault_refused & bad scope/timeout, POST /vault/{grants,denials,saves,described,removed}
// enforce 409 vault_needs_lock in unlocked workspace, and viewer 403 RBAC) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /vault/plain/{saves,grants,denials,described,removed} & locked decision routes enforce RBAC, validation & lock gating", { skip, timeout: 60000 }, async () => {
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

    // 1. Viewer is refused 403 on all decision POST endpoints.
    for (const ep of ["/vault/plain/saves", "/vault/plain/grants", "/vault/plain/denials", "/vault/grants", "/vault/denials", "/vault/saves"]) {
      assert.equal((await ask(viewer, "POST", ep, { request: "r1" })).status, 403, ep);
    }

    // 2. Plain decision routes reject unknown request IDs and bad scope/timeout with 409 vault_refused.
    for (const ep of ["/vault/plain/saves", "/vault/plain/described", "/vault/plain/removed", "/vault/plain/grants", "/vault/plain/denials"]) {
      const r = await ask(owner, "POST", ep, { request: "no-such-req" });
      assert.equal(r.status, 409, `${ep}: ${r.text}`);
      assert.equal(r.json?.code, "vault_refused");
    }
    const badScope = await ask(owner, "POST", "/vault/plain/grants", { request: "r1", scope: "forever" });
    assert.equal(badScope.status, 409, badScope.text);
    assert.equal(badScope.json?.code, "vault_refused");
    const badTimeout = await ask(owner, "POST", "/vault/plain/grants", { request: "r1", scope: "once", timeout: { kind: "fixed", seconds: 60 } });
    assert.equal(badTimeout.status, 409, badTimeout.text);
    assert.equal(badTimeout.json?.code, "vault_refused");

    // 3. Locked decision routes under personalVaultLock refuse unsigned/unknown decisions with 409 vault_refused.
    for (const ep of ["/vault/grants", "/vault/denials", "/vault/saves", "/vault/described", "/vault/removed"]) {
      const r = await ask(owner, "POST", ep, { request: "r1" });
      assert.equal(r.status, 409, `${ep}: ${r.text}`);
      assert.equal(r.json?.code, "vault_refused");
    }

    // 4. End-to-end unlocked MCP secret_save -> POST /vault/plain/saves -> secret_describe -> POST /vault/plain/described -> secret_delete -> POST /vault/plain/removed.
    const mcpInfo = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
    const mcpUrl = `http://127.0.0.1:${mcpInfo.port}/mcp`;
    const sess = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Vault Save Chat" });
    assert.equal(sess.status, 200, sess.text);
    const sKey = sess.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let token = "";
    try {
      token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(sKey) as { token: string }).token;
    } finally {
      db.close();
    }
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200, `${name} HTTP ${res.status}`);
      const json: any = await res.json();
      assert.ok(!json.error, `${name} JSON-RPC error: ${JSON.stringify(json)}`);
      return String(json.result?.content?.[0]?.text ?? "");
    };

    const saveOut = await callMcp("secret_save", {
      name: "Staging Token",
      about: "Staging API token for tests",
      reason: "Store staging token for deployment",
      kind: "token",
      owner: "o@example.com",
      value: "tok_fixture_secret_999",
      notes: "initial note",
    });
    assert.ok(saveOut.length > 0 && !saveOut.toLowerCase().includes("error"), `secret_save failed: ${saveOut}`);

    const saveReqId = /\(request (r_[A-Z0-9]+)\)/.exec(saveOut)?.[1];
    assert.ok(saveReqId, `expected request id in secret_save reply: ${saveOut}`);

    const approveSave = await ask(owner, "POST", "/vault/plain/saves", { request: saveReqId });
    assert.equal(approveSave.status, 200, approveSave.text);

    const listPlain = await ask(owner, "GET", "/vault/plain");
    assert.equal(listPlain.status, 200, listPlain.text);
    const savedItem = (listPlain.json?.items ?? []).find((x: any) => x.name === "Staging Token");
    assert.ok(savedItem?.id, `expected saved plain item: ${listPlain.text}`);

    // secret_describe -> POST /vault/plain/described
    const descOut = await callMcp("secret_describe", { item: savedItem.id, owner: "o@example.com", name: "Staging Token v2", about: "Updated token description", reason: "Clarify token scope", notes: "updated note" });
    const descReqId = /\(request (r_[A-Z0-9]+)\)/.exec(descOut)?.[1];
    assert.ok(descReqId, `expected request id in secret_describe reply: ${descOut}`);
    const approveDesc = await ask(owner, "POST", "/vault/plain/described", { request: descReqId });
    assert.equal(approveDesc.status, 200, approveDesc.text);

    const listAfterDesc = await ask(owner, "GET", "/vault/plain");
    const updatedItem = (listAfterDesc.json?.items ?? []).find((x: any) => x.id === savedItem.id);
    assert.equal(updatedItem?.name, "Staging Token v2", listAfterDesc.text);

    // secret_delete -> POST /vault/plain/removed
    const delOut = await callMcp("secret_delete", { item: savedItem.id, owner: "o@example.com", reason: "no longer needed" });
    const delReqId = /\(request (r_[A-Z0-9]+)\)/.exec(delOut)?.[1];
    assert.ok(delReqId, `expected request id in secret_delete reply: ${delOut}`);
    const approveDel = await ask(owner, "POST", "/vault/plain/removed", { request: delReqId });
    assert.equal(approveDel.status, 200, approveDel.text);

    const listAfterDel = await ask(owner, "GET", "/vault/plain");
    const tombItem = (listAfterDel.json?.items ?? []).find((x: any) => x.id === savedItem.id);
    assert.equal(tombItem?.deleted, true, listAfterDel.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
