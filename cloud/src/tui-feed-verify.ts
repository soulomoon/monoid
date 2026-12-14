import {
  MAX_RELEASE_SIGNATURES,
  RELEASE_KEYS,
  expectedReleaseKeyBytes,
  expectedReleaseSigBytes,
  parseReleaseKeySpec,
} from "../../shared/release-keys.ts";

let mldsa87Verifier: typeof import("@noble/post-quantum/ml-dsa.js").ml_dsa87 | null = null;
async function getMldsa87() {
  if (!mldsa87Verifier) {
    mldsa87Verifier = (await import("@noble/post-quantum/ml-dsa.js")).ml_dsa87;
  }
  return mldsa87Verifier;
}

const TUI_PLATFORMS = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const MAX_FEED_BYTES = 65536;

function decodeBase64Strict(value: string): Uint8Array<ArrayBuffer> | null {
  if (!value || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) return null;
  try {
    const raw = atob(value);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
    return btoa(binary) === value ? bytes : null;
  } catch {
    return null;
  }
}

interface TrustedTuiKeys {
  ed25519: Map<string, Uint8Array<ArrayBuffer>>;
  mldsa87: Map<string, Uint8Array<ArrayBuffer>>;
}

async function trustedTuiKeys(extraKeys?: string): Promise<TrustedTuiKeys> {
  const all = [
    ...RELEASE_KEYS.filter((k) => !k.startsWith("__")),
    ...(extraKeys ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ];
  const ed25519 = new Map<string, Uint8Array<ArrayBuffer>>();
  const mldsa87 = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const raw of all) {
    const spec = parseReleaseKeySpec(raw);
    if (!spec) continue;
    const bytes = decodeBase64Strict(spec.b64);
    if (!bytes || bytes.length !== expectedReleaseKeyBytes(spec.alg)) continue;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    let id = "";
    for (let i = 0; i < 8; i++) id += digest[i]!.toString(16).padStart(2, "0");
    if (spec.alg === "ml-dsa-87") mldsa87.set(id, bytes);
    else ed25519.set(id, bytes);
  }
  return { ed25519, mldsa87 };
}

async function readBoundedBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const lengthHeader = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(lengthHeader) && lengthHeader > limit) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const body = response.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Verify a TUI release feed's hybrid Ed25519 / ML-DSA-87 signatures and signed payload before serving it to
 * installers. Both local R2 reads and upstream fallback reads pass through this check.
 */
export async function verifyTuiFeedResponse(response: Response, extraKeys?: string): Promise<Response> {
  const invalid = () => new Response(JSON.stringify({ error: "invalid_tui_release" }), {
    status: 502,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
  if (response.status === 206) {
    await response.body?.cancel().catch(() => {});
    return invalid();
  }
  if (response.status !== 200) return response;
  const raw = await readBoundedBytes(response, MAX_FEED_BYTES);
  if (!raw || raw.length === 0) return invalid();
  let feed: any;
  try {
    feed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return invalid();
  }
  if (!feed || typeof feed !== "object" || typeof feed.release !== "string") {
    return invalid();
  }
  const candidates: Array<{ alg: string; key: string; sig: string }> = [];
  if (feed.signature !== undefined || feed.key !== undefined) {
    if (typeof feed.signature !== "string" || typeof feed.key !== "string") return invalid();
    candidates.push({ alg: "ed25519", key: feed.key, sig: feed.signature });
  }
  let canonicalSignatures: Array<{ alg: string; key: string; sig: string }> | undefined;
  if (feed.signatures !== undefined) {
    if (!Array.isArray(feed.signatures) || feed.signatures.length === 0 || feed.signatures.length > MAX_RELEASE_SIGNATURES) {
      return invalid();
    }
    canonicalSignatures = [];
    for (const item of feed.signatures) {
      if (!item || typeof item !== "object" || typeof item.alg !== "string" || typeof item.key !== "string" || typeof item.sig !== "string") {
        return invalid();
      }
      const entry = { alg: item.alg, key: item.key, sig: item.sig };
      candidates.push(entry);
      canonicalSignatures.push(entry);
    }
  }
  if (candidates.length === 0) return invalid();
  const releaseBytes = decodeBase64Strict(feed.release);
  if (!releaseBytes) return invalid();
  const keys = await trustedTuiKeys(extraKeys);
  let matchedAny = false;
  let verifiedEd25519 = false;
  let verifiedMldsa87 = false;
  for (const c of candidates) {
    if (c.alg !== "ed25519" && c.alg !== "ml-dsa-87") continue;
    const sigBytes = decodeBase64Strict(c.sig);
    if (!sigBytes || sigBytes.length !== expectedReleaseSigBytes(c.alg)) return invalid();
    const pubBytes = c.alg === "ml-dsa-87" ? keys.mldsa87.get(c.key) : keys.ed25519.get(c.key);
    if (!pubBytes) continue;
    matchedAny = true;
    let valid = false;
    try {
      if (c.alg === "ml-dsa-87") {
        const mldsa87 = await getMldsa87();
        valid = mldsa87.verify(sigBytes, releaseBytes, pubBytes);
      } else {
        const pubKey = await crypto.subtle.importKey("raw", pubBytes, { name: "Ed25519" }, false, ["verify"]);
        valid = await crypto.subtle.verify("Ed25519", pubKey, sigBytes, releaseBytes);
      }
    } catch {
      valid = false;
    }
    if (!valid) return invalid();
    if (c.alg === "ml-dsa-87") verifiedMldsa87 = true;
    else verifiedEd25519 = true;
  }
  if (!matchedAny) return invalid();
  if (keys.ed25519.size > 0 && !verifiedEd25519) return invalid();
  if (keys.mldsa87.size > 0 && !verifiedMldsa87) return invalid();
  let words: any;
  try {
    words = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(releaseBytes));
  } catch {
    return invalid();
  }
  if (!words || typeof words !== "object" || words.kind !== "monoid-tui-release" ||
      !Number.isSafeInteger(words.build) || words.build <= 0 || words.version !== `0.1.${words.build}` ||
      typeof words.commit !== "string" || !COMMIT_RE.test(words.commit) ||
      !words.builds || typeof words.builds !== "object" || Object.keys(words.builds).length !== TUI_PLATFORMS.length) {
    return invalid();
  }
  for (const platform of TUI_PLATFORMS) {
    const b = words.builds[platform];
    if (!b || typeof b.file !== "string" || typeof b.sha256 !== "string" || !SHA256_RE.test(b.sha256) ||
        b.file !== `tui/monoid-tui-${words.version}-${b.sha256.slice(0, 16)}-${platform}.tar.gz` ||
        !Number.isSafeInteger(b.size) || b.size <= 0) {
      return invalid();
    }
  }
  if (feed.version !== words.version || feed.build !== words.build || feed.commit !== words.commit) return invalid();
  const canonical = {
    version: words.version,
    build: words.build,
    commit: words.commit,
    release: feed.release,
    ...(typeof feed.signature === "string" && typeof feed.key === "string" ? { signature: feed.signature, key: feed.key } : {}),
    ...(canonicalSignatures ? { signatures: canonicalSignatures } : {}),
  };
  return new Response(`${JSON.stringify(canonical)}\n`, {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
