// Black-box HTTP member-door parity tests: cross-workspace vault isolation
// (corresponds to station/test/vault-elsewhere.test.ts: plain vault items saved in w1 are
// strictly isolated from w2 on GET /vault/plain, GET /vault/plain/item, and deletion attempts,
// and w2 can manage its own independent plain items) against `stillfail-station-pion`.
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

test("blackbox HTTP: /vault/plain isolates secrets strictly between w1 and w2 workspaces", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w2 = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w2.helloReply.ok);

    const ask = async (c: typeof w1, method: string, path: string, body?: unknown) => {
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

    // 1. Save a plain secret in w1 (optimistic concurrency requires version: 0 on create; wrong version returns 409).
    const itemId = "i_01J00000000000000000000009";
    const nowSec = Math.floor(Date.now() / 1000);
    const conflict = await ask(w1, "PUT", "/vault/plain", {
      id: itemId,
      version: 3,
      at: nowSec,
      kind: "token",
      name: "w1-only-secret",
      notes: "",
      fields: { value: "top-secret-w1" },
    });
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.json?.code, "vault_conflict");

    const putW1 = await ask(w1, "PUT", "/vault/plain", {
      id: itemId,
      version: 0,
      at: nowSec,
      kind: "token",
      name: "w1-only-secret",
      notes: "",
      fields: { value: "top-secret-w1" },
    });
    assert.equal(putW1.status, 200, putW1.text);

    // 2. w1 sees w1-only-secret in GET /vault/plain and GET /vault/plain/item; w2 sees neither.
    const listW1 = await ask(w1, "GET", "/vault/plain");
    assert.equal(listW1.status, 200, listW1.text);
    assert.ok(listW1.text.includes(itemId), listW1.text);

    const listW2 = await ask(w2, "GET", "/vault/plain");
    assert.equal(listW2.status, 200, listW2.text);
    assert.ok(!listW2.text.includes(itemId), `w2 /vault/plain leaked w1 secret: ${listW2.text}`);

    const itemW2 = await ask(w2, "GET", `/vault/plain/item?id=${encodeURIComponent(itemId)}`);
    assert.equal(itemW2.status, 404, `w2 must get 404 for w1 plain item: ${itemW2.text}`);

    // 3. w2 attempting to overwrite/delete w1's item id does not affect w1's secret.
    await ask(w2, "PUT", "/vault/plain", { id: itemId, version: 1, at: nowSec, deleted: true });
    const listW1After = await ask(w1, "GET", "/vault/plain");
    assert.equal(listW1After.status, 200, listW1After.text);
    assert.ok(listW1After.text.includes(itemId), `w2 delete must not affect w1: ${listW1After.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // Part 2: secret_use + secret_run executes locally with secret scrubbing and fails closed when remote station is requested.
  {
    const { grantKeys: gk2, signMemberJwt: sign2 } = makeGrantKeysAndSigner();
    const a2 = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    const peers2 = [{ id: a2.id, name: "alpha", ips: [] as string[] }];
    const membership2 = { workspace: "w1", workspace_name: "Home", name: "alpha", peers: peers2, grant_keys: gk2, joined: [] };
    const p2 = await plane(() => ({ ...membership2, workspaces: [] }));
    mkdirSync(join(a2.data, "mesh"), { recursive: true });
    writeFileSync(join(a2.data, "mesh", "cloud.json"), JSON.stringify({ ...membership2, station: a2.id, origin: p2.origin, revocations: [] }));

    const bin = binOf("vault-elsewhere");
    const stA = await launch(a2.data, a2.app, { PATH: bin, FAKE_OUT: fresh("out-a"), FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const epA = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const a = a2;
    const signMemberJwt = sign2;
    try {
    const portA = await given("mesh A listening", () => stA.meshPort(), stA.err);
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, stA.err);
    const mcpA = await given("mcp A", () => readJson(join(a.data, "run", "mcp.json")), stA.err);

    const ownerA = await openAdminConn(epA, a.id, `127.0.0.1:${portA}`, signMemberJwt("w1", epA.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(ownerA.helloReply.ok);

    const askA = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(ownerA.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const sA = await askA("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Vault Run Scrub" });
    assert.equal(sA.status, 200, sA.text);
    const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let tokenA = "";
    try {
      tokenA = (dbA.prepare("SELECT token FROM sessions WHERE key = ?").get(sA.json.key as string) as { token: string }).token;
    } finally {
      dbA.close();
    }
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${mcpA.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const json: any = await res.json();
      return String(json.result?.content?.[0]?.text ?? JSON.stringify(json));
    };

    const saveOut = await callMcp("secret_save", {
      name: "remote-token",
      about: "Token for scrubbed secret_run",
      reason: "Save token for vault run test",
      kind: "token",
      owner: "o@example.com",
      value: "SUPER_SECRET_REMOTE_TOKEN_98765",
    });
    const saveReqId = /\(request (r_[A-Z0-9]+)\)/.exec(saveOut)?.[1];
    assert.ok(saveReqId, `expected save request id: ${saveOut}`);
    assert.equal((await askA("POST", "/vault/plain/saves", { request: saveReqId })).status, 200);
    const plainList = await askA("GET", "/vault/plain");
    const itemId = (plainList.json?.items ?? []).find((x: any) => x.name === "remote-token")?.id as string;
    assert.ok(itemId, `expected saved remote-token: ${plainList.text}`);

    // 1. Requesting remote station fails closed rather than running locally.
    const remoteRefused = await callMcp("secret_use", {
      item: itemId, owner: "o@example.com", mode: "env", env: "REMOTE_TOK",
      station: "beta", reason: "run command on peer beta",
    });
    assert.match(remoteRefused, /another station|station/i, remoteRefused);

    // 2. Local secret_use -> POST /vault/plain/grants -> secret_run injects env var and scrubs secret from stdout.
    const useOut = await callMcp("secret_use", {
      item: itemId, owner: "o@example.com", mode: "env", env: "REMOTE_TOK",
      reason: "run local scrubbed command",
    });
    const reqId = /\(request (r_[A-Z0-9]+)\)/.exec(useOut)?.[1];
    assert.ok(reqId, `expected request id from secret_use: ${useOut}`);

    const grant = await askA("POST", "/vault/plain/grants", { request: reqId, scope: "once" });
    assert.equal(grant.status, 200, grant.text);
    const grantId = (grant.json?.grant?.id ?? grant.json?.id ?? reqId) as string;

    const runOut = await callMcp("secret_run", {
      grant: grantId,
      env: "REMOTE_TOK",
      command: "printf 'ran_len=%d val=%s\\n' \"${#REMOTE_TOK}\" \"$REMOTE_TOK\"",
    });
    assert.ok(runOut.includes("ran_len=31"), runOut);
    assert.ok(!runOut.includes("SUPER_SECRET_REMOTE_TOKEN_98765"), `secret_run must scrub secret value from output: ${runOut}`);
    } finally {
      await epA.close();
      await stA.stop();
    }
  }
});
