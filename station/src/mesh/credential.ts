// A member's credential, checked offline as the Rust station's main.rs `verify_member` does: an EdDSA JWT the control
// plane signed with one of the workspace's grant keys, for this workspace and the device at the other end, unexpired
// and not revoked. Which issuer and type it bears is the provider's (cloud/provider.ts): still.fail cloud's unless
// told otherwise.
import { createPublicKey, verify } from "node:crypto";
import {
  GRANT_MLDSA87_ALG,
  GRANT_MLDSA87_KTY,
  MLDSA87_PUBLIC_KEY_BYTES,
  MLDSA87_SPKI_PREFIX_HEX,
  decodeBase64UrlStrict,
  isMlDsa87PubB64Url,
  parseMlDsa87Sig,
} from "../../../shared/pq-sig.ts";
import { type Accepted, STILLFAIL } from "../cloud/provider.ts";
import { wall } from "../ops/fibers.ts";

const MLDSA87_SPKI_PREFIX = Buffer.from(MLDSA87_SPKI_PREFIX_HEX, "hex");

/// `lockDevice`: the device's base key and its proof for this endpoint, as its hello gave them (cloud/lock.ts).
/// `home`: whether `workspace` is the station's home one, as of the request; absent is yes. `lockId`: the device's id in
/// the lock that let it in (its workspace's, its person's own log), else its base key as its proof holds: what its build
/// is kept by (device-builds.ts).
export type Viewer = { sub: string; email: string; name: string; role: string; workspace: string; device: string; lockDevice?: { base: string; proof: string }; home?: boolean; lockId?: string };
export type Admitted = { viewer: Viewer; exp: number; iat: number; sid: string };
export type Revocation = { kind: string; id: string; at: number };

const b64 = (s: string) => Buffer.from(s, "base64url");
/// Credentials' times are the cloud's, in the machine's time.
const now = () => Math.floor(wall.now() / 1000);

export function verifyMember(credential: string, keys: any, workspace: string, device: string, revocations: Revocation[], accepted: Accepted = STILLFAIL.credential): Admitted {
  const parts = credential.split(".");
  if (parts.length !== 3) throw new Error("malformed credential");
  const [head, body, sig] = parts;
  if (head === undefined || body === undefined || sig === undefined) throw new Error("malformed credential");
  const header = JSON.parse(b64(head).toString());
  const alg = header.alg;
  if ((alg !== "EdDSA" && alg !== GRANT_MLDSA87_ALG) || !accepted.types.includes(header.typ ?? "")) {
    throw new Error("not a member's credential");
  }
  const kid: string | undefined = typeof header.kid === "string" ? header.kid : undefined;
  const keyList = Array.isArray(keys?.keys) ? keys.keys : [];
  const matchesAlg = (k: any) =>
    alg === GRANT_MLDSA87_ALG
      ? k?.kty === GRANT_MLDSA87_KTY && k?.alg === GRANT_MLDSA87_ALG && typeof k?.pub === "string"
      : (k?.kty === "OKP" || k?.kty === undefined) && typeof k?.x === "string";
  const jwk = keyList.find((k: any) => matchesAlg(k) && (kid === undefined || k.kid === kid));
  if (!jwk) throw new Error("unknown credential key");
  if (alg === GRANT_MLDSA87_ALG) {
    if (!isMlDsa87PubB64Url(jwk.pub)) throw new Error("unknown credential key");
    const pubRaw = decodeBase64UrlStrict(jwk.pub);
    if (!pubRaw || pubRaw.length !== MLDSA87_PUBLIC_KEY_BYTES) throw new Error("unknown credential key");
    const sigRaw = parseMlDsa87Sig(sig);
    if (!sigRaw) throw new Error("credential signature invalid");
    const key = createPublicKey({ key: Buffer.concat([MLDSA87_SPKI_PREFIX, pubRaw]), format: "der", type: "spki" });
    if (!verify(null, Buffer.from(`${head}.${body}`), key, sigRaw)) throw new Error("credential signature invalid");
  } else {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
    if (!verify(null, Buffer.from(`${head}.${body}`), key, b64(sig))) throw new Error("credential signature invalid");
  }
  const claims = JSON.parse(b64(body).toString());
  const text = (k: string) => (typeof claims[k] === "string" ? claims[k] : "");
  if (!accepted.issuers.includes(text("iss"))) throw new Error(accepted === STILLFAIL.credential ? "credential not issued by still.fail cloud" : "credential not issued by the control plane");
  if (text("ws") !== workspace) throw new Error("credential is for another workspace");
  if (text("device") !== device) throw new Error("credential is for another device");
  const exp = Number.isInteger(claims.exp) && claims.exp >= 0 ? claims.exp : 0;
  if (exp <= now()) throw new Error("credential expired");
  const admitted: Admitted = {
    viewer: { sub: text("sub"), email: text("email"), name: text("name"), role: text("role"), workspace: text("ws"), device },
    exp,
    iat: Number.isInteger(claims.iat) ? claims.iat : 0,
    sid: text("sid"),
  };
  if (revoked(admitted, revocations)) throw new Error("credential revoked");
  return admitted;
}

