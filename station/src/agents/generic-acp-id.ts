// The harness's opaque identifier never becomes a path component or a SQLite identity on its own.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

const LOCAL = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function validAcpProfileId(profile: string): boolean {
  return profile.length >= 1 && profile.length <= 128 && profile !== "." && profile !== ".." &&
    !/[^A-Za-z0-9._-]/.test(profile);
}

export function acpSessionId(uuid: string, profile: string, raw: string): string {
  if (!LOCAL.test(uuid) || !validAcpProfileId(profile) || !raw) throw new Error("invalid ACP session identity");
  const bytes = Buffer.from(raw, "utf8");
  const sid = bytes.length <= 256 ? `b64:${bytes.toString("base64url")}` : `sha256:${sha256(raw)}`;
  return `acp1:${uuid}:${profile}:${sid}`;
}

export function parseAcpSessionId(id: string) {
  const [version, uuid, profile, mode, value, ...tail] = id.split(":");
  if (version !== "acp1" || !LOCAL.test(uuid ?? "") || !validAcpProfileId(profile ?? "") || !value || tail.length > 0) return null;
  if (mode === "sha256" && /^[0-9a-f]{64}$/.test(value)) return { uuid: uuid!, profile: profile!, digest: value, raw: null };
  if (mode !== "b64" || !/^[A-Za-z0-9_-]{1,342}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  const raw = bytes.toString("utf8");
  if (bytes.length > 256 || Buffer.from(raw).toString("base64url") !== value) return null;
  return { uuid: uuid!, profile: profile!, raw, digest: null };
}

export const acpSessions = (home: string) => join(home, "acp", "sessions");

export const acpSpecDigest = ({ command, args }: { command: string; args: string[] }, env?: unknown) => {
  const pairs = env !== null && typeof env === "object" && !Array.isArray(env)
    ? Object.entries(env as Record<string, unknown>).filter((kv): kv is [string, string] => typeof kv[1] === "string").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  return sha256(JSON.stringify([command, args, pairs]));
};

export function rawAcpSessionId(id: string, profile: string, home: string): Promise<string>;
export function rawAcpSessionId(id: string, profile: string, home: string, spec: string): Promise<string | null>;
export async function rawAcpSessionId(id: string, profile: string, home: string, spec?: string): Promise<string | null> {
  const parts = parseAcpSessionId(id);
  if (parts === null || parts.profile !== profile) throw new Error("ACP session identity does not belong to this profile");
  if (parts.raw !== null && spec === undefined) return parts.raw;
  const file = await open(join(acpSessions(home), `${parts.uuid}.jsonl`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (spec !== undefined && error.code === "ENOENT") return null;
    throw error;
  });
  if (file === null) return null;
  try {
    if (!(await file.stat()).isFile()) throw new Error("invalid ACP transcript");
    const bytes = Buffer.alloc(1 << 20);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const newline = bytes.subarray(0, bytesRead).indexOf(10);
    if (newline < 0) throw new Error("missing ACP transcript header");
    const header = JSON.parse(bytes.subarray(0, newline).toString("utf8"));
    if (header?.type !== "session" || header.id !== id || (parts.raw === null &&
        (typeof header.acpSessionId !== "string" || sha256(header.acpSessionId) !== parts.digest))) {
      throw new Error("invalid ACP transcript identity");
    }
    if (spec !== undefined && header.acpSpec !== undefined && header.acpSpec !== spec) return null;
    return parts.raw ?? header.acpSessionId;
  } finally {
    await file.close();
  }
}
