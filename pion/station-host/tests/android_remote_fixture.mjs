import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:tls";
import {
  FrameReader, decodePairingMessage, decodeRemoteMessage, frameMessage,
  pbBytes, pbMessage, pbString, pbVarint,
} from "../../../station/src/devices/android-tv/proto.ts";
import { adminCall } from "./e2e/member-door.ts";

async function certificate(dir) {
  await mkdir(dir);
  execFileSync("openssl", ["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=TV fixture", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  return { key: await readFile(join(dir, "key.pem")), cert: await readFile(join(dir, "cert.pem")) };
}

function rsa(cert) {
  const { n, e } = new X509Certificate(cert).publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from(n, "base64url"), Buffer.from(e, "base64url")]);
}

export async function verifyAndroidRemote({ member, origin, token, data }) {
  const host = "127.0.0.77";
  const primary = await certificate(join(data, "tv-primary"));
  const replacement = await certificate(join(data, "tv-replacement"));
  let pin;
  let clientCert;
  let pingAnswered = false;
  const keys = [];
  const controlEvents = new EventEmitter();
  const sockets = new Set();
  const options = { ...primary, requestCert: true, rejectUnauthorized: false };
  const wire = (socket, receive) => {
    sockets.add(socket);
    const decoder = new FrameReader();
    socket.on("data", bytes => { for (const frame of decoder.push(bytes)) receive(frame); });
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    return payload => socket.write(frameMessage(payload));
  };
  const pairing = createServer(options, socket => {
    clientCert = socket.getPeerCertificate().raw;
    assert.ok(clientCert?.length);
    const tail = Buffer.from("bc17", "hex");
    const secret = createHash("sha256").update(rsa(clientCert)).update(rsa(primary.cert)).update(tail).digest();
    pin = Buffer.concat([secret.subarray(0, 1), tail]).toString("hex");
    const send = wire(socket, frame => {
      const request = decodePairingMessage(frame);
      assert.equal(request.protocolVersion, 2);
      assert.equal(request.status, 200);
      const tags = { pairing_request: 11, pairing_option: 20, pairing_configuration: 31, pairing_secret: 41 };
      if (request.kind === "pairing_secret") assert.deepEqual(request.secret, secret);
      assert.ok(tags[request.kind], request.kind);
      send(Buffer.concat([pbVarint(1, 2), pbVarint(2, 200), pbMessage(tags[request.kind], [
        ...(request.kind === "pairing_request" ? [pbString(1, "Remote fixture")] : []),
      ])]));
    });
  });
  const control = createServer(options, socket => {
    assert.deepEqual(socket.getPeerCertificate().raw, clientCert);
    const send = wire(socket, frame => {
      const request = decodeRemoteMessage(frame);
      if (request.kind === "remote_configure") {
        send(pbMessage(8, [pbVarint(1, 7)]));
        send(pbMessage(2, [pbVarint(1, 622)]));
        send(pbMessage(40, [pbVarint(1, 1)]));
        send(pbMessage(50, [pbVarint(6, 25), pbVarint(7, 10), pbVarint(8, 0)]));
      } else if (request.kind === "remote_ping_response") {
        assert.equal(request.val1, 7);
        pingAnswered = true;
      } else if (request.kind === "remote_key_inject") {
        keys.push(request.keyCode);
        controlEvents.emit("key");
      }
    });
    send(pbMessage(1, [pbVarint(1, 622), pbBytes(2, Buffer.concat([pbString(1, "Remote fixture"), pbString(2, "Fixtures")]))]));
  });
  pairing.listen(0, host);
  control.listen(6466, host);
  let attached;
  try {
    await Promise.all([once(pairing, "listening"), once(control, "listening")]);
    const post = (path, body) => adminCall(member, "POST", "/devices" + path, {}, Buffer.from(JSON.stringify(body)));
    const start = await post("/pair/start", {
      kind: "android_tv", identifier: host, protocols: ["atv_remote"], pairPort: pairing.address().port,
    });
    assert.equal(start.status, 200, start.body);
    const request = JSON.parse(start.body);
    assert.equal(request.protocol, "atv_remote");
    assert.equal(request.deviceProvidesPin, true);
    assert.match(pin, /^[0-9a-f]{6}$/);
    const wrong = (pin[0] === "0" ? "1" : "0") + pin.slice(1);
    const rejected = await post("/pair/finish", { pairId: request.pairId, pin: wrong });
    assert.equal(rejected.status, 422, rejected.body);
    assert.equal(JSON.parse(rejected.body).code, "invalid_pin");
    const finished = await post("/pair/finish", { pairId: request.pairId, pin });
    assert.equal(finished.status, 200, finished.body);
    assert.deepEqual(JSON.parse(finished.body).pairedProtocols, ["atv_remote"]);
    const added = await post("", { kind: "android_tv", name: "Remote over TLS", target: host, pairId: request.pairId });
    assert.equal(added.status, 200, added.body);
    attached = JSON.parse(added.body).device.id;
    const call = async (action, args = {}) => {
      const reply = await fetch(origin + "/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "device_control", arguments: { device: attached, action, args } } }),
      });
      assert.equal(reply.status, 200);
      return (await reply.json()).result;
    };
    const status = await call("status");
    assert.equal(status.isError ?? false, false, JSON.stringify(status));
    assert.deepEqual(JSON.parse(status.content[0].text), {
      online: true, protocol: "atv_remote", model: "Remote fixture", vendor: "Fixtures",
      power: "on", volume: 10, volumeMax: 25, muted: false,
    });
    assert.equal(pingAnswered, true);
    const [button] = await Promise.all([
      call("remote", { key: "select" }),
      once(controlEvents, "key", { signal: AbortSignal.timeout(5000) }),
    ]);
    assert.equal(button.isError ?? false, false, JSON.stringify(button));
    assert.deepEqual(JSON.parse(button.content[0].text), { ok: true, key: "select", keyCode: 23, press: "single", repeat: 1 });
    assert.deepEqual(keys, [23]);
    control.setSecureContext(replacement);
    const changed = await call("status");
    assert.match(changed.content[0].text, /certificate changed/);
  } finally {
    if (attached) await adminCall(member, "DELETE", "/devices/" + attached);
    for (const socket of sockets) socket.destroy();
    pairing.close();
    control.close();
  }
}
