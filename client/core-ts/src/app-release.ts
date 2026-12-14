// A build of the Windows app that its updater takes only once its words verify (scripts/release-sign.ts), as the
// Electron app it took the place of took its installer: the feed's release carries the installer's .sig (`signed`, scripts/release-sign.ts file --kind
// stillfail-desktop-win), whose words say its version and build, its file, its SHA-256 and size; signed by one of the
// release keys (shared/release-keys.ts; or one the app's environment adds, STILLFAIL_RELEASE_KEYS: bare base64 Ed25519,
// `ed25519:<b64>`, or `ml-dsa-87:<b64>`), the same build the feed offers, the same file, hash and size. When the trusted
// key set includes keys of multiple algorithms (e.g. Ed25519 + ML-DSA-87), EVERY algorithm present in the trusted set
// MUST verify (fail-closed hybrid dual-signature enforcement). The host checks the installer's bytes against that hash
// as they come (mbui's win_update.h): what the cloud serves cannot put another program in the app's place.
//
// A release may offer deltas (scripts/delta.ts): `deltas`, each from one build, making `raw` (the package with its
// contents stored, which the platform's installer is then given as before) or, without it, the release's file itself
// (Android's APK). A delta only spares bytes: one malformed, or not smaller than the package, is not offered, never an
// update refused. On Windows what it makes is checked against the signed words' `raw`, never the feed's own.
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  MAX_RELEASE_SIGNATURES,
  RELEASE_KEYS,
  type ReleaseKeyAlg,
  expectedReleaseKeyBytes,
  expectedReleaseSigBytes,
  parseReleaseKeySpec,
} from "../../../shared/release-keys.ts";
import { fromBase64, hex, sha256 } from "./util.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// What a key is named by in what it signed: the first 16 hex digits of the sha256 of its raw bytes.
export function keyIdOf(raw: Uint8Array): string {
  return hex(sha256(raw)).slice(0, 16);
}

export type DesktopReleaseKind = "stillfail-desktop-win" | "stillfail-desktop-mac" | "stillfail-desktop-linux";

/// First build from which macOS and Linux desktop feeds MUST carry a verified manifest
/// (Windows feeds are always required to be signed regardless of build number). Prevents
/// signature-stripping downgrade attacks on all builds published after unified signing landed,
/// while preserving compatibility with historical pre-cutover builds.
export const SIGNED_DESKTOP_FROM_BUILD = 12680;

const KIND_LABELS: Record<DesktopReleaseKind, string> = {
  "stillfail-desktop-win": "Windows",
  "stillfail-desktop-mac": "macOS",
  "stillfail-desktop-linux": "Linux",
};

interface CandidateSig {
  alg: string;
  key: string;
  sig: string;
}

function verifyAlg(alg: ReleaseKeyAlg, pk: Uint8Array, words: Uint8Array, sig: Uint8Array): boolean {
  if (sig.length !== expectedReleaseSigBytes(alg)) return false;
  try {
    if (alg === "ml-dsa-87") return ml_dsa87.verify(sig, words, pk);
    return ed25519.verify(sig, words, pk);
  } catch {
    return false;
  }
}

/// Why a desktop feed release (`win`, `mac`, or `linux`) is not to be taken, "" when its signed words verify.
export function desktopReleaseUnverified(
  release: J,
  expectedKind: DesktopReleaseKind,
  keys: readonly string[] = RELEASE_KEYS,
  nowSec?: number,
): string {
  const words = desktopReleaseWords(release, expectedKind, keys, nowSec);
  return "why" in words ? words.why : "";
}

