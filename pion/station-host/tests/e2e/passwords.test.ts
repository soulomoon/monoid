// Black-box E2E regression test for `pion/station-host` third-party password manager
// authorization full pipeline:
// - MCP `tools/list` advertises `password_use`, `password_run`, `password_cancel`
// - `password_use` -> approval card + `password-request` SSE event + `GET /passwords/requests`
// - Security boundaries: read-only member (403), cross-workspace (409), non-owner (409), wrong tag (409)
// - `POST /passwords/grants` -> `password-request` granted event -> `password_run` (env + scrubbing `[已隐藏]`,
//   file exact UTF-8 plaintext, single-use expiry, archive revocation) + `history.uses`
// - `POST /passwords/denials` & `password_cancel`
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, entryHash, genesis, signedBytes as lockBytes } from "../../../../shared/lock.ts";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import {
  PASSWORD_SEAL_INFO,
  PASSWORD_TAG,
  passwordGrantContext,
  seal,
  signedBytes,
} from "../../../../station/src/passwords/crypto.ts";
import { LineReader, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

function makeDevice(sub: string, email: string, label: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPub = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const hex = rawPub.toString("hex");
  const key = `ed25519:${hex}`;
  const signRaw = (bytes: Buffer) => cryptoSign(null, bytes, privateKey).toString("hex");
  const signObj = <T extends Record<string, unknown>>(obj: T, tag: string) => ({
    ...obj,
    sig: { key, alg: "Ed25519" as const, sig: signRaw(signedBytes(obj, tag)) },
  });
  return { sub, email, label, hex, key, signRaw, signObj };
}

function makeJwtSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
  const grantKeys = { keys: [{ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, kid: "k1" }] };
  const signJwt = (ws: string, device: string, sub: string, email: string, role = "owner") => {
    const nowSec = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "k1" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        iss: "stillfail-cloud",
        ws,
        device,
        sub,
        email,
        name: email.split("@")[0],
        role,
        iat: nowSec - 10,
        exp: nowSec + 3600,
        sid: `sid-${sub}`,
      }),
    ).toString("base64url");
    const sig = cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  return { grantKeys, signJwt };
}

async function ask(conn: Connection, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, {
    method,
    path: "/admin/api" + path,
    headers: bytes ? { "content-type": "application/json", ...headers } : headers,
  });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  return {
    status: head.status as number,
    headers: (head.headers ?? {}) as Record<string, string>,
    text,
    json: (() => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })(),
  };
}

function mcpCall(port: number, token: string, id: number, method: string, params: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let out = "";
        res.on("data", (d) => (out += d));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(out), raw: out });
          } catch {
            resolve({ status: res.statusCode, json: null, raw: out });
          }
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

