// The station's control plane (src/cloud/plane.ts, provider.ts): still.fail cloud's as it always was — its paths,
// tags, both header names and cloud.json unchanged — and Comma's (contract v1 §1–3, §6–7), each against a fake control
// plane that checks every signature. Then which credentials each takes, and a viewer's reads.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Fiber, Layer, Stream, SubscriptionRef } from "effect";
import { enroll } from "../src/cli.ts";
import { loadKey } from "../src/cloud/key.ts";
import { makeControlPlane } from "../src/cloud/plane.ts";
import { ROSTER_GRACE_MS, applyState, failureText, lapse } from "../src/cloud/presence.ts";
import { COMMA, STILLFAIL, providerOf, telemetryOrigin } from "../src/cloud/provider.ts";
import { Cloud } from "../src/cloud/state.ts";
import { verifyMember } from "../src/mesh/credential.ts";
import { readOnlyMay } from "../src/api/admin.ts";
import { stationLog } from "../src/ops/log-export.ts";
import { ControlPlane, Key, Paths, StationConfig, Up } from "../src/services.ts";
import { FakeControlPlane } from "./fake-control-plane.ts";

/// Looks every 20 ms until `what` holds: what comes over real connections has no event here. No deadline (it comes,
/// however slow the machine, or the test hangs).
const until = async (what: () => boolean) => {
  while (!what()) await new Promise((r) => setTimeout(r, 20));
};

/// Enrolled with `provider` in a fake control plane, its plane made and its presence socket held.
async function enrolled(t: { after(f: () => unknown): void }, provider: "stillfail" | "comma", gateways: string[] = []) {
  const fake = new FakeControlPlane({ provider, gateways });
  const origin = await fake.start();
  const data = mkdtempSync(join(tmpdir(), "plane-"));
  const said = console.log;
  console.log = () => {};
  try {
    await enroll(data, origin, "tok", provider);
  } finally {
    console.log = said;
  }
  const state = new Cloud(data);
  const key = loadKey(data);
  const up = Effect.runSync(SubscriptionRef.make(true));
  const plane = makeControlPlane({ state, changes: Stream.never, key, up });
  const presence = Effect.runFork(plane.presence);
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(presence));
    state.close();
    await fake.close();
  });
  return { fake, origin, data, state, key, plane };
}

test("the roster is reached a while after its socket ends, and taken on past that until the station is removed", () => {
  const data = mkdtempSync(join(tmpdir(), "roster-"));
  const s = new Cloud(data);
  const timers: { ms: number; f: () => void }[] = [];
  const after = (ms: number, f: () => void) => timers.push({ ms, f });
  applyState(s, JSON.stringify({ type: "state", peers: [] }));
  assert.equal(s.peersCurrent, true);
  assert.equal(s.reached, true);
  let told = 0;
  const unlisten = s.listen(() => told++);
  // The socket ends: reached until the grace is over with no roster since; the roster is still taken after it.
  lapse(s, after);
  assert.equal(s.reached, true);
  assert.equal(timers[0]!.ms, ROSTER_GRACE_MS);
  timers.shift()!.f();
  assert.equal(s.reached, false);
  assert.equal(s.peersCurrent, true);
  // Told as a fresh roster is: the overview says the station is cut off.
  assert.equal(told, 1);
  unlisten();
  // Back within it: the fresh roster keeps it reached past the old socket's grace.
  applyState(s, JSON.stringify({ type: "state", peers: [] }));
  lapse(s, after);
  applyState(s, JSON.stringify({ type: "state", peers: [] }));
  timers.shift()!.f();
  assert.equal(s.reached, true);
  // Removed: not taken at all, at once.
  s.state = { removed_at: 1 } as any;
  lapse(s, after);
  assert.equal(s.peersCurrent, false);
  assert.equal(s.reached, false);
  assert.equal(timers.length, 0);
  s.close();
});