/// A desktop feed release's signed words where they verify and match the outer feed, else why not.
export function desktopReleaseWords(
  release: J,
  expectedKind: DesktopReleaseKind,
  keys: readonly string[] = RELEASE_KEYS,
  nowSec?: number,
): { words: J } | { why: string } {
  const why = (why: string) => ({ why });
  const signed = release?.signed;
  if (typeof signed?.release !== "string") return why("the release is not signed");

  const candidates: CandidateSig[] = [];
  if (signed.signature !== undefined) {
    if (typeof signed.signature !== "string") return why("the release is not signed");
    candidates.push({ alg: "ed25519", key: typeof signed.key === "string" ? signed.key : "", sig: signed.signature });
  }
  if (signed.signatures !== undefined) {
    if (!Array.isArray(signed.signatures) || signed.signatures.length === 0 || signed.signatures.length > MAX_RELEASE_SIGNATURES) {
      return why("the release's signatures list is malformed");
    }
    for (const item of signed.signatures) {
      if (!item || typeof item !== "object" || typeof item.alg !== "string" || typeof item.key !== "string" || typeof item.sig !== "string") {
        return why("the release's signatures list is malformed");
      }
      candidates.push({ alg: item.alg, key: item.key, sig: item.sig });
    }
  }
  if (candidates.length === 0) return why("the release is not signed");

  const edKeys = new Map<string, Uint8Array>();
  const pqKeys = new Map<string, Uint8Array>();
  for (const entry of keys) {
    const spec = parseReleaseKeySpec(entry);
    if (!spec) continue;
    const raw = fromBase64(spec.b64);
    if (!raw || raw.length !== expectedReleaseKeyBytes(spec.alg)) continue;
    const id = keyIdOf(raw);
    if (spec.alg === "ml-dsa-87") {
      if (!pqKeys.has(id)) pqKeys.set(id, raw);
    } else {
      if (!edKeys.has(id)) edKeys.set(id, raw);
    }
  }

  let matchedAny = false;
  for (const c of candidates) {
    if (c.alg === "ed25519" && edKeys.has(c.key)) matchedAny = true;
    else if (c.alg === "ml-dsa-87" && pqKeys.has(c.key)) matchedAny = true;
  }
  if (!matchedAny) {
    const described = signed.signature !== undefined ? String(signed.key) : candidates.map((c) => `${c.alg}:${c.key}`).join(",");
    return why(`the release is signed by a key this app does not take (${described})`);
  }

  const words = fromBase64(signed.release);
  if (!words) return why("the release's signature is not base64");

  let verifiedEd25519 = false;
  let verifiedMldsa87 = false;
  for (const c of candidates) {
    if (c.alg !== "ed25519" && c.alg !== "ml-dsa-87") continue;
    const sig = fromBase64(c.sig);
    if (!sig) return why("the release's signature is not base64");
    if (sig.length !== expectedReleaseSigBytes(c.alg)) return why("the release's signature does not verify");
    const pk = c.alg === "ml-dsa-87" ? pqKeys.get(c.key) : edKeys.get(c.key);
    if (!pk) continue;
    if (!verifyAlg(c.alg, pk, words, sig)) return why("the release's signature does not verify");
    if (c.alg === "ml-dsa-87") verifiedMldsa87 = true;
    else verifiedEd25519 = true;
  }
  if (edKeys.size > 0 && !verifiedEd25519) return why("the release is missing a required Ed25519 signature");
  if (pqKeys.size > 0 && !verifiedMldsa87) return why("the release is missing a required ML-DSA-87 signature");

  let r: J;
  try {
    r = JSON.parse(new TextDecoder().decode(words));
  } catch {
    return why("the release's words are not JSON");
  }
  const label = KIND_LABELS[expectedKind];
  if (r?.kind !== expectedKind || !Number.isSafeInteger(r.build) || r.build <= 0 || !new RegExp(`^0\\.\\d+\\.${r.build}$`).test(r.version)) {
    return why(`the words are not a ${label} release`);
  }
  if (r.build !== release.versionCode) return why(`the installer is signed as ${r.version}, offered as build ${release.versionCode}`);
  const file = String(release.file ?? "").split("/").pop();
  if (r.file !== file || r.sha256 !== release.sha256 || r.size !== release.size) return why("the feed's installer is not the one signed");
  if (r.expires !== undefined) {
    if (typeof r.expires !== "number" || !Number.isSafeInteger(r.expires) || r.expires <= 0) {
      return why("the release's expiry is malformed");
    }
    if (nowSec !== undefined && nowSec > r.expires) {
      return why("the release manifest has expired");
    }
  }
  if (r.min_os !== undefined && (typeof r.min_os !== "string" || !/^[0-9]+(\.[0-9]+){0,3}$/.test(r.min_os))) {
    return why("the release's min_os is malformed");
  }
  return { words: r };
}

/// Why the feed's Windows release is not to be taken, "" when its signed words are it (`keys`: raw public keys, base64).
export function winReleaseUnverified(release: J, keys: readonly string[] = RELEASE_KEYS): string {
  return desktopReleaseUnverified(release, "stillfail-desktop-win", keys);
}

/// The feed's Windows release's signed words where they verify and are it, else why not (winReleaseUnverified's).
export function winReleaseWords(release: J, keys: readonly string[] = RELEASE_KEYS): { words: J } | { why: string } {
  return desktopReleaseWords(release, "stillfail-desktop-win", keys);
}

/// A delta the feed offers: from build `from`, its file under /releases/.
export type FeedDelta = { from: number; file: string; sha256: string; size: number };
/// What a release's deltas make, and which there are (none: the list empty).
export type Deltas = { makesSha256: string; makesSize: number; deltas: readonly FeedDelta[] };
/// The answer's `delta` (AppDelta): the one from the asking build.
export type AppDelta = { file: string; sha256: string; size: number; makesSha256: string; makesSize: number };

const SHA256 = /^[0-9a-f]{64}$/;
const FILE = /^[A-Za-z0-9._/-]+$/;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
/// `{sha256, size}` as it should be, else null.
function made(v: J): { sha256: string; size: number } | null {
  return typeof v?.sha256 === "string" && SHA256.test(v.sha256) && positive(v.size) ? { sha256: v.sha256, size: v.size } : null;
}

/// The deltas the feed `feed` offers for its release `release` (conformed), each well made and smaller than the package;
/// what they make: `signedRaw` where given (Windows: its signed words' `raw`, null where they have none, and then no
/// delta), else the feed's `raw`, else the release's file itself.
export function feedDeltas(feed: J, release: J, signedRaw?: J): Deltas {
  const makes = signedRaw !== undefined ? made(signedRaw) : feed?.raw !== undefined ? made(feed.raw) : made(release);
  const list: J[] = Array.isArray(feed?.deltas) ? feed.deltas : [];
  if (makes === null || !positive(release?.size)) return { makesSha256: "", makesSize: 0, deltas: [] };
  const deltas: FeedDelta[] = [];
  for (const d of list) {
    const file = d?.file;
    const well = positive(d?.from) && typeof file === "string" && FILE.test(file) && !file.startsWith("/") && !file.split("/").includes("..") && made(d) !== null;
    if (well && d.size < release.size) deltas.push({ from: d.from, file, sha256: d.sha256, size: d.size });
  }
  return { makesSha256: makes.sha256, makesSize: makes.size, deltas };
}

/// The delta from build `version`, none where there is none.
export function deltaFrom(deltas: Deltas | null, version: number): AppDelta | null {
  const d = deltas?.deltas.find((d) => d.from === version);
  return d === undefined ? null : { file: d.file, sha256: d.sha256, size: d.size, makesSha256: deltas!.makesSha256, makesSize: deltas!.makesSize };
}
