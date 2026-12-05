import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createTcp } from "node:net";
import { createServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("../scripts/native-handoff.mjs", import.meta.url));

/** A child Node that imports fetchHandoff, trusting `cert`, with these environment variables; its stdout as JSON. */
async function child(code: string, env: Record<string, string>) {
  const run = spawn(process.execPath, ["--input-type=module", "-e",
    `import { fetchHandoff } from ${JSON.stringify(new URL("../scripts/native-handoff.mjs", import.meta.url).href)};\n${code}`],
  { env: { ...process.env, STILLFAIL_DIRECT_DNS: "", ...env } });
  let stdout = "", stderr = "";
  run.stdout.on("data", (chunk) => { stdout += chunk; });
  run.stderr.on("data", (chunk) => { stderr += chunk; });
  const [status] = await once(run, "exit");
  assert.equal(status, 0, stderr);
  return { out: JSON.parse(stdout), stderr };
}

test("the handoff reaches the releases Worker at CI's DNS addresses in turn, then by the usual route", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=app.still.fail", "-addext", "subjectAltName=DNS:app.still.fail"], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);

  // The Worker: a PUT's body is answered back, a GET has bytes of every value, /redirect points elsewhere.
  const archive = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 31 + 7) % 256));
  const requests: { method: string | undefined; url: string | undefined; host: string | undefined; authorization: string | undefined; servername: string | false | null; length: number }[] = [];
  const https = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url: req.url, host: req.headers.host, authorization: req.headers.authorization,
        servername: (req.socket as TLSSocket).servername, length: body.length });
      if (req.url === "/redirect") res.writeHead(302, { location: "https://elsewhere.example/" }).end();
      else if (req.method === "PUT") res.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
      else res.end(archive);
    });
  });
  // In front of it, on one port: the first `refuse` connections are cut before TLS, as a route that is down.
  let refuse = 0, connections = 0;
  const front = createTcp((socket) => {
    connections++;
    if (refuse > 0) { refuse--; socket.destroy(); return; }
    https.emit("connection", socket);
  });
  front.listen(0, "127.0.0.1");
  await once(front, "listening");
  t.after(() => front.close());
  const port = (front.address() as { port: number }).port;

  // CI's DNS server: every query answered with `answers`, each an A record.
  let answers = ["127.0.0.1", "127.0.0.1"], silent = false;
  const queries: string[] = [];
  const dns = createSocket("udp4");
  dns.on("message", (msg, peer) => {
    if (silent) return;
    const labels: string[] = [];
    for (let at = 12; msg[at];) {
      const size = msg[at]!;
      labels.push(msg.subarray(at + 1, at + 1 + size).toString());
      at += size + 1;
    }
    queries.push(labels.join("."));
    const header = Buffer.from(msg.subarray(0, 12));
    header.writeUInt16BE(0x8180, 2); header.writeUInt16BE(answers.length, 6); header.writeUInt16BE(0, 8); header.writeUInt16BE(0, 10);
    const records = answers.map((ip) => Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, ...ip.split(".").map(Number)]));
    dns.send(Buffer.concat([header, msg.subarray(12), ...records]), peer.port, peer.address);
  });
  dns.bind(0, "127.0.0.1");
  await once(dns, "listening");
  t.after(() => dns.close());
  const env = { NODE_EXTRA_CA_CERTS: cert, STILLFAIL_DIRECT_DNS: `127.0.0.1:${dns.address().port}` };
  const worker = `https://app.still.fail:${port}`;
  // Any request that reaches the machine's own routing says so instead.
  const usual = `const usual = []; globalThis.fetch = async (at, init) => { usual.push([String(at), init?.redirect ?? null]); return new Response("usual route"); };`;

  await t.test("a PUT and a GET go directly, with the Worker's Host and TLS name and every byte", async () => {
    const { out } = await child(`${usual}
      const body = Buffer.from(${JSON.stringify(archive.toString("base64"))}, "base64");
      const put = await fetchHandoff("${worker}/releases/ci-natives", { method: "PUT", headers: { authorization: "Bearer token" }, body, redirect: "error" });
      const echoed = Buffer.from(await put.arrayBuffer());
      const get = await fetchHandoff("${worker}/releases/ci-natives/key?x=1", { redirect: "error" });
      const got = Buffer.from(await get.arrayBuffer());
      console.log(JSON.stringify({ put: put.status, echoed: echoed.toString("base64"), get: get.status, got: got.toString("base64"), usual }));`, env);
    assert.deepEqual(out, { put: 200, echoed: archive.toString("base64"), get: 200, got: archive.toString("base64"), usual: [] });
    assert.deepEqual(requests.splice(0), [
      { method: "PUT", url: "/releases/ci-natives", host: `app.still.fail:${port}`, authorization: "Bearer token", servername: "app.still.fail", length: archive.length },
      { method: "GET", url: "/releases/ci-natives/key?x=1", host: `app.still.fail:${port}`, authorization: undefined, servername: "app.still.fail", length: 0 },
    ]);
    assert.ok(queries.length > 0 && queries.every((query) => query === "app.still.fail"));
  });

  await t.test("a route that is down is said and the next address taken", async () => {
    refuse = 1; connections = 0;
    const { out, stderr } = await child(`${usual}
      const get = await fetchHandoff("${worker}/releases/ci-natives/key", { redirect: "error" });
      console.log(JSON.stringify({ status: get.status, length: (await get.arrayBuffer()).byteLength, usual }));`, env);
    assert.deepEqual(out, { status: 200, length: archive.length, usual: [] });
    assert.equal(connections, 2);
    assert.match(stderr, /native-handoff: GET \/releases\/ci-natives\/key at 127\.0\.0\.1 failed \(.+\); trying the next route/);
    assert.equal(requests.splice(0).length, 1);
  });

  await t.test("with both addresses down, the usual route is remembered for later requests and falls back to direct if it fails", async () => {
    refuse = 2; connections = 0;
    const { out, stderr } = await child(`
      const usual = [];
      let failUsual = false;
      globalThis.fetch = async (at, init) => {
        usual.push([String(at), init?.redirect ?? null]);
        if (failUsual) throw new Error("proxy down");
        return new Response("usual route");
      };
      const first = await fetchHandoff("${worker}/releases/ci-natives/key1", { redirect: "error" });
      const t1 = await first.text();
      const second = await fetchHandoff("${worker}/releases/ci-natives/key2", { redirect: "error" });
      const t2 = await second.text();
      failUsual = true;
      const third = await fetchHandoff("${worker}/releases/ci-natives/key3", { redirect: "error" });
      const len3 = (await third.arrayBuffer()).byteLength;
      console.log(JSON.stringify({ t1, t2, len3, usual }));`, env);
    assert.deepEqual(out, {
      t1: "usual route",
      t2: "usual route",
      len3: archive.length,
      usual: [
        [`${worker}/releases/ci-natives/key1`, "error"],
        [`${worker}/releases/ci-natives/key2`, "error"],
        [`${worker}/releases/ci-natives/key3`, "error"],
      ],
    });
    // Request 1 tried both direct connections (2 refused); request 2 skipped direct completely (0); request 3 fell back to direct (1).
    assert.equal(connections, 3);
    assert.equal(stderr.match(/trying the next route/g)?.length, 2);
    assert.match(stderr, /by the usual route failed \(proxy down\); trying direct routes/);
    assert.equal(requests.splice(0).length, 1);
  });

  await t.test("a DNS server that cannot be used leaves it to the usual route", async () => {
    const { out, stderr } = await child(`${usual}
      const get = await fetchHandoff("${worker}/releases/ci-natives/key", { redirect: "error" });
      console.log(JSON.stringify({ text: await get.text(), usual }));`, { ...env, STILLFAIL_DIRECT_DNS: "invalid" });
    assert.deepEqual(out, { text: "usual route", usual: [[`${worker}/releases/ci-natives/key`, "error"]] });
    assert.match(stderr, /resolving app\.still\.fail at invalid failed .*; by the usual route/);
  });

  await t.test("a DNS server that never answers is given up on, the lookup cancelled, and the usual route taken", async () => {
    silent = true;
    try {
      const { out, stderr } = await child(`${usual}
        const get = await fetchHandoff("${worker}/releases/ci-natives/key", { redirect: "error" }, { dnsMs: 150 });
        console.log(JSON.stringify({ text: await get.text(), usual }));`, env);
      assert.deepEqual(out, { text: "usual route", usual: [[`${worker}/releases/ci-natives/key`, "error"]] });
      assert.match(stderr, /resolving app\.still\.fail at 127\.0\.0\.1:\d+ failed \(no answer from 127\.0\.0\.1:\d+ in 150 ms\); by the usual route/);
      assert.doesNotMatch(stderr, /Unhandled|ECANCELLED/);
    } finally { silent = false; }
  });

  await t.test("a redirect is refused, neither followed nor tried by another route", async () => {
    refuse = 0; connections = 0;
    const { out } = await child(`${usual}
      const error = await fetchHandoff("${worker}/redirect", { redirect: "error" }).then(() => null, (e) => e.message);
      console.log(JSON.stringify({ error, usual }));`, env);
    assert.deepEqual(out, { error: "HTTP 302: redirected to https://elsewhere.example/", usual: [] });
    assert.equal(connections, 1);
    assert.deepEqual(requests.splice(0).map((r) => r.url), ["/redirect"]);
  });

  await t.test("GitHub's OIDC endpoint and any other host keep the machine's routing", async () => {
    const before = queries.length;
    const { out } = await child(`${usual}
      const oidc = await fetchHandoff("https://token.actions.githubusercontent.com/token?audience=x", { headers: { authorization: "Bearer t" } });
      const plain = await fetchHandoff("http://app.still.fail:${port}/releases/ci-natives/key");
      console.log(JSON.stringify({ texts: [await oidc.text(), await plain.text()], usual }));`, env);
    assert.deepEqual(out, { texts: ["usual route", "usual route"], usual: [
      ["https://token.actions.githubusercontent.com/token?audience=x", null], [`http://app.still.fail:${port}/releases/ci-natives/key`, null]] });
    assert.equal(queries.length, before);
  });
});

