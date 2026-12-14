import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { sfb1Seal, sfb1SealStream } from "../src/replica/crypto.ts";
import { S3Client, S3HttpError, S3MissingETag } from "../src/replica/s3.ts";

const target = {
  id: "s3", name: "S3", bucket: "bucket", endpoint: "https://s3.example.com", region: "auto", prefix: "",
  forcePathStyle: true, accessKeyId: "example", secretAccessKey: "example", encryptionKey: "0123456789abcdef".repeat(4),
  includeTranscripts: true,
};
const proof = (b: Buffer, etag: string | null) => ({ size: b.length, sha256: createHash("sha256").update(b).digest("hex"), etag });
const tag = '"Case-2"';
const result = (text: string) => '<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' + text + '</CompleteMultipartUploadResult>';

test("S3 tracks the sealed stream once and checks the write tag on the wire", async t => {
  const parts: Buffer[] = [];
  const conditions: (string | undefined)[] = [];
  let aborted = 0, conflict = false;
  let xml = ' \n<?xml version="1.0"?>\n' + result("<Key>a&amp;b</Key><ETag>&quot;Case-2&quot;</ETag>");
  const server = createServer(async (req, res) => {
    const query = new URL(req.url!, "http://127.0.0.1").searchParams;
    const data: Buffer[] = [];
    for await (const piece of req) data.push(piece);
    if (req.url?.endsWith("/duplicate")) {
      res.writeHead(200, ["ETag", tag, "etag", tag, "Content-Length", "0"]).end();
    } else if (req.method === "PUT") {
      parts.push(Buffer.concat(data));
      res.writeHead(200, { etag: query.has("partNumber") ? '"part"' : tag }).end();
    } else if (req.method === "POST" && query.has("uploads")) {
      parts.length = 0;
      res.end("<InitiateMultipartUploadResult><UploadId>one</UploadId></InitiateMultipartUploadResult>");
    } else if (req.method === "POST") {
      res.writeHead(200, conflict ? { etag: '"different"' } : {}).end(xml);
    } else if (req.method === "DELETE") {
      aborted++;
      res.writeHead(204).end();
    } else {
      conditions.push(req.headers.authorization?.includes("if-match") ? req.headers["if-match"] : undefined);
      const bytes = Buffer.concat(parts);
      if (req.method === "HEAD") res.writeHead(200, { etag: tag, "content-length": bytes.length }).end();
      else res.writeHead(206, { etag: tag, "content-range": "bytes 0-2/" + bytes.length }).end(bytes.subarray(0, 3));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const client = new S3Client({ ...target, endpoint: "http://127.0.0.1:" + addr.port }, { multipartThreshold: 48, multipartPartSize: 32 });
  const key = Buffer.alloc(32), ctx = { ws: "ws", origin: "o", logicalPath: "file" };
  const opts = { salt: Buffer.alloc(16), frameMax: 32 };
  const plain = Buffer.alloc(81, 7);
  const wire = sfb1Seal(key, ctx, plain, opts);
  const upload = () => client.putStreamTracked("a&b", sfb1SealStream(key, ctx, (async function* () {
    yield plain.subarray(0, 30);
    yield plain.subarray(30);
  })(), opts));
  await assert.rejects(client.putTracked("duplicate", wire), /Ambiguous/);
  await assert.rejects(client.headVersion("duplicate", tag), /Ambiguous/);
  assert.deepEqual(await client.putTracked("a&b", wire), proof(wire, tag));
  assert.deepEqual(await upload(), proof(wire, tag));
  assert.ok(parts.length > 1);
  assert.deepEqual(Buffer.concat(parts), wire);
  assert.deepEqual(await client.headVersion("a&b", tag), { size: wire.length, etag: tag });
  assert.deepEqual((await client.getRange("a&b", 0, 3, tag)).body, wire.subarray(0, 3));
  assert.deepEqual(conditions, [tag, tag]);
  conflict = true;
  await assert.rejects(upload(), /Conflicting/);
  conflict = false;
  for (xml of ["<CompleteMultipartUploadResult/>", result("<Key>a&amp;b</Key>"), result('<ETag>W/"weak"</ETag>')]) {
    assert.deepEqual(await upload(), proof(wire, null));
  }
  const bad = ["", "<Error><Code>InternalError</Code></Error>", result("<Error/>"), result("<Key>other</Key>"),
    result("<ETag>broken"), result("<ETag>one</ETag><ETag>two</ETag>"), result("").slice(0, -1), result("") + "<Error/>"];
  for (xml of bad) await assert.rejects(upload(), /CompleteMultipartUpload/);
  assert.equal(aborted, bad.length + 1);
  parts.length = 0;
  async function* reused() {
    const b = Buffer.from("a");
    yield b;
    b[0] = 98;
    yield b;
  }
  const small = await client.putStreamTracked("a&b", reused());
  assert.deepEqual(parts, [Buffer.from("ab")]);
  assert.deepEqual(small, proof(parts[0]!, tag));
});

test("S3 distinguishes missing tags from conflicts and invalid responses", async t => {
  let headers: Record<string, string> = {}, status = 200, body: string | null = null;
  t.mock.method(globalThis, "fetch", async () => new Response(body, { headers, status }));
  const client = new S3Client(target);
  const b = Buffer.from("abc");
  const read = () => client.headVersion("k", tag);
  const range = () => client.getRange("k", 0, 3, tag);
  for (const etag of [null, 'W/"weak"', "unquoted"]) {
    headers = etag ? { etag } : {};
    assert.deepEqual(await client.putTracked("k", b), proof(b, null));
    assert.deepEqual(await client.putStreamTracked("k", (async function* () { yield b; })()), proof(b, null));
  }
  headers = { etag: '"a,b"' };
  assert.deepEqual(await client.putTracked("k", b), proof(b, '"a,b"'));
  for (const name of ["etag", "content-length", "content-range"]) {
    headers = { [name]: name === "etag" ? tag + ", " + tag : "0, 0" };
    await assert.rejects(client.putTracked("k", b), /Ambiguous|Unexpected S3 upload range/);
  }
  headers = { etag: tag };
  body = "<Error/>";
  await assert.rejects(client.putTracked("k", b));
  body = null;
  status = 202;
  await assert.rejects(client.putTracked("k", b));
  headers = { "content-length": "3" };
  for (status of [202, 206, 403, 412, 503]) await assert.rejects(read(), (e: unknown) => e instanceof S3HttpError && e.status === status);
  status = 404;
  assert.equal(await read(), null);
  status = 200;
  assert.deepEqual(await read(), { size: 3, etag: null });
  for (const n of ["", "-1", "3.0", "1e3", "9007199254740992"]) {
    headers = { "content-length": n };
    await assert.rejects(read());
  }
  for (const etag of ['"case-2"', 'W/"weak"', ""]) {
    headers = { "content-length": "3", etag };
    await assert.rejects(read());
  }
  status = 206;
  body = "abc";
  headers = { "content-range": "bytes 0-2/5" };
  await assert.rejects(range(), S3MissingETag);
  headers.etag = tag + ", " + tag;
  await assert.rejects(range(), /Ambiguous/);
  headers.etag = '"case-2"';
  await assert.rejects(range(), (e: unknown) => e instanceof Error && !(e instanceof S3MissingETag));
  delete headers.etag;
  body = "ab";
  await assert.rejects(range(), (e: unknown) => e instanceof Error && !(e instanceof S3MissingETag));
});

// R2 compresses its XML answers for a client that accepts gzip, and fetch keeps content-encoding after decoding.
test("S3 uploads ask for identity encoding on every request and sign it", async t => {
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    const query = new URL(req.url!, "http://127.0.0.1").searchParams;
    for await (const _ of req) { /* drain */ }
    const op = req.method === "PUT" ? (query.has("partNumber") ? "UploadPart" : "PutObject")
      : query.has("uploads") ? "CreateMultipartUpload" : req.method === "POST" ? "CompleteMultipartUpload" : req.method!;
    const accept = req.headers["accept-encoding"] ?? "";
    const signed = /SignedHeaders=([^,]+)/.exec(req.headers.authorization ?? "")?.[1]?.split(";") ?? [];
    seen.push(op + " " + accept + (signed.includes("accept-encoding") ? " signed" : ""));
    const answer = (xml: string) => {
      if (accept === "identity") res.writeHead(200, { "content-type": "application/xml" }).end(xml);
      else res.writeHead(200, { "content-type": "application/xml", "content-encoding": "gzip" }).end(gzipSync(xml));
    };
    if (req.method === "PUT") res.writeHead(200, { etag: query.has("partNumber") ? '"part"' : tag }).end();
    else if (op === "CreateMultipartUpload") answer("<InitiateMultipartUploadResult><UploadId>one</UploadId></InitiateMultipartUploadResult>");
    else if (op === "CompleteMultipartUpload") answer(result("<ETag>&quot;Case-2&quot;</ETag>"));
    else res.writeHead(204).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const client = new S3Client({ ...target, endpoint: "http://127.0.0.1:" + addr.port }, { multipartThreshold: 48, multipartPartSize: 32 });
  const wire = Buffer.alloc(81, 7);
  assert.deepEqual(await client.putTracked("one", wire), proof(wire, tag));
  assert.deepEqual(await client.putStreamTracked("many", (async function* () { yield wire; })()), proof(wire, tag));
  assert.deepEqual(seen, ["PutObject", "CreateMultipartUpload", "UploadPart", "UploadPart", "UploadPart", "CompleteMultipartUpload"]
    .map(op => op + " identity signed"));
});
