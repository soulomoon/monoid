// The station's releases are signed (scripts/release-sign.ts): what still.fail cloud serves as releases/station.json
// (station-beta.json) carries, beside the version it always said, `release`: the release's own words (its build, and
// the sha256 and size of each platform's archive and of the Node binary each runs on), and either/both legacy Ed25519
// (`key` + `signature`) and an algorithm-tagged `signatures` array (`[{ alg: "ed25519" | "ml-dsa-87", key, sig }]`).
// When the trusted key set contains keys of multiple algorithms (e.g. both Ed25519 and ML-DSA-87), EVERY algorithm
// present in the trusted set MUST verify (fail-closed hybrid dual-signature enforcement, immune to signature stripping).
// The cloud stores and serves them but cannot make them: a station updates only to a release whose words verify, and
// only to a newer build than its own (back to the stable channel from the beta excepted, which a person asks for).
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  ED25519_PUBLIC_KEY_BYTES,
  MAX_RELEASE_SIGNATURES,
  MLDSA87_PUBLIC_KEY_BYTES,
  MLDSA87_SPKI_PREFIX_HEX,
  RELEASE_KEYS,
  type ReleaseKeyAlg,
  expectedReleaseKeyBytes,
  expectedReleaseSigBytes,
  parseReleaseKeySpec,
} from "./release-keys.ts";

/// The keys releases are signed with (keys.ts, which the apps' core reads too). A key is named by keyId.
/// STILLFAIL_RELEASE_KEYS (comma-separated) adds keys for a test's own releases (a dev cloud's); it is the station's
/// environment, which only the machine's user sets. Entries may be bare base64 Ed25519 keys, `ed25519:<base64>`, or
/// `ml-dsa-87:<base64>`.
export { RELEASE_KEYS };

const MLDSA87_SPKI_PREFIX = Buffer.from(MLDSA87_SPKI_PREFIX_HEX, "hex");
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64Strict(value: string): Buffer | null {
  if (!value || value.length % 4 !== 0 || !BASE64_RE.test(value)) return null;
  const buf = Buffer.from(value, "base64");
  return buf.toString("base64") === value ? buf : null;
}

/// What a key is named by in what it signed: the first 16 hex digits of the sha256 of its raw public key bytes.
/// Accepts bare base64, `ed25519:<base64>`, or `ml-dsa-87:<base64>`.
export const keyId = (entryOrRaw: string): string => {
  const spec = parseReleaseKeySpec(entryOrRaw);
  const raw = spec ? spec.b64 : entryOrRaw;
  return createHash("sha256").update(Buffer.from(raw, "base64")).digest("hex").slice(0, 16);
};