test("the handoff runs copied out alone, as next-mac-cache.yml runs it, and imports without running", () => {
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-alone-"));
  try {
    const copy = join(dir, "native-handoff.mjs");
    copyFileSync(script, copy);
    mkdirSync(join(dir, "natives"));
    const env = { ...process.env, STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "" };
    // No manifest in the directory: nothing to fetch, and every import it has resolved.
    const get = spawnSync(process.execPath, [copy, "get", join(dir, "natives"), "a".repeat(40)], { encoding: "utf8", env });
    assert.equal(get.status, 0, get.stderr);
    const usage = spawnSync(process.execPath, [copy], { encoding: "utf8", env });
    assert.notEqual(usage.status, 0);
    assert.match(usage.stderr, /Usage: native-handoff\.mjs put DIR MANIFEST \| get DIR COMMIT/);
    // (an argument after -e is process.argv[1]: no such file is not this one)
    const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
      `const m = await import(${JSON.stringify(pathToFileURL(copy).href)}); console.log(typeof m.fetchHandoff);`, "not-a-file"], { encoding: "utf8", env });
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout.trim(), "function");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the native handoff posts metadata and sends the archive directly to the signed R2 object", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-r2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const natives = join(dir, "natives");
  mkdirSync(natives);
  const name = `reader-darwin-arm64-${"0".repeat(24)}.tar.gz`;
  writeFileSync(join(natives, name), "part");
  const sha = "a".repeat(40);
  const receipt = `1700000000-${sha}/4c2b3e5d-e7a3-4c28-b7f1-fa96b9305844`;
  const url = `https://${"b".repeat(32)}.r2.cloudflarestorage.com/stillfail-releases/staged/ci-natives/${receipt}?X-Amz-Signature=private-signature`;
  const mock = `
    import assert from "node:assert/strict";
    let asked = false;
    globalThis.fetch = async (at, init) => {
      const url = new URL(at);
      const scenario = process.env.SCENARIO;
      if (url.origin === "https://oidc.example") {
        const audience = asked ? "https://app.still.fail" : "https://app.monoid.build";
        assert.equal(url.searchParams.get("audience"), audience);
        return Response.json({ value: audience });
      }
      if (scenario === "restore-monoid" || scenario === "restore-stillfail" || scenario === "restore-corrupted") {
        const host = scenario === "restore-stillfail" ? "app.still.fail" : "app.monoid.build";
        assert.equal(url.href, "https://" + host + "/releases/ci-natives/" + ${JSON.stringify(receipt)});
        assert.equal(init?.headers?.authorization, undefined);
        return new Response(scenario === "restore-corrupted" ? "other bytes" : "part");
      }
      if (url.origin === "https://app.monoid.build") {
        assert.equal(init.method, "POST");
        assert.equal(init.headers.authorization, "Bearer https://app.monoid.build");
        asked = true;
        assert.deepEqual(JSON.parse(init.body), { length: 4 });
        if (scenario === "old") return new Response(null, { status: 404 });
        const upload = scenario === "invalid" ? "https://elsewhere.example/?X-Amz-Signature=private-signature" : ${JSON.stringify(url)};
        return Response.json({ receipt: ${JSON.stringify(receipt)}, upload });
      }
      if (url.origin === "https://app.still.fail") {
        assert.equal(init.headers.authorization, "Bearer https://app.still.fail");
        assert.equal(scenario, "old");
        assert.ok(asked);
        assert.equal(init.method, "PUT");
        assert.equal(init.body.toString(), "part");
        return Response.json({ receipt: ${JSON.stringify(receipt)} });
      }
      assert.ok(asked);
      assert.equal(url.href, ${JSON.stringify(url)});
      assert.equal(init.method, "PUT");
      assert.deepEqual(init.headers, { "content-length": "4", "if-none-match": "*" });
      assert.equal(init.body.toString(), "part");
      if (scenario === "denied") return new Response("private-signature", { status: 403 });
      return new Response(null, { status: scenario === "already-written" ? 412 : 200 });
    };`;
  const env = { ...process.env, GITHUB_SHA: sha, STILLFAIL_NATIVE_DIRECT_R2: "1", STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "identity-token" };
  const args = ["--import", "data:text/javascript," + encodeURIComponent(mock), script];
  for (const scenario of ["direct", "already-written", "old", "denied", "invalid"]) {
    const manifest = join(dir, scenario + ".json");
    const run = spawnSync(process.execPath, [...args, "put", natives, manifest], { encoding: "utf8", env: { ...env, SCENARIO: scenario }, timeout: 10_000 });
    if (scenario === "denied" || scenario === "invalid") {
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, scenario === "denied" ? /R2 upload returned HTTP 403/ : /Invalid R2 upload URL/);
      assert.doesNotMatch(run.stderr, /private-signature/);
      assert.throws(() => readFileSync(manifest), { code: "ENOENT" });
    } else {
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8"))[0].chunks, [scenario === "old" ? receipt : "monoid/" + receipt]);
      assert.match(run.stdout, scenario === "old" ? /Staged in R2/ : /Staged directly in R2/);
      assert.doesNotMatch(readFileSync(manifest, "utf8"), /private-signature/);
    }
  }
  for (const [source, scenario] of [["direct", "restore-monoid"], ["old", "restore-stillfail"], ["direct", "restore-corrupted"]] as const) {
    const destination = join(dir, scenario);
    mkdirSync(destination);
    copyFileSync(join(dir, source + ".json"), join(destination, "natives-mac.r2.json"));
    const run = spawnSync(process.execPath, [...args, "get", destination, sha],
      { encoding: "utf8", env: { ...env, SCENARIO: scenario }, timeout: 10_000 });
    if (scenario === "restore-corrupted") {
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /Native archive failed SHA-256 verification/);
      assert.throws(() => readFileSync(join(destination, name)), { code: "ENOENT" });
    } else {
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /Verified from R2/);
      assert.equal(readFileSync(join(destination, name), "utf8"), "part");
    }
  }
});

