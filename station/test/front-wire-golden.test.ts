import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Front, withFront } from "../src/mesh/front.ts";
import type { Mesh } from "../src/mesh/native.ts";

type GoldenValid = { name: string; id: number; op: string; wire: string };
type GoldenCompat = { name: string; op: string; wire: string };
type GoldenRejected = { name: string; wire: string; error: string };
type GoldenFixture = {
  version: number;
  valid: GoldenValid[];
  compat: GoldenCompat[];
  rejected: GoldenRejected[];
};

const goldenPath = fileURLToPath(new URL("./front-wire-golden.json", import.meta.url));
const golden: GoldenFixture = JSON.parse(readFileSync(goldenPath, "utf8"));

test("front-wire-golden.json covers all 32 ops and forbids close+conn", () => {
  assert.equal(golden.version, 1);
  assert.equal(golden.valid.length, 32, "golden fixture must cover all 32 front ops");
  const ops = new Set(golden.valid.map((v) => v.op));
  assert.equal(ops.size, 32, "all 32 ops must be distinct");

  for (const entry of golden.valid) {
    const parsed = JSON.parse(entry.wire) as Record<string, unknown>;
    assert.equal(parsed.id, entry.id, `${entry.name}: id mismatch`);
    assert.equal(parsed.op, entry.op, `${entry.name}: op mismatch`);
    assert.equal(JSON.stringify(parsed), entry.wire, `${entry.name}: wire must be canonical compact JSON`);
    if (entry.op === "close") {
      assert.equal("conn" in parsed, false, "valid close frame must never carry conn");
    }
    if (entry.op === "conn.close") {
      assert.ok(parsed.conn !== undefined && parsed.conn !== null, "valid conn.close frame must carry conn");
    }
  }

  assert.ok(golden.compat.length >= 4);
  assert.ok(golden.rejected.some((r) => r.name === "close_with_conn"));
  assert.ok(golden.rejected.some((r) => r.name === "conn_close_missing_conn"));
  assert.ok(golden.rejected.some((r) => r.name === "unknown_op"));
});

test("Node Front.ask produces byte-for-byte identical wire frames for all 32 golden ops", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "front-wire-golden-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sockPath = join(dir, "front.sock");

  const captured: string[] = [];
  const server = createServer((socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      captured.push(line);
      const ask = JSON.parse(line) as { id: number };
      socket.write(JSON.stringify({ id: ask.id, ok: null }) + "\n");
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(sockPath, resolve));
  t.after(() => server.close());

  const front = await Front.open(sockPath);
  t.after(() => front.close());

  for (const entry of golden.valid) {
    const parsed = JSON.parse(entry.wire) as Record<string, unknown>;
    const { id: _id, op, ...rest } = parsed;
    assert.equal(typeof op, "string");
    await front.ask(op as string, rest);
  }

  assert.equal(captured.length, golden.valid.length);
  for (let i = 0; i < golden.valid.length; i++) {
    assert.equal(
      captured[i],
      golden.valid[i]!.wire,
      `wire mismatch for op '${golden.valid[i]!.name}'`,
    );
  }
});

