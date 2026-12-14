// A member of a workspace on a station's member door (`stillfail/admin/1`, station/src/mesh/serve.ts) for the e2e
// suites: a credential the test's own grant key signs, the hello on the control stream, one request a stream.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import type { Connection, Endpoint, Stream } from "../../../../station/src/mesh/endpoint.ts";

const ADMIN_ALPN = Buffer.from("stillfail/admin/1");

export class LineReader {
  private stream: Stream;
  private buf = Buffer.alloc(0);
  constructor(stream: Stream) {
    this.stream = stream;
  }
  async line(): Promise<any> {
    for (;;) {
      const nl = this.buf.indexOf(10);
      if (nl >= 0) {
        const raw = this.buf.subarray(0, nl).toString("utf8").trim();
        this.buf = this.buf.subarray(nl + 1);
        return JSON.parse(raw);
      }
      const chunk = await this.stream.read();
      if (chunk === null) throw new Error("unexpected EOF waiting for JSON line");
      this.buf = Buffer.concat([this.buf, chunk]);
    }
  }
  /// What came after the lines read, as it comes (null: the stream ended).
  async chunk(): Promise<Buffer | null> {
    if (this.buf.length > 0) {
      const held = this.buf;
      this.buf = Buffer.alloc(0);
      return held;
    }
    return this.stream.read();
  }
  async rest(): Promise<Buffer> {
    const parts: Buffer[] = this.buf.length > 0 ? [this.buf] : [];
    this.buf = Buffer.alloc(0);
    for (;;) {
      const chunk = await this.stream.read();
      if (chunk === null) break;
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  }
}

export async function writeLine(stream: Stream, obj: unknown): Promise<void> {
  await stream.write(Buffer.from(JSON.stringify(obj) + "\n", "utf8"));
}

export function makeGrantKeysAndSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
  const grantKeys = {
    keys: [{ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, kid: "k1" }],
  };
  const signMemberJwt = (ws: string, device: string, role = "owner", identity: { sub: string; email: string; sid?: string } = { sub: "user-lin", email: "lin@example.com" }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "stillfail-member+jwt", kid: "k1" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        iss: "stillfail-cloud",
        ws,
        device,
        sub: identity.sub,
        email: identity.email,
        name: "Lin",
        role,
        iat: nowSec - 10,
        exp: nowSec + 3600,
        sid: identity.sid ?? "sid-sessions-e2e",
      }),
    ).toString("base64url");
    const sig = cryptoSign(null, Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  return { grantKeys, signMemberJwt };
}

export async function openAdminConn(ep: Endpoint, stationId: string, addr: string, credential: string) {
  const conn = await ep.connect({ id: stationId, relays: [], ips: [addr] }, ADMIN_ALPN);
  const ctrl = await conn.openBi();
  await writeLine(ctrl, { credential });
  const ctrlReader = new LineReader(ctrl);
  const helloReply = await ctrlReader.line();
  return { conn, ctrl, ctrlReader, helloReply };
}

export async function adminCall(
  conn: Connection,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer,
): Promise<{ status: number; body: string }> {
  const stream = await conn.openBi();
  await writeLine(stream, { method, path:"/admin/api"+path, headers });
  if (body && body.length > 0) await stream.write(body);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.ok(head && typeof head.status === "number", `expected admin head, got ${JSON.stringify(head)}`);
  const respBody = await reader.rest();
  return { status: head.status, body: respBody.toString("utf8") };
}

/// A request as `adminCall` makes it, answered with its head's headers and its body's bytes as they came.
export async function adminRaw(
  conn: Connection,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const stream = await conn.openBi();
  await writeLine(stream, { method, path: "/admin/api" + path, headers });
  if (body && body.length > 0) await stream.write(body);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.ok(head && typeof head.status === "number", `expected admin head, got ${JSON.stringify(head)}`);
  return { status: head.status, headers: head.headers ?? {}, body: await reader.rest() };
}
