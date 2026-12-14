import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ClientMetricsView } from "../src/client-metrics-view.ts";
import { harness } from "./harness.ts";
import { digest, randomSecret } from "../src/auth.ts";
import { TELEMETRY_BATCHES_PER_MINUTE as BATCHES_PER_MINUTE } from "../src/limits.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

/** Google Cloud's Telemetry API as the tests see it: every request it got, and `until` one it got is so (what a Worker sends once its answer is out). */
function fakeGoogle(status = 200) {
  const got: { url: string; headers: Record<string, string>; body: any }[] = [];
  const waiting = new Set<() => void>();
  const answer = async (request: Request) => {
    got.push({ url: request.url, headers: Object.fromEntries(request.headers), body: JSON.parse(await request.text()) });
    for (const wake of waiting) wake();
    return new Response("{}", { status });
  };
  const until = async <T>(find: (g: typeof got) => T | undefined): Promise<T> => {
    for (;;) {
      const found = find(got);
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => {
        const wake = () => (waiting.delete(wake), resolve());
        waiting.add(wake);
      });
    }
  };
  return { got, answer, until };
}

/** A batch as sent, without the network and the project still.fail cloud puts on its resources (tracing.ts networkOf, toGoogle). */
const sent = (body: any, key = "resourceSpans") => ({
  ...body,
  [key]: body[key].map((r: any) => ({ ...r, resource: { ...r.resource, attributes: r.resource.attributes.filter((a: any) => !a.key.startsWith("stillfail.net.") && a.key !== "gcp.project_id") } })),
});

/** The spans' trace ids, in the order Google got them. */
const traces = (got: { body: any }[]) => got.map((g) => g.body.resourceSpans[0].scopeSpans[0].spans[0].traceId);