test("restore filters by --targets, downloads chunks concurrently in order, and recovers fast from stalled GETs", async (t) => {
  const { createHash } = await import("node:crypto");
  const { archiveTarget, resolveTargets, restore } = await import(pathToFileURL(script).href);

  assert.equal(archiveTarget(`pion-harness-linux-x64-${"0".repeat(24)}.tar.gz`), "linux-x64");
  assert.equal(archiveTarget(`reader-darwin-arm64-${"1".repeat(24)}.tar.gz`), "darwin-arm64");
  assert.equal(archiveTarget(`shell-ios-sim-arm64-${"2".repeat(24)}.tar.gz`), "ios-sim-arm64");
  assert.equal(archiveTarget(`iroh-wasm-wasm32-${"3".repeat(24)}.tar.gz`), "wasm32");
  assert.equal(archiveTarget(`custom-blob-${"4".repeat(24)}.tar.gz`), null);
  assert.deepEqual([...resolveTargets("host", "linux-x64")!], ["linux-x64", "wasm32"]);
  assert.equal(resolveTargets("all", "linux-x64"), null);
  assert.equal(resolveTargets(undefined, "linux-x64"), null);

  const dir = mkdtempSync(join(tmpdir(), "native-handoff-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "c".repeat(40);
  const mkReceipt = (n: number) => `1700000000-${sha}/00000000-0000-4000-8000-00000000000${n}`;
  const linuxName = `pion-harness-linux-x64-${"a".repeat(24)}.tar.gz`;
  const macName = `reader-darwin-arm64-${"b".repeat(24)}.tar.gz`;
  const wasmName = `iroh-wasm-wasm32-${"c".repeat(24)}.tar.gz`;
  const unknownName = `mystery-tool-${"d".repeat(24)}.tar.gz`;
  const chunks = ["chunk-0-", "chunk-1-", "chunk-2-", "chunk-3-"];
  const linuxPayload = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  const linuxSha = createHash("sha256").update(linuxPayload).digest("hex");
  const wasmSha = createHash("sha256").update("wasm-bytes").digest("hex");
  const unknownSha = createHash("sha256").update("unknown-bytes").digest("hex");
  const macSha = createHash("sha256").update("mac-bytes").digest("hex");

  writeFileSync(join(dir, "natives-harness.r2.json"), JSON.stringify([
    { name: linuxName, sha256: linuxSha, chunks: [0, 1, 2, 3].map((i) => mkReceipt(i)) },
  ]));
  writeFileSync(join(dir, "natives-mac-reader.r2.json"), JSON.stringify([
    { name: macName, sha256: macSha, chunks: [mkReceipt(4)] },
  ]));
  writeFileSync(join(dir, "natives-wasm32.r2.json"), JSON.stringify([
    { name: wasmName, sha256: wasmSha, chunks: [mkReceipt(5)] },
  ]));
  const shellName = `shell-station-linux-x64-${"e".repeat(24)}.tar.gz`;
  const meshName = `mesh-linux-x64-${"f".repeat(24)}.tar.gz`;
  const readerName = `reader-linux-x64-${"1".repeat(24)}.tar.gz`;
  const ignoredName = `launcher-linux-x64-${"2".repeat(24)}.tar.gz`;
  const shellSha = createHash("sha256").update("shell-bytes").digest("hex");
  const meshSha = createHash("sha256").update("mesh-bytes").digest("hex");
  const readerSha = createHash("sha256").update("reader-bytes").digest("hex");
  const ignoredSha = createHash("sha256").update("ignored-bytes").digest("hex");
  writeFileSync(join(dir, "natives-linux-x64-shell.r2.json"), JSON.stringify([
    { name: shellName, sha256: shellSha, chunks: [mkReceipt(7)] },
  ]));
  writeFileSync(join(dir, "natives-linux-x64-mesh.r2.json"), JSON.stringify([
    { name: meshName, sha256: meshSha, chunks: [mkReceipt(8)] },
  ]));
  writeFileSync(join(dir, "natives-linux-x64-readers.r2.json"), JSON.stringify([
    { name: readerName, sha256: readerSha, chunks: [mkReceipt(9)] },
  ]));
  writeFileSync(join(dir, "natives-linux-x64-unknown.r2.json"), JSON.stringify([
    { name: ignoredName, sha256: ignoredSha, chunks: [mkReceipt(10)] },
  ]));
  writeFileSync(join(dir, "natives.r2.json"), JSON.stringify([
    { name: unknownName, sha256: unknownSha, chunks: [mkReceipt(6)] },
    { name: linuxName, sha256: linuxSha, chunks: [0, 1, 2, 3].map((i) => mkReceipt(i)) },
  ]));

  const prevFetch = globalThis.fetch;
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevCache = process.env.STILLFAIL_NATIVE_CACHE;
  process.env.STILLFAIL_DIRECT_DNS = "";
  process.env.STILLFAIL_NATIVE_CACHE = "";
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
    if (prevCache === undefined) delete process.env.STILLFAIL_NATIVE_CACHE;
    else process.env.STILLFAIL_NATIVE_CACHE = prevCache;
  });

  // Prove chunks 0..3 are fetched concurrently (barrier waits for all 4 before releasing chunk 0 last),
  // chunk 2 stalls past the short GET timeout on attempt 1 and succeeds on attempt 2, and macName is never fetched.
  const requested: string[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  let chunk2Attempts = 0;
  const waiting: (() => void)[] = [];
  globalThis.fetch = (async (at: string | URL, init?: RequestInit) => {
    const path = new URL(String(at)).pathname;
    requested.push(path);
    if (path.endsWith("000000000004")) throw new Error("darwin archive should have been filtered out");
    if (path.endsWith("000000000005")) return new Response("wasm-bytes");
    if (path.endsWith("000000000006")) return new Response("unknown-bytes");
    if (path.endsWith("000000000007")) return new Response("shell-bytes");
    if (path.endsWith("000000000008")) return new Response("mesh-bytes");
    if (path.endsWith("000000000009")) return new Response("reader-bytes");
    if (path.endsWith("000000000010")) throw new Error("unrecognized slot manifest should be ignored");
    const idx = Number(path.slice(-1));
    if (idx === 2 && ++chunk2Attempts === 1) {
      // Stall until aborted by the per-attempt GET timeout signal.
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    }
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    if (idx === 0) {
      // Hold chunk 0 until at least one sibling chunk arrives, proving parallel execution and out-of-order reassembly.
      await new Promise<void>((resolve) => {
        if (peakInFlight >= 2) resolve();
        else waiting.push(resolve);
      });
    } else {
      while (waiting.length) waiting.pop()!();
    }
    inFlight--;
    return new Response(chunks[idx]);
  }) as typeof fetch;

  await restore(dir, sha, { targets: "host", host: "linux-x64", concurrency: 4, getTimeoutsMs: [40, 200, 200, 200], backoffMs: () => 1 });
  assert.ok(peakInFlight >= 2, `expected concurrent chunk downloads, peak=${peakInFlight}`);
  assert.equal(chunk2Attempts, 2, "chunk 2 should have timed out once and recovered on attempt 2");
  assert.equal(readFileSync(join(dir, linuxName), "utf8"), linuxPayload.toString("utf8"));
  assert.equal(readFileSync(join(dir, wasmName), "utf8"), "wasm-bytes");
  assert.equal(readFileSync(join(dir, unknownName), "utf8"), "unknown-bytes");
  assert.equal(readFileSync(join(dir, shellName), "utf8"), "shell-bytes");
  assert.equal(readFileSync(join(dir, meshName), "utf8"), "mesh-bytes");
  assert.equal(readFileSync(join(dir, readerName), "utf8"), "reader-bytes");
  assert.throws(() => readFileSync(join(dir, ignoredName)), { code: "ENOENT" });
  assert.throws(() => readFileSync(join(dir, macName)), { code: "ENOENT" });
  // Duplicate linuxName entry in natives.r2.json must not be downloaded a second time (5 requests for linux incl. 1 retry + wasm + unknown + shell + mesh + reader = 10).
  assert.equal(requested.length, 10);

  // Sibling chunks are aborted immediately on fatal error (no waiting for other chunks' retries).
  const failDir = mkdtempSync(join(tmpdir(), "native-handoff-abort-"));
  t.after(() => rmSync(failDir, { recursive: true, force: true }));
  writeFileSync(join(failDir, "natives.r2.json"), JSON.stringify([
    { name: linuxName, sha256: linuxSha, chunks: [mkReceipt(0), mkReceipt(1)] },
  ]));
  let siblingAbortReason: unknown = null;
  globalThis.fetch = (async (at: string | URL, init?: RequestInit) => {
    const path = new URL(String(at)).pathname;
    if (path.endsWith("000000000000")) return new Response("missing", { status: 404 });
    return await new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => { siblingAbortReason = init.signal!.reason; reject(init.signal!.reason); }, { once: true });
    });
  }) as typeof fetch;
  await assert.rejects(
    () => restore(failDir, sha, { targets: "all", concurrency: 2, getTimeoutsMs: [10_000], backoffMs: () => 1 }),
    /HTTP 404/,
  );
  assert.match(String(siblingAbortReason), /HTTP 404/, "sibling chunk fetch should abort with the 404 error, not TimeoutError");

  // CLI --targets flag works end-to-end and rejects unknown flags.
  const cliDir = mkdtempSync(join(tmpdir(), "native-handoff-cli-"));
  t.after(() => rmSync(cliDir, { recursive: true, force: true }));
  writeFileSync(join(cliDir, "natives.r2.json"), JSON.stringify([
    { name: macName, sha256: macSha, chunks: [mkReceipt(4)] },
    { name: wasmName, sha256: wasmSha, chunks: [mkReceipt(5)] },
  ]));
  const cliMock = `
    globalThis.fetch = async (at) => {
      const p = new URL(String(at)).pathname;
      if (p.endsWith("000000000005")) return new Response("wasm-bytes");
      throw new Error("unexpected fetch " + p);
    };`;
  const cliOk = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(cliMock), script, "get", cliDir, sha, "--targets", "wasm32"],
    { encoding: "utf8", env: { ...process.env, STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "" }, timeout: 10_000 },
  );
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.equal(readFileSync(join(cliDir, wasmName), "utf8"), "wasm-bytes");
  assert.throws(() => readFileSync(join(cliDir, macName)), { code: "ENOENT" });

  const cliBad = spawnSync(process.execPath, [script, "get", dir, sha, "--bogus"], { encoding: "utf8" });
  assert.equal(cliBad.status, 1);
  assert.match(cliBad.stderr, /Usage: native-handoff\.mjs/);
});