test("still.fail cloud: enrollment, presence, notices, traces and releases as they always were", async (t) => {
  const { fake, origin, data, state, key, plane } = await enrolled(t, "stillfail");
  const enrolledAt = fake.asked.find((a) => a.path === "/v1/stations/enroll")!;
  assert.deepEqual(enrolledAt.verified, ["stillfail"]);
  // cloud.json as before: no provider, no gateways.
  const file = JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8"));
  assert.deepEqual(Object.keys(file), ["origin", "station", "workspace", "workspace_name", "name", "relay_url", "relay_urls", "grant_keys", "peers", "revocations"]);
  assert.equal(state.provider(), "stillfail");

  await until(() => state.reached);
  // Started again before the cloud is heard: the roster it said last is taken, not shown as reached.
  const again = new Cloud(data);
  assert.deepEqual([again.peersCurrent, again.reached], [true, false]);
  again.close();
  const connected = fake.asked.find((a) => a.path === "/v1/stations/connect")!;
  // Signed under its name alone.
  assert.deepEqual(connected.verified, ["stillfail"]);
  assert.equal(connected.headers["x-ember-version"], undefined);
  assert.equal(state.state!.gateway_keys, undefined);

  await Effect.runPromise(plane.notify([{ email: "a@x", title: "t", body: "b" } as any]));
  const notified = fake.asked.find((a) => a.path === "/v1/stations/notify")!;
  assert.deepEqual(notified.verified, ["stillfail-station-notify-v1"]);
  assert.deepEqual(JSON.parse(notified.body.toString()), { notices: [{ email: "a@x", title: "t", body: "b" }] });

  await Effect.runPromise(plane.traces([{ name: "span" }]));
  const traced = fake.asked.find((a) => a.path === "/v1/telemetry/traces")!;
  assert.deepEqual(traced.verified, ["stillfail-station-telemetry-v1"]);
  assert.equal(JSON.parse(traced.body.toString()).resourceSpans[0].resource.attributes[1].value.stringValue, key.id);

  assert.equal(plane.releaseBase(), origin);
  assert.deepEqual(plane.credential(), STILLFAIL.credential);
});

test("Comma: enrollment, presence with gateways, notices, no traces, releases under /stations", async (t) => {
  const gateway = "ab".repeat(32);
  const { fake, origin, data, state, plane } = await enrolled(t, "comma", [gateway]);
  assert.deepEqual(fake.asked.find((a) => a.path === "/v1/comma/stations/enroll")!.verified, ["comma"]);
  const file = JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8"));
  assert.equal(file.provider, "comma");
  assert.deepEqual(file.gateway_keys, [gateway]);
  assert.equal(state.provider(), "comma");

  await until(() => state.reached);
  const connected = fake.asked.find((a) => a.path === "/v1/comma/stations/connect")!;
  assert.deepEqual(connected.verified, ["comma"]);
  assert.equal(connected.headers["x-ember-signature"], undefined, "Comma is sent the still.fail headers only");
  assert.equal(state.state!.workspace, "ws1");

  // The gateways as the presence socket says them, kept in cloud.json.
  fake.gateways = ["cd".repeat(32)];
  fake.push(state.state!.station);
  await until(() => state.state!.gateway_keys?.[0] === "cd".repeat(32));
  assert.deepEqual(JSON.parse(readFileSync(join(data, "mesh", "cloud.json"), "utf8")).gateway_keys, ["cd".repeat(32)]);

  await Effect.runPromise(plane.notify([{ email: "a@x" } as any]));
  const notified = fake.asked.find((a) => a.path === "/v1/comma/stations/notify")!;
  assert.deepEqual(notified.verified, ["comma-station-notify-v1"]);
  assert.equal(notified.headers["x-ember-station"], undefined);

  const before = fake.asked.length;
  await Effect.runPromise(plane.traces([{ name: "span" }]));
  assert.equal(fake.asked.length, before, "Comma takes no traces");

  assert.equal(plane.releaseBase(), `${origin}/stations`);
  assert.deepEqual(plane.credential(), COMMA.credential);
});

test("a cloud.json without a provider is still.fail cloud's; one naming another is that one's", () => {
  assert.equal(providerOf(undefined), "stillfail");
  assert.equal(providerOf("stillfail"), "stillfail");
  assert.equal(providerOf("comma"), "comma");
  assert.equal(providerOf("other"), "stillfail");
});

