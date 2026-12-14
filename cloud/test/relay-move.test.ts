// Movable relay auto-refresh via `move_to` allowlist and `x-stillfail-relay-now` on `POST /v1/relays/load`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digest } from "../src/auth.ts";
import { hasMetricSample, hasRelayCounterSample } from "../src/relay-metrics.ts";
import { moveTargetAllowed, parseMoveTo, RELAY_MOVE_QUIET_SEC } from "../src/relay-registry.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function connectStation(h: Harness, token: string) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  const enrolled = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: id, signature: await sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${id}`), version: "0.5.0" }),
  });
  assert.equal(enrolled.status, 200);
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", {
    headers: { upgrade: "websocket", "x-stillfail-station": id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await sign(`stillfail-station-connect-v1:${h.origin}:${id}:${ts}`) },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || frames.push(JSON.parse(event.data as string))));
  ws.accept();
  await h.heard(ws);
  return { state: () => frames.filter((f) => f.type === "state").at(-1), heard: () => h.heard(ws) };
}

async function listenEvents(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` } });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: any[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || got.push(JSON.parse(event.data as string))));
  return { take: async () => (await h.heard(ws), got.splice(0).map((e) => e.type)) };
}

test("pure helpers: parseMoveTo, moveTargetAllowed, and hasMetricSample", () => {
  assert.deepEqual(parseMoveTo("203.0.113.10, 203.0.113.20:8443, 203.0.113.10"), ["203.0.113.10", "203.0.113.20:8443"]);
  assert.deepEqual(parseMoveTo(["203.0.113.10", "203.0.113.20:443"]), ["203.0.113.10", "203.0.113.20:443"]);
  assert.equal(parseMoveTo(null), null);
  assert.equal(parseMoveTo(""), null);
  assert.equal(parseMoveTo([]), null);
  assert.equal(parseMoveTo("example.com"), "invalid_move_to");
  assert.equal(parseMoveTo("203.0.113.256"), "invalid_move_to");
  assert.equal(parseMoveTo("203.0.113.10:0"), "invalid_move_to");
  assert.equal(parseMoveTo("203.0.113.10:70000"), "invalid_move_to");
  assert.equal(parseMoveTo("203.0.113.10,"), "invalid_move_to");
  assert.equal(parseMoveTo(Array.from({ length: 17 }, (_, i) => `203.0.113.${i + 1}`)), "invalid_move_to");

  assert.equal(moveTargetAllowed(["203.0.113.20"], "https://203.0.113.10", "https://203.0.113.20"), true);
  assert.equal(moveTargetAllowed(["203.0.113.20"], "https://203.0.113.10:8443", "https://203.0.113.20:8443"), true);
  assert.equal(moveTargetAllowed(["203.0.113.20"], "https://203.0.113.10", "https://203.0.113.20:8443"), false);
  assert.equal(moveTargetAllowed(["203.0.113.20:8443"], "https://203.0.113.10", "https://203.0.113.20:8443"), true);
  assert.equal(moveTargetAllowed(["203.0.113.20:8443"], "https://203.0.113.10", "https://203.0.113.20"), false);
  assert.equal(moveTargetAllowed(["203.0.113.20"], "https://relay.example", "https://203.0.113.20"), false);

  assert.equal(hasMetricSample(""), false);
  assert.equal(hasMetricSample("# only comment\n   \n"), false);
  assert.equal(hasMetricSample("not a valid metric line"), false);
  assert.equal(hasMetricSample("relayserver_bytes_sent_total NaN\n"), false);
  assert.equal(hasMetricSample("relayserver_bytes_sent_total 0\n"), true);
  assert.equal(hasMetricSample("iroh_relay_accepts_total 5\n"), true);
  assert.equal(hasMetricSample("node_load1 0.12\n"), true);

  assert.equal(hasRelayCounterSample("relayserver_bytes_sent_total 0\n"), true);
  assert.equal(hasRelayCounterSample("relayserver_accepts_total 5\n"), true);
  assert.equal(hasRelayCounterSample("relayserver_unknown_total 1\n"), false);
  assert.equal(hasRelayCounterSample("relayserver_bytes_sent_total -1\n"), false);
  assert.equal(hasRelayCounterSample("relayserver_bytes_sent_total NaN\n"), false);
  assert.equal(hasRelayCounterSample("foo_bar 1\n"), false);
});

test("movable relay: allowlist enforcement, source IP check, move broadcast, entry cascade, token revocation, and port change", async () => {
  const IP_A = "203.0.113.10";
  const IP_B = "203.0.113.20";
  const IP_C = "203.0.113.30";
  const URL_A = `https://${IP_A}`;
  const URL_B = `https://${IP_B}`;
  const URL_C_PORT = `https://${IP_C}:8443`;
  const ENTRY = "https://203.0.113.99:8443";
  const OTHER = "https://203.0.113.50";

  const h = await harness({ relayUrls: OTHER, relayNames: { [OTHER]: "其他" } });
  try {
    const tokens = { alice: await h.login("alice") };
    const alice = h.as(tokens.alice);
    const admin = (path: string, body: unknown) =>
      h.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const me = async () => (await (await alice("GET", "/v1/me")).json()) as { relay_urls: string[]; relay_entries: string[]; relay_entry_targets: Record<string, string> };

    const w = ((await (await alice("POST", "/v1/workspaces", { name: "Lab" })).json()) as any).id as string;
    const s = await connectStation(h, ((await (await alice("POST", `/v1/workspaces/${w}/enrollments`, { name: "s" })).json()) as any).token);
    const events = await listenEvents(h, tokens.alice.access_token);

    // Enroll relay A
    const tokA = (await (await admin("/v1/admin/relays/token", { name: "L4ES中继", url: URL_A })).json()) as { token: string };
    const enrolled = await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tokA.token, url: URL_A }) });
    assert.equal(enrolled.status, 200);
    const { secret } = (await enrolled.json()) as { secret: string };

    // Add an entry pointing to URL_A and a pending URL-locked token for URL_A
    assert.equal((await admin("/v1/admin/relays/put", { url: ENTRY, name: "入口A", target: URL_A })).status, 200);
    const pendingTok = (await (await admin("/v1/admin/relays/token", { name: "待用", url: URL_A })).json()) as { token: string };

    // Invalid move_to rejected (entry, own, non-IPv4, bad syntax, unenrolled/missing row)
    assert.equal((await admin("/v1/admin/relays/put", { url: ENTRY, name: "入口A", target: URL_A, move_to: [IP_B] })).status, 400);
    assert.equal((await admin("/v1/admin/relays/put", { url: h.origin, name: "CF", move_to: [IP_B] })).status, 400);
    assert.equal((await admin("/v1/admin/relays/put", { url: URL_A, name: "L4ES中继", move_to: ["bad.host"] })).status, 400);
    assert.equal((await admin("/v1/admin/relays/put", { url: OTHER, name: "其他", move_to: [IP_B] })).status, 400);
    assert.equal((await admin("/v1/admin/relays/put", { url: "https://203.0.113.88", name: "未注册", move_to: [IP_B] })).status, 400);

    // Configure move_to on URL_A (allows IP_A, IP_B on same port, IP_C on 8443, and OTHER for conflict test)
    assert.equal((await admin("/v1/admin/relays/put", { url: URL_A, name: "L4ES中继", move_to: [IP_A, IP_B, `${IP_C}:8443`, "203.0.113.50"] })).status, 200);
    const listed = (await (await admin("/v1/admin/relays/list", {})).json()) as any;
    const rowA = listed.relays.find((r: any) => r.url === URL_A);
    assert.deepEqual(rowA.move_to, [IP_A, IP_B, `${IP_C}:8443`, "203.0.113.50"]);

    // Drain prior events
    await events.take();

    const postLoad = (headers: Record<string, string>, body = "relayserver_bytes_sent_total 0\n") =>
      h.fetch("/v1/relays/load", { method: "POST", headers, body });

    // Payload validation happens BEFORE relayHeard: empty / garbage / oversized (including streaming no-CL & multi-byte UTF-8) rejected cleanly
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A }, "")).status, 400);
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A }, "# comment\ngarbage\n")).status, 400);
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A }, "a 1\n".repeat(70_000))).status, 413);
    const loads: any = await h.mf.getDurableObjectNamespace("RELAY_LOAD", "api");
    const loadDo = loads.get(loads.idFromName("primary"));
    // End each stream on the first excess byte. Otherwise cancellation can race the remaining writes.
    const limit = 256 * 1024;
    const encoder = new TextEncoder();
    for (const padding of ["中".repeat(80_000), ""]) {
      const prefix = `relayserver_bytes_sent_total 1\n# ${padding}`;
      const text = prefix + " ".repeat(limit - encoder.encode(prefix).byteLength) + "\n";
      const bytes = encoder.encode(text);
      assert.equal(bytes.byteLength, limit + 1);
      if (padding) assert.ok(text.length < limit);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, limit / 2));
          controller.enqueue(bytes.subarray(limit / 2));
          controller.close();
        },
      });
      const response = await h.fetch("/v1/relays/load", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A },
        body: stream,
        duplex: "half",
      } as RequestInit);
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "too_large" });
      assert.equal(await loadDo.lastSampled(URL_A), null);
      assert.deepEqual(await events.take(), []);
    }

    // M3: Managed row without x-stillfail-relay-now -> 409 relay_now_required
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "cf-connecting-ip": IP_A })).status, 409);

    // M2: Same URL but mismatched or missing cf-connecting-ip -> 403 not_from_relay
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_B })).status, 403);
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A })).status, 403);

    // M2: Same URL with matching cf-connecting-ip -> 200 { ok: true, url: URL_A }, zero broadcasts
    const okSame = await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A });
    assert.equal(okSame.status, 200);
    assert.deepEqual(await okSame.json(), { ok: true, url: URL_A });
    assert.deepEqual(await events.take(), []);

    // M5: Unlisted target IP or unauthorized port -> 403 relay_move_forbidden
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": "https://203.0.113.77", "cf-connecting-ip": "203.0.113.77" })).status, 403);
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": `${URL_B}:9443`, "cf-connecting-ip": IP_B })).status, 403);

    // M6: Target URL already taken by OTHER -> 409 relay_taken
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": OTHER, "cf-connecting-ip": "203.0.113.50" })).status, 409);

    // M7: Incumbent A reported recently (< 150s) -> B rejected with 409 relay_elsewhere
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_B, "cf-connecting-ip": IP_B })).status, 409);
    assert.deepEqual(await events.take(), []);

    // Advance clock past quiet window (150s) and quarantine URL_A first to verify move clears quarantine too
    const dirs: any = await h.mf.getDurableObjectNamespace("DIRECTORY", "api");
    const dir = dirs.get(dirs.idFromName("primary"));
    await dir.relaySetQuarantined([{ url: URL_A, quarantined_at: h.now() }]);
    await events.take();
    await dir.advanceClock(RELAY_MOVE_QUIET_SEC + 10);

    // Move with unrelated metric (no parsed relayserver_*_total) rejected 400 without moving
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_B, "cf-connecting-ip": IP_B }, "foo_bar 1\n")).status, 400);
    assert.deepEqual((await me()).relay_urls, [h.origin, OTHER]); // URL_A is still quarantined, not moved

    // M4: B claims the row -> 200 { ok: true, url: URL_B }, 1 broadcast, entry target cascaded, pending token revoked
    const moved = await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_B, "cf-connecting-ip": IP_B }, "relayserver_bytes_sent_total 42\n");
    assert.equal(moved.status, 200);
    assert.deepEqual(await moved.json(), { ok: true, url: URL_B });
    await h.settled();
    await s.heard();

    // Subsequent valid reports continue recording under the new URL
    await dir.advanceClock(60);
    const followUp = await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_B, "cf-connecting-ip": IP_B }, "relayserver_bytes_sent_total 142\n");
    assert.equal(followUp.status, 200);
    assert.deepEqual(await followUp.json(), { ok: true, url: URL_B });
    const [viewB] = await loadDo.view([URL_B]);
    assert.equal(viewB.today.bytes, 100, "subsequent valid samples continue recording under new URL");

    const meAfter = await me();
    assert.deepEqual(meAfter.relay_urls, [h.origin, OTHER, URL_B]);
    assert.deepEqual(meAfter.relay_entries, [ENTRY]);
    assert.deepEqual(meAfter.relay_entry_targets, { [ENTRY]: URL_B });
    assert.deepEqual(s.state().relay_urls, [h.origin, OTHER, URL_B]);
    assert.deepEqual(await events.take(), ["workspaces", "relays"]);

    // Pending token for URL_A was revoked on move
    assert.equal((await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: pendingTok.token, url: URL_A }) })).status, 403);

    // M5: Port change via explicit IP:port entry in move_to works after quiet window (including valid 0 counter)
    await dir.advanceClock(RELAY_MOVE_QUIET_SEC + 10);
    const movedPort = await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_C_PORT, "cf-connecting-ip": IP_C });
    assert.equal(movedPort.status, 200);
    assert.deepEqual(await movedPort.json(), { ok: true, url: URL_C_PORT });

    // M9: Re-enroll revokes old secret and preserves move_to
    const reTok = (await (await admin("/v1/admin/relays/token", { name: "L4ES中继", url: URL_C_PORT })).json()) as { token: string };
    const reEnrolled = await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: reTok.token, url: URL_C_PORT }) });
    assert.equal(reEnrolled.status, 200);
    const { secret: secret2 } = (await reEnrolled.json()) as { secret: string };
    assert.equal((await postLoad({ authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_C_PORT, "cf-connecting-ip": IP_C })).status, 403);
    assert.equal((await postLoad({ authorization: `Bearer ${secret2}`, "x-stillfail-relay-now": URL_C_PORT, "cf-connecting-ip": IP_C })).status, 200);
    const listedAfter = (await (await admin("/v1/admin/relays/list", {})).json()) as any;
    assert.deepEqual(listedAfter.relays.find((r: any) => r.url === URL_C_PORT).move_to, [IP_A, IP_B, `${IP_C}:8443`, "203.0.113.50"]);

    // Clearing move_to: null returns row to normal enrolled relay (ignores x-stillfail-relay-now, no cf-connecting-ip required)
    assert.equal((await admin("/v1/admin/relays/put", { url: URL_C_PORT, name: "L4ES中继", move_to: null })).status, 200);
    const afterClear = await postLoad({ authorization: `Bearer ${secret2}`, "x-stillfail-relay-now": URL_A }, "foo_bar 1\n");
    assert.equal(afterClear.status, 200);
    assert.deepEqual(await afterClear.json(), { ok: true, url: URL_C_PORT });
  } finally {
    await h.close();
  }
});