test("restore takes Windows on ARM64's slot manifests and every target's rescue slot", async (t) => {
  const { createHash } = await import("node:crypto");
  const { restore } = await import(pathToFileURL(script).href);
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-arm64-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "d".repeat(40);
  const mkReceipt = (n: number) => `1700000000-${sha}/00000000-0000-4000-8000-00000000000${n}`;
  const archives: [manifest: string, name: string, bytes: string][] = [
    ["natives-win32-arm64-shell.r2.json", `shell-station-win32-arm64-${"a".repeat(24)}.tar.gz`, "shell-bytes"],
    ["natives-win32-arm64-mesh.r2.json", `mesh-win32-arm64-${"b".repeat(24)}.tar.gz`, "mesh-bytes"],
    ["natives-win32-arm64-rescue.r2.json", `rescue-win32-arm64-${"c".repeat(24)}.tar.gz`, "rescue-bytes"],
    ["natives-win32-arm64-other.r2.json", `runner-win32-arm64-${"d".repeat(24)}.tar.gz`, "runner-bytes"],
    ["natives-win32-arm64-readers.r2.json", `pion-reader-win32-arm64-${"e".repeat(24)}.tar.gz`, "reader-bytes"],
    ["natives-win32-arm64.r2.json", `launcher-win32-arm64-${"f".repeat(24)}.tar.gz`, "launcher-bytes"],
  ];
  const served = new Map<string, string>();
  archives.forEach(([manifest, name, bytes], i) => {
    served.set(`00000000000${i}`, bytes);
    writeFileSync(join(dir, manifest), JSON.stringify([{ name, sha256: createHash("sha256").update(bytes).digest("hex"), chunks: [mkReceipt(i)] }]));
  });
  const prevFetch = globalThis.fetch;
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevCache = process.env.STILLFAIL_NATIVE_CACHE;
  process.env.STILLFAIL_DIRECT_DNS = "";
  process.env.STILLFAIL_NATIVE_CACHE = "";
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
    if (prevCache === undefined) delete process.env.STILLFAIL_NATIVE_CACHE;
    else process.env.STILLFAIL_NATIVE_CACHE = prevCache;
  });
  globalThis.fetch = (async (at: string | URL) => {
    const path = new URL(String(at)).pathname;
    const bytes = served.get(path.slice(-12));
    return bytes === undefined ? new Response("missing", { status: 404 }) : new Response(bytes);
  }) as typeof fetch;
  await restore(dir, sha, { targets: "win32-arm64", concurrency: 2 });
  for (const [, name, bytes] of archives) assert.equal(readFileSync(join(dir, name), "utf8"), bytes, name);
});

