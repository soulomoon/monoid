import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  decodeHubStream,
  EMPTY_HUB_BODY,
  encodeHubStream,
  FLAG_FIN,
  HUB_STREAM_CHUNK_MAX,
  type HubStreamFrame,
} from "../../shared/hub-stream-frame.ts";
import { STILLFAIL } from "../src/cloud/provider.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import type { HubClient } from "../src/mesh/hub-client.ts";
import { HubStreamBridge } from "../src/mesh/hub-stream-bridge.ts";
import type { Answer } from "../src/api/request.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const STATION = "a".repeat(64);
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

function makeCred(privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"], kid: string): string {
  const head = b64u({ alg: "EdDSA", typ: STILLFAIL.credential.types[0], kid });
  const now = Math.floor(Date.now() / 1000);
  const body = b64u({
    iss: STILLFAIL.credential.issuers[0],
    ws: WS,
    device: "dev-1",
    sub: "u-1",
    email: "lin@example.com",
    name: "Lin",
    role: "owner",
    iat: now - 10,
    exp: now + 3600,
    sid: "sid-1",
  });
  const sig = sign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
  return `${head}.${body}.${sig}`;
}

async function runBridgeCase(answer: Answer): Promise<HubStreamFrame[]> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  const kid = "k-1";
  const data = mkdtempSync(join(tmpdir(), "hub-stream-cl-"));
  try {
    writeState(data, {
      origin: "https://app.still.fail",
      station: STATION,
      workspace: WS,
      workspace_name: "Team",
      name: "st",
      relay_url: "https://app.still.fail",
      relay_urls: ["https://app.still.fail"],
      grant_keys: { keys: [{ kid, x: jwk.x }] },
      peers: [],
      revocations: [],
    });
    const cloud = new Cloud(data, false);
    const sent: HubStreamFrame[] = [];
    let onBinary: ((b: Uint8Array) => void) | null = null;
    let onRes!: () => void;
    const resSeen = new Promise<void>((resolve) => { onRes = resolve; });
    const fakeHub = {
      station: STATION,
      onBinaryFrame(fn: (b: Uint8Array) => void) {
        onBinary = fn;
        return () => { onBinary = null; };
      },
      onDisconnected() { return () => {}; },
      sendBinary(bytes: Uint8Array) {
        const f = decodeHubStream(bytes);
        if (f) {
          sent.push(f);
          if (f.kind === "RES" || f.kind === "RST") onRes();
        }
        return true;
      },
    } as unknown as HubClient;
    const bridge = new HubStreamBridge(fakeHub, {
      cloud,
      admin: { handle: async () => answer } as unknown as ConstructorParameters<typeof HubStreamBridge>[1]["admin"],
      workspaces: () => [WS],
    });
    bridge.start();
    const cred = makeCred(privateKey, kid);
    onBinary!(encodeHubStream({
      kind: "OPEN",
      id: 1,
      flags: FLAG_FIN,
      workspace: WS,
      station: STATION,
      meta: {
        method: "GET",
        path: "/sessions/s1/files?name=pic.png&thumb=1",
        headers: [],
        credential: cred,
        sse: false,
      },
      body: EMPTY_HUB_BODY,
    }));
    await resSeen;
    bridge.stop();
    return sent;
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
}

function headerOf(frame: HubStreamFrame, name: string): string | undefined {
  if (frame.kind !== "RES") return undefined;
  return frame.meta.headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
}

test("HubStreamBridge sets content-length on uncompressed whole Buffer responses (small and chunked)", async () => {
  const small = Buffer.alloc(1234, 0xab);
  const smallFrames = await runBridgeCase({ status: 200, headers: { "content-type": "image/jpeg" }, body: small });
  const smallRes = smallFrames.find((f) => f.kind === "RES");
  assert.ok(smallRes, "expected RES frame for small body");
  assert.equal(headerOf(smallRes, "content-length"), "1234");

  const large = Buffer.alloc(HUB_STREAM_CHUNK_MAX + 500, 0xcd);
  const largeFrames = await runBridgeCase({ status: 200, headers: { "content-type": "image/png" }, body: large });
  const largeRes = largeFrames.find((f) => f.kind === "RES");
  assert.ok(largeRes, "expected RES frame for large body");
  assert.equal(headerOf(largeRes, "content-length"), String(large.length));
});

test("HubStreamBridge preserves explicit content-length and omits content-length when content-encoding is present", async () => {
  const explicitFrames = await runBridgeCase({
    status: 200,
    headers: { "content-type": "image/png", "Content-Length": "99" },
    body: Buffer.from("abcd"),
  });
  const explicitRes = explicitFrames.find((f) => f.kind === "RES");
  assert.ok(explicitRes);
  assert.equal(headerOf(explicitRes, "content-length"), "99");

  const encodedFrames = await runBridgeCase({
    status: 200,
    headers: { "content-type": "application/json", "content-encoding": "zstd" },
    body: Buffer.from("compressed"),
  });
  const encodedRes = encodedFrames.find((f) => f.kind === "RES");
  assert.ok(encodedRes);
  assert.equal(headerOf(encodedRes, "content-length"), undefined);
});
