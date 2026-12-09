// Black-box HTTP member-door parity tests (Batch 5D): upload-waits.test.ts
// (POST /uploads, POST /uploads/parts chunked assembly + duplicate offset retry idempotency +
// concurrent second-chunk race + sha256 dedup clone, POST /threads/:id/messages with staged
// JPEG/MP4 attachments, and GET /sessions/:key/files + /parts roundtrip with stillfail-total)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { film, jpeg } from "../../../../client/core-ts/test/media-bytes.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("blackbox HTTP: staged uploads, chunked parts retry/concurrency/sha256 dedup, message attach, and file readback", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers, grant_keys: grantKeys, joined: [] };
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
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "member", { sub: "u-ada", email: "ada@example.com" }));
    assert.ok(member.helloReply.ok);

    const created = await adminRaw(member.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc" })));
    assert.equal(created.status, 200, created.body.toString());
    const { key, thread } = JSON.parse(created.body.toString()) as { key: string; thread: { id: number } };

    // 1. Single-shot POST /uploads with JPEG bytes.
    const photo = Buffer.from(jpeg(1140, 2616));
    const up = await adminRaw(member.conn, "POST", "/uploads?name=photo.jpg", {
      "content-type": "application/octet-stream",
      "content-length": String(photo.length),
    }, photo);
    assert.equal(up.status, 200, up.body.toString());
    const upJson = JSON.parse(up.body.toString());
    assert.equal(typeof upJson.path, "string");
    assert.equal(upJson.size, photo.length);

    // 2. Chunked POST /uploads/parts: first chunk, duplicate offset retry, concurrent second chunk race, sha256 dedup.
    const clip = Buffer.from(film(1920, 1080, { ms: 12_500, frames: 375, large: true }));
    const half = Math.floor(clip.length / 2);
    const part = async (pid: string, offset: number, bytes: Buffer, extra = "") => {
      const q = `id=${encodeURIComponent(pid)}&name=clip.mp4&size=${clip.length}&offset=${offset}${extra}`;
      const r = await adminRaw(member.conn, "POST", `/uploads/parts?${q}`, {
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
      }, bytes);
      return { status: r.status, text: r.body.toString(), json: JSON.parse(r.body.toString()) };
    };

    const first = await part("clipclip01", 0, clip.subarray(0, half));
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.have, half);

    const again = await part("clipclip01", 0, clip.subarray(0, half));
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.have, half);

    const [one, two] = await Promise.all([
      part("clipclip01", half, clip.subarray(half)),
      part("clipclip01", half, clip.subarray(half)),
    ]);
    assert.equal(one.status, 200, one.text);
    assert.equal(two.status, 200, two.text);
    assert.equal(one.json.have, clip.length);
    assert.equal(two.json.have, clip.length);
    assert.equal(one.json.file.size, clip.length);
    assert.equal(two.json.file.path, one.json.file.path);

    // Deduplicated clone by sha256 with empty body.
    const cloned = await part("clipclip02", 0, Buffer.alloc(0), `&sha256=${sha256(clip)}`);
    assert.equal(cloned.status, 200, cloned.text);
    assert.equal(cloned.json.have, clip.length);
    assert.equal(cloned.json.file.size, clip.length);

    // 3. Attach both staged files to a message on the thread.
    const msgBody = Buffer.from(JSON.stringify({
      text: "look at these",
      attachments: [
        { path: upJson.path, name: "photo.jpg" },
        { path: one.json.file.path, name: "clip.mp4" },
      ],
    }));
    const sent = await adminRaw(member.conn, "POST", `/threads/${thread.id}/messages`, {
      "content-type": "application/json",
      "content-length": String(msgBody.length),
    }, msgBody);
    assert.equal(sent.status, 200, sent.body.toString());

    // 4. Read back the uploaded photo via GET /sessions/:key/files and clip via GET /sessions/:key/parts.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    let savedPhoto = "";
    let savedClip = "";
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      const row = db.prepare("SELECT attachments FROM entries WHERE thread = ? AND kind = 'message' AND author_kind = 'person' ORDER BY n DESC LIMIT 1").get(thread.id) as { attachments: string };
      const atts = JSON.parse(row.attachments) as Array<{ name: string; path: string }>;
      savedPhoto = basename(atts.find((x) => x.name === "photo.jpg")!.path);
      savedClip = basename(atts.find((x) => x.name === "clip.mp4")!.path);
    } finally {
      db.close();
    }

    const readPhoto = await adminRaw(member.conn, "GET", `/sessions/${encodeURIComponent(key)}/files?name=${encodeURIComponent(savedPhoto)}`);
    assert.equal(readPhoto.status, 200, readPhoto.body.toString());
    assert.deepEqual(readPhoto.body, photo, "photo bytes must roundtrip intact");

    const readClipPart = await adminRaw(member.conn, "GET", `/sessions/${encodeURIComponent(key)}/parts?name=${encodeURIComponent(savedClip)}&offset=0&length=${half}`);
    assert.equal(readClipPart.status, 200, readClipPart.body.toString());
    assert.equal(readClipPart.headers["stillfail-total"], String(clip.length));
    assert.deepEqual(readClipPart.body, clip.subarray(0, half), "clip first half must roundtrip intact");
  } finally {
    await ep.close();
    await station.stop();
  }
});