test("restore escalates direct routeMs across retries when STILLFAIL_DIRECT_DNS is set", async (t) => {
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevCache = process.env.STILLFAIL_NATIVE_CACHE;
  process.env.STILLFAIL_DIRECT_DNS = "223.5.5.5";
  process.env.STILLFAIL_NATIVE_CACHE = "";
  t.after(() => {
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
    if (prevCache === undefined) delete process.env.STILLFAIL_NATIVE_CACHE;
    else process.env.STILLFAIL_NATIVE_CACHE = prevCache;
  });

  const dir = mkdtempSync(join(tmpdir(), "native-handoff-direct-escalate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "c".repeat(40);
  const payload = Buffer.from("direct-route-escalate-payload");
  const name = `reader-linux-x64-${"3".repeat(24)}.tar.gz`;
  const { createHash } = await import("node:crypto");
  const { restore } = await import(pathToFileURL(script).href);
  const digest = createHash("sha256").update(payload).digest("hex");
  const receipt = `1700000000-${sha}/4c2b3e5d-e7a3-4c28-b7f1-000000000099`;
  writeFileSync(join(dir, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [receipt] }]));

  const seenRouteMs: (number | undefined)[] = [];
  await restore(dir, sha, {
    targets: "host",
    host: "linux-x64",
    getTimeoutsMs: [120, 240, 360],
    backoffMs: () => 1,
    fetcher: async (_at: string | URL, _init?: RequestInit, opts?: { routeMs?: number }) => {
      seenRouteMs.push(opts?.routeMs);
      if (seenRouteMs.length === 1) {
        const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
        throw err;
      }
      return new Response(payload);
    },
  });

  assert.deepEqual(seenRouteMs, [120, 240]);
  assert.equal(readFileSync(join(dir, name), "utf8"), payload.toString("utf8"));
});