test("movable relay: persistent incumbent check survives Directory cold start, TOCTOU check rejects concurrent report, and global sample expiry works", async () => {
  const IP_A = "203.0.113.10";
  const IP_B = "203.0.113.20";
  const URL_A = `https://${IP_A}`;
  const URL_B = `https://${IP_B}`;
  const persist = mkdtempSync(join(tmpdir(), "stillfail-relay-move-"));
  let h1: Harness | null = null;
  let h2: Harness | null = null;
  try {
    h1 = await harness({ persist });
    const admin1 = (path: string, body: unknown) =>
      h1!.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h1!.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const tok = (await (await admin1("/v1/admin/relays/token", { name: "L4ES", url: URL_A })).json()) as { token: string };
    const { secret } = (await (await h1.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tok.token, url: URL_A }) })).json()) as { secret: string };
    assert.equal((await admin1("/v1/admin/relays/put", { url: URL_A, name: "L4ES", move_to: [IP_A, IP_B] })).status, 200);

    // A reports once, persisting sample in RelayLoad
    assert.equal((await h1.fetch("/v1/relays/load", { method: "POST", headers: { authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_A, "cf-connecting-ip": IP_A }, body: "iroh_relay_accepts_total 1\n" })).status, 200);

    // Close and reopen harness on same persistence dir -> cold Directory (empty in-memory #lastHeard), persisted RelayLoad.lastSampled
    await h1.close();
    h1 = null;
    h2 = await harness({ persist });

    // B attempts move immediately after Directory cold start -> STILL rejected by persistent RelayLoad.lastSampled!
    const coldReject = await h2.fetch("/v1/relays/load", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "x-stillfail-relay-now": URL_B, "cf-connecting-ip": IP_B },
      body: "relayserver_accepts_total 1\n",
    });
    assert.equal(coldReject.status, 409);

    // TOCTOU test: advance clock past quiet window, run relayHeard (gets checkedSeq), then A reports before relayCommitMove -> commit MUST fail 409
    const dirs: any = await h2.mf.getDurableObjectNamespace("DIRECTORY", "api");
    const dir = dirs.get(dirs.idFromName("primary"));
    const loads: any = await h2.mf.getDurableObjectNamespace("RELAY_LOAD", "api");
    const loadDo = loads.get(loads.idFromName("primary"));
    await dir.advanceClock(RELAY_MOVE_QUIET_SEC + 10);

    const secretHash = await digest(secret);
    const heard = await dir.relayHeard(secretHash, "", IP_B, URL_B);
    assert.equal(heard.kind, "move");
    // Concurrent report from A arrives before commit -> commit MUST reject and leave URL_A unchanged
    const concurrentA = await dir.relayHeard(secretHash, "", IP_A, URL_A);
    assert.equal(concurrentA.kind, "ok");
    await assert.rejects(() => dir.relayCommitMove(secretHash, heard.fromUrl, heard.toUrl, IP_B, null, heard.checkedSeq));
    assert.deepEqual((await dir.relaysNow()).listed.map((r: any) => r.url), [URL_A], "TOCTOU concurrent report blocked move");

    // Global sample expiry: advance > 8 days, record on another relay, verify URL_A's expired sample is pruned globally
    await dir.advanceClock(9 * 86_400);
    await loadDo.record(h2.origin, { sent: 1, recv: 1, frames: 1, packets: 1, dropped: 0, accepts: 1, disconnects: 0 });
    assert.equal(await loadDo.lastSampled(URL_A), null, "old URL sample pruned globally after KEEP");
  } finally {
    await h1?.close();
    await h2?.close();
    rmSync(persist, { recursive: true, force: true });
  }
});