/// A credential for any of the workspaces the station is in, checked as `verifyMember` does
/// against that workspace's revocations, with that workspace's keys (`keys` a function of it: a locked workspace's are
/// its lock's).
export function verifyMemberOf(credential: string, keys: any, memberships: { workspace: string; revocations: Revocation[] }[], device: string, accepted: Accepted = STILLFAIL.credential): Admitted {
  let ws = "";
  try {
    ws = JSON.parse(b64(credential.split(".")[1] ?? "").toString())?.ws ?? "";
  } catch {
    // Malformed: verifyMember says how.
  }
  const of = memberships.find((m) => m.workspace === ws) ?? memberships[0];
  return verifyMember(credential, typeof keys === "function" ? keys(of?.workspace ?? "") : keys, of?.workspace ?? "", device, of?.revocations ?? [], accepted);
}

/// Roles that may read but not write: no messages sent, nothing changed (contract §4).
export const READ_ONLY_ROLES = ["viewer"];

export const readOnly = (viewer: { role: string }) => READ_ONLY_ROLES.includes(viewer.role);

/// Who manages the station itself (its accounts, updates, device tools, what it shares, the workspaces it joins): an
/// owner or admin of any workspace it is in, its home one or one it joined alike.
export const managesStation = (viewer: { role: string; home?: boolean }) => viewer.role === "owner" || viewer.role === "admin";

/// Taken back: its account's (`sub`) or session's (`sid`) credentials issued up to `at`.
export function revoked(admitted: Admitted, revocations: Revocation[]): boolean {
  return revocations.some((r) => admitted.iat <= r.at && ((r.kind === "sub" && r.id === admitted.viewer.sub) || (r.kind === "sid" && r.id === admitted.sid)));
}

/// A station's membership token (cloud/src/grants.ts `membershipFrame`): the cloud's word, checked offline with the
/// grant keys this station pinned (`keys`), that station `station` is a whole one of workspace `workspace` on this
/// station's own origin (`origin`): an EdDSA JWT of the membership type alone (never a member's credential or a relay
/// token), still.fail cloud's, for that origin, naming that station, unexpired and not issued in the future (a minute's
/// leeway). Its expiry, or why not.
export const MEMBERSHIP_TYPE = "stillfail-membership+jwt";
export function verifyMembership(token: unknown, keys: any, origin: string, station: string, workspace: string): { exp: number } {
  if (typeof token !== "string") throw new Error("no membership token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed membership token");
  const [head, body, sig] = parts as [string, string, string];
  let header: any;
  let claims: any;
  try {
    header = JSON.parse(b64(head).toString());
    claims = JSON.parse(b64(body).toString());
  } catch {
    throw new Error("malformed membership token");
  }
  if (header?.alg !== "EdDSA" || header?.typ !== MEMBERSHIP_TYPE) throw new Error("not a membership token");
  const kid: string | undefined = typeof header.kid === "string" ? header.kid : undefined;
  const keyList = Array.isArray(keys?.keys) ? keys.keys : [];
  const jwk = keyList.find((k: any) => (k?.kty === "OKP" || k?.kty === undefined) && typeof k?.x === "string" && (kid === undefined || k.kid === kid));
  if (!jwk) throw new Error("unknown membership key");
  const signature = b64(sig);
  if (signature.length !== 64) throw new Error("membership signature invalid");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  if (!verify(null, Buffer.from(`${head}.${body}`), key, signature)) throw new Error("membership signature invalid");
  if (!STILLFAIL.credential.issuers.includes(claims?.iss)) throw new Error("membership not issued by still.fail cloud");
  if (typeof claims.aud !== "string" || origin === "" || claims.aud !== origin) throw new Error("membership token is for another origin");
  if (claims.st !== station) throw new Error("membership token is for another station");
  if (!Array.isArray(claims.ws) || !claims.ws.every((w: unknown) => typeof w === "string") || !claims.ws.includes(workspace)) throw new Error("membership token is for another workspace");
  const exp = Number.isSafeInteger(claims.exp) ? claims.exp : 0;
  const iat = Number.isSafeInteger(claims.iat) ? claims.iat : Number.MAX_SAFE_INTEGER;
  if (exp <= now()) throw new Error("membership token expired");
  if (iat > now() + 60) throw new Error("membership token issued in the future");
  return { exp };
}
