import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { test, type TestContext } from "node:test";
import { sfb1Open, sfb1Seal } from "../src/replica/crypto.ts";
import { S3Client, S3HttpError, S3_RANGE_MAX, isS3Conflict } from "../src/replica/s3.ts";
import { S3Fence, type S3Tombstone } from "../src/replica/s3-fence.ts";

const target = {
  id: "r2", name: "R2", bucket: "bucket", endpoint: "https://s3.example.com", region: "auto", prefix: "backup",
  forcePathStyle: true, accessKeyId: "example", secretAccessKey: "example", encryptionKey: "0123456789abcdef".repeat(4),
  includeTranscripts: true,
};
const origin = "a".repeat(64);
const other = "b".repeat(64);
const sha = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const none = async () => {};
const client = () => new S3Client(target, { now: () => 0, multipartThreshold: 1 });

function store(t: TestContext) {
  const data = new Map<string, Buffer>();
  const s = { data, probes: 0, ignore: "", missingTag: false, fail: "", before: async (_key: string) => {} };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const key = new URL(url).pathname.slice("/bucket/".length);
    const headers = new Headers(init.headers);
    const get = init.method === "GET";
    if (!get) await s.before(key);
    const old = data.get(key);
    const etag = (b: Buffer) => s.ignore === "etag" ? '"fixed"' : '"' + sha(b) + '"';
    const answer = (b: Buffer) => new Response(get ? new Uint8Array(b) : null, { headers: s.missingTag ? {} : { etag: etag(b) } });
    if (get) return old ? answer(old) : new Response(null, { status: 404 });
    assert.equal(init.method, "PUT");
    if (key.endsWith(".probe")) s.probes++;
    if (s.fail && key.endsWith(s.fail)) return new Response(null, { status: 503 });
    const cond = headers.has("if-match") ? "if-match" : "if-none-match";
    assert.ok(headers.get("authorization")?.includes(cond));
    const expected = headers.get(cond);
    if (cond === "if-none-match") assert.equal(expected, "*");
    if (s.ignore !== cond && (cond === "if-match" ? !old || expected !== etag(old) : !!old)) {
      return new Response(null, { status: 412 });
    }
    const body = Buffer.from(init.body as Uint8Array);
    data.set(key, body);
    return answer(body);
  });
  return s;
}

test("S3 exact and suffix reads sign the range and stop at the response limit", async (t) => {
  let status = 206, range = "bytes 2-4/5", body = "abc", etag = '"v1"', size = "";
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const h = new Headers(init.headers);
    assert.ok(h.get("authorization")?.includes("range"));
    if (h.has("if-match")) assert.ok(h.get("authorization")?.includes("if-match"));
    calls.push(h.get("range")!);
    const headers = new Headers({ "content-range": range, etag });
    if (size) headers.set("content-length", size);
    return new Response(body, { status, headers });
  });
  const c = client();
  const read = () => c.getRange("k", 2, 3, '"v1"');
  assert.deepEqual(await read(), { total: 5, etag, body: Buffer.from(body) });
  assert.equal((await c.getRange("k", null, 3)).total, 5);
  range = "bytes 0-2/3";
  assert.equal((await c.getRange("k", null, 9)).total, 3);
  for (const [at, length] of [[-1, 1], [1, 0], [1.1, 2], [Number.MAX_SAFE_INTEGER, 1], [0, S3_RANGE_MAX + 1]]) {
    await assert.rejects(c.getRange("k", at, length));
  }
  assert.deepEqual(calls, ["bytes=2-4", "bytes=-3", "bytes=-9"]);
  for (range of ["bytes 1-3/5", "bytes 2-5/6", "bytes 2-4/4", "bytes 2-4/*", "bytes 2-4/9007199254740992"]) {
    await assert.rejects(read());
  }
  range = "bytes 2-4/5";
  etag = '"changed"';
  await assert.rejects(read());
  etag = '"v1"';
  size = "4";
  await assert.rejects(read());
  size = "";
  body = "ab";
  await assert.rejects(read());
  body = "abcd";
  await assert.rejects(read(), /exceeds/);
  status = 200;
  await assert.rejects(read(), /200/);
  status = 409;
  await assert.rejects(read(), isS3Conflict);
});