/// The keys this station takes, by id (`keyId -> entry string`, preserving any `ml-dsa-87:` / `ed25519:` prefix).
export function trustedKeys(env: Record<string, string | undefined> = process.env): Map<string, string> {
  const all = [
    ...RELEASE_KEYS.filter((k) => !k.startsWith("__")),
    ...(env.STILLFAIL_RELEASE_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ];
  const out = new Map<string, string>();
  for (const raw of all) {
    const spec = parseReleaseKeySpec(raw);
    if (!spec) continue;
    const bytes = decodeBase64Strict(spec.b64);
    if (!bytes || bytes.length !== expectedReleaseKeyBytes(spec.alg)) continue;
    out.set(createHash("sha256").update(bytes).digest("hex").slice(0, 16), spec.entry);
  }
  return out;
}

/// A platform's build: its archive's sha256 and size, its Node binary's sha256 (a release with no Node, the MoonBit
/// station's, says 64 zeros, which stations from before take and its installer never reads; one saying none is taken
/// as "": no Node signed), and (from releases signed since deltas)
/// the sha256 and size of the archive's raw form, what a delta to it makes (scripts/delta.ts rawOf: the tar inside the
/// .tar.gz; Windows' zip with every entry stored), which the installer is then handed and checks instead.
export type Build = { sha256: string; size: number; nodeSha256: string; rawSha256?: string; rawSize?: number };

/// The release's signed included-changes manifest (scripts/release-included.ts), served at `/releases/<file>`.
export type ReleaseIncludedRef = { file: string; sha256: string; size: number };

/// A release's signed words, as scripts/release-sign.ts writes them.
export type Release = {
  kind: "stillfail-station-release";
  version: string;
  build: number;
  commit: string;
  node: string;
  builds: Record<string, Build>;
  included?: ReleaseIncludedRef;
};

/// A rescue daemon platform build in `rescue.json` (independent slow release channel).
export type RescueBuild = { file: string; sha256: string; size: number };

/// A rescue release's signed words, as `scripts/release-sign.ts rescue` writes them.
export type RescueRelease = {
  kind: "stillfail-rescue-release";
  version: string;
  build: number;
  commit: string;
  builds: Record<string, RescueBuild>;
};

export const TUI_PLATFORMS = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
export type TuiPlatform = typeof TUI_PLATFORMS[number];
export type TuiBuild = { file: string; sha256: string; size: number };
export type TuiRelease = {
  kind: "monoid-tui-release";
  version: string;
  build: number;
  commit: string;
  builds: Record<TuiPlatform, TuiBuild>;
};

export type ReleaseSignatureEntry = {
  alg: ReleaseKeyAlg;
  key: string;
  sig: string;
};

export class Unverified extends Error {}

const SHA = /^[0-9a-f]{64}$/;
const INCLUDED_FILE = /^station\/included\/[0-9]+-[0-9a-f]{16}\.json$/;
const RESCUE_FILE = /^rescue\/stillfail-rescue-[0-9.]+-(darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64)(\.exe)?$/;
const TUI_FILE = /^tui\/monoid-tui-0\.\d+\.\d+-[0-9a-f]{16}-(darwin-arm64|linux-x64|linux-arm64)\.tar\.gz$/;

const ed25519PublicKey = (raw: Buffer) =>
  createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });

const mldsa87PublicKey = (raw: Buffer) =>
  createPublicKey({ key: Buffer.concat([MLDSA87_SPKI_PREFIX, raw]), format: "der", type: "spki" });

function verifyAlg(alg: ReleaseKeyAlg, rawPub: Buffer, words: Buffer, sig: Buffer): boolean {
  try {
    if (alg === "ed25519") {
      if (rawPub.length !== ED25519_PUBLIC_KEY_BYTES || sig.length !== expectedReleaseSigBytes("ed25519")) return false;
      return verify(null, words, ed25519PublicKey(rawPub), sig);
    }
    if (rawPub.length !== MLDSA87_PUBLIC_KEY_BYTES || sig.length !== expectedReleaseSigBytes("ml-dsa-87")) return false;
    return verify(null, words, mldsa87PublicKey(rawPub), sig);
  } catch {
    return false;
  }
}

interface PartitionedKeys {
  ed25519: Map<string, Buffer>;
  mldsa87: Map<string, Buffer>;
}

function partitionTrustedKeys(trusted: Map<string, string>): PartitionedKeys {
  const ed25519 = new Map<string, Buffer>();
  const mldsa87 = new Map<string, Buffer>();
  for (const [id, entry] of trusted.entries()) {
    const spec = parseReleaseKeySpec(entry);
    if (!spec) continue;
    const raw = decodeBase64Strict(spec.b64);
    if (!raw || raw.length !== expectedReleaseKeyBytes(spec.alg)) continue;
    if (spec.alg === "ml-dsa-87") mldsa87.set(id, raw);
    else ed25519.set(id, raw);
  }
  return { ed25519, mldsa87 };
}

interface CandidateSig {
  alg: string;
  key: string;
  sig: string;
}

