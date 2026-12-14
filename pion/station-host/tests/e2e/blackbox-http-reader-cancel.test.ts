// Black-box HTTP member-door parity tests (Batch 9C): idempotency on reads vs writes & batch reads
// (corresponds to station/test/reader-cancel.test.ts: POST /changed/sessions under the same
// Idempotency-Key re-reads fresh state rather than caching stale read results, while POST /sessions
// under the same Idempotency-Key returns the exact same created session, and GET /threads/:id/entries
// returns fresh entries cleanly) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RUNTIME_KINDS } from "../../../../station/src/agents/runtime.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /changed/sessions re-reads under same Idempotency-Key while writes stay idempotent", { skip, timeout: 60000 }, async () => {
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
  const ep = await bound();
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);

    const ask = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
        ...extra,
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. POST /changed/sessions with an Idempotency-Key returns 0 sessions initially.
    const readKey = "idem-read-reuse-1";
    const before = await ask("POST", "/changed/sessions", { held: {} }, { "idempotency-key": readKey });
    assert.equal(before.status, 200, before.text);
    assert.deepEqual(before.json?.order, []);

    // 2. Create a session with its own write Idempotency-Key (retrying returns the same session).
    const writeKey = "idem-write-create-1";
    const s1 = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Fresh Read" }, { "idempotency-key": writeKey });
    assert.equal(s1.status, 200, s1.text);
    const s1Retry = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Fresh Read" }, { "idempotency-key": writeKey });
    assert.equal(s1Retry.status, 200, s1Retry.text);
    assert.equal(s1Retry.json?.key, s1.json?.key);

    // 3. Re-issuing POST /changed/sessions with the SAME readKey MUST re-read and see the new session!
    const after = await ask("POST", "/changed/sessions", { held: {} }, { "idempotency-key": readKey });
    assert.equal(after.status, 200, after.text);
    assert.deepEqual(after.json?.order, [s1.json.key]);

    // 4. GET /threads/:id/entries & GET /sessions/:key succeed cleanly.
    const tid = s1.json.thread.id as number;
    const skey = encodeURIComponent(s1.json.key as string);
    const entries = await ask("GET", `/threads/${tid}/entries`);
    assert.equal(entries.status, 200, entries.text);
    const sess = await ask("GET", `/sessions/${skey}`);
    assert.equal(sess.status, 200, sess.text);
    assert.equal(sess.json?.session?.key ?? sess.json?.key, s1.json.key);

    // 5. POST /batch content-type negotiation (vnd batch-lines+json, x-ndjson, whole json) + /nope 400 + same-key re-read.
    const batchBody = Buffer.from(JSON.stringify({ gets: [`/sessions/${skey}`, `/threads/${tid}/entries`, "/nope"] }));
    const rawBatch = (accept: string, extra: Record<string, string> = {}) =>
      adminRaw(owner.conn, "POST", "/batch", {
        "content-type": "application/json",
        "content-length": String(batchBody.length),
        "stillfail-lang": "en",
        accept,
        ...extra,
      }, batchBody);

    const vnd = await rawBatch("application/vnd.stillfail.batch-lines+json, application/json");
    assert.equal(vnd.status, 200, vnd.body.toString("utf8"));
    assert.equal(vnd.headers["content-type"], "application/vnd.stillfail.batch-lines+json");
    assert.equal(vnd.headers["cache-control"], "no-store");
    const vndLines = vnd.body.toString("utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
    assert.equal(vndLines.length, 3);
    assert.equal(vndLines[0].status, 200);
    assert.equal(vndLines[1].status, 200);
    assert.deepEqual(vndLines[2], { status: 400, body: { error: "not read in a batch: /nope", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } } });

    const ndjson = await rawBatch("application/x-ndjson, application/json");
    assert.equal(ndjson.status, 200);
    assert.equal(ndjson.headers["content-type"], "application/x-ndjson");
    assert.equal(ndjson.headers["cache-control"], "no-store");

    const whole = await rawBatch("application/json", { "idempotency-key": "batch-reread-key" });
    assert.equal(whole.status, 200);
    assert.equal(whole.headers["content-type"], "application/json");
    const wholeJson = JSON.parse(whole.body.toString("utf8"));
    assert.deepEqual(wholeJson.answers, vndLines);

    // Mutate title and re-issue POST /batch with the SAME idempotency-key: must re-read fresh title, never stale cache.
    assert.equal((await ask("PUT", `/threads/${tid}/title`, { title: "Updated Batch Title" })).status, 200);
    const whole2 = await rawBatch("application/json", { "idempotency-key": "batch-reread-key" });
    assert.equal(whole2.status, 200);
    assert.match(whole2.body.toString("utf8"), /Updated Batch Title/);

    // 6. Abrupt mid-batch disconnect (stream.reset(0)) cancels the stream without caching the Idempotency-Key or leaking member-door budget.
    const cancelKey = "batch-cancel-reset-1";
    const bigBatch = Buffer.from(JSON.stringify({ gets: Array.from({ length: 16 }, () => `/threads/${tid}/entries`) }));
    const abortStream = await owner.conn.openBi();
    await writeLine(abortStream, {
      method: "POST",
      path: "/admin/api/batch",
      headers: {
        "content-type": "application/json",
        "content-length": String(bigBatch.length),
        "stillfail-lang": "en",
        accept: "application/x-ndjson",
        "idempotency-key": cancelKey,
      },
    });
    await abortStream.write(bigBatch);
    await abortStream.finish();
    const abortReader = new LineReader(abortStream);
    const head = await abortReader.line();
    assert.equal(head.status, 200, JSON.stringify(head));
    // Abruptly reset the stream mid-batch.
    await abortStream.reset(0);

    // Retry with the same cancelKey succeeds cleanly (not poisoned by cancelled attempt, budget released).
    const retryAfterCancel = await adminRaw(owner.conn, "POST", "/batch", {
      "content-type": "application/json",
      "content-length": String(bigBatch.length),
      "stillfail-lang": "en",
      accept: "application/json",
      "idempotency-key": cancelKey,
    }, bigBatch);
    assert.equal(retryAfterCancel.status, 200, retryAfterCancel.body.toString("utf8"));
    const retryAnswers = JSON.parse(retryAfterCancel.body.toString("utf8")).answers;
    assert.equal(retryAnswers.length, 16);
    assert.ok(retryAnswers.every((x: any) => x.status === 200));
  } finally {
    await ep.close();
    await station.stop();
  }
});

