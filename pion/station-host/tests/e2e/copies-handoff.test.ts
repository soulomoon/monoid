// One chat of a station that does not answer gone on with on another, from the copy it keeps (POST /copies/handoff,
// replica/handoff.ts, replica/AGENTS.md "One chat from a copy"), over the member door of two real hosts: refused while
// alpha answers, and for a chat of beta's own; once alpha is gone, beta reads the chat from the copy it keeps and opens a
// chat of the member's, its first message the handoff prompt; asked again with the same key, the same chat; a chat the
// copy does not hold, and a station whose copy no one keeps, refused in words. A lost station's copy is restored (POST
// /copies/restore) from a station that keeps it and from an S3 target (an S3 of the test's, in memory). On the retire harness, with the member
// door's client (member-door.ts).
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { sfb1Open } from "../../../../station/src/replica/crypto.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { setupRetireHarness, skip, given, readJson, pair, chat, texts, closers } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const json = (b: Buffer) => JSON.parse(b.toString("utf8"));

/// alpha's copy kept under beta's data, its newest head of at least `chats` chats and `messages` messages.
const keptOn = (data: string, origin: string, chats: number, messages = 2) => {
  const kept = join(data, "replicas", "w1", origin);
  if (!existsSync(kept)) return null;
  for (const gen of readdirSync(kept)) {
    const h = readJson(join(kept, gen, "head.json"));
    if (h !== null && h.chats >= chats && h.messages >= messages && Array.isArray(h.batches) && h.batches.length >= 1) return h;
  }
  return null;
};

test("a chat of a station gone on with on another from its copy, over the member door", { skip, timeout: 150_000 }, async () => {
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-handoff-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", updateChannel: "beta", profiles, maxNudges: 0 };
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const { a, b, stations, store } = await pair(["alpha", "beta"], [config, config], [{}, {}], [false, false], grantKeys);
  const [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  const one = await chat(alpha.door, store(a.data), "cc", "the chat to go on with elsewhere", both);
  await given("alpha's copy kept on beta", () => keptOn(b.data, a.id, 1), both, 90_000);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const member = await openAdminConn(ep, b.id, `127.0.0.1:${beta.meshPort()}`, signMemberJwt("w1", ep.id(), "member"));
    assert.ok(member.helloReply.ok, JSON.stringify(member.helloReply));
    const handoff = (o: object) => adminRaw(member.conn, "POST", "/copies/handoff", { "content-type": "application/json" }, Buffer.from(JSON.stringify(o)));

    // (refused before anything is read: alpha answers; a chat of beta's own; what the body lacks)
    const up = await handoff({ origin: a.id, thread: one.thread, key: "k1" });
    assert.equal(up.status, 409, up.body.toString());
    assert.equal(json(up.body).error, "alpha answers, so the chat goes on there: open it on alpha, or move it to this station");
    const own = await handoff({ origin: b.id, thread: 1 });
    assert.equal(own.status, 400);
    assert.equal(json(own.body).error, "This chat is on this station: open it here");
    assert.equal((await handoff({ origin: a.id })).status, 400);
    const modelAlone = await handoff({ origin: a.id, thread: one.thread, model: "x" });
    assert.equal(modelAlone.status, 400);
    assert.equal(json(modelAlone.body).error, "A model is named without its runtime: name the runtime too, or leave the model out");

    // (alpha gone: beta reads the chat from the copy it keeps, and opens one of the member's)
    await alpha.kill();
    const done = await handoff({ origin: a.id, thread: one.thread, key: "k1" });
    assert.equal(done.status, 200, done.body.toString() + "\n" + both());
    const opened = json(done.body);
    assert.equal(opened.keptBy, b.id, "beta keeps the copy: read here");
    assert.match(opened.session, /^chat:c-[0-9a-f]{32}$/);
    assert.equal(typeof opened.until, "number");
    const said = await texts(beta.door, opened.thread);
    assert.ok(said[0]?.startsWith(`This chat continues the chat "`), JSON.stringify(said));
    assert.ok(said[0]!.includes(`of station alpha (chat ${one.thread} there). Station alpha does not answer now, so the chat goes on here, on station beta, from the backup of it that station beta keeps.`), said[0]);
    assert.ok(said[0]!.includes("the chat to go on with elsewhere"), "its messages: " + said[0]);
    assert.ok(said[0]!.endsWith("Read these messages. Then say in this chat where the work stands and what you will do next."));
    // (asked again with the same key: the same chat, nothing said twice)
    const again = await handoff({ origin: a.id, thread: one.thread, key: "k1" });
    assert.equal(again.status, 200);
    assert.deepEqual(json(again.body), opened);
    assert.equal((await texts(beta.door, opened.thread)).filter((t) => t.startsWith("This chat continues")).length, 1);
    // (a chat the copy does not hold; a station whose copy no one keeps)
    const noChat = await handoff({ origin: a.id, thread: 999999 });
    assert.equal(noChat.status, 404, noChat.body.toString());
    assert.equal(json(noChat.body).error, "alpha's backup does not hold this chat (it may have begun after the last backup): open it on alpha once it is back");
    // (a station whose copy may be on one that does not answer, alpha now: not taken for one that keeps none)
    const nobody = await handoff({ origin: "9".repeat(64), thread: 1 });
    assert.equal(nobody.status, 503, nobody.body.toString());
    assert.equal(json(nobody.body).error, "The stations that keep 99999999's backup do not answer now, or are not updated yet: try again in a few minutes, or update them first");
  } finally {
    await ep.close?.();
    await beta.stop();
  }
});