test("S3 takeover wins against an in-flight deletion and an independent claimant", async (t) => {
  const s = store(t);
  const f = new S3Fence(client(), "ws", origin);
  assert.equal(await f.read(null, none), null);
  const first = await f.claim(origin);
  const event = { sessionTag: f.sessionTag("k", 10), deletedAt: 7, archiveId: null };
  assert.notEqual(event.sessionTag, f.sessionTag("k", 11));
  const checkpoint = await f.commit(first, origin, other, [event]);
  const competitor = new S3Fence(client(), "ws", origin);
  const observed = await competitor.read(null, none);
  assert.ok(observed);
  s.before = async (key) => {
    if (key.endsWith("/fence.enc")) {
      s.before = none;
      await competitor.claimFormerly(observed, other, origin);
    }
  };
  await assert.rejects(f.commit(checkpoint, origin, origin, [{ ...event, deletedAt: 8 }]), isS3Conflict);
  await assert.rejects(f.claimFormerly(checkpoint, "c".repeat(64), origin), isS3Conflict);
  const seen: S3Tombstone[] = [];
  const latest = await f.read(first.pin, async (events) => { seen.push(...events); });
  assert.ok(latest);
  assert.deepEqual(seen, [event]);
  assert.equal(latest.pin.owner, other);
  assert.equal(latest.pin.epoch, 2);
  assert.equal(latest.pin.revision, 3);
  assert.equal(latest.root, other);
  await assert.rejects(f.commit(latest, origin, null, []), /owner/);
  await assert.rejects(f.claim(origin), isS3Conflict);
  assert.equal(s.probes, 7);
});

test("S3 replay requires a complete chain to the pin and an intact fence", async (t) => {
  const s = store(t);
  const f = new S3Fence(client(), "ws", origin);
  const first = await f.claim(origin);
  const key = f.base + "/fence.enc";
  const old = s.data.get(key)!;
  const event = { sessionTag: f.sessionTag("k", 1), deletedAt: 2, archiveId: "1".repeat(32) };
  const a = await f.commit(first, origin, other, [event]);
  const b = await f.commit(a, origin, null, [{ ...event, deletedAt: 3 }]);
  const seen: number[] = [];
  const take = async (events: S3Tombstone[]) => { seen.push(...events.map(e => e.deletedAt)); };
  await f.read(a.pin, take);
  await f.read(b.pin, take);
  assert.deepEqual(seen, [3]);
  await assert.rejects(f.read(first.pin, async () => { throw new Error("disk"); }), /disk/);
  await f.read(first.pin, take);
  assert.deepEqual(seen, [3, 3, 2]);
  await assert.rejects(f.read({ ...a.pin, ledger: other }, none));
  await assert.rejects(f.read({ ...b.pin, hash: other }, none), /fork/);
  const page = f.base + "/" + a.pin.ledger + "/tombstones.enc";
  s.data.set(page, old);
  await assert.rejects(f.read(first.pin, none));
  s.data.delete(page);
  await assert.rejects(f.read(first.pin, none));
  s.data.set(key, old);
  await assert.rejects(f.read(b.pin, none), /rollback/);
  s.data.delete(key);
  await assert.rejects(f.read(first.pin, none));
});

