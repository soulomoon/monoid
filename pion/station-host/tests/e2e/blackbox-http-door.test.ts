// Black-box QUIC member-door parity tests for `station/test/door.test.ts:254-273`:
// live backpressured QUIC control-stream write-queue stall/drain, deaf-peer refusal fail-open close,
// and expiring-credential close under unread control-stream replies against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const ADMIN_ALPN = Buffer.from("stillfail/admin/1");

function makeCustomSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
  const grantKeys = {
    keys: [{ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, kid: "k1" }],
  };
  const signJwt = (ws: string, device: string, ttlSec: number, role = "owner", identity = { sub: "u-lin", email: "lin@example.com" }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "k1" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        iss: "stillfail-cloud",
        ws,
        device,
        sub: identity.sub,
        email: identity.email,
        name: "Lin",
        role,
        iat: nowSec - 10,
        exp: nowSec + ttlSec,
        sid: "sid-door-e2e",
      }),
    ).toString("base64url");
    const sig = cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  return { grantKeys, signJwt };
}

test("blackbox QUIC door: backpressured control-stream write-queue drain, deaf-peer refusal fail-open close, and clean shutdown", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signJwt } = makeCustomSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] as any[] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;

    // 1. Deaf peer sends a refused hello and NEVER reads from the control stream:
    //    station closes the QUIC connection via fail-open cap with `credential_refused` and stays healthy.
    const deafConn = await eps[0]!.connect({ id: a.id, relays: [], ips: [at] }, ADMIN_ALPN);
    const deafCtrl = await deafConn.openBi();
    await writeLine(deafCtrl, { credential: "bad.jwt.token" });
    const deafCloseReason = await Promise.race([
      deafConn.closed(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("deaf refused door did not close within 10s")), 10000)),
    ]);
    assert.ok(String(deafCloseReason).includes("credential_refused"), `expected credential_refused close, got ${JSON.stringify(deafCloseReason)}`);

    // 2. Live QUIC control-stream backpressure saturation (>4 MiB stream_receive_window) & drain:
    //    admit a valid member, stop reading the control stream, pipeline 150,000 invalid renewal lines
    //    (~2.85 MiB sent -> ~4.95 MiB of server replies, exceeding the 4 MiB QUIC stream_receive_window so
    //    server istream.write genuinely stalls on flow control), confirm a concurrent /overview request
    //    still returns 200 while control writes are blocked, then drain all 150,000 replies.
    const goodCred = signJwt("w1", eps[1]!.id(), 3600);
    const member = await openAdminConn(eps[1]!, a.id, at, goodCred);
    assert.equal(member.helloReply.ok, true);

    const RENEWAL_LINE = Buffer.from('{"credential":"x"}\n', "utf8");
    const BURST = 150_000;
    const CHUNK_LINES = 3000;
    const chunkBuf = Buffer.concat(Array.from({ length: CHUNK_LINES }, () => RENEWAL_LINE));
    const sendBurst = async (ctrl: typeof member.ctrl, count: number) => {
      let sent = 0;
      while (sent < count) {
        const n = Math.min(CHUNK_LINES, count - sent);
        await ctrl.write(n === CHUNK_LINES ? chunkBuf : Buffer.concat(Array.from({ length: n }, () => RENEWAL_LINE)));
        sent += n;
      }
    };
    await sendBurst(member.ctrl, BURST);

    // While server control-stream writes are genuinely stalled on the 4 MiB QUIC receive window,
    // a request stream on the same connection still succeeds immediately.
    const ov = await adminRaw(member.conn, "GET", "/overview", { "stillfail-lang": "en" });
    assert.equal(ov.status, 200, `expected 200 /overview during saturated control backpressure, got ${ov.status}`);

    // Now drain all 150,000 queued control-stream replies and verify >4 MiB was buffered/delivered.
    let drainedLines = 0;
    let drainedBytes = 0;
    let firstReply = "";
    let carry = "";
    while (drainedLines < BURST) {
      const chunk = await member.ctrlReader.chunk();
      assert.ok(chunk !== null, `unexpected EOF after draining ${drainedLines}/${BURST} control replies`);
      drainedBytes += chunk.length;
      const text = carry + chunk.toString("utf8");
      const parts = text.split("\n");
      carry = parts.pop()!;
      for (const line of parts) {
        if (drainedLines === 0) firstReply = line;
        drainedLines += 1;
      }
    }
    assert.equal(drainedLines, BURST);
    assert.ok(drainedBytes > 4 * 1024 * 1024, `expected >4 MiB of control replies to exceed stream_receive_window, got ${drainedBytes} bytes`);
    const parsedFirst = JSON.parse(firstReply);
    assert.equal(typeof parsedFirst.error, "string", `expected soft-error renewal reply, got ${firstReply}`);

    // Confirm a valid renewal still succeeds cleanly after draining the saturated write queue.
    await writeLine(member.ctrl, { credential: goodCred });
    const afterDrain = await member.ctrlReader.line();
    assert.equal(afterDrain.ok, true, `expected ok renewal after drain, got ${JSON.stringify(afterDrain)}`);

    // 3. Expiring credential closes the connection on time even while control-stream writes are
    //    genuinely stalled past the 4 MiB QUIC receive window (never read by client).
    const shortCred = signJwt("w1", eps[2]!.id(), 3);
    const expiring = await openAdminConn(eps[2]!, a.id, at, shortCred);
    assert.equal(expiring.helloReply.ok, true);
    await sendBurst(expiring.ctrl, BURST);
    const expiredReason = await Promise.race([
      expiring.conn.closed(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("expiring door with saturated control stream did not close within 10s")), 10000)),
    ]);
    assert.ok(String(expiredReason).includes("credential_expired"), `expected credential_expired close, got ${JSON.stringify(expiredReason)}`);

    // Station remains responsive after both deaf refusal and unread-control expiry closes.
    const ovAfter = await adminRaw(member.conn, "GET", "/overview", { "stillfail-lang": "en" });
    assert.equal(ovAfter.status, 200);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