test("restore skips archives already in STILLFAIL_NATIVE_CACHE, excludes parts, and gives direct GETs a 60s route deadline", async (t) => {
  const { createHash } = await import("node:crypto");
  const { existsSync } = await import("node:fs");
  const { archiveMeta, restore } = await import(pathToFileURL(script).href);

  assert.deepEqual(archiveMeta(`pion-harness-linux-x64-${"a".repeat(24)}.tar.gz`), {
    part: "pion-harness",
    target: "linux-x64",
    key: "a".repeat(24),
  });
  assert.deepEqual(archiveMeta(`shell-ios-sim-arm64-${"b".repeat(24)}.tar.gz`), {
    part: "shell",
    target: "ios-sim-arm64",
    key: "b".repeat(24),
  });
  assert.equal(archiveMeta(`linux-x64-${"c".repeat(24)}.tar.gz`), null);
  assert.equal(archiveMeta(`custom-blob-${"d".repeat(24)}.tar.gz`), null);

  const dir = mkdtempSync(join(tmpdir(), "native-handoff-cache-"));
  const cacheDir = join(dir, "cache");
  const inbox = join(dir, "inbox");
  mkdirSync(inbox);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sha = "d".repeat(40);
  const mkReceipt = (n: number) => `1700000000-${sha}/00000000-0000-4000-8000-00000000001${n}`;
  const cachedKey = "1".repeat(24);
  const partialKey = "2".repeat(24);
  const harnessKey = "3".repeat(24);
  const cachedName = `reader-linux-x64-${cachedKey}.tar.gz`;
  const partialName = `pion-reader-linux-x64-${partialKey}.tar.gz`;
  const harnessName = `pion-harness-linux-x64-${harnessKey}.tar.gz`;

  // Populate a complete cache entry (with manifest.json) and an incomplete directory (without manifest.json).
  mkdirSync(join(cacheDir, "reader", `linux-x64-${cachedKey}`), { recursive: true });
  writeFileSync(join(cacheDir, "reader", `linux-x64-${cachedKey}`, "manifest.json"), "{}\n");
  mkdirSync(join(cacheDir, "pion-reader", `linux-x64-${partialKey}`), { recursive: true });

  const partialBytes = Buffer.from("pion-reader-bytes");
  const partialSha = createHash("sha256").update(partialBytes).digest("hex");
  const dummySha = createHash("sha256").update("unused").digest("hex");
  writeFileSync(join(inbox, "natives.r2.json"), JSON.stringify([
    { name: cachedName, sha256: dummySha, chunks: [mkReceipt(0)] },
    { name: partialName, sha256: partialSha, chunks: [mkReceipt(1)] },
  ]));
  writeFileSync(join(inbox, "natives-harness.r2.json"), JSON.stringify([
    { name: harnessName, sha256: dummySha, chunks: [mkReceipt(2)] },
  ]));

  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevCache = process.env.STILLFAIL_NATIVE_CACHE;
  process.env.STILLFAIL_DIRECT_DNS = "223.5.5.5";
  process.env.STILLFAIL_NATIVE_CACHE = "";
  t.after(() => {
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
    if (prevCache === undefined) delete process.env.STILLFAIL_NATIVE_CACHE;
    else process.env.STILLFAIL_NATIVE_CACHE = prevCache;
  });

  const fetched: { path: string; routeMs: number | undefined }[] = [];
  await restore(inbox, sha, {
    targets: "host",
    host: "linux-x64",
    excludeParts: "pion-harness",
    cacheDir,
    backoffMs: () => 1,
    fetcher: async (at: string | URL, _init?: RequestInit, opts?: { routeMs?: number }) => {
      const path = new URL(String(at)).pathname;
      fetched.push({ path, routeMs: opts?.routeMs });
      if (path.endsWith("000000000010")) throw new Error("cached archive should not be fetched");
      if (path.endsWith("000000000012")) throw new Error("excluded pion-harness should not be fetched");
      if (fetched.length <= 2) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return new Response(partialBytes);
    },
  });

  // Default direct GET deadlines are [60_000, 60_000, 90_000] so healthy slow streams are not aborted at 20s/30s.
  assert.deepEqual(fetched.map((f) => f.routeMs), [60_000, 60_000, 90_000]);
  assert.equal(readFileSync(join(inbox, partialName), "utf8"), "pion-reader-bytes");
  assert.throws(() => readFileSync(join(inbox, cachedName)), { code: "ENOENT" });
  assert.throws(() => readFileSync(join(inbox, harnessName)), { code: "ENOENT" });
  assert.equal(existsSync(join(cacheDir, ".access", "reader", `linux-x64-${cachedKey}`)), true);

  // CLI --exclude-parts flag works end-to-end (including comma-separated lists), and a locked cache entry is not skipped.
  const lockedKey = "4".repeat(24);
  const lockedName = `mesh-linux-x64-${lockedKey}.tar.gz`;
  const lockedBytes = Buffer.from("mesh-bytes");
  const lockedSha = createHash("sha256").update(lockedBytes).digest("hex");
  mkdirSync(join(cacheDir, "mesh", `linux-x64-${lockedKey}`), { recursive: true });
  writeFileSync(join(cacheDir, "mesh", `linux-x64-${lockedKey}`, "manifest.json"), "{}\n");
  mkdirSync(join(cacheDir, "mesh", `linux-x64-${lockedKey}.lock`), { recursive: true });
  // A directory named manifest.json is not a valid file and must also not be treated as a cache hit.
  const dirManifestKey = "5".repeat(24);
  const dirManifestName = `runner-linux-x64-${dirManifestKey}.tar.gz`;
  const dirManifestBytes = Buffer.from("runner-bytes");
  const dirManifestSha = createHash("sha256").update(dirManifestBytes).digest("hex");
  mkdirSync(join(cacheDir, "runner", `linux-x64-${dirManifestKey}`, "manifest.json"), { recursive: true });

  const raceInbox = join(dir, "race-inbox");
  mkdirSync(raceInbox);
  writeFileSync(join(raceInbox, "natives.r2.json"), JSON.stringify([
    { name: lockedName, sha256: lockedSha, chunks: [mkReceipt(3)] },
    { name: dirManifestName, sha256: dirManifestSha, chunks: [mkReceipt(4)] },
  ]));
  const racePaths: string[] = [];
  await restore(raceInbox, sha, {
    targets: "host",
    host: "linux-x64",
    cacheDir,
    backoffMs: () => 1,
    fetcher: async (at: string | URL) => {
      const p = new URL(String(at)).pathname;
      racePaths.push(p);
      if (p.endsWith("000000000013")) return new Response(lockedBytes);
      if (p.endsWith("000000000014")) return new Response(dirManifestBytes);
      throw new Error("unexpected " + p);
    },
  });
  assert.equal(racePaths.length, 2);
  assert.equal(readFileSync(join(raceInbox, lockedName), "utf8"), "mesh-bytes");
  assert.equal(readFileSync(join(raceInbox, dirManifestName), "utf8"), "runner-bytes");

  const cliInbox = join(dir, "cli-inbox");
  mkdirSync(cliInbox);
  writeFileSync(join(cliInbox, "natives-harness.r2.json"), JSON.stringify([
    { name: harnessName, sha256: dummySha, chunks: [mkReceipt(2)] },
    { name: lockedName, sha256: lockedSha, chunks: [mkReceipt(3)] },
  ]));
  const cliMock = `globalThis.fetch = async (at) => { throw new Error("unexpected fetch " + at); };`;
  const cliRes = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(cliMock), script, "get", cliInbox, sha, "--targets", "all", "--exclude-parts", "pion-harness, mesh"],
    { encoding: "utf8", env: { ...process.env, STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "" }, timeout: 10_000 },
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.throws(() => readFileSync(join(cliInbox, harnessName)), { code: "ENOENT" });
  assert.throws(() => readFileSync(join(cliInbox, lockedName)), { code: "ENOENT" });
});