/// The words `signed` carries (`release`, base64), once its signature(s) verify by trusted keys in `trusted`.
/// Enforces every algorithm present in `trusted` (e.g. both Ed25519 and ML-DSA-87 for hybrid key sets).
/// Throws Unverified otherwise.
export function verifySigned(signed: any, trusted: Map<string, string> = trustedKeys()): any {
  if (typeof signed?.release !== "string") throw new Unverified("the release is not signed");
  const candidates: CandidateSig[] = [];
  if (signed.signature !== undefined || signed.key !== undefined) {
    if (typeof signed.signature !== "string" || typeof signed.key !== "string") {
      throw new Unverified("the release is not signed");
    }
    candidates.push({ alg: "ed25519", key: signed.key, sig: signed.signature });
  }
  if (signed.signatures !== undefined) {
    if (!Array.isArray(signed.signatures) || signed.signatures.length === 0 || signed.signatures.length > MAX_RELEASE_SIGNATURES) {
      throw new Unverified("the release's signatures list is malformed");
    }
    for (const item of signed.signatures) {
      if (!item || typeof item !== "object" || typeof item.alg !== "string" || typeof item.key !== "string" || typeof item.sig !== "string") {
        throw new Unverified("the release's signatures list is malformed");
      }
      candidates.push({ alg: item.alg, key: item.key, sig: item.sig });
    }
  }
  if (candidates.length === 0) throw new Unverified("the release is not signed");

  const words = decodeBase64Strict(signed.release);
  if (!words) throw new Unverified("the release's signature does not verify");

  const keys = partitionTrustedKeys(trusted);
  let matchedAny = false;
  let verifiedEd25519 = false;
  let verifiedMldsa87 = false;

  for (const c of candidates) {
    if (c.alg !== "ed25519" && c.alg !== "ml-dsa-87") continue;
    const sigBytes = decodeBase64Strict(c.sig);
    if (!sigBytes || sigBytes.length !== expectedReleaseSigBytes(c.alg)) {
      throw new Unverified("the release's signature does not verify");
    }
    const map = c.alg === "ml-dsa-87" ? keys.mldsa87 : keys.ed25519;
    const pub = map.get(c.key);
    if (!pub) continue;
    matchedAny = true;
    if (!verifyAlg(c.alg, pub, words, sigBytes)) {
      throw new Unverified("the release's signature does not verify");
    }
    if (c.alg === "ml-dsa-87") verifiedMldsa87 = true;
    else verifiedEd25519 = true;
  }

  if (!matchedAny) {
    const described = typeof signed.key === "string" ? signed.key : candidates.map((c) => `${c.alg}:${c.key}`).join(",");
    throw new Unverified(`the release is signed by a key this station does not take (${described})`);
  }
  if (keys.ed25519.size > 0 && !verifiedEd25519) {
    throw new Unverified("the release is missing a required Ed25519 signature");
  }
  if (keys.mldsa87.size > 0 && !verifiedMldsa87) {
    throw new Unverified("the release is missing a required ML-DSA-87 signature");
  }

  try {
    return JSON.parse(words.toString("utf8"));
  } catch {
    throw new Unverified("the release's words are not JSON");
  }
}

/// The release a feed says, verified: its signature by one of the keys, its words well formed and the version they say
/// the one the feed says. Throws Unverified otherwise (a feed from before releases were signed included).
export function verifyFeed(feed: any, trusted: Map<string, string> = trustedKeys()): Release {
  const r = verifySigned(feed, trusted);
  if (r?.kind !== "stillfail-station-release" || typeof r.version !== "string" || !Number.isSafeInteger(r.build) || typeof r.builds !== "object" || r.builds === null)
    throw new Unverified("the release's words are not a station release");
  // (0.<m>.<n>: m only said, n the build; 0.1. until m was counted, the user, 2026-11-09)
  if (!new RegExp(`^0\\.\\d+\\.${r.build}$`).test(r.version) || (feed.version !== undefined && feed.version !== r.version)) throw new Unverified("the feed's version is not the signed one");
  for (const [p, b] of Object.entries<any>(r.builds)) {
    if (!SHA.test(b?.sha256 ?? "") || !Number.isSafeInteger(b?.size)) throw new Unverified(`the release's ${p} build is not well formed`);
    if (b.nodeSha256 === undefined || b.nodeSha256 === "") b.nodeSha256 = "";
    else if (!SHA.test(b.nodeSha256)) throw new Unverified(`the release's ${p} build is not well formed`);
    // The raw form's words, said together or not at all (a release from before says none, and a station from before
    // takes no notice of them).
    if ((b.rawSha256 !== undefined || b.rawSize !== undefined) && (!SHA.test(b.rawSha256 ?? "") || !Number.isSafeInteger(b.rawSize) || b.rawSize < 0))
      throw new Unverified(`the release's ${p} build is not well formed`);
  }
  if (r.included !== undefined) {
    const inc = r.included;
    if (typeof inc !== "object" || inc === null || typeof inc.file !== "string" || !INCLUDED_FILE.test(inc.file) || !SHA.test(inc.sha256 ?? "") || !Number.isSafeInteger(inc.size) || inc.size < 0)
      throw new Unverified("the release's included manifest is not well formed");
  }
  return r as Release;
}