test("host_passwords E2E: password_use -> SSE event -> /passwords/requests -> grant/deny/cancel/archive -> password_run", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signJwt } = makeJwtSigner();
  const alice = makeDevice("u_alice", "alice@example.com", "Alice Mac");
  const bob = makeDevice("u_bob", "bob@example.com", "Bob Mac");
  const viewer = makeDevice("u_viewer", "viewer@example.com", "Viewer Mac");

  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [],
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [aliceEp, bobEp, viewerEp, otherWsEp] = [await bound(), await bound(), await bound(), await bound()];

  // Build pinned workspace lock admitting station a.id and alice/bob/viewer devices (with mesh device IDs!)
  const genesisBody = {
    owner: alice.sub,
    origins: ["https://app.still.fail"],
    rp_id: "app.still.fail",
    cloud_keys: grantKeys,
    members: [
      { sub: alice.sub, email: alice.email, role: "owner" },
      { sub: bob.sub, email: bob.email, role: "member" },
      { sub: viewer.sub, email: viewer.email, role: "viewer" },
    ],
    devices: [
      { id: aliceEp.id(), sub: alice.sub, kind: "app", label: alice.label, sign_key: alice.key },
      { id: bobEp.id(), sub: bob.sub, kind: "app", label: bob.label, sign_key: bob.key },
      { id: viewerEp.id(), sub: viewer.sub, kind: "app", label: viewer.label, sign_key: viewer.key },
    ],
    passkeys: [],
    stations: [{ key: a.id, name: "a" }],
    gateways: [],
  };
  const baseGenesis = { v: 1, ws: "w1", seq: 0, prev: null, at: 1000, kind: "genesis", body: genesisBody } as Omit<Entry, "sig">;
  const genesisEntry = { ...baseGenesis, sig: { key: alice.key, alg: "Ed25519" as const, sig: alice.signRaw(lockBytes(entryHash(baseGenesis as Entry))) } };
  genesis(genesisEntry as Entry);

  const w2GenesisBody = {
    ...genesisBody,
    devices: [{ id: otherWsEp.id(), sub: alice.sub, kind: "app", label: alice.label, sign_key: alice.key }],
  };
  const baseW2Genesis = { v: 1, ws: "w2", seq: 0, prev: null, at: 1000, kind: "genesis", body: w2GenesisBody } as Omit<Entry, "sig">;
  const w2GenesisEntry = { ...baseW2Genesis, sig: { key: alice.key, alg: "Ed25519" as const, sig: alice.signRaw(lockBytes(entryHash(baseW2Genesis as Entry))) } };
  genesis(w2GenesisEntry as Entry);

  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers: [{ id: a.id, name: "a", ips: [] }],
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh", "locks"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries: [genesisEntry] }));
  writeFileSync(join(a.data, "mesh", "locks", "w2.json"), JSON.stringify({ entries: [w2GenesisEntry] }));

  const fakeOut = fresh("out");
  const station = await launch(a.data, a.app, {
    PATH: binOf("r-reply"),
    FAKE_OUT: fakeOut,
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });

  try {
    const meshPort = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const mcpPort = await given("mcp port", () => {
      const m = readJson(join(a.data, "run", "mcp.json"));
      if (typeof m?.port === "number" && m.port > 0) return m.port as number;
      const ports = readJson(join(a.data, "run", "ports.json"));
      if (typeof ports?.mcp === "number" && ports.mcp > 0) return ports.mcp as number;
      return null;
    }, station.err);

    const openAndCheck = async (ep: any, ws: string, sub: string, email: string, role: string) => {
      const res = await openAdminConn(ep, a.id, `127.0.0.1:${meshPort}`, signJwt(ws, ep.id(), sub, email, role));
      assert.equal(res.helloReply?.ok, true, `hello failed for ${email}/${ws}: ${JSON.stringify(res.helloReply)}`);
      return res.conn;
    };
    const aliceConn = await openAndCheck(aliceEp, "w1", alice.sub, alice.email, "owner");
    const bobConn = await openAndCheck(bobEp, "w1", bob.sub, bob.email, "member");
    const viewerConn = await openAndCheck(viewerEp, "w1", viewer.sub, viewer.email, "viewer");
    const otherWsConn = await openAndCheck(otherWsEp, "w2", alice.sub, alice.email, "owner");

    // Open SSE /events stream for alice on w1 to capture real-time `password-request` events
    const evStream = await aliceConn.openBi();
    await writeLine(evStream, { method: "GET", path: "/admin/api/events", headers: {} });
    await evStream.finish();
    const evReader = new LineReader(evStream);
    const evHead = await evReader.line();
    assert.equal(evHead.status, 200, `events head: ${JSON.stringify(evHead)}`);
    const pwEvents: any[] = [];
    let sseBuf = "";
    const drainEvents = (async () => {
      for (;;) {
        const chunk = await evReader.chunk();
        if (chunk === null) break;
        sseBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = sseBuf.indexOf("\n\n")) >= 0) {
          const frame = sseBuf.slice(0, idx);
          sseBuf = sseBuf.slice(idx + 2);
          const evLine = frame.split("\n").find((l) => l.startsWith("event:"));
          const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
          if (evLine?.trim() === "event: password-request" && dataLine) {
            pwEvents.push(JSON.parse(dataLine.slice(5).trim()));
          }
        }
      }
    })().catch(() => {});

    // Create a chat session for alice in w1
    const made = await ask(aliceConn, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Passwords E2E" });
    assert.equal(made.status, 200, made.text);
    const sessionKey = made.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const sessionToken = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey) as { token: string }).token;
    db.close();

    // 1. MCP tools/list exposes password_use, password_run, password_cancel
    const listed = await mcpCall(mcpPort, sessionToken, 1, "tools/list");
    assert.equal(listed.status, 200);
    const toolNames = (listed.json.result.tools as { name: string }[]).map((t) => t.name);
    assert.ok(toolNames.includes("password_use"), "password_use listed");
    assert.ok(toolNames.includes("password_run"), "password_run listed");
    assert.ok(toolNames.includes("password_cancel"), "password_cancel listed");

    // 2. MCP password_use creates pending request + card + SSE event
    const askRes = await mcpCall(mcpPort, sessionToken, 2, "tools/call", {
      name: "password_use",
      arguments: {
        name: "GitHub Deploy Token",
        uri: "https://api.github.com",
        kind: "token",
        reason: "trigger deploy workflow",
        command: "curl https://api.github.com",
        mode: "env",
        env: "GH_TOKEN",
      },
    });
    assert.equal(askRes.status, 200);
    assert.ok(!askRes.json.result.isError, askRes.raw);
    const asked = JSON.parse(askRes.json.result.content[0].text);
    assert.equal(asked.status, "pending");
    assert.ok(asked.request.startsWith("p_"));

    await given("password-request pending SSE event", () => pwEvents.some((e) => e.id === asked.request && e.status === "pending"), station.err);

    // 3. GET /passwords/requests returns pending request with box
    const reqsRes = await ask(aliceConn, "GET", "/passwords/requests");
    assert.equal(reqsRes.status, 200, reqsRes.text);
    assert.equal(reqsRes.json.requests.length, 1);
    const req = reqsRes.json.requests[0];
    assert.equal(req.id, asked.request);
    assert.ok(req.box.startsWith("x25519:"));

    // 4. Security boundaries: read-only viewer (403), wrong tag (409), non-owner (409), cross-workspace (409)
    const secretPlain = JSON.stringify({
      kind: "token",
      name: "GitHub Deploy Token (Work)",
      provider: "bitwarden",
      fields: { value: "ghp_e2e_secret_token_value_12345" },
    });
    const sealed = seal(req.box, Buffer.from(secretPlain, "utf8"), passwordGrantContext("w1", req.id), PASSWORD_SEAL_INFO);
    const at = Math.floor(Date.now() / 1000);
    const baseGrant = {
      v: 1,
      ws: "w1",
      request: req.id,
      mode: "env",
      hosts: [],
      scope: "once",
      exp: at + 300,
      provider: "bitwarden",
      matchedName: "GitHub Deploy Token (Work)",
      secret: sealed,
      at,
    };
    const goodGrant = alice.signObj(baseGrant, PASSWORD_TAG.grant);
    const wrongTagGrant = alice.signObj(baseGrant, "stillfail-vault-grant/1");

    assert.equal((await ask(viewerConn, "POST", "/passwords/grants", {}, goodGrant)).status, 403, "read-only viewer rejected");
    assert.equal((await ask(bobConn, "POST", "/passwords/grants", {}, goodGrant)).status, 409, "non-owner rejected");
    assert.equal((await ask(otherWsConn, "POST", "/passwords/grants", {}, goodGrant)).status, 409, "cross-ws rejected");
    assert.equal((await ask(aliceConn, "POST", "/passwords/grants", {}, wrongTagGrant)).status, 409, "wrong tag rejected");

    // 5. Valid grant from alice succeeds and emits granted SSE event
    const grantRes = await ask(aliceConn, "POST", "/passwords/grants", {}, goodGrant);
    assert.equal(grantRes.status, 200, grantRes.text);
    assert.equal(grantRes.json.ok, true);
    await given("password-request granted SSE event", () => pwEvents.some((e) => e.id === req.id && e.status === "granted"), station.err);

    // 6. MCP password_run executes real shell command with env injection + output scrubbing + single-use expiry
    const runRes = await mcpCall(mcpPort, sessionToken, 3, "tools/call", {
      name: "password_run",
      arguments: {
        grant: req.id,
        command: 'printf "len=%d raw=%s" "${#GH_TOKEN}" "$GH_TOKEN"',
      },
    });
    assert.equal(runRes.status, 200);
    assert.ok(!runRes.json.result.isError, runRes.raw);
    const runText = runRes.json.result.content[0].text as string;
    assert.match(runText, /len=32/);
    assert.match(runText, /\[已隐藏\]/);
    assert.ok(!runText.includes("ghp_e2e_secret_token_value_12345"), "secret must be scrubbed");

    const runAgain = await mcpCall(mcpPort, sessionToken, 4, "tools/call", {
      name: "password_run",
      arguments: { grant: req.id, command: "echo again" },
    });
    assert.equal(runAgain.json.result.isError, true);
    assert.match(runAgain.json.result.content[0].text, /no active password grant/);

    // 7. Denial flow
    const askDenyRes = await mcpCall(mcpPort, sessionToken, 5, "tools/call", {
      name: "password_use",
      arguments: { uri: "https://stripe.com", reason: "check invoice", mode: "proxy", hosts: ["api.stripe.com"] },
    });
    const denyReqId = JSON.parse(askDenyRes.json.result.content[0].text).request as string;
    const denyBody = alice.signObj({ v: 1, ws: "w1", request: denyReqId, reason: "wrong account", at }, PASSWORD_TAG.deny);
    const denyHttp = await ask(aliceConn, "POST", "/passwords/denials", {}, denyBody);
    assert.equal(denyHttp.status, 200, denyHttp.text);
    await given("password-request denied SSE event", () => pwEvents.some((e) => e.id === denyReqId && e.status === "denied"), station.err);

    // 8. Cancel flow
    const askCancelRes = await mcpCall(mcpPort, sessionToken, 6, "tools/call", {
      name: "password_use",
      arguments: { name: "NPM", reason: "publish", mode: "env" },
    });
    const cancelReqId = JSON.parse(askCancelRes.json.result.content[0].text).request as string;
    const cancelMcp = await mcpCall(mcpPort, sessionToken, 7, "tools/call", {
      name: "password_cancel",
      arguments: { request: cancelReqId },
    });
    assert.ok(!cancelMcp.json.result.isError, cancelMcp.raw);
    assert.equal(JSON.parse(cancelMcp.json.result.content[0].text).status, "withdrawn");
    await given("password-request withdrawn SSE event", () => pwEvents.some((e) => e.id === cancelReqId && e.status === "withdrawn"), station.err);

    // 9. History contains granted (with uses), denied, withdrawn
    const finalReqs = await ask(aliceConn, "GET", "/passwords/requests");
    assert.equal(finalReqs.status, 200);
    assert.equal(finalReqs.json.requests.length, 0);
    const hGranted = finalReqs.json.history.find((h: any) => h.id === req.id);
    assert.ok(hGranted && hGranted.status === "granted" && hGranted.uses.length === 1 && hGranted.uses[0].host === "environment");
    assert.equal(finalReqs.json.history.find((h: any) => h.id === denyReqId)?.status, "denied");
    assert.equal(finalReqs.json.history.find((h: any) => h.id === cancelReqId)?.status, "withdrawn");

    // 10. File mode + archive revocation
    const askFileRes = await mcpCall(mcpPort, sessionToken, 8, "tools/call", {
      name: "password_use",
      arguments: { name: "TLS Cert", kind: "token", reason: "mount cert", mode: "file" },
    });
    const fileReqId = JSON.parse(askFileRes.json.result.content[0].text).request as string;
    const fileList = await ask(aliceConn, "GET", "/passwords/requests");
    const fileReq = fileList.json.requests.find((r: any) => r.id === fileReqId);
    const fileSealed = seal(
      fileReq.box,
      Buffer.from(JSON.stringify({ kind: "token", name: "TLS Cert", provider: "typed", fields: { value: "line1-cert-value\nline2-ok!" } }), "utf8"),
      passwordGrantContext("w1", fileReqId),
      PASSWORD_SEAL_INFO,
    );
    const fileGrant = alice.signObj(
      { v: 1, ws: "w1", request: fileReqId, mode: "file", hosts: [], scope: "hour", exp: at + 3600, provider: "typed", matchedName: "TLS Cert", secret: fileSealed, at },
      PASSWORD_TAG.grant,
    );
    assert.equal((await ask(aliceConn, "POST", "/passwords/grants", {}, fileGrant)).status, 200);
    const fileRun = await mcpCall(mcpPort, sessionToken, 9, "tools/call", {
      name: "password_run",
      arguments: { grant: fileReqId, command: 'wc -c < "$STILLFAIL_SECRET" && case "$(cat "$STILLFAIL_SECRET")" in *line2-ok!*) echo FILE_EXACT_OK;; esac' },
    });
    assert.ok(!fileRun.json.result.isError, fileRun.raw);
    assert.match(fileRun.json.result.content[0].text, /26/);
    assert.match(fileRun.json.result.content[0].text, /FILE_EXACT_OK/);

    // Archive session -> revokes hour grant immediately AND rejects subsequent password_run (P2-5)
    assert.equal((await ask(aliceConn, "POST", `/sessions/${encodeURIComponent(sessionKey)}/archive`)).status, 200);
    const postArchiveRun = await mcpCall(mcpPort, sessionToken, 10, "tools/call", {
      name: "password_run",
      arguments: { grant: fileReqId, command: "echo should-not-run" },
    });
    assert.equal(postArchiveRun.status, 401, `archived session must be refused: ${postArchiveRun.raw}`);

    // 11. P1-1 & Round-2 (#2): Real waiting agent automatically wakes up and receives approval notice via
    // session-only InboxNotices (NOT persisted into shared chat history `entries`)
    const { readdirSync, readFileSync: readFs } = await import("node:fs");
    const wakeSession = await ask(aliceConn, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Wakeup E2E" });
    assert.equal(wakeSession.status, 200, wakeSession.text);
    const wakeKey = wakeSession.json.key as string;
    const wakeDb = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const wakeToken = (wakeDb.prepare("SELECT token FROM sessions WHERE key = ?").get(wakeKey) as { token: string }).token;
    wakeDb.close();
    const wakeAsk = await mcpCall(mcpPort, wakeToken, 11, "tools/call", {
      name: "password_use",
      arguments: { name: "Wakeup Token", kind: "token", reason: "verify auto wakeup", mode: "env" },
    });
    assert.ok(!wakeAsk.json.result.isError, wakeAsk.raw);
    const wakeReqId = JSON.parse(wakeAsk.json.result.content[0].text).request as string;
    const wakeList = await ask(aliceConn, "GET", "/passwords/requests");
    const wakeReq = wakeList.json.requests.find((r: any) => r.id === wakeReqId);
    const wakeSealed = seal(
      wakeReq.box,
      Buffer.from(JSON.stringify({ kind: "token", name: "Wakeup Token", provider: "typed", fields: { value: "tok_wakeup_ok" } }), "utf8"),
      passwordGrantContext("w1", wakeReqId),
      PASSWORD_SEAL_INFO,
    );
    const wakeGrant = alice.signObj(
      { v: 1, ws: "w1", request: wakeReqId, mode: "env", hosts: [], scope: "once", exp: at + 300, provider: "typed", matchedName: "Wakeup Token", secret: wakeSealed, at },
      PASSWORD_TAG.grant,
    );
    assert.equal((await ask(aliceConn, "POST", "/passwords/grants", {}, wakeGrant)).status, 200);
    // Verify the station automatically delivered the session-only notice to the waiting agent
    const wakePrompt = await given(
      "waiting agent automatically woken with session-only approval notice",
      () => {
        for (const name of readdirSync(fakeOut)) {
          if (!name.startsWith("prompt-") || !name.endsWith(".json")) continue;
          const body = readFs(join(fakeOut, name), "utf8");
          if (body.includes(wakeReqId)) return body;
        }
        return null;
      },
      station.err,
    );
    assert.ok(wakePrompt.includes(wakeReqId), wakePrompt);
    // Verify ZERO approval notices were persisted to chat DB `entries`
    const wakeCheckDb = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const wakeEntries = wakeCheckDb.prepare("SELECT text FROM entries WHERE text LIKE ?").all(`%${wakeReqId}%`) as { text: string }[];
    wakeCheckDb.close();
    assert.equal(wakeEntries.length, 0, `approval notice must NOT be written to chat entries: ${JSON.stringify(wakeEntries)}`);

    aliceConn.close(0, "done");
    bobConn.close(0, "done");
    viewerConn.close(0, "done");
    otherWsConn.close(0, "done");
    await drainEvents.catch(() => {});
  } finally {
    await aliceEp.close();
    await bobEp.close();
    await viewerEp.close();
    await otherWsEp.close();
    await station.stop();
  }
});