test("uploadToR2 retries transient 5xx/429/network failures (including 412 after commit) within deadline without retrying 4xx/redirects or leaking signatures", async (t) => {
  const { createServer: createHttp } = await import("node:http");
  const { uploadToR2 } = await import(pathToFileURL(script).href);
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevFetch = globalThis.fetch;
  const prevStderrWrite = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  process.env.STILLFAIL_DIRECT_DNS = "";
  t.after(() => {
    process.stderr.write = prevStderrWrite;
    globalThis.fetch = prevFetch;
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
  });

  const sha = "e".repeat(40);
  const receipt = `1700000000-${sha}/4c2b3e5d-e7a3-4c28-b7f1-fa96b9305844`;
  const url = `https://${"b".repeat(32)}.r2.cloudflarestorage.com/stillfail-releases/staged/ci-natives/${receipt}?X-Amz-Signature=private-signature`;
  const body = Buffer.from("part");

  // 1. Transient HTTP 503 then 200 succeeds on attempt 2.
  let calls = 0;
  await uploadToR2(url, receipt, body, {
    backoffMs: () => 1,
    fetcher: async () => new Response("private-signature", { status: ++calls === 1 ? 503 : 200 }),
  });
  assert.equal(calls, 2);

  // 2. Network error then HTTP 412 (preceding attempt committed) succeeds on attempt 2.
  calls = 0;
  await uploadToR2(url, receipt, body, {
    backoffMs: () => 1,
    fetcher: async () => {
      if (++calls === 1) throw new Error("socket closed for private-signature");
      return new Response(null, { status: 412 });
    },
  });
  assert.equal(calls, 2);

  // 3. HTTP 429 then 502 then 200 succeeds on attempt 3.
  calls = 0;
  const statuses = [429, 502, 200];
  await uploadToR2(url, receipt, body, {
    backoffMs: () => 1,
    fetcher: async () => new Response(null, { status: statuses[calls++] ?? 200 }),
  });
  assert.equal(calls, 3);

  // 4. Persistent HTTP 503 exhausts all 3 attempts and never leaks signature.
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      backoffMs: () => 1,
      fetcher: async () => {
        calls++;
        return new Response("private-signature", { status: 503 });
      },
    }),
    (err: Error) => {
      assert.equal(err.message, "R2 upload returned HTTP 503");
      assert.doesNotMatch(err.message, /private-signature/);
      return true;
    },
  );
  assert.equal(calls, 3);

  // 5. Non-retryable HTTP 403 fails immediately on attempt 1 without retry or signature leak.
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      backoffMs: () => 1,
      fetcher: async () => {
        calls++;
        return new Response("private-signature", { status: 403 });
      },
    }),
    (err: Error) => {
      assert.equal(err.message, "R2 upload returned HTTP 403");
      assert.doesNotMatch(err.message, /private-signature/);
      return true;
    },
  );
  assert.equal(calls, 1);

  // 6. Both direct-request redirect errors and native fetch redirect: "error" fail immediately without retry.
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      backoffMs: () => 1,
      fetcher: async () => {
        calls++;
        throw Object.assign(new Error("HTTP 302: redirected private-signature"), { status: 302, redirect: true });
      },
    }),
    (err: Error) => {
      assert.equal(err.message, "The direct R2 upload did not respond");
      assert.doesNotMatch(err.message, /private-signature/);
      return true;
    },
  );
  assert.equal(calls, 1);

  const redirectServer = createHttp((_req, res) => res.writeHead(302, { location: "https://elsewhere.example/" }).end());
  redirectServer.listen(0, "127.0.0.1");
  await once(redirectServer, "listening");
  t.after(() => redirectServer.close());
  const redirectPort = (redirectServer.address() as { port: number }).port;
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      backoffMs: () => 1,
      fetcher: async (_at: string | URL, init?: RequestInit) => {
        calls++;
        return prevFetch(`http://127.0.0.1:${redirectPort}/`, { method: "PUT", body, redirect: init?.redirect ?? "error" });
      },
    }),
    /The direct R2 upload did not respond/,
  );
  assert.equal(calls, 1);

  // 7. Under STILLFAIL_DIRECT_DNS, outer AbortSignal is preserved, routeMs stays bounded (<= 15 s), and deadlineMs caps retries before presigned URL expiry.
  process.env.STILLFAIL_DIRECT_DNS = "223.5.5.5";
  const seen: { hasSignal: boolean; routeMs: number | undefined; usualMs: number | undefined }[] = [];
  await uploadToR2(url, receipt, body, {
    timeoutsMs: [35_000, 35_000],
    backoffMs: () => 1,
    fetcher: async (_at: string | URL, init?: RequestInit, opts?: { routeMs?: number; usualMs?: number }) => {
      seen.push({ hasSignal: init?.signal !== undefined, routeMs: opts?.routeMs, usualMs: opts?.usualMs });
      return new Response(null, { status: seen.length === 1 ? 503 : 200 });
    },
  });
  assert.deepEqual(seen, [
    { hasSignal: true, routeMs: 15_000, usualMs: 35_000 },
    { hasSignal: true, routeMs: 15_000, usualMs: 35_000 },
  ]);

  let fakeNow = 0;
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      timeoutsMs: [35_000, 35_000, 35_000],
      deadlineMs: 95_000,
      backoffMs: () => 1000,
      now: () => fakeNow,
      fetcher: async () => {
        calls++;
        fakeNow += 94_500;
        return new Response(null, { status: 503 });
      },
    }),
    /R2 upload returned HTTP 503/,
  );
  assert.equal(calls, 1, "must not start a retry once remaining budget would cross the presigned URL deadline");

  // 8. Real fetchHandoff route cache: 403 preserves preferredRoutes, while retryable 429 invalidates it before retrying.
  process.env.STILLFAIL_DIRECT_DNS = "invalid";
  let nextStatuses = [200, 403, 200, 429, 200];
  let fetchCalls = 0;
  globalThis.fetch = (async () => new Response("private-signature", { status: nextStatuses[fetchCalls++] ?? 200 })) as typeof fetch;
  const dnsFails = () => stderr.match(/resolving .* at invalid failed/g)?.length ?? 0;

  stderr = "";
  await uploadToR2(url, receipt, body, { backoffMs: () => 1 });
  assert.equal(dnsFails(), 1, "first upload populates preferredRoutes via usual fallback");
  await assert.rejects(() => uploadToR2(url, receipt, body, { backoffMs: () => 1 }), /R2 upload returned HTTP 403/);
  assert.equal(dnsFails(), 1, "403 uses cached preferredRoutes and does not retry");
  await uploadToR2(url, receipt, body, { backoffMs: () => 1 });
  assert.equal(dnsFails(), 1, "403 left preferredRoutes intact");
  await uploadToR2(url, receipt, body, { backoffMs: () => 1 });
  assert.equal(dnsFails(), 2, "429 invalidated preferredRoutes so retry re-probed direct routes");
  assert.equal(fetchCalls, 5);
  assert.doesNotMatch(stderr, /private-signature/);
});