test("S3 blocks writes when conditions, ETags or storage fail", async (t) => {
  const s = store(t);
  for (s.ignore of ["if-match", "if-none-match", "etag"]) {
    await assert.rejects(new S3Fence(client(), "ws", origin).claim(origin), /ignored/);
    assert.equal(s.data.size, 1);
  }
  s.ignore = "";
  const c = client();
  const f = new S3Fence(c, "ws", origin);
  const a = await f.claim(origin);
  s.missingTag = true;
  const read = await f.read(null, none);
  assert.ok(read && !read.etag);
  await assert.rejects(f.claimFormerly(read, other, origin));
  await assert.rejects(c.putConditional("k", Buffer.from("b"), null), /ETag/);
  for (const tag of ["*", 'W/"x"', '"a","b"', '"\nx"']) await assert.rejects(c.putConditional("k", Buffer.alloc(0), tag));
  assert.equal((await c.getObject("k")).toString(), "b");
  s.missingTag = false;
  const event = { sessionTag: other, archiveId: null, deletedAt: 4 };
  await assert.rejects(f.commit(a, origin, null, Array(513).fill(event)));
  for (s.fail of ["tombstones.enc", "fence.enc"]) {
    await assert.rejects(f.commit(a, origin, null, [event]), S3HttpError);
    assert.deepEqual((await f.read(null, none))?.pin, a.pin);
  }
});

test("SFB1 fence and deletion page match Pion through another endpoint", async (t) => {
  const s = store(t);
  const f = new S3Fence(client(), "ws", origin);
  const base = "backup/archive/210bb07260131424ba3cf305b51d5b7b/64a0c04d8c7423bf2374d8cb175be3f2";
  const scope = "c012ef71a77abed1cff5ea4c9889dc4af74ddecaff2c86b81c01c550ee278e9b";
  assert.equal(f.base, base);
  const sessionTag = f.sessionTag("synthetic", 17);
  const key = Buffer.from(target.encryptionKey, "hex");
  const ctx = (name: string) => ({ ws: "ws", origin, logicalPath: "archive/" + scope + "/" + name });
  const pageText = "T1 1 2 -\n" + sessionTag + " 23 -";
  const fenceText = (hash: string) => "F1 " + origin + " 1 2 - " + hash;
  // Check the Node writer with its own random salts against the same wire format.
  const state = await f.commit(await f.claim(origin), origin, null, [{ sessionTag, deletedAt: 23, archiveId: null }]);
  const written = s.data.get(base + "/" + state.pin.ledger + "/tombstones.enc")!;
  assert.equal(sfb1Open(key, ctx("tombstones"), written).toString(), pageText);
  assert.equal(sfb1Open(key, ctx("fence"), s.data.get(base + "/fence.enc")!).toString(), fenceText(sha(written)));
  // Reproduce the exact objects from the Pion writer. Its test uses salts 1, 2 and 3.
  const salt = Buffer.alloc(16);
  salt[0] = 2;
  const page = sfb1Seal(key, ctx("tombstones"), Buffer.from(pageText), { salt });
  salt[0] = 3;
  const fence = sfb1Seal(key, ctx("fence"), Buffer.from(fenceText(sha(page))), { salt });
  assert.equal(sha(page), "acc991ba4b85d55bbcbd14d75c206d0ebf8b5cf11988abb5d6200f31cddd5d7d");
  assert.equal(sha(fence), "c64ce07c8ccf1780dd6d190e3983d90acf3ae97627cc8418511f8471f84e9368");
  s.data.set(base + "/fence.enc", fence);
  s.data.set(base + "/" + sha(page) + "/tombstones.enc", page);
  const moved = new S3Fence(new S3Client({ ...target, endpoint: "https://mirror.example.com", id: "new" }), "ws", origin);
  const events: S3Tombstone[] = [];
  assert.equal((await moved.read(null, async (page) => { events.push(...page); }))?.pin.hash, sha(fence));
  assert.deepEqual(events, [{ sessionTag, archiveId: null, deletedAt: 23 }]);
  for (const isolated of [new S3Fence(client(), "ws2", origin), new S3Fence(client(), "ws", other),
    new S3Fence(new S3Client({ ...target, prefix: "elsewhere" }), "ws", origin)]) {
    s.data.set(isolated.base + "/fence.enc", fence);
    await assert.rejects(isolated.read(null, none));
  }
});

