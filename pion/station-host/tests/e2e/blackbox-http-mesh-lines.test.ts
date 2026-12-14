// Black-box HTTP member-door parity tests (Batch 9C): mesh member-door admission & refusal
// (corresponds to station/test/mesh-lines.test.ts: valid member JWT admitted, wrong workspace
// JWT refused with structured error, expired JWT refused, wrong device-id JWT refused,
// malformed token refused, and valid connection continues serving cleanly after refusals)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: mesh member-door hello admits valid JWT and refuses wrong workspace, wrong device & malformed tokens cleanly", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;

    // 1. Wrong workspace JWT -> refused with structured error (no ok: true).
    const wrongWs = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w-unknown", eps[0]!.id(), "owner", { sub: "u-x", email: "x@example.com" }));
    assert.ok(!wrongWs.helloReply.ok, `wrong workspace must be refused: ${JSON.stringify(wrongWs.helloReply)}`);
    assert.match(String(wrongWs.helloReply.error ?? ""), /workspace/i);

    // 2. Wrong device-id bound in JWT -> refused with structured error.
    const wrongDev = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", "f".repeat(64), "owner", { sub: "u-d", email: "d@example.com" }));
    assert.ok(!wrongDev.helloReply.ok, `wrong device id must be refused: ${JSON.stringify(wrongDev.helloReply)}`);
    assert.ok(typeof wrongDev.helloReply.error === "string" && wrongDev.helloReply.error.length > 0);

    // 3. Malformed JWT -> refused with structured error.
    const badTok = await openAdminConn(eps[2]!, a.id, at, "not.a.valid.jwt");
    assert.ok(!badTok.helloReply.ok, `malformed token must be refused: ${JSON.stringify(badTok.helloReply)}`);
    assert.ok(typeof badTok.helloReply.error === "string" && badTok.helloReply.error.length > 0);

    // 4. Untrusted signing key refusal: control stream gives error & closes, connection closes with credential_refused, logged once without client connected.
    // (as the station's log says a line: `<time>  INFO mesh: <message>`, log.ts)
    const ended = () => station.said().split("\n").filter((l) => / INFO mesh: connection ended error=/.test(l));
    const endedLines = () => ended().length;
    await given("the three refusals' connections ended", () => endedLines() === 3, station.err, 5000);
    const endedBefore = endedLines();
    const untrusted = makeGrantKeysAndSigner();
    const epUntrusted = await bound();
    try {
      const uConn = await epUntrusted.connect({ id: a.id, relays: [], ips: [at] }, Buffer.from("stillfail/admin/1"));
      const uCtrl = await uConn.openBi();
      await writeLine(uCtrl, { credential: untrusted.signMemberJwt("w1", epUntrusted.id(), "owner", { sub: "u-bad", email: "bad@example.com" }), protocol: 2 });
      const uReader = new LineReader(uCtrl);
      const refusal = await uReader.line();
      assert.equal(typeof refusal.error, "string", `untrusted refusal must carry error string: ${JSON.stringify(refusal)}`);
      assert.equal(await uReader.chunk(), null, "control stream must finish after refusal line");
      const closedReason = await uConn.closed();
      assert.match(String(closedReason), /credential_refused/, `expected credential_refused close reason, got ${closedReason}`);
      // (counted in everything it said: the three refusals before already said `credential_refused` in its tail)
      await given("refusal connection ended logged", () => endedLines() > endedBefore, station.err, 5000);
      // Said once for this refusal (one line beside the three refusals' before it): never again as the station's stopping
      // or as another close of the same connection.
      assert.equal(endedLines(), endedBefore + 1, station.err());
      assert.match(ended()[endedBefore]!, / INFO mesh: connection ended error=credential_refused(?:\s|$)/, station.err());
      assert.ok(!new RegExp(`client connected [^\\n]*device=${epUntrusted.id().slice(0, 12)}`).test(station.err()), "refused device must not log client connected");
    } finally {
      await epUntrusted.close();
    }

    // 5. Valid JWT with traceparent: admitted, logs client connected with device/trace/via=direct, serves HTTP, and logs ended with why & lasted on close.
    const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
    const okDev = eps[3]!;
    const okConn = await okDev.connect({ id: a.id, relays: [], ips: [at] }, Buffer.from("stillfail/admin/1"));
    const okCtrl = await okConn.openBi();
    await writeLine(okCtrl, {
      credential: signMemberJwt("w1", okDev.id(), "owner", { sub: "u-ok", email: "ok@example.com" }),
      protocol: 2,
      traceparent: `00-${TRACE}-00f067aa0ba902b7-01`,
    });
    const okHello = await new LineReader(okCtrl).line();
    assert.equal(okHello.ok, true, JSON.stringify(okHello));
    const shortDev = okDev.id().slice(0, 12);
    await given(
      "client connected line with email, device, trace, via=direct",
      () => station.err().includes(`client connected email=ok@example.com device=${shortDev} trace=${TRACE} via=direct`),
      station.err,
      5000,
    );
    const st = await adminRaw(okConn, "GET", "/status", { "stillfail-lang": "en" });
    assert.equal(st.status, 200, st.body.toString("utf8"));

    okConn.close(0, "gone to the background");
    await given(
      "a device's connection ended line with device, trace, why, lasted",
      () => new RegExp(`a device's connection ended device=${shortDev} trace=${TRACE} why=gone to the background lasted=\\d+(?:\\s|$)`).test(station.err()),
      station.err,
      5000,
    );
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