test("defaultNativeCache matches scripts/native.ts defaults and restore reuses the OS default cache when STILLFAIL_NATIVE_CACHE is unset", async (t) => {
  const { createHash } = await import("node:crypto");
  const { existsSync } = await import("node:fs");
  const { defaultNativeCache } = await import(pathToFileURL(script).href);

  assert.equal(defaultNativeCache("darwin", {}, "/Users/ci"), join("/Users/ci", "Library/Caches/stillfail-native"));
  assert.equal(defaultNativeCache("linux", {}, "/home/ci"), join("/home/ci", ".cache", "stillfail-native"));
  assert.equal(defaultNativeCache("linux", { XDG_CACHE_HOME: "/xdg" }, "/home/ci"), join("/xdg", "stillfail-native"));
  assert.equal(defaultNativeCache("linux", { XDG_CACHE_HOME: "" }, "/home/ci"), join("/home/ci", ".cache", "stillfail-native"));
  assert.equal(defaultNativeCache("win32", {}, "/Users/ci"), join("/Users/ci", "AppData/Local", "stillfail-native"));
  assert.equal(defaultNativeCache("win32", { LOCALAPPDATA: "/local" }, "/Users/ci"), join("/local", "stillfail-native"));
  assert.equal(defaultNativeCache("darwin", { STILLFAIL_NATIVE_CACHE: "/custom" }, "/Users/ci"), "/custom");
  assert.equal(defaultNativeCache("darwin", { STILLFAIL_NATIVE_CACHE: "" }, "/Users/ci"), "");

  // End-to-end CLI check: with STILLFAIL_NATIVE_CACHE unset, `restore` finds an already-cached archive in the OS
  // default cache under HOME/XDG_CACHE_HOME and skips fetching it from R2.
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-default-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeHome = join(dir, "home");
  const inbox = join(dir, "inbox");
  mkdirSync(fakeHome);
  mkdirSync(inbox);
  const sha = "f".repeat(40);
  const key = "9".repeat(24);
  const name = `shell-apple-station-darwin-arm64-${key}.tar.gz`;
  const receipt = `1700000000-${sha}/00000000-0000-4000-8000-000000000021`;
  const cacheDir = defaultNativeCache(process.platform, {}, fakeHome);
  mkdirSync(join(cacheDir, "shell-apple-station", `darwin-arm64-${key}`), { recursive: true });
  writeFileSync(join(cacheDir, "shell-apple-station", `darwin-arm64-${key}`, "manifest.json"), "{}\n");
  writeFileSync(join(inbox, "natives-mac-shell-station.r2.json"), JSON.stringify([
    { name, sha256: createHash("sha256").update("unused").digest("hex"), chunks: [receipt] },
  ]));

  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, STILLFAIL_DIRECT_DNS: "" };
  delete env.STILLFAIL_NATIVE_CACHE;
  delete env.XDG_CACHE_HOME;
  delete env.LOCALAPPDATA;
  const cliMock = `globalThis.fetch = async (at) => { throw new Error("unexpected R2 fetch " + at); };`;
  const run = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(cliMock), script, "get", inbox, sha, "--targets", "darwin-arm64"],
    { encoding: "utf8", env, timeout: 10_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Already in native cache: shell-apple-station-darwin-arm64-/);
  assert.equal(existsSync(join(cacheDir, ".access", "shell-apple-station", `darwin-arm64-${key}`)), true);
  assert.throws(() => readFileSync(join(inbox, name)), { code: "ENOENT" });
});

test("restore recovers promptly when a stalled fetch or body read ignores its AbortSignal", async (t) => {
  const { createHash } = await import("node:crypto");
  const { restore } = await import(pathToFileURL(script).href);
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-ignore-abort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "a".repeat(40);
  const name = `mbui-realsize-${"1".repeat(24)}.tar.gz`;
  const chunk0 = Buffer.from("chunk-zero-payload");
  const chunk1 = Buffer.from("chunk-one-payload");
  const full = Buffer.concat([chunk0, chunk1]);
  const digest = createHash("sha256").update(full).digest("hex");
  const r0 = `1700000000-${sha}/00000000-0000-4000-8000-000000000101`;
  const r1 = `1700000000-${sha}/00000000-0000-4000-8000-000000000102`;
  writeFileSync(join(dir, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [r0, r1] }]));

  const calls = new Map<string, number>();
  await restore(dir, sha, {
    cacheDir: "",
    getTimeoutsMs: [40, 200],
    backoffMs: () => 5,
    fetcher: async (at: string) => {
      const n = (calls.get(at) ?? 0) + 1;
      calls.set(at, n);
      if (at.endsWith(r0) && n === 1) {
        // Simulate a wedged fetch() that completely ignores init.signal.
        return await new Promise<Response>(() => {});
      }
      if (at.endsWith(r1) && n === 1) {
        // Simulate headers arriving promptly while arrayBuffer() stalls and ignores signal.
        return { ok: true, status: 200, arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) } as unknown as Response;
      }
      const bytes = at.endsWith(r0) ? chunk0 : chunk1;
      return new Response(bytes, { status: 200 });
    },
  });
  assert.equal(calls.get(`https://app.still.fail/releases/ci-natives/${r0}`), 2);
  assert.equal(calls.get(`https://app.still.fail/releases/ci-natives/${r1}`), 2);
  assert.deepEqual(readFileSync(join(dir, name)), full);

  // CLI exit check: a ref'd handle left behind by a retried fetch cannot pin the CLI open after restore finishes.
  const cliDir = mkdtempSync(join(tmpdir(), "native-handoff-cli-exit-"));
  t.after(() => rmSync(cliDir, { recursive: true, force: true }));
  writeFileSync(join(cliDir, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [r0, r1] }]));
  const cliMock = `
    setInterval(() => {}, 60_000);
    globalThis.fetch = async (at) => new Response(Buffer.from(String(at).endsWith(${JSON.stringify(r0)}) ? "chunk-zero-payload" : "chunk-one-payload"), { status: 200 });
  `;
  const run = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(cliMock), script, "get", cliDir, sha],
    { encoding: "utf8", env: { ...process.env, STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "" }, timeout: 5_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Verified from R2: mbui-realsize-/);
  assert.deepEqual(readFileSync(join(cliDir, name)), full);
});