const batch = (name = "chat.open", spans = 1) => JSON.stringify({
  resourceSpans: [{
    resource: { attributes: [{ key: "service.name", value: { stringValue: "ember-web" } }] },
    scopeSpans: [{ scope: { name: "stillfail-core" }, spans: Array.from({ length: spans }, () => ({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", name, kind: 1, startTimeUnixNano: "1", endTimeUnixNano: "2" })) }],
  }],
});

const post = (h: Harness, body: string, headers: Record<string, string> = {}) =>
  h.fetch("/v1/telemetry/traces", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

async function enrolled(h: Harness) {
  const alice = h.as(await h.login("alice"));
  const workspace = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  const enrollment = (await (await alice("POST", `/v1/workspaces/${workspace}/enrollments`, { name: "willow" })).json()) as any;
  const station = await key();
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: enrollment.token, station: station.id, signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${station.id}`) }),
  });
  assert.equal(response.status, 200);
  return station;
}

/** A station's signed headers for `body`. */
async function signed(h: Harness, station: Awaited<ReturnType<typeof key>>, body: string, ts = h.now()) {
  const digest = createHash("sha256").update(body).digest("hex");
  return { "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`stillfail-station-telemetry-v1:${h.origin}:${station.id}:${ts}:${digest}`) };
}

test("a signed-in client's spans go on to Google Cloud as still.fail cloud's service account, filed under its project", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    const body = batch();
    const response = await post(h, body, { authorization: `Bearer ${tokens.access_token}` });
    assert.equal(response.status, 202);
    assert.equal(google.got.length, 1);
    assert.equal(google.got[0]!.url, "https://telemetry.googleapis.com/v1/traces");
    assert.equal(google.got[0]!.headers.authorization, "Bearer test-telemetry-token");
    assert.deepEqual(google.got[0]!.body.resourceSpans[0].resource.attributes.filter((a: any) => a.key === "gcp.project_id"), [{ key: "gcp.project_id", value: { stringValue: "stillfail-test" } }]);
    assert.deepEqual(sent(google.got[0]!.body), JSON.parse(body));

    // Nobody, or a token that is no good: nothing goes on.
    assert.equal((await post(h, body)).status, 401);
    assert.equal((await post(h, body, { authorization: "Bearer nope" })).status, 401);
    // Not OTLP, or too much of it.
    assert.equal((await post(h, "[]", { authorization: `Bearer ${tokens.access_token}` })).status, 400);
    assert.equal((await post(h, batch("x", 1001), { authorization: `Bearer ${tokens.access_token}` })).status, 413);
    assert.equal(google.got.length, 1);
  } finally {
    await h.close();
  }
});

const otherError = { key: "error.type", value: { stringValue: "_OTHER" } };

test("Cloud Trace gets an error type only for failed spans that lack one, across resources and scopes", async (t) => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  t.after(() => h.close());
  const tokens = await h.login("alice");
  const expected = JSON.parse(batch("mesh.connect"));
  const [first] = expected.resourceSpans;
  const [root] = first.scopeSpans[0].spans;
  root.status = { code: 2, message: "detail stays in status" };
  const child = { ...root, parentSpanId: root.spanId, spanId: "00f067aa0ba902b8", status: { code: "2" }, attributes: [
    { key: "stillfail.hedged", value: { boolValue: true } },
  ] };
  first.scopeSpans.push({ spans: [child, { status: { code: 1 } }, { status: { code: 0 } }, {}, { status: { code: "ERROR" } }] });
  const named = { status: { code: "STATUS_CODE_ERROR" }, attributes: [null] as unknown[] };
  const empty = { status: { code: 2 }, attributes: [{ key: "error.type", value: { stringValue: "" } }] };
  expected.resourceSpans.push({ resource: { attributes: [] }, scopeSpans: [{ spans: [
    { status: { code: 2 }, attributes: [{ key: "error.type", value: { stringValue: "timeout" } }] },
    null, 42, { status: { code: 2 }, attributes: {} }, named, empty,
  ] }] });
  const response = await post(h, JSON.stringify(expected), { authorization: `Bearer ${tokens.access_token}` });
  assert.equal(response.status, 202);
  root.attributes = [otherError];
  child.attributes.push(otherError);
  named.attributes.push(otherError);
  empty.attributes = [otherError];
  assert.deepEqual(sent(google.got[0]!.body), expected);
});

// A device's ways through the relays are compared network by network (mesh.speed): its spans carry the carrier and the
// province Cloudflare saw them come from, never the address; what the sender said of its network itself is not kept.
test("a client's spans carry the network they came from", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    const claimed = JSON.parse(batch("mesh.speed"));
    claimed.resourceSpans[0].resource.attributes.push({ key: "stillfail.net.org", value: { stringValue: "said by the sender" } });
    const response = await h.fetch("/v1/telemetry/traces", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify(claimed),
      cf: { asn: 9808, asOrganization: "China Mobile", country: "CN", region: "Hunan", city: "Hengyang" },
    } as RequestInit);
    assert.equal(response.status, 202);
    const attributes = Object.fromEntries(google.got[0]!.body.resourceSpans[0].resource.attributes.map((a: any) => [a.key, Object.values(a.value)[0]]));
    assert.equal(attributes["service.name"], "ember-web");
    assert.equal(attributes["stillfail.net.asn"], "9808");
    assert.equal(attributes["stillfail.net.org"], "China Mobile");
    assert.equal(attributes["stillfail.net.country"], "CN");
    assert.equal(attributes["stillfail.net.region"], "Hunan");
    assert.equal(attributes["stillfail.net.city"], "Hengyang");
    assert.equal(google.got[0]!.body.resourceSpans[0].resource.attributes.filter((a: any) => a.key === "stillfail.net.org").length, 1);
    assert.equal(google.got[0]!.body.resourceSpans[0].scopeSpans[0].spans[0].name, "mesh.speed");
  } finally {
    await h.close();
  }
});

// Which carrier and province a station is reached through decides how its ways do (2026-10-30: a few stations slow on
// every relay pulled the devices' connects up): its log lines carry the network it sent them from, as spans do.
test("a station's log carries the network it came from", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const station = await enrolled(h);
    const body = JSON.stringify({ resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "stillfail-station" } }] }, scopeLogs: [{ scope: { name: "stillfail-station" }, logRecords: [{ timeUnixNano: "1", severityText: "INFO", body: { stringValue: "client connected" } }] }] }] });
    const response = await h.fetch("/v1/telemetry/logs", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await signed(h, station, body)) },
      body,
      cf: { asn: 4134, asOrganization: "Chinanet", country: "CN", region: "Guangdong", city: "Shenzhen" },
    } as RequestInit);
    assert.equal(response.status, 202);
    const attributes = Object.fromEntries(google.got[0]!.body.resourceLogs[0].resource.attributes.map((a: any) => [a.key, Object.values(a.value)[0]]));
    assert.deepEqual(attributes, {
      "service.name": "stillfail-station", "gcp.project_id": "stillfail-test", "stillfail.net.asn": "4134", "stillfail.net.org": "Chinanet",
      "stillfail.net.country": "CN", "stillfail.net.region": "Guangdong", "stillfail.net.city": "Shenzhen",
    });
  } finally {
    await h.close();
  }
});

test("a station's spans are signed with its key, over the body", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const station = await enrolled(h);
    const expected = JSON.parse(batch("station.task"));
    const root = expected.resourceSpans[0].scopeSpans[0].spans[0];
    root.status = { code: 2 };
    const body = JSON.stringify(expected);
    assert.equal((await post(h, body, await signed(h, station, body))).status, 202);
    assert.equal(google.got.length, 1);
    root.attributes = [otherError];
    assert.deepEqual(sent(google.got[0]!.body), expected);
    // Another body under the same signature, an old signature, or a key that is not enrolled: refused.
    assert.equal((await post(h, batch("forged"), await signed(h, station, body))).status, 401);
    assert.equal((await post(h, body, await signed(h, station, body, h.now() - 600))).status, 401);
    const stranger = await key();
    assert.equal((await post(h, body, await signed(h, stranger, body))).status, 401);
    assert.equal(google.got.length, 1);
  } finally {
    await h.close();
  }
});

test("a station's log goes on to Cloud Logging, signed with its key; a member's account cannot send one", async () => {
  const urls: string[] = [];
  const google = fakeGoogle();
  const h = await harness({ telemetry: (request) => (urls.push(request.url), google.answer(request)) });
  try {
    const station = await enrolled(h);
    const body = JSON.stringify({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ scope: { name: "stillfail-station" }, logRecords: [{ timeUnixNano: "1", severityText: "WARN", body: { stringValue: "no presence socket" } }] }] }] });
    const logs = (b: string, headers: Record<string, string>) => h.fetch("/v1/telemetry/logs", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: b });
    assert.equal((await logs(body, await signed(h, station, body))).status, 202);
    assert.deepEqual(urls, ["https://telemetry.googleapis.com/v1/logs"]);
    assert.deepEqual(sent(google.got[0]!.body, "resourceLogs"), JSON.parse(body));
    // Spans are no log, a forged body is refused, and an account is no station.
    const spans = batch();
    assert.equal((await logs(spans, await signed(h, station, spans))).status, 400);
    assert.equal((await logs(batch("x"), await signed(h, station, body))).status, 401);
    const alice = await h.login("alice");
    assert.equal((await logs(body, { authorization: `Bearer ${alice.access_token}` })).status, 401);
    assert.equal(google.got.length, 1);
  } finally {
    await h.close();
  }
});

test("a signed-in client's spans use up none of its account's requests a minute, and a token not good is refused", async () => {
  // (they have their own budget, by sender: a person's devices sending theirs had the account system refuse the rest)
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    const alice = h.as(tokens);
    for (let i = 0; i < 100; i++) assert.equal((await alice("GET", "/v1/me")).status, 200);
    for (let i = 0; i < 30; i++) assert.equal((await post(h, batch(), { authorization: `Bearer ${tokens.access_token}` })).status, 202);
    assert.equal((await alice("GET", "/v1/me")).status, 200, "the account's own still answered");
    assert.equal((await post(h, batch(), { authorization: "Bearer not-a-token" })).status, 401);
  } finally {
    await h.close();
  }
});

test("each sender has its own budget a minute", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const alice = await h.login("alice");
    const bob = await h.login("bob");
    const body = batch();
    for (let i = 0; i < BATCHES_PER_MINUTE; i++) assert.equal((await post(h, body, { authorization: `Bearer ${alice.access_token}` })).status, 202);
    const refused = await post(h, body, { authorization: `Bearer ${alice.access_token}` });
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get("retry-after"), "60");
    assert.equal((await post(h, body, { authorization: `Bearer ${bob.access_token}` })).status, 202);
    assert.equal(google.got.length, BATCHES_PER_MINUTE + 1);
  } finally {
    await h.close();
  }
});

test("without Google Cloud, a station still receives 503 and the admin aggregate stays empty", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const station = await enrolled(h);
  const body = batch("app.first_page");
  const refused = await post(h, body, await signed(h, station, body));
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: "telemetry_not_configured" });
  await h.waited();
  const answer = await h.as(await h.login("alice"), "admin")("GET", "/v1/admin/client-metrics");
  assert.equal(answer.status, 200);
  assert.equal((await answer.json() as ClientMetricsView).day.empty, true);
});

test("without Google Cloud, authenticated client traces feed the operator dashboard", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const tokens = await h.login("alice");
  const body = batch("app.first_page");
  const response = await post(h, body, { authorization: `Bearer ${tokens.access_token}` });
  assert.equal(response.status, 202);
  await h.waited();
  const answer = await h.as(tokens, "admin")("GET", "/v1/admin/client-metrics");
  assert.equal(answer.status, 200);
  const view = await answer.json() as ClientMetricsView;
  assert.deepEqual(view.day.histograms.first_page, { samples: 1, p50: 8, p95: 15, p99: 16 });
  assert.equal((await h.as(await h.login("bob"), "admin")("GET", "/v1/admin/client-metrics")).status, 404);
  assert.equal((await h.as(tokens)("GET", "/v1/admin/client-metrics")).status, 404);
});

test("Google failure does not add a client batch that will be retried", async (t) => {
  const google = fakeGoogle();
  let fail = true;
  const h = await harness({ telemetry: async (request) => {
    const response = await google.answer(request);
    return fail ? new Response("{}", { status: 500 }) : response;
  } });
  t.after(() => h.close());
  const tokens = await h.login("alice");
  const admin = h.as(tokens, "admin");
  const headers = { authorization: `Bearer ${tokens.access_token}` };
  const body = batch("app.first_page");
  assert.equal((await post(h, body, headers)).status, 502);
  await h.waited();
  const read = async () => await (await admin("GET", "/v1/admin/client-metrics")).json() as ClientMetricsView;
  assert.equal((await read()).day.empty, true);
  fail = false;
  assert.equal((await post(h, body, headers)).status, 202);
  const station = await enrolled(h);
  assert.equal((await post(h, body, await signed(h, station, body))).status, 202);
  assert.equal((await post(h, batch("unrelated"), headers)).status, 202);
  await h.waited();
  assert.equal((await read()).day.histograms.first_page?.samples, 1);
  assert.equal(google.got.length, 4);
});

test("a call in a recorded trace is a span of still.fail cloud's, without ids", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const alice = await h.login("alice");
    const workspace = ((await (await h.as(alice)("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
    const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
    const call = (traceparent?: string) => h.fetch(`/v1/workspaces/${workspace}`, { headers: { authorization: `Bearer ${alice.access_token}`, ...(traceparent ? { traceparent } : {}) } });
    assert.equal((await call(`00-${trace}-00f067aa0ba902b7-01`)).status, 200);
    await google.until((got) => got[0]);
    assert.equal(google.got.length, 1);
    const resource = google.got[0]!.body.resourceSpans[0];
    assert.deepEqual(resource.resource.attributes, [{ key: "service.name", value: { stringValue: "stillfail-cloud" } }, { key: "gcp.project_id", value: { stringValue: "stillfail-test" } }]);
    const span = resource.scopeSpans[0].spans[0];
    assert.equal(span.traceId, trace);
    assert.equal(span.parentSpanId, "00f067aa0ba902b7");
    assert.equal(span.name, "GET /v1/workspaces/:id");
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    assert.deepEqual(span.attributes.find((a: any) => a.key === "http.response.status_code"), { key: "http.response.status_code", value: { intValue: "200" } });
    assert.ok(!JSON.stringify(span).includes(workspace));

    // Not recorded by the caller, or no trace: no span. (One more recorded call after them: its span is the next.)
    await call(`00-${trace}-00f067aa0ba902b7-00`);
    await call();
    const next = "5ce0e9a56015fec5aadfa328ae398115";
    assert.equal((await call(`00-${next}-00f067aa0ba902b7-01`)).status, 200);
    await google.until((got) => traces(got).find((t) => t === next));
    assert.deepEqual(traces(google.got), [trace, next]);
  } finally {
    await h.close();
  }
});

test("a traced refresh's span says what became of the session, and the answer carries no notes", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const alice = await h.login("alice");
    let n = 0;
    const refresh = async (token: string) => {
      const trace = (++n).toString(16).padStart(32, "a");
      const response = await h.fetch("/v1/auth/refresh", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", traceparent: `00-${trace}-00f067aa0ba902b7-01` },
        body: JSON.stringify({ request_id: `01J00000000000000000000${String(n).padStart(3, "0")}` }),
      });
      assert.equal(response.headers.get("x-stillfail-span"), null);
      const body = (await response.json()) as any;
      const span = await google.until((got) => got.map((g) => g.body.resourceSpans[0].scopeSpans[0].spans[0]).find((s: any) => s.traceId === trace));
      const notes = Object.fromEntries(span.attributes.map((a: any) => [a.key, a.value.stringValue ?? Number(a.value.intValue)]));
      return { status: response.status, body, notes };
    };
    const first = await refresh(alice.refresh_token);
    assert.equal(first.status, 200);
    assert.equal(first.notes["stillfail.auth.outcome"], "rotated");
    assert.equal(first.notes["stillfail.account"], alice.subject);
    assert.equal(first.notes["stillfail.session"], alice.session_id);
    assert.deepEqual([first.notes["stillfail.auth.presented_generation"], first.notes["stillfail.auth.generation"]], [0, 1]);

    const again = await refresh(alice.refresh_token);
    assert.equal(again.notes["stillfail.auth.outcome"], "retried");
    assert.equal(typeof again.notes["stillfail.auth.rotated_ago"], "number");

    const second = await refresh(first.body.refresh_token);
    assert.equal(second.notes["stillfail.auth.outcome"], "rotated");
    // The first credential again, past the one retry the session keeps: reuse, and the session is gone.
    const reused = await refresh(alice.refresh_token);
    assert.equal(reused.status, 401);
    assert.deepEqual([reused.notes["stillfail.auth.outcome"], reused.notes["stillfail.auth.presented_generation"], reused.notes["stillfail.auth.generation"]], ["reused", 0, 2]);
    const gone = await refresh(second.body.refresh_token);
    assert.equal(gone.status, 401);
    assert.equal(gone.notes["stillfail.auth.outcome"], "no_session");
    assert.equal(gone.notes["stillfail.auth.gone"], "reused");

    const forged = await refresh(`${alice.refresh_token.split(".").slice(0, 2).join(".")}.forged`);
    assert.equal(forged.status, 401);
    assert.equal(forged.notes["stillfail.auth.outcome"], "invalid_token");
    assert.equal(forged.notes["stillfail.account"], alice.subject);
  } finally {
    await h.close();
  }
});

test("an answer of still.fail cloud's own failing (5xx) is a log line of stillfail-cloud, its route without ids, never telemetry's own", async () => {
  const google = fakeGoogle(500);
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    // (telemetry's own 502, Google refusing: not logged through it)
    assert.equal((await post(h, batch(), { authorization: `Bearer ${tokens.access_token}` })).status, 502);
    // A browser's subscription with no VAPID key here: 503.
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const b64url = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");
    const p256dh = b64url((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    const auth = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const response = await h.fetch("/v1/push", {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "web", endpoint: "https://push.example/send/secret-subscription", keys: { p256dh, auth } }),
    });
    assert.equal(response.status, 503);
    const line = await google.until((got) => got.find((g) => g.url === "https://telemetry.googleapis.com/v1/logs"));
    const logs = google.got.filter((g) => g.url === "https://telemetry.googleapis.com/v1/logs");
    assert.equal(logs.length, 1, "only the push's 503 was logged");
    const resource = line.body.resourceLogs[0];
    assert.deepEqual(resource.resource.attributes.find((a: any) => a.key === "service.name"), { key: "service.name", value: { stringValue: "stillfail-cloud" } });
    const record = resource.scopeLogs[0].logRecords[0];
    assert.equal(record.severityNumber, 17);
    assert.equal(record.severityText, "ERROR");
    assert.equal(record.body.stringValue, "worker returned 5xx");
    assert.deepEqual(Object.fromEntries(record.attributes.map((a: any) => [a.key, a.value.stringValue ?? a.value.intValue])), {
      "log.target": "http",
      "log.method": "POST",
      "log.path": "/v1/push",
      "log.status": "503",
    });
    assert.ok(!JSON.stringify(line.body).includes("secret-subscription"));
  } finally {
    await h.close();
  }
});

/** Every span of still.fail cloud's own Google got so far, and every log line, each with its attributes read out. */
const read = (a: any[]) => Object.fromEntries(a.map((x: any) => [x.key, x.value.stringValue ?? x.value.boolValue ?? (x.value.intValue !== undefined ? Number(x.value.intValue) : x.value.doubleValue)]));
const ownSpans = (got: { url: string; body: any }[], name: string) => got.filter((g) => g.url.endsWith("/v1/traces")).flatMap((g) => g.body.resourceSpans[0].scopeSpans[0].spans).filter((s: any) => s.name === name).map((s: any) => ({ ...s, at: read(s.attributes) }));
const ownLines = (got: { url: string; body: any }[], message: string) => got.filter((g) => g.url.endsWith("/v1/logs")).flatMap((g) => g.body.resourceLogs[0].scopeLogs[0].logRecords).filter((r: any) => r.body.stringValue === message).map((r: any) => ({ ...r, at: read(r.attributes) }));
const later = (h: Harness, seconds: number) => h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });

// The hourly models' catalog (src/models.ts) is the task made slow or failing here: models.dev is outside, answered by `push`.
test("each scheduled task is a trace of its own: done, slow (a WARN line too) or failed (an ERROR line)", async () => {
  const google = fakeGoogle();
  let models: "ok" | "slow" | "fail" = "ok";
  let h: Harness;
  h = await harness({
    telemetry: google.answer,
    push: async (request) => {
      if (!request.url.startsWith("https://models.dev/")) return { status: 200 };
      if (models === "fail") return { status: 500 };
      // (the task takes 11 s of the cloud's clock: it is put forward while the task waits for models.dev)
      if (models === "slow" && request.url.endsWith("/models.json")) await later(h, 11);
      return { status: 200, body: "{}" };
    },
  });
  try {
    const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
    const cron = async () => assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date(Date.UTC(2026, 0, 1, 0, 7)) })).outcome, "ok");
    const ofModels = (n: number) => google.until((got) => {
      const spans = ownSpans(got, "cloud.cron").filter((s) => s.at["stillfail.cron.task"] === "checkModels");
      return spans.length >= n ? spans : undefined;
    });

    await cron();
    const [done] = await ofModels(1);
    assert.equal(done.kind, 1);
    assert.equal(done.parentSpanId, undefined);
    assert.match(done.traceId, /^[0-9a-f]{32}$/);
    assert.match(done.spanId, /^[0-9a-f]{16}$/);
    assert.deepEqual(done.at, { "stillfail.cron.task": "checkModels", "stillfail.cron.ok": true });
    assert.deepEqual(done.status, { code: 1 });
    // Every task of the minute is one.
    await google.until((got) => (["sampleOwnRelay", "checkServices"].every((t) => ownSpans(got, "cloud.cron").some((s) => s.at["stillfail.cron.task"] === t)) ? true : undefined));
    assert.deepEqual(ownLines(google.got, "slow cron task"), []);

    models = "slow";
    await cron();
    const slow = (await ofModels(2))[1]!;
    assert.ok(BigInt(slow.endTimeUnixNano) - BigInt(slow.startTimeUnixNano) >= 11_000_000_000n);
    assert.equal(slow.at["stillfail.cron.ok"], true);
    const warned = await google.until((got) => ownLines(got, "slow cron task").find((l) => l.at["log.task"] === "checkModels"));
    assert.equal(warned.severityText, "WARN");
    assert.ok(warned.at["log.ms"] >= 11_000);

    models = "fail";
    await cron();
    const failed = (await ofModels(3))[2]!;
    assert.equal(failed.at["stillfail.cron.ok"], false);
    assert.equal(failed.at["error.type"], "_OTHER");
    assert.deepEqual(failed.status, { code: 2 });
    const line = await google.until((got) => ownLines(got, "checkModels failed")[0]);
    assert.equal(line.severityText, "ERROR");
    assert.equal(line.at["error.type"], undefined);
    assert.equal(line.at["log.target"], "cron");
    assert.equal(line.at["log.task"], "checkModels");
    assert.match(line.at["log.error"], /models\.dev/);
    assert.equal(typeof line.at["log.ms"], "number");
  } finally {
    await h.close();
  }
});

test("a call nobody traced is a trace of its own when slow, refused for its rate or failing, its route without ids or query", async () => {
  const google = fakeGoogle();
  let models: "fail" | "slow" = "fail";
  let h: Harness;
  h = await harness({
    telemetry: google.answer,
    push: async (request) => {
      if (!request.url.startsWith("https://models.dev/")) return { status: 200 };
      if (models === "fail") return { status: 500 };
      if (request.url.endsWith("/models.json")) await later(h, 2);
      return { status: 200, body: "{}" };
    },
  });
  try {
    const alice = h.as(await h.login("alice"));
    // Quick and answered: nothing.
    assert.equal((await alice("GET", "/v1/me")).status, 200);

    // Failing: models.dev down is a 502 of the cloud's.
    assert.equal((await h.fetch("/v1/models")).status, 502);
    const [failed] = await google.until((got) => (ownSpans(got, "cloud.http").length >= 1 ? ownSpans(got, "cloud.http") : undefined));
    assert.equal(failed.kind, 2);
    assert.equal(failed.parentSpanId, undefined);
    assert.deepEqual(failed.status, { code: 2 });
    assert.deepEqual(failed.at, { "http.request.method": "GET", "http.route": "/v1/models", "http.response.status_code": 502, "stillfail.sampled_reason": "5xx", "error.type": "_OTHER" });

    // Slow: 2 s of the cloud's clock waiting for models.dev.
    models = "slow";
    assert.equal((await h.fetch("/v1/models")).status, 200);
    const slow = (await google.until((got) => (ownSpans(got, "cloud.http").length >= 2 ? ownSpans(got, "cloud.http") : undefined)))[1]!;
    assert.deepEqual(slow.at, { "http.request.method": "GET", "http.route": "/v1/models", "http.response.status_code": 200, "stillfail.sampled_reason": "slow" });
    assert.deepEqual(slow.status, { code: 1 });
    assert.ok(BigInt(slow.endTimeUnixNano) - BigInt(slow.startTimeUnixNano) >= 2_000_000_000n);

    // Refused for its rate: the eleventh sign-in from an address in a minute.
    const start = async () => {
      const query = new URLSearchParams({ state: randomSecret(), redirect_uri: "http://127.0.0.1:32145/oauth/callback", code_challenge: await digest(randomSecret()), code_challenge_method: "S256" });
      return (await h.fetch("/v1/auth/google/start?" + query, { redirect: "manual", headers: { "cf-connecting-ip": "10.9.0.1" } })).status;
    };
    for (let i = 0; i < 10; i++) assert.notEqual(await start(), 429);
    assert.equal(await start(), 429);
    const limited = (await google.until((got) => (ownSpans(got, "cloud.http").length >= 3 ? ownSpans(got, "cloud.http") : undefined)))[2]!;
    assert.deepEqual(limited.at, { "http.request.method": "GET", "http.route": "/v1/auth/google/start", "http.response.status_code": 429, "stillfail.sampled_reason": "429" });
    assert.deepEqual(limited.status, { code: 1 });
    const line = await google.until((got) => ownLines(got, "rate limited")[0]);
    assert.equal(line.severityText, "WARN");
    assert.deepEqual(line.at, { "log.target": "http", "log.method": "GET", "log.path": "/v1/auth/google/start", "log.status": 429, "log.ms": 0 });
    // The quick 200 and the sign-ins let through were none of them; nothing of a query, an address or a token.
    assert.equal(ownSpans(google.got, "cloud.http").length, 3);
    const all = JSON.stringify(google.got.map((g) => g.body));
    assert.ok(!all.includes("10.9.0.1") && !all.includes("code_challenge") && !all.includes("127.0.0.1"));
  } finally {
    await h.close();
  }
});

test("a socket's opening refused or slow is a trace of its own (a refusal a WARN line too), never with its token, key or signature", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    const upgrades = (n: number) => google.until((got) => (ownSpans(got, "cloud.ws.upgrade").length >= n ? ownSpans(got, "cloud.ws.upgrade") : undefined));
    const events = () => h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${tokens.access_token}` } });

    // Opened at once: nothing.
    const quick = await events();
    assert.equal(quick.status, 101);
    quick.webSocket!.accept();
    quick.webSocket!.close();

    // Not a socket's opening at all: 426.
    assert.equal((await h.fetch("/v1/events")).status, 426);
    const [plain] = await upgrades(1);
    assert.equal(plain.kind, 2);
    assert.equal(plain.parentSpanId, undefined);
    assert.deepEqual(plain.at, { "stillfail.ws.reason": "websocket_required", "http.route": "/v1/events", "http.response.status_code": 426, "stillfail.ws.ok": false, "stillfail.sampled_reason": "rejected" });

    // A station's opening signed wrong: 401.
    const station = await key();
    const ts = h.now();
    const forged = await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts - 1}`);
    assert.equal((await h.fetch("/v1/stations/connect", { headers: { upgrade: "websocket", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": forged } })).status, 401);
    const refused = (await upgrades(2))[1]!;
    assert.deepEqual(refused.at, { "stillfail.ws.reason": "invalid_signature", "stillfail.station": station.id.slice(0, 12), "http.route": "/v1/stations/connect", "http.response.status_code": 401, "stillfail.ws.ok": false, "stillfail.sampled_reason": "rejected" });
    const lines = await google.until((got) => (ownLines(got, "websocket upgrade rejected").length >= 2 ? ownLines(got, "websocket upgrade rejected") : undefined));
    assert.deepEqual(lines.map((l) => [l.severityText, l.at["log.target"], l.at["log.path"], l.at["log.status"]]).sort(), [["WARN", "ws", "/v1/events", 426], ["WARN", "ws", "/v1/stations/connect", 401]]);

    // Opened, but only after 2 s of the cloud's clock: its account's object answers late.
    const account = await h.object("ACCOUNTS", tokens.subject);
    await account.holdOpening();
    const opening = events();
    await account.openingHeld();
    await later(h, 2);
    await account.letOpen();
    const late = await opening;
    assert.equal(late.status, 101);
    late.webSocket!.accept();
    late.webSocket!.close();
    const slow = (await upgrades(3))[2]!;
    assert.deepEqual(slow.at, { "http.route": "/v1/events", "http.response.status_code": 101, "stillfail.ws.ok": true, "stillfail.sampled_reason": "slow" });
    assert.deepEqual(slow.status, { code: 1 });
    assert.ok(BigInt(slow.endTimeUnixNano) - BigInt(slow.startTimeUnixNano) >= 2_000_000_000n);

    assert.equal(ownSpans(google.got, "cloud.ws.upgrade").length, 3, "the quick opening was none");
    const all = JSON.stringify(google.got.map((g) => g.body));
    for (const secret of [tokens.access_token, station.id, forged, tokens.subject]) assert.ok(!all.includes(secret));
  } finally {
    await h.close();
  }
});

/**
 * Each refusal of a socket's opening, one at a time: its answer (never with the span's notes), its span's notes and its
 * WARN line's fields of them.
 */
async function refusals(h: Harness, google: ReturnType<typeof fakeGoogle>) {
  let n = 0;
  return async (path: string, headers: Record<string, string>, status: number, on: "main" | "beta" = "main") => {
    const answer = await (on === "beta" ? h.fetchBeta : h.fetch)(path, { headers });
    assert.equal(answer.status, status);
    assert.equal(answer.headers.get("x-stillfail-span"), null, "the notes never go out");
    const body = await answer.text();
    n++;
    const span = (await google.until((got) => (ownSpans(got, "cloud.ws.upgrade").length >= n ? ownSpans(got, "cloud.ws.upgrade") : undefined)))[n - 1]!;
    const line = (await google.until((got) => (ownLines(got, "websocket upgrade rejected").length >= n ? ownLines(got, "websocket upgrade rejected") : undefined)))[n - 1]!;
    assert.equal(span.at["http.route"], path);
    assert.equal(span.at["http.response.status_code"], status);
    assert.equal(span.at["stillfail.sampled_reason"], "rejected");
    const notes = Object.fromEntries(Object.entries(span.at).filter(([k]) => k !== "http.route" && k !== "http.response.status_code" && k !== "stillfail.ws.ok" && k !== "stillfail.sampled_reason"));
    const fields = Object.fromEntries(Object.entries(line.at).filter(([k]) => !["log.target", "log.path", "log.status", "log.ms"].includes(k)));
    assert.equal(line.at["log.status"], status);
    return { notes, fields, body };
  };
}

test("a station's opening refused says why (which check, its clock's skew, which station and version), never its key or signature", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const refused = await refusals(h, google);
    const station = await key();
    const short = station.id.slice(0, 12);
    const ts = h.now();
    const signedAt = async (at: number) => station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${at}`);
    const up = { upgrade: "websocket" };
    // A version is shown printable and short: 50 characters are 40.
    const version = "0.9.1-" + "x".repeat(44);

    assert.deepEqual((await refused("/v1/stations/connect", {}, 426)).notes, { "stillfail.ws.reason": "websocket_required" });

    const missing = await refused("/v1/stations/connect", { ...up, "x-stillfail-ts": String(ts), "x-stillfail-version": "0.9.1" }, 400);
    assert.deepEqual(missing.notes, { "stillfail.ws.reason": "missing_station", "stillfail.version": "0.9.1" });
    assert.deepEqual(missing.fields, { "log.reason": "missing_station", "log.version": "0.9.1" });
    assert.deepEqual(JSON.parse(missing.body), { error: "invalid_request" });

    assert.deepEqual((await refused("/v1/stations/connect", { ...up, "x-stillfail-station": "not-a-key", "x-stillfail-ts": String(ts) }, 400)).notes, { "stillfail.ws.reason": "bad_station" });

    // No timestamp is missing, not 0 (which would be a skew of the whole epoch).
    const noTs = await refused("/v1/stations/connect", { ...up, "x-stillfail-station": station.id, "x-stillfail-signature": await signedAt(0) }, 400);
    assert.deepEqual(noTs.notes, { "stillfail.ws.reason": "missing_ts", "stillfail.station": short });
    assert.deepEqual((await refused("/v1/stations/connect", { ...up, "x-stillfail-station": station.id, "x-stillfail-ts": " " }, 400)).notes, { "stillfail.ws.reason": "missing_ts", "stillfail.station": short });
    assert.deepEqual((await refused("/v1/stations/connect", { ...up, "x-stillfail-station": station.id, "x-stillfail-ts": "12.5" }, 400)).notes, { "stillfail.ws.reason": "bad_ts", "stillfail.station": short });

    // Its clock 1000 s behind, signed right for it: the skew, the station and its version.
    const skewed = await refused("/v1/stations/connect", { ...up, "x-stillfail-station": station.id, "x-stillfail-ts": String(ts - 1000), "x-stillfail-signature": await signedAt(ts - 1000), "x-stillfail-version": version }, 400);
    assert.deepEqual(skewed.notes, { "stillfail.ws.reason": "clock_skew", "stillfail.ws.skew_sec": -1000, "stillfail.station": short, "stillfail.version": version.slice(0, 40) });
    assert.deepEqual(skewed.fields, { "log.reason": "clock_skew", "log.skewSec": -1000, "log.station": short, "log.version": version.slice(0, 40) });
    assert.equal((await refused("/v1/stations/connect", { ...up, "x-stillfail-station": station.id, "x-stillfail-ts": String(ts + 301), "x-stillfail-signature": await signedAt(ts + 301) }, 400)).notes["stillfail.ws.skew_sec"], 301);

    const forged = await signedAt(ts - 1);
    const bad = await refused("/v1/stations/connect", { ...up, "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": forged, "x-stillfail-version": "0.9.1" }, 401);
    assert.deepEqual(bad.notes, { "stillfail.ws.reason": "invalid_signature", "stillfail.station": short, "stillfail.version": "0.9.1" });
    assert.deepEqual(bad.fields, { "log.reason": "invalid_signature", "log.station": short, "log.version": "0.9.1" });

    // Signed right but on no workspace's list: its object's answer (whose headers may not change) noted and sent on as it was.
    const gone = await refused("/v1/stations/connect", { ...up, "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await signedAt(ts), "x-stillfail-version": "0.9.1" }, 404);
    assert.deepEqual(gone.notes, { "stillfail.ws.reason": "station_removed", "stillfail.station": short, "stillfail.version": "0.9.1" });
    assert.deepEqual(gone.fields, { "log.reason": "station_removed", "log.station": short, "log.version": "0.9.1" });
    assert.deepEqual(JSON.parse(gone.body), { error: "station_removed" });

    const all = JSON.stringify(google.got.map((g) => g.body));
    for (const secret of [station.id, forged, "not-a-key"]) assert.ok(!all.includes(secret));
  } finally {
    await h.close();
  }
});

test("notes go on an answer whose headers may not change, its status, headers and body kept", async () => {
  const h = await harness();
  try {
    const got = (await (await h.fetch("/__test/noted", { method: "POST" })).json()) as any;
    assert.deepEqual(got.refusing, { status: 404, notes: JSON.stringify({ why: "test" }), kept: "yes", body: "held" });
    assert.deepEqual({ ...got.station, body: JSON.parse(got.station.body) }, { status: 404, notes: JSON.stringify({ why: "test" }), kept: null, body: { error: "station_removed" } });
  } finally {
    await h.close();
  }
});

for (const where of ["objects", "primary"] as const) {
  test(`${where}: an events socket's opening refused says why, never with its token or whose it is`, async () => {
    const google = fakeGoogle();
    const h = await harness({ telemetry: google.answer });
    try {
      if (where === "primary") assert.equal((await h.fetch("/__test/sockets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ where: "primary" }) })).status, 200);
      const refused = await refusals(h, google);
      const bob = await h.login("bob");
      const signedOut = await h.login("carol");
      assert.equal((await h.fetch("/v1/auth/logout", { method: "POST", headers: { authorization: `Bearer ${signedOut.refresh_token}`, "content-type": "application/json" }, body: JSON.stringify({ all: false }) })).status, 200);
      const offer = (token: string) => ({ upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` });

      assert.deepEqual((await refused("/v1/events", {}, 426)).notes, { "stillfail.ws.reason": "websocket_required" });
      assert.deepEqual((await refused("/v1/events", { upgrade: "websocket", "sec-websocket-protocol": "stillfail-events" }, 401)).fields, { "log.reason": "missing_token" });
      assert.deepEqual((await refused("/v1/events", offer("nonsense"), 401)).notes, { "stillfail.ws.reason": "invalid_token" });
      const notBeta = await refused("/v1/events", offer(bob.access_token), 403, "beta");
      assert.deepEqual(notBeta.notes, { "stillfail.ws.reason": "not_beta" });
      assert.equal(JSON.parse(notBeta.body).error, "not_beta");
      const ended = await refused("/v1/events", offer(signedOut.access_token), 401);
      assert.deepEqual(ended.notes, { "stillfail.ws.reason": "session_denied" });
      assert.deepEqual(ended.fields, { "log.reason": "session_denied" });

      const all = JSON.stringify(google.got.map((g) => g.body));
      for (const secret of [bob.access_token, signedOut.access_token, bob.subject, signedOut.subject, "bob@example.test", "carol@example.test"]) assert.ok(!all.includes(secret));
    } finally {
      await h.close();
    }
  });
}

test("telemetry's own calls refused, failing or slow are never a trace or a line through it", async () => {
  const google = fakeGoogle(500);
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    // Google refusing: 502; then the sender's budget spent: 429.
    assert.equal((await post(h, batch(), { authorization: `Bearer ${tokens.access_token}` })).status, 502);
    for (let i = 1; i < BATCHES_PER_MINUTE; i++) await post(h, batch(), { authorization: `Bearer ${tokens.access_token}` });
    assert.equal((await post(h, batch(), { authorization: `Bearer ${tokens.access_token}` })).status, 429);
    // One more call that is a trace of its own, after them: its span is the first of the cloud's.
    assert.equal((await h.fetch("/v1/events")).status, 426);
    await google.until((got) => ownSpans(got, "cloud.ws.upgrade")[0]);
    assert.deepEqual(ownSpans(google.got, "cloud.http"), []);
    assert.deepEqual(ownLines(google.got, "rate limited"), []);
    assert.deepEqual(ownLines(google.got, "worker returned 5xx"), []);
  } finally {
    await h.close();
  }
});

const logBatch = () => JSON.stringify({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ scope: { name: "stillfail-station" }, logRecords: [{ timeUnixNano: "1", severityText: "INFO", body: { stringValue: "client connected" } }] }] }] });

/** Every way a batch comes (a client's spans, a station's spans, its log): how one is sent, the sender its budget is kept by, the object that says who it is. */
async function senders(h: Harness) {
  const tokens = await h.login("alice");
  const { sub } = JSON.parse(Buffer.from(tokens.access_token.split(".")[1]!, "base64url").toString());
  const station = await enrolled(h);
  return [
    { limiter: `account:${sub}`, object: ["ACCOUNTS", sub] as const, send: () => post(h, batch(), { authorization: `Bearer ${tokens.access_token}` }) },
    { limiter: `station:${station.id}`, object: ["STATIONS", station.id] as const, send: async () => post(h, batch(), await signed(h, station, batch())) },
    {
      limiter: `station:${station.id}`,
      object: ["STATIONS", station.id] as const,
      send: async () => {
        const body = logBatch();
        return h.fetch("/v1/telemetry/logs", { method: "POST", headers: { "content-type": "application/json", ...(await signed(h, station, body)) }, body });
      },
    },
  ];
}

test("Google not reached: a batch is refused (502), never an unhandled error logged through telemetry", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  const cut = async (on: boolean) => ((await (await h.fetch("/__test/cut-google", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cut: on }) })).json()) as any).fetches as number;
  try {
    const both = await senders(h);
    await cut(true);
    for (const { send } of both) {
      const response = await send();
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: "telemetry_unavailable" });
    }
    assert.equal(await cut(false), both.length, "each batch tried once, and no line of the failure");
    assert.equal(google.got.length, 0);
    for (const { send } of both) assert.equal((await send()).status, 202);
    assert.deepEqual(google.got.map((g) => g.url), ["traces", "traces", "logs"].map((kind) => `https://telemetry.googleapis.com/v1/${kind}`));
  } finally {
    await h.close();
  }
});

test("a sender's budget not reached is asked for once more, then let through; a spent one stays refused", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const [client, , log] = await senders(h);
    for (const { limiter, send } of [client!, log!]) {
      const budget = await h.object("TELEMETRY_LIMITS", limiter);
      // Lost once: the second answer counts.
      await budget.lose(1);
      assert.equal((await send()).status, 202);
      assert.equal(await budget.askedSince(), 2);
      // Lost twice: let through, and not asked a third time.
      await budget.lose(2);
      assert.equal((await send()).status, 202);
      assert.equal(await budget.askedSince(), 2);
      // Overloaded: let through without asking again.
      await budget.lose(1, true);
      assert.equal((await send()).status, 202);
      assert.equal(await budget.askedSince(), 1);
      // Only the first of those three was counted.
      for (let i = 1; i < BATCHES_PER_MINUTE; i++) assert.equal(await budget.consume(), true);
      // Spent: refused at the first answer, and at the second when the first was lost.
      await budget.lose(0);
      const spent = await send();
      assert.equal(spent.status, 429);
      assert.equal(spent.headers.get("retry-after"), "60");
      assert.deepEqual(await spent.json(), { error: "rate_limited" });
      assert.equal(await budget.askedSince(), 1);
      await budget.lose(1);
      assert.equal((await send()).status, 429);
      assert.equal(await budget.askedSince(), 2);
    }
    assert.equal(google.got.length, 6);
  } finally {
    await h.close();
  }
});

test("who sends a batch not reached is asked once more, then answered 503: never refused as signed out, never let through", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  const check = async (object: any, send: () => Promise<{ status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>) => {
    const before = google.got.length;
    // Lost once: the second answer counts.
    await object.lose(1);
    assert.equal((await send()).status, 202);
    assert.equal(await object.askedSince(), 2);
    assert.equal(google.got.length, before + 1);
    // Lost twice, or overloaded (not asked again).
    for (const [times, overloaded, asked] of [[2, false, 2], [1, true, 1]] as const) {
      await object.lose(times, overloaded);
      const response = await send();
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("retry-after"), "5");
      assert.deepEqual(await response.json(), { error: "telemetry_unavailable" });
      assert.equal(await object.askedSince(), asked);
    }
    assert.equal(google.got.length, before + 1);
    await object.lose(0);
  };
  try {
    const all = await senders(h);
    for (const { object, send } of all) await check(await h.object(object[0], object[1]), send);
    // The sockets put back on the Directory: it says whether a station is enrolled.
    await h.fetch("/__test/sockets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ where: "primary" }) });
    for (const { send } of all.slice(1)) await check(await h.object("DIRECTORY", "primary"), send);
  } finally {
    await h.close();
  }
});

test("a signed-out client's and a removed station's batch stay refused (401) when the second asking says so", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    const { sub } = JSON.parse(Buffer.from(tokens.access_token.split(".")[1]!, "base64url").toString());
    assert.ok((await h.fetch("/v1/auth/logout", { method: "POST", headers: { authorization: `Bearer ${tokens.refresh_token}`, "content-type": "application/json" }, body: JSON.stringify({ all: false }) })).ok);
    const account = await h.object("ACCOUNTS", sub);
    await account.lose(1);
    assert.equal((await post(h, batch(), { authorization: `Bearer ${tokens.access_token}` })).status, 401);
    assert.equal(await account.askedSince(), 2);
    const stranger = await key();
    const object = await h.object("STATIONS", stranger.id);
    await object.lose(1);
    assert.equal((await post(h, batch(), await signed(h, stranger, batch()))).status, 401);
    assert.equal(await object.askedSince(), 2);
    assert.equal(google.got.length, 0);
  } finally {
    await h.close();
  }
});

test("an error thrown out of telemetry's own call is never a line through it; another call's is", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    const { sub } = JSON.parse(Buffer.from(tokens.access_token.split(".")[1]!, "base64url").toString());
    const account = await h.object("ACCOUNTS", sub);
    // (the test channel's check, which throws on when the account's object stays lost past one retry)
    const headers = { authorization: `Bearer ${tokens.access_token}`, "x-stillfail-channel": "beta" };
    await account.lose(2);
    assert.equal((await post(h, batch(), headers)).status, 500);
    await account.lose(2);
    assert.equal((await h.fetch("/v1/me", { headers })).status, 500);
    // A socket route keeps its literal path in error logs rather than collapsing `/connect` to `/:id`.
    const station = await key();
    const ts = h.now();
    const sig = await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`);
    const stationObj = await h.object("STATIONS", station.id);
    await stationObj.loseConnect(2);
    assert.equal((await h.fetch("/v1/stations/connect", { headers: { upgrade: "websocket", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": sig } })).status, 500);
    await google.until((got) => ownLines(got, "unhandled worker error")[1]);
    assert.deepEqual(ownLines(google.got, "unhandled worker error").map((l: any) => l.at["log.path"]).sort(), ["/v1/me", "/v1/stations/connect"]);
  } finally {
    await h.close();
  }
});

test("a call that threw before it was answered is a failed span: of its recorded trace, else one of its own; never telemetry's own", async () => {
  const google = fakeGoogle();
  const h = await harness({ telemetry: google.answer });
  try {
    const tokens = await h.login("alice");
    const account = await h.object("ACCOUNTS", tokens.subject);
    const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
    const unsampled = "5ce0e9a56015fec5aadfa328ae398115";
    const headers = { authorization: `Bearer ${tokens.access_token}`, "x-stillfail-channel": "beta" };
    // (the test channel's check, which throws on when the account's object stays lost past one retry)
    const me = async (traceparent?: string) => {
      await account.lose(2);
      assert.equal((await h.fetch("/v1/me?secret=query-text", { headers: { ...headers, ...(traceparent ? { traceparent } : {}) } })).status, 500);
    };
    await me();
    await me(`00-${trace}-00f067aa0ba902b7-01`);
    await me(`00-${unsampled}-00f067aa0ba902b7-00`);
    await account.lose(0);
    // A device's socket: its account's object overloaded (not retried) as it opens.
    await account.loseEvents(1, true);
    assert.equal((await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${tokens.access_token}` } })).status, 500);
    await account.loseEvents(0);
    // A station's socket: its object lost past one retry.
    const station = await key();
    const ts = h.now();
    const sig = await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`);
    const stationObj = await h.object("STATIONS", station.id);
    await stationObj.loseConnect(2);
    assert.equal((await h.fetch("/v1/stations/connect", { headers: { upgrade: "websocket", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": sig } })).status, 500);
    // Telemetry's own, though in a recorded trace: nothing through it.
    await account.lose(2);
    assert.equal((await post(h, batch(), { ...headers, traceparent: `00-${trace}-00f067aa0ba902b7-01` })).status, 500);
    await account.lose(0);
    await h.waited();

    const spans = google.got.filter((g) => g.url.endsWith("/v1/traces")).flatMap((g) => g.body.resourceSpans[0].scopeSpans[0].spans).map((s: any) => ({ ...s, at: read(s.attributes) }));
    assert.equal(spans.length, 5, "one span a thrown call, none of telemetry's own");
    const child = spans.filter((s) => s.traceId === trace);
    assert.equal(child.length, 1);
    assert.equal(child[0]!.parentSpanId, "00f067aa0ba902b7");
    assert.equal(child[0]!.name, "GET /v1/me");
    assert.equal(child[0]!.kind, 2);
    assert.deepEqual(child[0]!.status, { code: 2 });
    assert.deepEqual(child[0]!.at, { "http.request.method": "GET", "url.path": "/v1/me", "error.type": "_OTHER" });
    assert.ok(BigInt(child[0]!.endTimeUnixNano) >= BigInt(child[0]!.startTimeUnixNano));
    // No parent and one not recorded alike: a trace of its own, told from a 5xx answered by its reason, with no status.
    const http = ownSpans(google.got, "cloud.http");
    assert.equal(http.length, 2);
    for (const span of http) {
      assert.notEqual(span.traceId, unsampled);
      assert.equal(span.parentSpanId, undefined);
      assert.equal(span.kind, 2);
      assert.deepEqual(span.status, { code: 2 });
      assert.deepEqual(span.at, { "http.request.method": "GET", "http.route": "/v1/me", "stillfail.sampled_reason": "exception", "error.type": "_OTHER" });
    }
    const upgrades = ownSpans(google.got, "cloud.ws.upgrade");
    assert.deepEqual(upgrades.map((s) => s.at).sort((a, b) => a["http.route"].localeCompare(b["http.route"])), [
      { "http.route": "/v1/events", "stillfail.ws.ok": false, "stillfail.sampled_reason": "exception", "error.type": "_OTHER" },
      { "http.route": "/v1/stations/connect", "stillfail.ws.ok": false, "stillfail.sampled_reason": "exception", "error.type": "_OTHER" },
    ]);
    for (const span of upgrades) assert.deepEqual([span.kind, span.status, span.parentSpanId], [2, { code: 2 }, undefined]);
    // The ERROR line stays one a thrown call, telemetry's none.
    assert.deepEqual(ownLines(google.got, "unhandled worker error").map((l: any) => l.at["log.path"]).sort(), ["/v1/events", "/v1/me", "/v1/me", "/v1/me", "/v1/stations/connect"]);
    // Nothing of the error, a query, a token, an account, a station or its signature in a span.
    const all = JSON.stringify(spans);
    for (const secret of ["query-text", "secret", "Network connection lost", "overloaded", tokens.access_token, tokens.subject, station.id, sig]) assert.ok(!all.includes(secret), secret);
  } finally {
    await h.close();
  }
});