test("a lost station's copy brought to a station with no chat of its own and taken back as it starts again, over the member door", { skip, timeout: 150_000 }, async () => {
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-restore-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", updateChannel: "beta", profiles, maxNudges: 0 };
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const { a, b, stations, start, store } = await pair(["alpha", "beta"], [config, config], [{}, {}], [false, false], grantKeys);
  const [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  const one = await chat(alpha.door, store(a.data), "cc", "the chat to take back", both);
  const head = await given("alpha's copy kept on beta", () => keptOn(b.data, a.id, 1), both, 90_000);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const eps = [await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }), await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" })];
  let again: Awaited<ReturnType<typeof start>> | null = null;
  try {
    const at = (port: number | null) => `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, b.id, at(beta.meshPort()), signMemberJwt("w1", eps[0]!.id()));
    const member = await openAdminConn(eps[1]!, b.id, at(beta.meshPort()), signMemberJwt("w1", eps[1]!.id(), "member"));
    const restore = (conn: any, o: object) => adminRaw(conn, "POST", "/copies/restore", { "content-type": "application/json" }, Buffer.from(JSON.stringify(o)));
    const asked = { station: a.id, gen: head.gen, from: { station: b.id } };
    const notManager = await restore(member.conn, asked);
    assert.equal(notManager.status, 403);
    assert.equal(json(notManager.body).error, "only the workspace's owners and admins restore a lost station's chats");
    const lacking = await restore(owner.conn, { station: a.id, from: { station: b.id } });
    assert.equal(lacking.status, 400);
    assert.equal(json(lacking.body).error, "station, gen and from: {station} or {s3} are needed");
    const notCopy = await restore(owner.conn, { station: "x", gen: head.gen, from: { station: b.id } });
    assert.equal(notCopy.status, 409);
    assert.equal(json(notCopy.body).error, "not a copy's name");
    // (alpha has chats of its own: nothing is taken back into it)
    const alphaOwner = await openAdminConn(eps[1]!, a.id, at(alpha.meshPort()), signMemberJwt("w1", eps[1]!.id()));
    const ownChats = await restore(alphaOwner.conn, { station: b.id, gen: head.gen, from: { station: b.id } });
    assert.equal(ownChats.status, 409);
    assert.equal(json(ownChats.body).error, "this station has chats of its own: a copy is taken back only into a new one");

    // (alpha lost: its copy brought to beta, kept until beta starts again and its restore builder takes it back)
    await alpha.kill();
    const begun = await restore(owner.conn, asked);
    assert.equal(begun.status, 202, begun.body.toString());
    assert.deepEqual(json(begun.body), { restoring: true });
    const ready = await given("the copy brought, ready to take back", () => readJson(join(b.data, "restore", "ready.json")), both, 60_000);
    assert.deepEqual(ready, { origin: a.id, workspace: "w1", gen: head.gen, name: "alpha", from: b.id });
    for (const batch of head.batches) assert.ok(existsSync(join(b.data, "restore", "copy", head.gen, "log", batch)), batch);
    await beta.stop();
    again = await start(1);
    const back = await given("alpha's chat taken back on beta", async () => {
      const said = await texts(again!.door, one.thread).catch(() => null);
      return said !== null && said.includes("the chat to take back") ? said : null;
    }, () => again!.err(), 60_000);
    assert.ok(back.includes("the chat to take back"));
    assert.equal(existsSync(join(b.data, "restore", "ready.json")), false, "the copy let go once taken back");
  } finally {
    for (const ep of eps) await ep.close?.();
    await again?.stop();
  }
});

/// An S3 of the test's, path-style, in memory: objects PUT, GET, and listed (ListObjectsV2, one page).
async function memoryS3(): Promise<{ endpoint: string; objects: Map<string, Buffer> }> {
  const objects = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const parts: Buffer[] = [];
    req.on("data", (d) => parts.push(d));
    req.on("end", () => {
      const key = decodeURIComponent(url.pathname).replace(/^\/[^/]+\/?/, "");
      if (req.method === "PUT") { objects.set(key, Buffer.concat(parts)); res.writeHead(200).end(); return; }
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        res.writeHead(200, { "content-type": "application/xml" }).end(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join("")}</ListBucketResult>`);
        return;
      }
      if (req.method === "GET" && objects.has(key)) { res.writeHead(200).end(objects.get(key)); return; }
      if (req.method === "POST") { res.writeHead(200, { "content-type": "application/xml" }).end("<DeleteResult></DeleteResult>"); return; }
      res.writeHead(404, { "content-type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => server.close());
  return { endpoint: `http://127.0.0.1:${(server.address() as any).port}`, objects };
}

test("a lost station's copy brought from an S3 target, opened as its worker sealed it, and taken back as the station starts again", { skip, timeout: 150_000 }, async () => {
  const s3 = await memoryS3();
  const encryptionKey = randomBytes(32).toString("hex");
  const backup = { stations: [], acceptOthers: true, uploadMbps: 0, s3: [{ id: "r2", name: "Bucket", endpoint: s3.endpoint, bucket: "bkt", prefix: "pfx", accessKeyId: "AK", secretAccessKey: "SK", encryptionKey, includeTranscripts: true }] };
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-s3-restore-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", updateChannel: "beta", profiles, maxNudges: 0, backup };
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const { a, b, stations, start, store } = await pair(["alpha", "beta"], [config, config], [{}, {}], [false, false], grantKeys);
  const [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  const one = await chat(alpha.door, store(a.data), "cc", "the chat kept in S3", both);
  const key = Buffer.from(encryptionKey, "hex");
  const tag = (s: string) => createHmac("sha256", key).update(s).digest("hex").slice(0, 32);
  const originTag = tag(`origin:${a.id}`);
  const base = `pfx/${tag("ws:w1")}/${originTag}/`;
  const gen = await given("alpha's copy whole in S3", () => {
    for (const [k, enc] of s3.objects) {
      if (!k.startsWith(base + "head/") || !k.endsWith(".enc")) continue;
      const g = k.slice((base + "head/").length, -".enc".length);
      const h = JSON.parse(sfb1Open(key, { ws: "w1", origin: originTag, logicalPath: `head/${g}` }, enc).toString("utf8"));
      if (
        h?.chats >= 1 &&
        h?.messages >= 2 &&
        !h.partial &&
        Array.isArray(h.batches) &&
        h.batches.length >= 1 &&
        h.batches.every((x: string) => s3.objects.has(`${base}log/${g}/${x}.enc`))
      ) return g;
    }
    return null;
  }, both, 90_000);
  await alpha.kill();
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  let again: Awaited<ReturnType<typeof start>> | null = null;
  try {
    const owner = await openAdminConn(ep, b.id, `127.0.0.1:${beta.meshPort()}`, signMemberJwt("w1", ep.id()));
    const begun = await adminRaw(owner.conn, "POST", "/copies/restore", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ station: a.id, gen, from: { s3: "r2" } })));
    assert.equal(begun.status, 202, begun.body.toString());
    const ready = await given("the copy brought from S3", () => readJson(join(b.data, "restore", "ready.json")), both, 60_000);
    assert.deepEqual(ready, { origin: a.id, workspace: "w1", gen, name: "alpha", from: "s3:r2" });
    await beta.stop();
    again = await start(1);
    const back = await given("alpha's chat taken back on beta from S3", async () => {
      const said = await texts(again!.door, one.thread).catch(() => null);
      return said !== null && said.includes("the chat kept in S3") ? said : null;
    }, () => again!.err(), 60_000);
    assert.ok(back.includes("the chat kept in S3"));
  } finally {
    await ep.close?.();
    await again?.stop();
  }
});