test("blackbox HTTP: a batch line by line is said to a client from before as the whole batch is; a write and its keyed answer finish though its device let go; a read's refusal keeps the reader's code", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "hm", name: "Hermes", runtime: "hermes", home: "homes/hm", access: { kind: "openai-api", key: "sk-hm-fixture-key", baseUrl: "http://127.0.0.1:1/v1" }, models: ["hermes-3"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const modern = { "stillfail-runtimes": RUNTIME_KINDS.join(","), "stillfail-profile-services": "1" };
    const ask = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}), ...extra }, bytes);
      return { status: r.status, headers: r.headers, text: r.body.toString("utf8") };
    };
    const cc = JSON.parse((await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "C" }, modern)).text).key as string;
    const hm = JSON.parse((await ask("POST", "/sessions", { runtime: "hermes", profile: "hm", model: "hermes-3", title: "H" }, modern)).text).key as string;
    // Each line as the whole batch's answer, to a client from before: Hermes told to update (426), as a GET of it is.
    const gets = { gets: [`/sessions/${encodeURIComponent(cc)}`, `/sessions/${encodeURIComponent(hm)}`, "/nope"] };
    const linesOf = (text: string) => text.trimEnd().split("\n").map((l) => JSON.parse(l));
    const lines = await ask("POST", "/batch", gets, { accept: "application/x-ndjson" });
    assert.equal(lines.headers["content-type"], "application/x-ndjson");
    const said = linesOf(lines.text);
    assert.equal(said[0].status, 200);
    assert.equal(said[0].body.session.key, cc);
    assert.equal(said[1].status, 426, "a runtime it cannot read: told to update");
    assert.equal((await ask("GET", `/sessions/${encodeURIComponent(hm)}`)).status, 426, "as a GET of it is");
    assert.deepEqual(said[2], { status: 400, body: { error: "not read in a batch: /nope", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } } });
    const whole = await ask("POST", "/batch", gets, {});
    assert.equal(whole.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(whole.text).answers, said, "each line as the whole batch's answer");
    const now = linesOf((await ask("POST", "/batch", gets, { accept: "application/vnd.stillfail.batch-lines+json, application/json", ...modern })).text);
    assert.equal(now[1].status, 200);
    assert.equal(now[1].body.session.key, hm);

    // A keyed write whose device lets go of it at once: done once, its answer kept for the key.
    const key = "write-let-go-1";
    const body = Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Let go of" }));
    const stream = await owner.conn.openBi();
    await writeLine(stream, { method: "POST", path: "/admin/api/sessions", headers: { "content-type": "application/json", "content-length": String(body.length), "stillfail-lang": "en", "idempotency-key": key } });
    await stream.write(body);
    await stream.finish();
    await stream.reset(0);
    const retried = await given("the write done and answered under its key", async () => {
      const r = await ask("POST", "/sessions", JSON.parse(body.toString()), { "idempotency-key": key });
      return r.status === 200 ? JSON.parse(r.text) : null;
    }, station.err);
    const again = JSON.parse((await ask("POST", "/sessions", JSON.parse(body.toString()), { "idempotency-key": key })).text);
    assert.equal(again.key, retried.key);
    const titled = (JSON.parse((await ask("GET", "/sessions", undefined, modern)).text) as any[] | { sessions: any[] });
    const rows = Array.isArray(titled) ? titled : titled.sessions;
    assert.equal(rows.filter((r: any) => r.title === "Let go of").length, 1, "made once");

    // A read refused by its reader keeps the reader's code.
    const gone = await ask("GET", "/sessions/no-such-session");
    assert.equal(gone.status, 404, gone.text);
    const goneJson = JSON.parse(gone.text);
    assert.equal(typeof goneJson.error, "string");
    assert.deepEqual(goneJson.errorCode, { key: "station.refused.chat.gone" }, gone.text);
  } finally {
    await ep.close();
    await station.stop();
  }
});
