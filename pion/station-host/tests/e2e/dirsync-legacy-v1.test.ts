// Live QUIC mesh E2E against a real `/1`-only legacy iroh endpoint (`stillfail/station/1`):
// verifies ALPN fallback negotiation, EOF-terminated JSON responses (no trailing `\n`),
// `sync.put` & `station_file` upload/download base64 chunk round-trip, and multi-chunk
// `bring_back_dir_changes` `changes.patch` (`git apply` byte-for-byte) + `>16 MiB` `notInPatch`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { makeGrantKeysAndSigner } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=lin", "-c", "user.email=lin@example.com", "-c", "init.defaultBranch=main", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const blobSha1 = (buf: Buffer) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");

function mcpCall(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = request({ hostname: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (parsed.error) return reject(new Error(JSON.stringify(parsed.error)));
          resolve({ text: parsed.result.content[0].text, error: parsed.result.isError === true });
        } catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("dirsync live QUIC mesh: real /1-only legacy endpoint ALPN fallback, EOF JSON, sync.put, station_file & multi-chunk changes.patch", { skip, timeout: 120_000 }, async () => {
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const legacyEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [Buffer.from("stillfail/station/1")], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const legacyPort = Number(legacyEp.sockets()[0]!.split(":").pop());
  const legacyId = legacyEp.id();
  const a = stationDir({ language: "en" });
  const work = fresh("work-v1");
  const { grantKeys } = makeGrantKeysAndSigner();
  const peers = [{ id: a.id, name: "alpha", ips: [] as string[] }, { id: legacyId, name: "legacy", ips: [`127.0.0.1:${legacyPort}`] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "alpha" : "legacy", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: a.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(a.id) }));
  const sa = await launch(a.data, a.app, { PATH: binOf("alpha-v1"), FAKE_OUT: fresh("out-v1"), FAKE_STATION: "alpha", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const seenMethods: string[] = [];
  const detail = () => `seen=${seenMethods.join(",")} fg=${fileGetBase64} A: ${sa.err()}`;
  const store = Store.open(join(a.data, "stillfail.db"), join(a.data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);

  const files = new Map<string, Buffer>();
  const syncBlobs = new Map<string, Buffer>();
  let syncPutBase64 = 0, filePutBase64 = 0, fileGetBase64 = 0, stopped = false;
  let patchOldLarge = "";
  let patchOldOver = "";
  let patchAfterLarge = Buffer.alloc(0);
  const patchOverSize = 16 * 1024 * 1024 + 1024;
  let patchKey = "";
  let patchRef = "";

  const serveLegacy = (async () => {
    while (!stopped) {
      let conn: any;
      try { conn = await legacyEp.accept(); } catch { break; }
      if (!conn) break;
      assert.equal(conn.alpn().toString("utf8"), "stillfail/station/1");
      (async () => {
        while (!stopped) {
          let st: any;
          try { st = await conn.acceptBi(); } catch { break; }
          if (!st) break;
          const chunks: Buffer[] = [];
          for (;;) { const c = await st.read(); if (!c || c.length === 0) break; chunks.push(c); }
          const req = JSON.parse(Buffer.concat(chunks).toString("utf8")).request ?? {};
          seenMethods.push(`${req.method}${req.path ? `(${req.path}@${req.offset ?? 0})` : ""}`);
          let result: any = {};
          if (req.method === "describe") result = { protocol: 1, tasks: true, files: true, sync: 1, smallTasks: 1, fileChunkBytes: 262144, maxFileBytes: 1073741824, os: process.platform, arch: process.arch };
          else if (req.method === "task.prepare") result = { key: req.key, prepared: true, ...(req.dir ? { dir: req.key === patchKey ? "patch-v1" : "v1-dir" } : {}) };
          else if (req.method === "sync.begin") result = { id: `s-${req.key}`, safe: 1, have: [], existing: [] };
          else if (req.method === "sync.put") {
            syncPutBase64++;
            const raw = zstdDecompressSync(Buffer.from(String(req.data ?? ""), "base64"));
            let off = 0;
            for (const [h, total, at, len] of req.blobs ?? []) {
              const dst = syncBlobs.get(h) ?? Buffer.alloc(total);
              raw.subarray(off, off + len).copy(dst, at);
              syncBlobs.set(h, dst);
              off += len;
            }
            result = { ok: true };
          } else if (req.method === "sync.commit") result = { written: (req.set ?? []).length, removed: 0 };
          else if (req.method === "task.start") {
            if (req.key === patchKey) patchRef = String(req.push ?? "");
            result = { push: true, job: { id: `j-${req.key}`, state: req.key === patchKey ? "running" : "exited", exitCode: req.key === patchKey ? null : 0 } };
          }
          else if (req.method === "task.get") result = { job: { id: `j-${req.key}`, state: "exited", exitCode: 0, finishedAt: Date.now() } };
          else if (req.method === "task.gets") result = { tasks: (req.tasks ?? []).map((t: any) => ({ result: { job: { id: `j-${t.key}`, state: "exited", exitCode: 0, finishedAt: Date.now() } } })) };
          else if (req.method === "sync.changes") {
            result = req.key === patchKey ? {
              base: "patch-v1",
              more: false,
              changes: [
                { path: "large.txt", old: patchOldLarge, mode: "100644", newMode: "100644", hash: blobSha1(patchAfterLarge) },
                { path: "over.bin", old: patchOldOver, mode: "100644", newMode: "100644", hash: "0".repeat(40) },
              ],
            } : { base: "", more: false, changes: [] };
          } else if (req.method === "file.put") {
            filePutBase64++;
            const buf = Buffer.from(String(req.data ?? ""), "base64");
            const prev = req.offset === 0 ? Buffer.alloc(0) : (files.get(req.path) ?? Buffer.alloc(0));
            files.set(req.path, Buffer.concat([prev, buf]));
            result = { ok: true };
          } else if (req.method === "file.get") {
            fileGetBase64++;
            if (req.path === "patch-v1/over.bin") {
              const off = Number(req.offset ?? 0);
              const slice = Buffer.alloc(Math.min(262144, Math.max(0, patchOverSize - off)));
              result = { data: slice.toString("base64"), size: patchOverSize, eof: off + slice.length >= patchOverSize };
            } else {
              const src = req.path === "patch-v1/large.txt" ? patchAfterLarge : (files.get(req.path) ?? Buffer.alloc(0));
              const off = Number(req.offset ?? 0);
              const slice = src.subarray(off, off + 262144);
              result = { data: slice.toString("base64"), size: src.length, eof: off + slice.length >= src.length };
            }
          }
          // Legacy `/1` EOF-terminated JSON response WITHOUT trailing `\n`!
          await st.write(Buffer.from(JSON.stringify({ result })));
          await st.finish();
        }
      })().catch(() => {});
    }
  })();

  try {
    const portA = await given("A mesh port", () => sa.meshPort(), detail);
    peers[0]!.ips = [`127.0.0.1:${portA}`];
    p.push();
    await given("peer ips", () => readJson(join(a.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });
    const use = async (tool: string, args: Record<string, unknown>) => {
      const r = await mcpCall(sa.door, "t1", tool, tool === "station_list" ? args : { station: "legacy", ...args });
      if (r.error) throw new Error(r.text);
      return JSON.parse(r.text);
    };
    await given("legacy reachable over /1", async () => {
      const r = await use("station_list", {});
      const st = (r.stations ?? []).find((x: any) => x.id === legacyId);
      return st && !st.offline && !st.unanswered ? r : null;
    }, detail, 30_000);

    // 1. `sync.put` base64 fallback over real `/1` ALPN negotiation + EOF JSON
    const dir = join(work, "v1-dir");
    mkdirSync(dir, { recursive: true });
    const syncPayload = randomBytes(300 * 1024);
    writeFileSync(join(dir, "blob.bin"), syncPayload);
    await use("station_task", { key: "v1-sync", action: "prepare", command: "true", dir });
    const started = await given("v1 sync started", async () => {
      const s = await use("station_task", { key: "v1-sync", action: "start" });
      return s.syncing === true ? null : s;
    }, detail, 30_000);
    assert.ok(started.sync && syncPutBase64 >= 1, `expected /1 base64 sync.put, got ${syncPutBase64}`);
    assert.ok([...syncBlobs.values()].some((b) => b.equals(syncPayload)), "sync.put blob matches byte-for-byte over /1");

    // 2. `station_file` upload & download over real `/1` ALPN + EOF JSON
    const upBuf = randomBytes(600 * 1024 + 13);
    const upLocal = join(work, "up-v1.bin");
    writeFileSync(upLocal, upBuf);
    await use("station_task", { key: "v1-file", action: "prepare", command: "true" });
    const upRes = await use("station_file", { key: "v1-file", direction: "upload", local: upLocal, path: "up.bin" });
    assert.equal(upRes.bytes, upBuf.length);
    assert.ok(filePutBase64 >= 3, `expected >=3 base64 file.put chunks, got ${filePutBase64}`);
    assert.ok(files.get("up.bin")?.equals(upBuf), "station_file upload matches byte-for-byte over /1");
    const downRes = await use("station_file", { key: "v1-file", direction: "download", path: "up.bin", local: "down-v1.bin" });
    assert.equal(downRes.bytes, upBuf.length);
    assert.ok(fileGetBase64 >= 3, `expected >=3 base64 file.get chunks, got ${fileGetBase64}`);
    assert.ok(readFileSync(join(work, "down-v1.bin")).equals(upBuf), "station_file download matches byte-for-byte over /1");

    // 3. Multi-chunk `bring_back_dir_changes` over `/1`: >300 KiB `large.txt` patched byte-for-byte, >16 MiB `over.bin` in `notInPatch`
    const patchDir = join(work, "patch-v1");
    mkdirSync(patchDir, { recursive: true });
    const beforeLarge = Buffer.from(Array.from({ length: 7500 }, (_, i) => `line-${i}-abcdefghijklmnopqrstuvwxyz0123456789\n`).join(""));
    patchAfterLarge = Buffer.concat([beforeLarge, Buffer.from("TAIL-CHUNK-2-MARKER\n")]);
    const beforeOver = Buffer.from("small\n");
    patchOldLarge = blobSha1(beforeLarge);
    patchOldOver = blobSha1(beforeOver);
    writeFileSync(join(patchDir, "large.txt"), beforeLarge);
    writeFileSync(join(patchDir, "over.bin"), beforeOver);
    git(patchDir, "init", "-q");
    git(patchDir, "add", "-A");
    git(patchDir, "commit", "-q", "-m", "init");
    patchKey = "v1-patch";
    await use("station_task", { key: patchKey, action: "prepare", command: "true", dir: patchDir });
    const fgBeforePatch = fileGetBase64;
    await given("v1-patch started", async () => {
      const s = await use("station_task", { key: patchKey, action: "start" });
      return s.syncing === true ? null : s;
    }, detail, 30_000);
    // Notify A over pure inbound `/1` (EOF-terminated JSON, no trailing `\n`) so both directions are 100% `/1`!
    const backConn = await legacyEp.connect({ id: a.id, ips: [`127.0.0.1:${portA}`], relays: [] }, Buffer.from("stillfail/station/1"));
    assert.equal(backConn.alpn().toString("utf8"), "stillfail/station/1");
    const backSt = await backConn.openBi();
    await backSt.write(Buffer.from(JSON.stringify({ workspace: "w1", request: { method: "task.changed", ref: patchRef, session: "s1", key: patchKey, state: "exited", exitCode: 0 } })));
    await backSt.finish();
    const ackChunks: Buffer[] = [];
    for (;;) { const c = await backSt.read(); if (!c || c.length === 0) break; ackChunks.push(c); }
    const ack = JSON.parse(Buffer.concat(ackChunks).toString("utf8"));
    assert.equal(ack.error, undefined, `task.changed failed: ${JSON.stringify(ack)}`);
    backConn.close(0, "done");
    const patchFile = join(work, "station-back", patchKey, "changes.patch");
    const outFile = join(a.data, "remote", "outgoing", `${patchRef}.json`);
    await given("v1-patch changes.patch written", () => (existsSync(patchFile) ? true : null), () => `ack=${JSON.stringify(ack)} out=${existsSync(outFile) ? readFileSync(outFile, "utf8") : "MISSING"} ${detail()}`, 5_000);
    assert.ok(fileGetBase64 - fgBeforePatch >= 2, `expected >=2 file.get chunks for large.txt, got ${fileGetBase64 - fgBeforePatch}`);
    const patchContent = readFileSync(patchFile, "utf8");
    assert.ok(!patchContent.includes("over.bin"), ">16 MiB over.bin must NOT be truncated into changes.patch");
    git(patchDir, "apply", "--check", patchFile);
    git(patchDir, "apply", patchFile);
    assert.ok(readFileSync(join(patchDir, "large.txt")).equals(patchAfterLarge), "multi-chunk changes.patch applied byte-for-byte");
    assert.ok(readFileSync(join(patchDir, "over.bin")).equals(beforeOver), "over.bin untouched");

    // 4. Reverse `/1` download: legacy `/1` peer calls Pion's `file.get { whole: true }` over `stillfail/station/1`;
    //    Pion strips `whole`, returns pure JSON base64 chunks (zero trailing binary bytes), and reassembles byte-for-byte.
    const revConn = await legacyEp.connect({ id: a.id, ips: [`127.0.0.1:${portA}`], relays: [] }, Buffer.from("stillfail/station/1"));
    assert.equal(revConn.alpn().toString("utf8"), "stillfail/station/1");
    const askV1 = async (request: Record<string, unknown>) => {
      const st = await revConn.openBi();
      await st.write(Buffer.from(JSON.stringify({ workspace: "w1", request })));
      await st.finish();
      const raw: Buffer[] = [];
      for (;;) { const c = await st.read(); if (!c || c.length === 0) break; raw.push(c); }
      const parsed = JSON.parse(Buffer.concat(raw).toString("utf8"));
      assert.equal(parsed.error, undefined, `v1 ${request.method} error: ${JSON.stringify(parsed)}`);
      assert.notEqual(parsed.bytes, true, `v1 ${request.method} must never attach binary bytes`);
      return parsed.result;
    };
    await askV1({ method: "task.prepare", session: "s1", key: "v1-rev-get", spec: { command: "true" } });
    const revBuf = randomBytes(600 * 1024 + 19);
    for (let off = 0; off < revBuf.length; off += 262144) {
      const end = Math.min(off + 262144, revBuf.length);
      await askV1({ method: "file.put", session: "s1", key: "v1-rev-get", path: "rev.bin", offset: off, data: revBuf.subarray(off, end).toString("base64"), final: end >= revBuf.length });
    }
    const revParts: Buffer[] = [];
    let revChunks = 0;
    for (let off = 0; ; ) {
      const got = await askV1({ method: "file.get", session: "s1", key: "v1-rev-get", path: "rev.bin", offset: off, whole: true });
      revChunks++;
      const piece = Buffer.from(String(got.data ?? ""), "base64");
      revParts.push(piece);
      off += piece.length;
      if (got.eof === true) break;
      assert.ok(piece.length > 0, "file.get chunk must make progress");
    }
    revConn.close(0, "done");
    assert.ok(revChunks >= 3, `expected >=3 pure-JSON /1 file.get chunks, got ${revChunks}`);
    assert.ok(Buffer.concat(revParts).equals(revBuf), "reverse /1 file.get {whole:true} reassembled byte-for-byte");
  } finally {
    stopped = true;
    store.close();
    await sa.stop();
    await legacyEp.close();
    await serveLegacy.catch(() => {});
  }
});

test("dirsync live QUIC mesh: Pion A <-> Node /2 protocol fixture 20 MiB station_file download & automatic back", { skip, timeout: 120_000 }, async () => {
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const nodeV2Ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [Buffer.from("stillfail/station/2")], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const nodePort = Number(nodeV2Ep.sockets()[0]!.split(":").pop());
  const nodeId = nodeV2Ep.id();
  const a = stationDir({ language: "en" });
  const work = fresh("work-mix20");
  const { grantKeys } = makeGrantKeysAndSigner();
  const peers = [{ id: a.id, name: "alpha", ips: [] as string[] }, { id: nodeId, name: "node-b", ips: [`127.0.0.1:${nodePort}`] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "alpha" : "node-b", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: a.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(a.id) }));
  const sa = await launch(a.data, a.app, { PATH: binOf("alpha-mix20"), FAKE_OUT: fresh("out-mix20"), FAKE_STATION: "alpha", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const store = Store.open(join(a.data, "stillfail.db"), join(a.data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);

  const big20 = randomBytes(20 * 1024 * 1024 + 37);
  const big20Sha = createHash("sha256").update(big20).digest("hex");
  let stopped = false, sawWhole = false, chunkCalls = 0;
  let backRef = "";

  const serveNodeV2 = (async () => {
    while (!stopped) {
      let conn: any;
      try { conn = await nodeV2Ep.accept(); } catch { break; }
      if (!conn) break;
      assert.equal(conn.alpn().toString("utf8"), "stillfail/station/2");
      (async () => {
        for (;;) {
          let st: any;
          try { st = await conn.acceptBi(); } catch { break; }
          if (!st) break;
          const chunks: Buffer[] = [];
          for (;;) { const c = await st.read(); if (!c || c.length === 0) break; chunks.push(c); }
          const raw = Buffer.concat(chunks);
          const nl = raw.indexOf(10);
          const head = JSON.parse((nl >= 0 ? raw.subarray(0, nl) : raw).toString("utf8"));
          const req = head.request ?? {};
          const m = String(req.method ?? "");
          let result: Record<string, unknown> = { ok: true };
          let body: Buffer | null = null;
          if (m === "describe") {
            result = { protocol: 2, tasks: true, files: true, sync: 1, smallTasks: 1, fileChunkBytes: 262144, maxFileBytes: 1073741824, os: "linux", arch: "x64" };
          } else if (m === "task.prepare") {
            result = { key: req.key, prepared: true };
          } else if (m === "task.start") {
            backRef = String(req.push ?? "");
            result = { push: true, job: { id: `job-${req.key}`, state: "running", exitCode: null } };
          } else if (m === "task.get") {
            result = { job: { id: `job-${req.key}`, state: "exited", exitCode: 0, finishedAt: Date.now() } };
          } else if (m === "task.files") {
            result = { base: "", files: [["out20m.bin", big20.length]] };
          } else if (m === "file.get") {
            const off = Number(req.offset ?? 0);
            // Exact Node `station/src/jobs/remote.ts:1526-1533` semantics:
            if (req.whole === true) {
              sawWhole = true;
              result = { size: big20.length };
              body = big20.subarray(off);
            } else {
              chunkCalls++;
              const slice = big20.subarray(off, Math.min(off + 262144, big20.length));
              result = { data: slice.toString("base64"), size: big20.length, eof: off + slice.length >= big20.length };
            }
          }
          const envelope = body !== null ? { result, bytes: true } : { result };
          await st.write(Buffer.from(JSON.stringify(envelope) + "\n"));
          if (body !== null) await st.write(body);
          await st.finish();
        }
      })().catch(() => {});
    }
  })();

  try {
    const portA = await given("alpha mesh port", () => sa.meshPort(), () => `A: ${sa.err()}`, 15_000);
    peers[0]!.ips = [`127.0.0.1:${portA}`];
    p.push();
    await given("peer ips", () => readJson(join(a.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), () => `A: ${sa.err()}`, 15_000);
    mkdirSync(work, { recursive: true });
    const tok = "tok-mix20";
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: tok, createdAt: Date.now(), lastActiveAt: Date.now() });
    const mcpPort = sa.door;
    await given("node-b reachable over /2", async () => {
      const r = await mcpCall(mcpPort, tok, "station_list", {});
      if (r.error) return null;
      const rows = JSON.parse(r.text).stations ?? [];
      return rows.some((x: any) => x.id === nodeId) ? true : null;
    }, () => `A: ${sa.err()}`, 15_000);

    // 1. Direct `station_file` 20 MiB download from Node `/2` peer.
    const prep1 = await mcpCall(mcpPort, tok, "station_task", { station: "node-b", action: "prepare", key: "mix-dl20", command: "true" });
    assert.equal(prep1.error, false, `mix-dl20 prepare failed: ${prep1.text}`);
    const dl1 = await mcpCall(mcpPort, tok, "station_file", { station: "node-b", key: "mix-dl20", direction: "download", path: "big20.bin", local: "got20.bin" });
    assert.equal(dl1.error, false, `20 MiB station_file download failed: ${dl1.text}`);
    assert.equal(sawWhole, false, "Pion A must not request whole:true on /2 (would exceed 18 MiB single-frame cap)");
    assert.ok(chunkCalls >= 80, `expected >=80 256 KiB chunks for 20 MiB download, got ${chunkCalls}`);
    const got20 = readFileSync(join(work, "got20.bin"));
    assert.equal(got20.length, big20.length);
    assert.equal(createHash("sha256").update(got20).digest("hex"), big20Sha, "20 MiB station_file download SHA-256 mismatch");

    // 2. Automatic `back` 20 MiB download via the same `download_file_under_root` path.
    const beforeBackChunks = chunkCalls;
    const prep2 = await mcpCall(mcpPort, tok, "station_task", { station: "node-b", action: "prepare", key: "mix-back20", command: "true", back: ["out20m.bin"] });
    assert.equal(prep2.error, false, `mix-back20 prepare failed: ${prep2.text}`);
    const st2 = await mcpCall(mcpPort, tok, "station_task", { station: "node-b", action: "start", key: "mix-back20" });
    assert.equal(st2.error, false, `mix-back20 start failed: ${st2.text}`);
    assert.ok(backRef !== "", "mix-back20 ref recorded");
    const backConn = await nodeV2Ep.connect({ id: a.id, ips: [`127.0.0.1:${portA}`], relays: [] }, Buffer.from("stillfail/station/2"));
    const ackSt = await backConn.openBi();
    await ackSt.write(Buffer.from(JSON.stringify({ workspace: "w1", request: { method: "task.changed", ref: backRef, session: "s1", key: "mix-back20", state: "exited", exitCode: 0 } }) + "\n"));
    await ackSt.finish();
    const ackRaw: Buffer[] = [];
    for (;;) { const c = await ackSt.read(); if (!c || c.length === 0) break; ackRaw.push(c); }
    const ack = JSON.parse(Buffer.concat(ackRaw).toString("utf8").trim());
    assert.equal(ack.error, undefined, `task.changed failed: ${JSON.stringify(ack)}`);
    backConn.close(0, "done");

    const backPath = join(work, "station-back", "mix-back20", "out20m.bin");
    await given("20 MiB automatic back written", () => (existsSync(backPath) ? true : null), () => `A: ${sa.err()}`, 30_000);
    assert.equal(sawWhole, false, "automatic back must also use bounded chunked download (no whole:true)");
    assert.ok(chunkCalls - beforeBackChunks >= 80, `expected >=80 chunks for 20 MiB back, got ${chunkCalls - beforeBackChunks}`);
    const backGot = readFileSync(backPath);
    assert.equal(backGot.length, big20.length);
    assert.equal(createHash("sha256").update(backGot).digest("hex"), big20Sha, "20 MiB automatic back SHA-256 mismatch");
  } finally {
    stopped = true;
    store.close();
    await sa.stop();
    await nodeV2Ep.close();
    await serveNodeV2.catch(() => {});
  }
});
