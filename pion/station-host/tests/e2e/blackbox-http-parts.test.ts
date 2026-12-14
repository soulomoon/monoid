// Black-box HTTP member-door parity tests (Batch 10): POST /batch & route dispatch
// (corresponds to station/test/parts.test.ts: POST /batch multi-subrequest execution, unknown
// route 404 inside batch, viewer write refusal vs allowed read/own-mark, validation & workspace isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /batch dispatches sub-requests, enforces RBAC, validation & cross-workspace isolation", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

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

    // Create a w1 session so batch sub-requests can verify cross-workspace isolation.
    const created = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Batch Target" });
    assert.equal(created.status, 200, created.text);
    const key = created.json.key as string;
    const ek = encodeURIComponent(key);

    // 1. Validation: bad JSON, non-array gets, or >64 gets -> 400.
    assert.equal((await ask(homeOwner, "POST", "/batch", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/batch", { gets: "nope" })).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/batch", { gets: Array.from({ length: 65 }, () => "/status") })).status, 400);

    // 2. Owner batch: valid reader-backed GET succeeds, unsupported route yields 400 inside answers.
    const bOwner = await ask(homeOwner, "POST", "/batch", {
      gets: [`/sessions/${ek}`, "/no-such-part-route"],
    });
    assert.equal(bOwner.status, 200, bOwner.text);
    const resOwner = bOwner.json?.answers;
    assert.ok(Array.isArray(resOwner) && resOwner.length === 2, bOwner.text);
    assert.equal(resOwner[0].status, 200, bOwner.text);
    assert.equal(resOwner[1].status, 400, bOwner.text);

    // 3. Viewer is allowed read-only POST /batch (READS).
    const bViewer = await ask(homeViewer, "POST", "/batch", {
      gets: [`/sessions/${ek}`],
    });
    assert.equal(bViewer.status, 200, bViewer.text);
    const resViewer = bViewer.json?.answers;
    assert.ok(Array.isArray(resViewer) && resViewer.length === 1, bViewer.text);
    assert.equal(resViewer[0].status, 200, bViewer.text);

    // 4. Cross-workspace isolation inside batch: w2 owner gets 404 for w1's session.
    const bJoined = await ask(joinedOwner, "POST", "/batch", {
      gets: [`/sessions/${ek}`],
    });
    assert.equal(bJoined.status, 200, bJoined.text);
    const resJoined = bJoined.json?.answers;
    assert.ok(Array.isArray(resJoined) && resJoined.length === 1, bJoined.text);
    assert.equal(resJoined[0].status, 404, bJoined.text);

    // 5. Subsystem overview composition (unique top-level keys, both profiles & connects present) & viewer read/write gating + agents' /mcp door tools/list & unknown tool refusal.
    const ov = await ask(homeViewer, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    const topKeys: string[] = [];
    {
      const src = ov.text.trim();
      let depth = 0, i = 0;
      while (i < src.length) {
        const ch = src[i]!;
        if (ch === '"') {
          let j = i + 1, key = "";
          while (j < src.length && src[j] !== '"') {
            if (src[j] === "\\") { key += src[j + 1] ?? ""; j += 2; continue; }
            key += src[j]; j++;
          }
          let k = j + 1;
          while (k < src.length && /\s/.test(src[k]!)) k++;
          if (depth === 1 && src[k] === ":") topKeys.push(key);
          i = j + 1;
          continue;
        }
        if (ch === "{" || ch === "[") depth++;
        else if (ch === "}" || ch === "]") depth--;
        i++;
      }
    }
    assert.equal(new Set(topKeys).size, topKeys.length, `GET /overview must not emit duplicate top-level keys: ${JSON.stringify(topKeys)}`);
    assert.ok(topKeys.includes("profiles"), `GET /overview missing profiles key: ${JSON.stringify(topKeys)}`);
    assert.ok(topKeys.includes("connects"), `GET /overview missing connects key: ${JSON.stringify(topKeys)}`);
    for (const flag of ["shareAllowAuto", "profileDisabledModels", "profileWithheld", "profileModelDelta"]) {
      assert.equal(ov.json?.[flag], true, flag);
    }
    assert.ok(Array.isArray(ov.json?.profiles), ov.text);
    assert.equal((await ask(homeViewer, "POST", "/sessions", { runtime: "claude", profile: "cc" })).status, 403);
    assert.equal((await ask(homeOwner, "GET", "/no-such-part-route")).status, 404);

    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const tok = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
    db.close();
    const mcpPort = await given("mcp port", () => readJson(join(a.data, "run", "mcp.json"))?.port ?? readJson(join(a.data, "run", "ports.json"))?.mcp ?? null, station.err) as number;
    const mcpCall = (id: number, method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolve, reject) => {
        const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
        const req = httpRequest({ host: "127.0.0.1", port: mcpPort, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
          let out = "";
          res.on("data", (d) => (out += d));
          res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } });
        });
        req.on("error", reject);
        req.end(payload);
      });
    const listed = await mcpCall(1, "tools/list");
    const names = (listed.result?.tools ?? []).map((t: any) => t.name as string);
    for (const reqTool of ["chat_post", "secret_list", "device_list", "job_list"]) {
      assert.ok(names.includes(reqTool), `${reqTool} missing in ${JSON.stringify(names)}`);
    }
    const badCall = await mcpCall(2, "tools/call", { name: "no_such_part_tool", arguments: {} });
    assert.ok(badCall.error || badCall.result?.isError, JSON.stringify(badCall));

    // 6. A part's own write a read-only member is allowed (its own read mark), the rest of its writes refused; the
    //    platform's answer to a path no part has stays 404 for a writer too.
    const tid = created.json.thread.id as number;
    const marked = await ask(homeViewer, "PUT", `/threads/${tid}/read`, { n: 0 });
    assert.equal(marked.status, 200, marked.text);
    assert.equal((await ask(homeViewer, "PUT", `/threads/${tid}/title`, { title: "No" })).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/no-such-part-route", {})).status, 404);

    // 7. A part's tool, listed, is called through the agents' door and answers as that part (the vault's list).
    const listedSecrets = await mcpCall(3, "tools/call", { name: "secret_list", arguments: {} });
    assert.ok(!listedSecrets.error && listedSecrets.result?.isError !== true, JSON.stringify(listedSecrets));
    assert.equal(typeof listedSecrets.result?.content?.[0]?.text, "string", JSON.stringify(listedSecrets));

    // 8. A tool offered only while its part says so (feedback, a stable station's): listed and known here...
    assert.ok(names.includes("feedback_send") && names.includes("feedback_reply"), `stable station offers feedback: ${JSON.stringify(names)}`);
    // ...and on the same station turned beta, neither listed nor called.
    await station.stop();
    const cfg = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    writeFileSync(join(a.data, "config.json"), JSON.stringify({ ...cfg, updateChannel: "beta" }));
    const beta = await launch(a.data, a.app, env);
    try {
      const betaCall = (id: number, method: string, params: Record<string, unknown> = {}) =>
        fetch(`http://127.0.0.1:${beta.door}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }).then((r) => r.json() as Promise<any>);
      const betaNames = ((await betaCall(4, "tools/list")).result?.tools ?? []).map((t: any) => t.name as string);
      assert.ok(betaNames.includes("chat_post"), JSON.stringify(betaNames));
      assert.ok(!betaNames.includes("feedback_send") && !betaNames.includes("feedback_reply"), `beta station offers no feedback: ${JSON.stringify(betaNames)}`);
      const refusedTool = await betaCall(5, "tools/call", { name: "feedback_send", arguments: {} });
      assert.match(String(refusedTool.error?.message ?? ""), /unknown tool/, JSON.stringify(refusedTool));
    } finally {
      await beta.stop();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