test("host_passwords E2E (#2/#3/#4/#5/#6/#7): real once-grant SSE approval, Ed25519+OpenSSH RSA SSH_AUTH_SOCK, session-only notice (no entries leak), proxy omits hidden, NUL & <4B checks", { skip, timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { readdirSync, readFileSync } = await import("node:fs");
  const { createPublicKey, verify } = await import("node:crypto");
  const { grantKeys, signJwt } = makeJwtSigner();
  const alice = makeDevice("u_alice", "alice@example.com", "Alice Mac");

  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [],
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const aliceEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const genesisBody = {
    owner: alice.sub,
    origins: ["https://app.still.fail"],
    rp_id: "app.still.fail",
    cloud_keys: grantKeys,
    members: [{ sub: alice.sub, email: alice.email, role: "owner" }],
    devices: [{ id: aliceEp.id(), sub: alice.sub, kind: "app", label: alice.label, sign_key: alice.key }],
    passkeys: [],
    stations: [{ key: a.id, name: "a" }],
    gateways: [],
  };
  const baseGenesis = { v: 1, ws: "w1", seq: 0, prev: null, at: 1000, kind: "genesis", body: genesisBody } as Omit<Entry, "sig">;
  const genesisEntry = { ...baseGenesis, sig: { key: alice.key, alg: "Ed25519" as const, sig: alice.signRaw(lockBytes(entryHash(baseGenesis as Entry))) } };
  genesis(genesisEntry as Entry);
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries: [genesisEntry] }));

  // Generate throwaway OpenSSH Ed25519 and OpenSSH RSA private keys for real SSH agent E2E (#5)
  const keyPath = join(a.data, "test_ed25519");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "pion-e2e@example", "-f", keyPath]);
  const sshPem = readFileSync(keyPath, "utf8");
  const sshPubB64 = readFileSync(`${keyPath}.pub`, "utf8").trim().split(/\s+/)[1]!;

  const rsaKeyPath = join(a.data, "test_rsa");
  execFileSync("ssh-keygen", ["-q", "-t", "rsa", "-b", "2048", "-N", "", "-C", "pion-rsa-e2e@example", "-f", rsaKeyPath]);
  const rsaPem = readFileSync(rsaKeyPath, "utf8");
  const rsaPubB64 = readFileSync(`${rsaKeyPath}.pub`, "utf8").trim().split(/\s+/)[1]!;
  const rsaPemPub = execFileSync("ssh-keygen", ["-e", "-m", "PKCS8", "-f", `${rsaKeyPath}.pub`], { encoding: "utf8" });
  const rsaPublicKey = createPublicKey(rsaPemPub);

  const sshFakeOut = fresh("out-ssh");
  const station = await launch(a.data, a.app, {
    PATH: `${binOf("r-reply")}:${process.env.PATH ?? ""}`,
    FAKE_OUT: sshFakeOut,
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });

  try {
    const meshPort = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const mcpPort = await given("mcp port", () => {
      const m = readJson(join(a.data, "run", "mcp.json"));
      if (typeof m?.port === "number" && m.port > 0) return m.port as number;
      const ports = readJson(join(a.data, "run", "ports.json"));
      if (typeof ports?.mcp === "number" && ports.mcp > 0) return ports.mcp as number;
      return null;
    }, station.err);

    const res = await openAdminConn(aliceEp, a.id, `127.0.0.1:${meshPort}`, signJwt("w1", aliceEp.id(), alice.sub, alice.email, "owner"));
    assert.equal(res.helloReply?.ok, true);
    const aliceConn = res.conn;

    // Subscribe to live SSE events so grants follow the real approval path (pending SSE -> GET -> POST once grant -> granted SSE)
    const evStream = await aliceConn.openBi();
    await writeLine(evStream, { method: "GET", path: "/admin/api/events", headers: {} });
    await evStream.finish();
    const evReader = new LineReader(evStream);
    const evHead = await evReader.line();
    assert.equal(evHead.status, 200, `events head: ${JSON.stringify(evHead)}`);
    const sseEvents: { event: string; data: any }[] = [];
    let sseBuf = "";
    const drainSse = (async () => {
      for (;;) {
        const chunk = await evReader.chunk();
        if (chunk === null) break;
        sseBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = sseBuf.indexOf("\n\n")) >= 0) {
          const frame = sseBuf.slice(0, idx);
          sseBuf = sseBuf.slice(idx + 2);
          const evLine = frame.split("\n").find((l) => l.startsWith("event:"));
          const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
          if (evLine && dataLine) {
            try {
              sseEvents.push({ event: evLine.slice(6).trim(), data: JSON.parse(dataLine.slice(5).trim()) });
            } catch {}
          }
        }
      }
    })().catch(() => {});

    const made = await ask(aliceConn, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "SSH & Custom Fields E2E" });
    assert.equal(made.status, 200, made.text);
    const sessionKey = made.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const sessionToken = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey) as { token: string }).token;
    db.close();

    const at = Math.floor(Date.now() / 1000);
    let rpcId = 100;
    const approveOnce = async (
      askArgs: Record<string, unknown>,
      mode: string,
      hosts: string[],
      secretObj: Record<string, unknown>,
      matchedName: string,
    ) => {
      const askRes = await mcpCall(mcpPort, sessionToken, rpcId++, "tools/call", { name: "password_use", arguments: askArgs });
      assert.ok(!askRes.json.result.isError, askRes.raw);
      const reqId = JSON.parse(askRes.json.result.content[0].text).request as string;
      await given(`SSE pending for ${reqId}`, () => sseEvents.some((e) => e.event === "password-request" && e.data?.id === reqId && e.data?.status === "pending"), station.err);
      const list = await ask(aliceConn, "GET", "/passwords/requests");
      const req = list.json.requests.find((r: any) => r.id === reqId);
      assert.ok(req, `pending request ${reqId} missing from GET /passwords/requests`);
      const sealed = seal(req.box, Buffer.from(JSON.stringify(secretObj), "utf8"), passwordGrantContext("w1", reqId), PASSWORD_SEAL_INFO);
      const g = alice.signObj(
        { v: 1, ws: "w1", request: reqId, mode, hosts, scope: "once", exp: at + 3600, provider: "bitwarden", matchedName, secret: sealed, at },
        PASSWORD_TAG.grant,
      );
      const gRes = await ask(aliceConn, "POST", "/passwords/grants", {}, g);
      assert.equal(gRes.status, 200, gRes.text);
      await given(`SSE granted for ${reqId}`, () => sseEvents.some((e) => e.event === "password-request" && e.data?.id === reqId && e.data?.status === "granted"), station.err);
      return reqId;
    };

    // 1a. (#5 + #2 + #6 + #7) End-to-end Pion SSH password_run (Ed25519, real once-grant):
    // live SSH_AUTH_SOCK lists key + signs challenge, visible fields exported, hidden field NOT exported,
    // approval notice delivered ONLY via session InboxNotices (zero plaintext in chat DB `entries`).
    const sshReqId = await approveOnce(
      { name: "Prod Bastion", uri: "ssh://deploy@prod.example.com", kind: "ssh_key", reason: "check uptime", mode: "ssh" },
      "ssh",
      [],
      {
        kind: "ssh_key",
        name: "Prod Bastion",
        provider: "bitwarden",
        fields: {
          private_key: sshPem,
          custom: JSON.stringify([
            { name: "Host\r\nAlias\u2028X", value: "bastion-field.internal\nExtra\u2029Line", hidden: false },
            { name: "Port", value: "2222", hidden: false },
            { name: "OTP Seed", value: "JBSWY3DPEHPK3PXP", hidden: true },
          ]),
        },
      },
      "Prod Bastion",
    );
    const sshCmd = [
      'python3 -c \'import base64, os, socket, struct',
      'sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
      'sock.connect(os.environ["SSH_AUTH_SOCK"])',
      'def xchg(payload):',
      '  sock.sendall(struct.pack(">I", len(payload)) + payload)',
      '  n = struct.unpack(">I", sock.recv(4))[0]',
      '  buf = b""',
      '  while len(buf) < n: buf += sock.recv(n - len(buf))',
      '  return buf',
      'r = xchg(b"\\x0b")',
      'assert r[0] == 12, r',
      'count = struct.unpack(">I", r[1:5])[0]',
      'assert count == 1, count',
      'klen = struct.unpack(">I", r[5:9])[0]',
      'blob = r[9:9+klen]',
      'print("PUB=" + base64.b64encode(blob).decode())',
      'data = b"pion-ssh-sign-challenge"',
      'sig = xchg(b"\\x0d" + struct.pack(">I", len(blob)) + blob + struct.pack(">I", len(data)) + data + struct.pack(">I", 0))',
      'assert sig[0] == 14, sig',
      'print("SIGN_OK=1")',
      'print("HOST=" + os.environ.get("STILLFAIL_FIELD_HOST_ALIAS_X", "UNSET").splitlines()[0])',
      'print("PORT=" + os.environ.get("STILLFAIL_FIELD_PORT", "UNSET"))',
      'print("OTP=" + os.environ.get("STILLFAIL_FIELD_OTP_SEED", "UNSET"))\'',
    ].join("\n");
    const sshRun = await mcpCall(mcpPort, sessionToken, rpcId++, "tools/call", {
      name: "password_run",
      arguments: { grant: sshReqId, command: sshCmd },
    });
    assert.ok(!sshRun.json.result.isError, `Pion SSH password_run failed: ${sshRun.raw}`);
    const sshOut = sshRun.json.result.content[0].text as string;
    assert.ok(sshOut.includes(`PUB=${sshPubB64}`), `expected matching ed25519 pubkey in SSH_AUTH_SOCK output:\n${sshOut}`);
    assert.match(sshOut, /SIGN_OK=1/);
    assert.match(sshOut, /HOST=bastion-field\.internal/);
    assert.match(sshOut, /PORT=2222/);
    assert.match(sshOut, /OTP=UNSET/, "ssh grant must NOT export hidden custom fields");

    // Once-grant is single-use: second password_run on sshReqId MUST fail
    const sshReuse = await mcpCall(mcpPort, sessionToken, rpcId++, "tools/call", {
      name: "password_run",
      arguments: { grant: sshReqId, command: "echo should-not-reuse" },
    });
    assert.equal(sshReuse.json.result.isError, true, `once grant must not be reusable: ${sshReuse.raw}`);

    // Verify agent received folded session notice via InboxNotices AND chat DB `entries` has ZERO field values (#2/#6/#7)
    const deliveredNotice = await given(
      "agent received session-only SSH approval notice",
      () => {
        for (const name of readdirSync(sshFakeOut)) {
          if (!name.startsWith("prompt-") || !name.endsWith(".json")) continue;
          const body = readFileSync(join(sshFakeOut, name), "utf8");
          if (body.includes(sshReqId)) return body;
        }
        return null;
      },
      station.err,
    );
    assert.match(deliveredNotice, /Field Host Alias X \(STILLFAIL_FIELD_HOST_ALIAS_X\): bastion-field\.internal Extra Line/);
    assert.match(deliveredNotice, /Field Port \(STILLFAIL_FIELD_PORT\): 2222/);
    assert.ok(!deliveredNotice.includes("\u2028") && !deliveredNotice.includes("\u2029"), "U+2028/U+2029 folded in notice");
    assert.ok(!deliveredNotice.includes("OTP Seed") && !deliveredNotice.includes("JBSWY3DPEHPK3PXP"), "hidden field absent from SSH notice");

    const noticeDb = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const leakedEntries = noticeDb.prepare(
      "SELECT text FROM entries WHERE text LIKE ? OR text LIKE ? OR text LIKE ? OR text LIKE ? OR text LIKE ? OR text LIKE ?",
    ).all(`%${sshReqId}%`, "%bastion-field.internal%", "%Extra%", "%2222%", "%STILLFAIL_FIELD_%", "%JBSWY3DPEHPK3PXP%") as { text: string }[];
    noticeDb.close();
    assert.equal(leakedEntries.length, 0, `#2: chat DB entries must NOT contain any grant or field values: ${JSON.stringify(leakedEntries)}`);

    // 1b. (#5 & R4 #1) End-to-end Pion OpenSSH RSA key password_run via real once-grant approval:
    // verifies audited rsa-sha2-256 (flags=2) passes crypto verification, while rsa-sha2-512 (flags=4, 6)
    // and legacy SHA-1 (flags=0) both fail closed with SSH_AGENT_FAILURE (5).
    const rsaReqId = await approveOnce(
      { name: "Legacy RSA Bastion", uri: "ssh://ops@rsa.example.com", kind: "ssh_key", reason: "rsa sign check", mode: "ssh" },
      "ssh",
      [],
      {
        kind: "ssh_key",
        name: "Legacy RSA Bastion",
        provider: "bitwarden",
        fields: { private_key: rsaPem },
      },
      "Legacy RSA Bastion",
    );
    const rsaChallenge = "pion-openssh-rsa-challenge";
    const rsaCmd = [
      'python3 -c \'import base64, os, socket, struct',
      'sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
      'sock.connect(os.environ["SSH_AUTH_SOCK"])',
      'def xchg(payload):',
      '  sock.sendall(struct.pack(">I", len(payload)) + payload)',
      '  n = struct.unpack(">I", sock.recv(4))[0]',
      '  buf = b""',
      '  while len(buf) < n: buf += sock.recv(n - len(buf))',
      '  return buf',
      'r = xchg(b"\\x0b")',
      'assert r[0] == 12, r',
      'klen = struct.unpack(">I", r[5:9])[0]',
      'blob = r[9:9+klen]',
      'print("RSAPUB=" + base64.b64encode(blob).decode())',
      `data = b"${rsaChallenge}"`,
      'def sign_flags(flags):',
      '  return xchg(b"\\x0d" + struct.pack(">I", len(blob)) + blob + struct.pack(">I", len(data)) + data + struct.pack(">I", flags))',
      'sig = sign_flags(2)',
      'assert sig[0] == 14, sig',
      'sblen = struct.unpack(">I", sig[1:5])[0]',
      'sb = sig[5:5+sblen]',
      'alen = struct.unpack(">I", sb[0:4])[0]',
      'alg = sb[4:4+alen].decode()',
      'rawlen = struct.unpack(">I", sb[4+alen:8+alen])[0]',
      'rawsig = sb[8+alen:8+alen+rawlen]',
      'print("RSAALG256=" + alg)',
      'print("RSASIG256=" + base64.b64encode(rawsig).decode())',
      'for tag, flags in [("512", 4), ("BOTH", 6), ("SHA1", 0)]:',
      '  print(f"FAIL{tag}=" + str(sign_flags(flags)[0]))\'',
    ].join("\n");
    const rsaRun = await mcpCall(mcpPort, sessionToken, rpcId++, "tools/call", {
      name: "password_run",
      arguments: { grant: rsaReqId, command: rsaCmd },
    });
    assert.ok(!rsaRun.json.result.isError, `Pion OpenSSH RSA password_run failed: ${rsaRun.raw}`);
    const rsaOut = rsaRun.json.result.content[0].text as string;
    assert.ok(rsaOut.includes(`RSAPUB=${rsaPubB64}`), `expected matching RSA pubkey:\n${rsaOut}`);
    assert.match(rsaOut, /RSAALG256=rsa-sha2-256/);
    assert.match(rsaOut, /FAIL512=5/);
    assert.match(rsaOut, /FAILBOTH=5/);
    assert.match(rsaOut, /FAILSHA1=5/);
    assert.ok(
      rsaOut.includes("-o PubkeyAcceptedAlgorithms=rsa-sha2-256"),
      `expected rsa-sha2-256 retry hint when agent refuses rsa-sha2-512:\n${rsaOut}`,
    );
    assert.ok(
      rsaOut.includes("a new approval is needed because this one-time grant was used"),
      `expected one-time grant re-approval hint:\n${rsaOut}`,
    );
    assert.ok(!sshOut.includes("rsa-sha2-512"), `Ed25519 run must not emit rsa-sha2-512 hint:\n${sshOut}`);
    const rsaSig256Match = rsaOut.match(/RSASIG256=([A-Za-z0-9+/=]+)/);
    assert.ok(rsaSig256Match, `missing RSASIG256 in:\n${rsaOut}`);
    assert.equal(
      verify("sha256", Buffer.from(rsaChallenge, "utf8"), rsaPublicKey, Buffer.from(rsaSig256Match[1]!, "base64")),
      true,
      "OpenSSH RSA rsa-sha2-256 signature must cryptographically verify against public key",
    );

    // 2. (#2) Proxy grant omits hidden custom fields
    const proxyReqId = await approveOnce(
      { name: "Proxy Key", reason: "call api", mode: "proxy", hosts: ["api.example.com"] },
      "proxy",
      ["api.example.com"],
      {
        kind: "token",
        name: "Proxy Key",
        provider: "bitwarden",
        fields: {
          value: "tok_proxy_e2e_1234",
          custom: JSON.stringify([
            { name: "Org", value: "acme", hidden: false },
            { name: "OTP Seed", value: "JBSWY3DPEHPK3PXP", hidden: true },
          ]),
        },
      },
      "Proxy Key",
    );
    const proxyRun = await mcpCall(mcpPort, sessionToken, rpcId++, "tools/call", {
      name: "password_run",
      arguments: { grant: proxyReqId, command: 'printf "org=%s|otp=%s" "$STILLFAIL_FIELD_ORG" "${STILLFAIL_FIELD_OTP_SEED:-UNSET}"' },
    });
    assert.ok(!proxyRun.json.result.isError, proxyRun.raw);
    const proxyOut = proxyRun.json.result.content[0].text as string;
    assert.match(proxyOut, /org=acme/);
    assert.match(proxyOut, /otp=UNSET/, "proxy grant must NOT export hidden fields");

    // 3. (#4) Env grant exports >=4B hidden (scrubbed) and omits <4B hidden
    const envReqId = await approveOnce(
      { name: "Env Key", reason: "run script", mode: "env" },
      "env",
      [],
      {
        kind: "token",
        name: "Env Key",
        provider: "bitwarden",
        fields: {
          value: "tok_env_e2e_1234",
          custom: JSON.stringify([
            { name: "OTP Seed", value: "JBSWY3DPEHPK3PXP", hidden: true },
            { name: "Short Pin", value: "123", hidden: true },
          ]),
        },
      },
      "Env Key",
    );
    const envRun = await mcpCall(mcpPort, sessionToken, rpcId++, "tools/call", {
      name: "password_run",
      arguments: { grant: envReqId, command: 'printf "otp_len=%d|otp=%s|pin=%s" "${#STILLFAIL_FIELD_OTP_SEED}" "$STILLFAIL_FIELD_OTP_SEED" "${STILLFAIL_FIELD_SHORT_PIN:-UNSET}"' },
    });
    assert.ok(!envRun.json.result.isError, envRun.raw);
    const envOut = envRun.json.result.content[0].text as string;
    assert.match(envOut, /otp_len=16/);
    assert.match(envOut, /otp=\[已隐藏\]/);
    assert.ok(!envOut.includes("JBSWY3DPEHPK3PXP"), "hidden field scrubbed");
    assert.match(envOut, /pin=UNSET/, "<4B hidden field must NOT be exported");

    // 4. (#3) NUL byte in field value rejected at Pion process boundary, naming ONLY env key, NEVER value
    const nulReqId = await approveOnce(
      { name: "Nul Key", reason: "test nul", mode: "env" },
      "env",
      [],
      {
        kind: "token",
        name: "Nul Key",
        provider: "bitwarden",
        fields: {
          value: "tok_nul_e2e_1234",
          custom: JSON.stringify([{ name: "Bad Nul", value: "SECRET_BEFORE\0SECRET_AFTER", hidden: true }]),
        },
      },
      "Nul Key",
    );
    const nulRun = await mcpCall(mcpPort, sessionToken, rpcId++, "tools/call", {
      name: "password_run",
      arguments: { grant: nulReqId, command: "echo should-not-run" },
    });
    assert.equal(nulRun.json.result.isError, true, `expected NUL error: ${nulRun.raw}`);
    const nulErr = nulRun.json.result.content[0].text as string;
    assert.match(nulErr, /STILLFAIL_FIELD_BAD_NUL/);
    assert.match(nulErr, /NUL/);
    assert.ok(!nulErr.includes("SECRET_BEFORE") && !nulErr.includes("SECRET_AFTER"), `Pion NUL error leaked value: ${nulErr}`);

    // 5. (#3) NUL byte in command rejected at Pion boundary without leaking command payload
    const cmdNulReqId = await approveOnce(
      { name: "Cmd Nul Key", reason: "test cmd nul", mode: "env" },
      "env",
      [],
      { kind: "token", name: "Cmd Nul Key", provider: "bitwarden", fields: { value: "tok_cmd_nul_1234" } },
      "Cmd Nul Key",
    );
    const cmdNulRun = await mcpCall(mcpPort, sessionToken, rpcId++, "tools/call", {
      name: "password_run",
      arguments: { grant: cmdNulReqId, command: "echo SECRET_CMD_BEFORE\0SECRET_CMD_AFTER" },
    });
    assert.equal(cmdNulRun.json.result.isError, true, `expected command NUL error: ${cmdNulRun.raw}`);
    const cmdNulErr = cmdNulRun.json.result.content[0].text as string;
    assert.equal(cmdNulErr, "grant and command are required");
    assert.ok(!cmdNulErr.includes("SECRET_CMD_BEFORE") && !cmdNulErr.includes("SECRET_CMD_AFTER"), `command NUL error leaked payload: ${cmdNulErr}`);

    aliceConn.close(0, "done");
    await drainSse.catch(() => {});
  } finally {
    await aliceEp.close();
    await station.stop();
  }
});