test("telemetryOrigin routes moved still.fail origins directly to monoid while preserving custom origins", () => {
  assert.equal(telemetryOrigin("https://app.still.fail"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("https://app.still.fail/"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("https://app.youdid.wtf"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("https://ember.3720.org"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("https://app.monoid.build"), "https://app.monoid.build");
  assert.equal(telemetryOrigin("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(telemetryOrigin("https://cloud.selfhosted.example/"), "https://cloud.selfhosted.example");
});

test("each provider's credentials are taken only where it is the control plane", async () => {
  const fake = new FakeControlPlane({ provider: "comma" });
  const device = "d".repeat(64);
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: "usr_1", email: "a@x", name: "A", ws: "ws1", role: "viewer", device, sid: "s1", iat: now, exp: now + 3600 };
  const keys = { keys: [fake.grant.jwk] };
  const comma = fake.grant.credential({ typ: "comma-member+jwt" }, { ...claims, iss: "comma" });
  const stillfail = fake.grant.credential({ typ: "stillfail-member+jwt" }, { ...claims, iss: "stillfail-cloud" });
  assert.equal(verifyMember(comma, keys, "ws1", device, [], COMMA.credential).viewer.role, "viewer");
  assert.throws(() => verifyMember(comma, keys, "ws1", device, []), /not a member's credential/);
  assert.equal(verifyMember(stillfail, keys, "ws1", device, []).viewer.email, "a@x");
  assert.throws(() => verifyMember(stillfail, keys, "ws1", device, [], COMMA.credential), /not a member's credential/);
  // Its type but another issuer.
  const forged = fake.grant.credential({ typ: "comma-member+jwt" }, { ...claims, iss: "stillfail-cloud" });
  assert.throws(() => verifyMember(forged, keys, "ws1", device, [], COMMA.credential), /not issued/);
  // Revoked by its Comma session.
  assert.throws(() => verifyMember(comma, keys, "ws1", device, [{ kind: "sid", id: "s1", at: now }], COMMA.credential), /revoked/);
});

test("a viewer reads and keeps their own marks, and changes nothing else", () => {
  assert.ok(readOnlyMay({ method: "GET", path: "/chats" }));
  for (const path of ["/screens/desktop/views/end", "/screens/desktop/views/v1/end", "/screens/desktop/views/v1/watch"]) assert.equal(readOnlyMay({ method: "POST", path }), false, path);
  assert.ok(readOnlyMay({ method: "GET", path: "/events" }));
  assert.ok(readOnlyMay({ method: "PUT", path: "/threads/3/read" }));
  // A list read with what the client holds.
  assert.ok(readOnlyMay({ method: "POST", path: "/changed/threads" }));
  assert.ok(readOnlyMay({ method: "POST", path: "/batch" }));
  assert.ok(!readOnlyMay({ method: "POST", path: "/changed/usage" }));
  assert.ok(!readOnlyMay({ method: "POST", path: "/threads/3/messages" }));
  assert.ok(!readOnlyMay({ method: "POST", path: "/sessions" }));
  assert.ok(!readOnlyMay({ method: "PUT", path: "/threads/3/title" }));
  assert.ok(!readOnlyMay({ method: "PUT", path: "/tools/access" }));
  assert.ok(!readOnlyMay({ method: "DELETE", path: "/sessions/k" }));
});

test("a presence socket no address of the cloud took says each address's error, not an empty one", () => {
  // As Node fails a connect when every address it tried failed (autoSelectFamily): an AggregateError with no message.
  const all = Object.assign(new AggregateError([
    Object.assign(new Error("connect ETIMEDOUT 104.21.0.1:443"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("connect EHOSTUNREACH 2606:4700::1:443"), { code: "EHOSTUNREACH" }),
  ]), { code: "ETIMEDOUT" });
  assert.equal(all.message, "");
  assert.equal(failureText(all), "connect ETIMEDOUT 104.21.0.1:443; connect EHOSTUNREACH 2606:4700::1:443");
  assert.equal(failureText(new Error("still.fail cloud answered 502")), "still.fail cloud answered 502");
});

test("telemetry preserves Retry-After on HTTP 429 responses", async (t) => {
  const { createServer } = await import("node:http");
  const { data, key } = await enrolled(t, "stillfail");
  const server = createServer((_req, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "45" });
    res.end(JSON.stringify({ error: "rate_limited" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as { port: number };
  const state = new Cloud(data);
  state.state = { ...state.state!, origin: `http://127.0.0.1:${addr.port}` };
  t.after(() => state.close());
  const up = Effect.runSync(SubscriptionRef.make(true));
  const plane = makeControlPlane({ state, changes: Stream.never, key, up });
  await assert.rejects(
    Effect.runPromise(plane.traces([{ name: "span" }])),
    (err: any) => err?.status === 429 && err?.retryAfterMs === 45_000 && /answered 429/.test(err?.message ?? ""),
  );
});

test("ControlPlane layer flushes and detaches stationLog before closing CloudTransport", async (t) => {
  const { createServer } = await import("node:http");
  const { data } = await enrolled(t, "stillfail");
  const received: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/v1/telemetry/logs") {
        const doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        for (const r of doc.resourceLogs[0].scopeLogs[0].logRecords) received.push(r.body.stringValue);
      }
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as { port: number };
  const cloudFile = join(data, "mesh", "cloud.json");
  const cloudJson = JSON.parse(readFileSync(cloudFile, "utf8"));
  cloudJson.origin = `http://127.0.0.1:${addr.port}`;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(cloudFile, JSON.stringify(cloudJson));

  const base = Layer.mergeAll(
    Layer.succeed(Paths, { data, app: data }),
    Up.layer,
  );
  const full = ControlPlane.layer.pipe(
    Layer.provide(Layer.mergeAll(base, Key.layer.pipe(Layer.provide(base)), StationConfig.layer.pipe(Layer.provide(base)))),
  );
  let plane!: ReturnType<typeof makeControlPlane>;
  t.after(() => {
    stationLog.configure({ enabled: () => false, station: () => null, version: () => "", home: "" });
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      plane = yield* ControlPlane;
      stationLog.configure({ enabled: () => true, station: () => plane.state.state?.station ?? null, version: () => "0.1.0", home: data });
      stationLog.sendWith((body) => Effect.runPromise(plane.logs(body)), plane);
      stationLog.add({ ms: 1_000, level: "INFO", at: "station", message: "stopping before close", fields: {} });
    }).pipe(Effect.provide(full)),
  );
  // Closing the ControlPlane scope runs LIFO finalizers: stationLog must flush BEFORE CloudState closes CloudTransport.
  assert.deepEqual(received, ["stopping before close"]);
  // Confirm CloudTransport really closed (direct plane.logs now fails), while stationLog was cleanly detached.
  await assert.rejects(Effect.runPromise(plane.logs("{}")), /cloud transport closed/);
  stationLog.add({ ms: 2_000, level: "INFO", at: "station", message: "after detach", fields: {} });
  await stationLog.flush();
  assert.deepEqual(received, ["stopping before close"]);
});

test("ControlPlane.notify splits >20 recipients per notice and >50 notices per POST to match Cloud limits", async (t) => {
  const { fake, plane } = await enrolled(t, "stillfail");
  const makeNotice = (session: string, seq: number, recipients: number) => ({
    to: Array.from({ length: recipients }, (_, i) => `u${i}@example.com`),
    kind: "done",
    session,
    thread: 1,
    seq,
    title: "Build",
    by: "agent",
    text: "finished",
    at: 1_000,
  });

  // 1) Single notice with 45 recipients -> 1 POST with 3 notices (20, 20, 5), fields preserved.
  const start1 = fake.asked.length;
  await Effect.runPromise(plane.notify([makeNotice("s1", 7, 45)]));
  const posts1 = fake.asked.slice(start1).filter((a) => a.path === "/v1/stations/notify");
  assert.equal(posts1.length, 1);
  const body1 = JSON.parse(posts1[0]!.body.toString());
  assert.equal(body1.workspace, undefined);
  assert.equal(body1.notices.length, 3);
  assert.deepEqual(body1.notices.map((n: any) => n.to.length), [20, 20, 5]);
  assert.deepEqual(body1.notices.flatMap((n: any) => n.to), Array.from({ length: 45 }, (_, i) => `u${i}@example.com`));
  for (const n of body1.notices) {
    assert.deepEqual([n.session, n.seq, n.kind, n.text], ["s1", 7, "done", "finished"]);
  }

  // 2) Combined: 30 notices * 45 recipients -> 90 expanded notices -> 2 POSTs (50, 40), workspace preserved.
  const start2 = fake.asked.length;
  const many = Array.from({ length: 30 }, (_, i) => makeNotice(`s-${i}`, i, 45));
  await Effect.runPromise(plane.notify(many, "01J00000000000000000000001"));
  const posts2 = fake.asked.slice(start2).filter((a) => a.path === "/v1/stations/notify");
  assert.equal(posts2.length, 2);
  let totalNotices = 0;
  let totalRecipients = 0;
  for (const p of posts2) {
    const body = JSON.parse(p.body.toString());
    assert.equal(body.workspace, "01J00000000000000000000001");
    assert.ok(body.notices.length > 0 && body.notices.length <= 50);
    totalNotices += body.notices.length;
    for (const n of body.notices) {
      assert.ok(n.to.length > 0 && n.to.length <= 20);
      totalRecipients += n.to.length;
    }
  }
  assert.equal(totalNotices, 90);
  assert.equal(totalRecipients, 30 * 45);

  // 3) Manager-only notice (empty `to`) preserved; empty input sends 0 POSTs.
  const start3 = fake.asked.length;
  await Effect.runPromise(plane.notify([{ to: [], audience: "managers", kind: "billed", session: "billed:claude", thread: 0, seq: null, title: "ws", by: "Claude", text: "api", at: 1_000 }]));
  assert.equal(fake.asked.slice(start3).filter((a) => a.path === "/v1/stations/notify").length, 1);

  const start4 = fake.asked.length;
  await Effect.runPromise(plane.notify([]));
  assert.equal(fake.asked.slice(start4).filter((a) => a.path === "/v1/stations/notify").length, 0);
});