/// The rescue daemon slow-channel feed (`rescue.json`), verified with the same release keys (Ed25519 / hybrid ML-DSA-87).
export function verifyRescueFeed(feed: any, trusted: Map<string, string> = trustedKeys()): RescueRelease {
  const r = verifySigned(feed, trusted);
  if (r?.kind !== "stillfail-rescue-release" || typeof r.version !== "string" || !Number.isSafeInteger(r.build) || r.build <= 0 || typeof r.builds !== "object" || r.builds === null)
    throw new Unverified("the release's words are not a rescue release");
  if (!new RegExp(`^0\\.\\d+\\.${r.build}$`).test(r.version) || (feed.version !== undefined && feed.version !== r.version))
    throw new Unverified("the rescue feed's version is not the signed one");
  const entries = Object.entries<any>(r.builds);
  if (entries.length === 0) throw new Unverified("the rescue release has no platform builds");
  for (const [p, b] of entries) {
    if (typeof b?.file !== "string" || !RESCUE_FILE.test(b.file) || !SHA.test(b?.sha256 ?? "") || !Number.isSafeInteger(b?.size) || b.size <= 0)
      throw new Unverified(`the rescue release's ${p} build is not well formed`);
  }
  return r as RescueRelease;
}

/// The structure shared by the signer, verifier, and retention planner.
export function tuiReleaseWords(r: any): TuiRelease {
  if (r?.kind !== "monoid-tui-release" || !Number.isSafeInteger(r.build) || r.build <= 0 ||
      r.version !== `0.1.${r.build}` || typeof r.commit !== "string" || !/^[0-9a-f]{40}$/.test(r.commit) ||
      !r.builds || typeof r.builds !== "object" || Object.keys(r.builds).length !== TUI_PLATFORMS.length) {
    throw new Unverified("the release's words are not a Monoid TUI release");
  }
  for (const platform of TUI_PLATFORMS) {
    const b = r.builds[platform];
    if (typeof b?.file !== "string" || !TUI_FILE.test(b.file) || typeof b.sha256 !== "string" || !SHA.test(b.sha256) ||
        b.file !== `tui/monoid-tui-${r.version}-${b.sha256.slice(0, 16)}-${platform}.tar.gz` ||
        !Number.isSafeInteger(b.size) || b.size <= 0) {
      throw new Unverified(`the TUI release's ${platform} build is not well formed`);
    }
  }
  return r as TuiRelease;
}

export function verifyTuiFeed(feed: any, trusted: Map<string, string> = trustedKeys()): TuiRelease {
  const r = tuiReleaseWords(verifySigned(feed, trusted));
  if (feed.version !== r.version || feed.build !== r.build || feed.commit !== r.commit) {
    throw new Unverified("the TUI feed's release metadata is not the signed one");
  }
  return r;
}

/// Whether going from the release built `current` (from `installed`'s channel) to `release` on `channel` is allowed: a
/// newer build, the same one again, or an older one only back from the beta to the stable channel (a person's ask: the
/// cloud cannot switch a station's channel). When `overrideBaseBuild` is set (a locally replaced station), `release`
/// must be at or above that official baseline build (or back to stable from beta) to prevent cloud downgrade.
export function allowed(release: Release, current: number | null, channel: string, installed: string | null, overrideBaseBuild?: number | null): boolean {
  if (overrideBaseBuild !== undefined && overrideBaseBuild !== null && Number.isSafeInteger(overrideBaseBuild)) {
    if (release.build >= overrideBaseBuild) return true;
    return channel === "stable" && installed === "beta";
  }
  if (current === null) return true;
  if (release.build >= current) return true;
  return channel === "stable" && installed === "beta";
}

/// What the installer is told to check, for this machine's build of `release`.
export function expected(release: Release, platform: string | null): Build {
  const b = platform !== null ? release.builds[platform] : undefined;
  if (!b) throw new Unverified(`the release has no build for ${platform ?? "this machine"}`);
  return b;
}

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
