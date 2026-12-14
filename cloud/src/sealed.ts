// Secrets the cloud keeps at rest for a third party's sake (an Apple refresh token, a workspace's L4ES token): each
// sealed as a JWE (`dir`, A256GCM) under a key of its own purpose derived from AUTH_SIGNING_KEY, so the Directory's
// SQLite (and its moves and backups) holds none of them readable.
import { EncryptJWT, jwtDecrypt } from "jose";
import type { Env } from "./env";

const encoder = new TextEncoder();

async function keyOf(env: Pick<Env, "AUTH_SIGNING_KEY">, purpose: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${purpose}\0${env.AUTH_SIGNING_KEY}`)));
}

/** `token` sealed for `purpose`. */
export async function seal(env: Pick<Env, "AUTH_SIGNING_KEY">, purpose: string, token: string): Promise<string> {
  return new EncryptJWT({ token }).setProtectedHeader({ alg: "dir", enc: "A256GCM" }).encrypt(await keyOf(env, purpose));
}

/** What `seal` sealed for `purpose`; null when it cannot be read so. */
export async function unseal(env: Pick<Env, "AUTH_SIGNING_KEY">, purpose: string, sealed: string): Promise<string | null> {
  try {
    const { payload } = await jwtDecrypt(sealed, await keyOf(env, purpose), { keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"] });
    return typeof payload.token === "string" && payload.token ? payload.token : null;
  } catch {
    return null;
  }
}