test("Node FrontEndpoint and FrontConnection emit exact conn.close vs close wire frames", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "front-wire-endpoint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sockPath = join(dir, "front.sock");

  const captured: { raw: string; parsed: Record<string, unknown> }[] = [];
  const server = createServer((socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      captured.push({ raw: line, parsed });
      const id = parsed.id as number;
      const op = parsed.op as string;
      if (op === "bind") {
        socket.write(JSON.stringify({ id, ok: { id: "ep-1", sockets: ["127.0.0.1:4000"] } }) + "\n");
      } else if (op === "relayStatus") {
        socket.write(JSON.stringify({ id, ok: [] }) + "\n");
      } else if (op === "connect") {
        socket.write(
          JSON.stringify({
            id,
            ok: { conn: 42, remote: "peer-1", alpn: "6162", via: null, paths: [], stats: {} },
          }) + "\n",
        );
      } else if (op === "conn.closed") {
        // Leave pending until closed
      } else {
        socket.write(JSON.stringify({ id, ok: null }) + "\n");
      }
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(sockPath, resolve));
  t.after(() => server.close());

  const mesh = withFront({} as Mesh, sockPath);
  const endpoint = await mesh.bind({
    secretKey: Buffer.from("00112233", "hex"),
    alpns: [Buffer.from("6162", "hex")],
    relayUrls: ["https://relay.example"],
    discovery: true,
  });

  // Connect and close a single connection -> MUST emit op === "conn.close", NEVER op === "close"
  const conn = await endpoint.connect({ id: "peer-1" } as any, Buffer.from("6162", "hex"), [Buffer.from("6364", "hex")]);
  conn.close(0, "idle");

  // Wait for conn.close to reach the server before shutting down the endpoint
  await new Promise<void>((resolve) => {
    const check = () => {
      if (captured.some((c) => c.parsed.op === "conn.close")) resolve();
      else setImmediate(check);
    };
    check();
  });

  // Close the endpoint -> MUST emit op === "close" WITHOUT any conn key
  await endpoint.close();

  const bindFrame = captured.find((c) => c.parsed.op === "bind");
  assert.ok(bindFrame, "expected bind frame");
  const normalizedBind = bindFrame.raw.replace(
    `"streams":${JSON.stringify(bindFrame.parsed.streams)}`,
    `"streams":"/tmp/mesh-1-1.sock"`,
  );
  assert.equal(normalizedBind, golden.valid.find((v) => v.op === "bind")!.wire);

  const connectFrame = captured.find((c) => c.parsed.op === "connect");
  assert.ok(connectFrame, "expected connect frame");
  const goldenConnect = golden.valid.find((v) => v.op === "connect")!;
  assert.equal(
    connectFrame.raw.replace(`"id":${connectFrame.parsed.id},`, `"id":${goldenConnect.id},`),
    goldenConnect.wire,
  );

  const connCloseFrame = captured.find((c) => c.parsed.op === "conn.close");
  assert.ok(connCloseFrame, "FrontConnection.close must emit conn.close");
  const goldenConnClose = golden.valid.find((v) => v.op === "conn.close")!;
  assert.equal(
    connCloseFrame.raw.replace(`"id":${connCloseFrame.parsed.id},`, `"id":${goldenConnClose.id},`),
    goldenConnClose.wire,
  );

  const closeFrame = captured.find((c) => c.parsed.op === "close");
  assert.ok(closeFrame, "FrontEndpoint.close must emit close");
  assert.equal("conn" in closeFrame.parsed, false, "FrontEndpoint.close must NEVER include conn");
  const goldenClose = golden.valid.find((v) => v.op === "close")!;
  assert.equal(
    closeFrame.raw.replace(`"id":${closeFrame.parsed.id},`, `"id":${goldenClose.id},`),
    goldenClose.wire,
  );
});

test("FrontEndpoint.bind forwards backupKeepAliveMs and backupIdleMs when set and omits when absent", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "front-bind-backup-timing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sockPath = join(dir, "front.sock");
  const binds: Record<string, unknown>[] = [];
  const server = createServer((socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      const parsed = JSON.parse(line) as { id: number; op: string; options?: Record<string, unknown> };
      if (parsed.op === "bind" && parsed.options) binds.push(parsed.options);
      socket.write(JSON.stringify({
        id: parsed.id,
        ok: parsed.op === "bind" ? { id: "ep-1", sockets: [] } : parsed.op === "relayStatus" ? [] : null,
      }) + "\n");
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(sockPath, resolve));
  t.after(() => server.close());

  const epOn = await withFront({} as Mesh, sockPath).bind({
    secretKey: Buffer.alloc(32, 1),
    alpns: [Buffer.from("ab")],
    relayUrls: ["https://relay.example"],
    backupKeepAliveMs: 5000,
    backupIdleMs: 15000,
  });
  await epOn.close();

  const epOff = await withFront({} as Mesh, sockPath).bind({
    secretKey: Buffer.alloc(32, 1),
    alpns: [Buffer.from("ab")],
    relayUrls: ["https://relay.example"],
  });
  await epOff.close();

  assert.equal(binds.length, 2);
  assert.equal(binds[0]!.backupKeepAliveMs, 5000);
  assert.equal(binds[0]!.backupIdleMs, 15000);
  assert.equal("backupKeepAliveMs" in binds[1]!, false);
  assert.equal("backupIdleMs" in binds[1]!, false);
});