test("movable relay: concurrent move race lets winner publish URL and rejects loser with 409 relay_taken", async () => {
  const IP_1 = "203.0.113.11";
  const IP_2 = "203.0.113.12";
  const IP_TARGET = "203.0.113.25";
  const URL_1 = `https://${IP_1}`;
  const URL_2 = `https://${IP_2}`;
  const URL_TARGET = `https://${IP_TARGET}`;

  const h = await harness();
  try {
    const admin = (path: string, body: unknown) =>
      h.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });

    // Enroll two movable relays both allowed to move to URL_TARGET
    const tok1 = (await (await admin("/v1/admin/relays/token", { name: "R1", url: URL_1 })).json()) as { token: string };
    const { secret: sec1 } = (await (await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tok1.token, url: URL_1 }) })).json()) as { secret: string };
    assert.equal((await admin("/v1/admin/relays/put", { url: URL_1, name: "R1", move_to: [IP_1, IP_TARGET] })).status, 200);

    const tok2 = (await (await admin("/v1/admin/relays/token", { name: "R2", url: URL_2 })).json()) as { token: string };
    const { secret: sec2 } = (await (await h.fetch("/v1/relays/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tok2.token, url: URL_2 }) })).json()) as { secret: string };
    assert.equal((await admin("/v1/admin/relays/put", { url: URL_2, name: "R2", move_to: [IP_2, IP_TARGET] })).status, 200);

    const dirs: any = await h.mf.getDurableObjectNamespace("DIRECTORY", "api");
    const dir = dirs.get(dirs.idFromName("primary"));
    const loads: any = await h.mf.getDurableObjectNamespace("RELAY_LOAD", "api");
    const loadDo = loads.get(loads.idFromName("primary"));

    const hash1 = await digest(sec1);
    const hash2 = await digest(sec2);

    // Interleaving: BOTH R1 and R2 call relayHeard and see URL_TARGET free simultaneously
    const heard1 = await dir.relayHeard(hash1, "", IP_TARGET, URL_TARGET);
    const heard2 = await dir.relayHeard(hash2, "", IP_TARGET, URL_TARGET);
    assert.equal(heard1.kind, "move");
    assert.equal(heard2.kind, "move");

    // R1 commits first and writes its first sample on URL_TARGET
    const commit1 = await dir.relayCommitMove(hash1, heard1.fromUrl, heard1.toUrl, IP_TARGET, null, heard1.checkedSeq);
    assert.equal(commit1.moved, true);
    await loadDo.record(URL_TARGET, { sent: 1234, recv: 0, frames: 0, packets: 0, dropped: 0, accepts: 1, disconnects: 0 });
    const firstSampledAt = await loadDo.lastSampled(URL_TARGET);
    assert.notEqual(firstSampledAt, null);

    // R2 now attempts to commit to URL_TARGET -> fails 409 relay_taken, leaving R1's listing & sample intact
    await assert.rejects(() => dir.relayCommitMove(hash2, heard2.fromUrl, heard2.toUrl, IP_TARGET, null, heard2.checkedSeq));
    const r2Http = await h.fetch("/v1/relays/load", {
      method: "POST",
      headers: { authorization: `Bearer ${sec2}`, "x-stillfail-relay-now": URL_TARGET, "cf-connecting-ip": IP_TARGET },
      body: "relayserver_bytes_sent_total 99\n",
    });
    assert.equal(r2Http.status, 409);
    assert.deepEqual(await r2Http.json(), { error: "relay_taken" });
    assert.equal(await loadDo.lastSampled(URL_TARGET), firstSampledAt);
    assert.deepEqual((await dir.relaysNow()).listed.map((r: any) => r.url).sort(), [URL_2, URL_TARGET].sort());
  } finally {
    await h.close();
  }
});