test("Node sends the signed range with one identity encoding", async (t) => {
  const requests: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    requests.push(req.headers);
    res.writeHead(206, { "Content-Range": "bytes 2-4/5", ETag: '"v1"' });
    res.end("abc");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const c = new S3Client({ ...target, endpoint: `http://127.0.0.1:${addr.port}` }, { now: () => 0 });
  const result = await c.getRange("k", null, 3, '"v1"');
  assert.equal(result.body.toString(), "abc");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]["accept-encoding"], "identity");
  const signed = c.signRequest("GET", "k", {}, Buffer.alloc(0), { range: "bytes=-3", "if-match": '"v1"' });
  for (const [key, value] of Object.entries(signed.headers)) assert.equal(requests[0][key], value);
});

test("only a verified former owner can advance a legacy backup directly to epoch two", async (t) => {
  const s = store(t);
  const f = new S3Fence(client(), "ws", origin);
  await assert.rejects(f.claim(other));
  await assert.rejects(f.claimFormerly(null, other, "c".repeat(64)));
  assert.equal(s.data.size, 0);
  const current = await f.claimFormerly(null, other, origin);
  assert.equal(current.pin.epoch, 2);
  assert.equal(current.pin.revision, 2);
  await assert.rejects(f.claim(origin), isS3Conflict);
  await assert.rejects(f.claimFormerly(null, "c".repeat(64), origin), isS3Conflict);
  await assert.rejects(f.claimFormerly(current, "c".repeat(64), origin));
  const updated = await f.commit(current, other, other, []);
  await assert.rejects(f.claimFormerly(current, "c".repeat(64), other), isS3Conflict);
  assert.equal((await f.read(null, none))?.pin.hash, updated.pin.hash);
});

const probeName = "/ba7d9f1ffeea16dffcb87cddc471a25af769445165cdd5044218842a88d43fca.probe";

test("concurrent S3 probes use one private marker per workspace and origin", async (t) => {
  const s = store(t);
  const shared = client();
  const a = new S3Fence(shared, "ws", origin);
  const b = new S3Fence(shared, "ws2", origin);
  const c = new S3Fence(client(), "ws", other);
  const old = "backup/archive/conditional-write-probe";
  s.data.set(old, Buffer.from("user data"));
  const [first] = await Promise.all([a.claim(origin), b.claim(origin), c.claim(other)]);
  assert.equal(s.data.get(old)?.toString(), "user data");
  assert.equal(s.data.get(a.base + probeName)?.toString(), "e7fe2d81d567423776b593e259623d23bebee0e0b486449a9deda10add6643e5");
  for (const f of [a, b, c]) {
    const markers = [...s.data.keys()].filter(k => k.startsWith(f.base + "/") && k.endsWith(".probe"));
    assert.equal(markers.length, 1);
  }
  assert.equal(s.probes, 12);
  const next = await new S3Fence(shared, "ws", origin).commit(first, origin, null, []);
  assert.equal(s.probes, 12);
  await new S3Fence(client(), "ws", origin).commit(next, origin, null, []);
  assert.equal(s.probes, 15);
  assert.equal(s.data.size, 7);
});

test("S3 never writes over an unknown probe marker, even when the target ignores conditions", async (t) => {
  const s = store(t);
  const f = new S3Fence(client(), "ws", origin);
  const key = f.base + probeName;
  s.ignore = "if-none-match";
  for (const value of ["0", "1", "a".repeat(64), "user data"]) {
    s.data.set(key, Buffer.from(value));
    await assert.rejects(f.claim(origin), /Unexpected S3 probe marker/);
    assert.equal(s.data.get(key)?.toString(), value);
  }
  assert.equal(s.probes, 0);
  assert.equal(s.data.size, 1);
});
