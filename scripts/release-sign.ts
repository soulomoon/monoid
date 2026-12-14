// Signs releases with the key in $RELEASE_SIGNING_KEY (Ed25519, PKCS#8 PEM: CI's
// `production` environment), as the station (station/src/updates/signed.ts) and the apps' core
// (client/core-ts/src/app-release.ts) verify them.
//   release-sign.ts station OUT --build N --commit SHA [--node VERSION] PLATFORM=ARCHIVE[,NODE_DIST] …
//       the station's feed (station.json): its version, and the signed words naming each platform's archive, its raw
//       form (rawSha256, rawSize: what a delta to it makes, scripts/delta.ts rawOf: the tar in the .tar.gz, the .zip
//       with every entry stored), and the Node binary in its Node (scripts/node-dist.sh's: bin/node in the tarball,
//       node.exe in nodejs.org's zip). The feed's `deltas` are not signed (what a delta makes is checked against these).
//       A release with no Node (the MoonBit station: no NODE_VERSION in it, scripts/station-bundle.sh) gives no
//       NODE_DIST: its words say `node` "" and a `nodeSha256` of 64 zeros, which every station from before takes (it
//       asks for 64 hex digits) and hands its installer, which hands the release to the release's own installer before
//       any Node, which, finding no NODE_VERSION, fetches none (cloud/src/install.ts).
//   release-sign.ts file FILE --kind stillfail-desktop-win|stillfail-desktop-mac|stillfail-desktop-linux --build N [--name NAME] [--min-os VER] [--expires UNIX] [--raw RAW | --raw-archive]
//       FILE.sig: the signed words naming FILE (or NAME when the published filename differs from the local staging
//       path), its SHA-256 and size, optional `min_os` / `expires`, and given RAW (or --raw-archive for `.zip` /
//       `.tar.gz` archives), `raw` {sha256, size}: what a delta to it makes, verified by both client/core-ts
//       (src/app-release.ts) and pion/updater (stillfail-updater).
//   release-sign.ts tui OUT --build N --commit SHA PLATFORM=FILE… [--meta PLATFORM=BUCKET_PATH,SHA256,SIZE]…
//       the signed Monoid TUI feed. Each platform is named once, by its local content-addressed archive or its metadata.
//   release-sign.ts keygen PRIVATE_FILE
//       a new Ed25519 key: the private one written to PRIVATE_FILE (PEM), the public one (for RELEASE_KEYS) said
//   release-sign.ts keygen-pq PRIVATE_FILE
//       a new FIPS 204 ML-DSA-87 key: the private one written to PRIVATE_FILE (PEM), the public one (`ml-dsa-87:<b64>`) said
// Set $RELEASE_SIGNING_KEY_PQ (ML-DSA-87 PKCS#8 PEM) beside $RELEASE_SIGNING_KEY to emit hybrid dual signatures
// (`signatures: [{ alg: "ed25519", ... }, { alg: "ml-dsa-87", ... }]` alongside legacy `key`/`signature`).
// Without a key: in CI (CI set) an error; elsewhere, with --unsigned-ok, a warning and the feed unsigned (a release for
// a dev cloud: RELEASE_DIR), no .sig. A key the station does not take (not in RELEASE_KEYS) is refused in CI.
// The key is in GitHub's `production` environment and backed up offline; its public half is in signed.ts's
// RELEASE_KEYS beside a recovery key kept offline, which signs a release replacing a lost or leaked key. To change keys,
// release one with both (signed by the old), then swap the secret. Without a key a local RELEASE_DIR release is unsigned
// and stations will not take it; `keygen` / `keygen-pq` make test keys, which STILLFAIL_RELEASE_KEYS makes a station trust.
import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { createReadStream, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { MLDSA87_PUBLIC_KEY_BYTES, MLDSA87_SPKI_PREFIX_HEX } from "../shared/release-keys.ts";
import { type Build, type ReleaseIncludedRef, type ReleaseSignatureEntry, type RescueBuild, type TuiBuild, RELEASE_KEYS, TUI_PLATFORMS, keyId, trustedKeys, tuiReleaseWords, verifyRescueFeed, verifySigned, verifyTuiFeed } from "../shared/release-signed.ts";
import { storedZip } from "./delta.ts";
import { writeReleaseIncluded } from "./release-included.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const BOOL_FLAGS = new Set(["--unsigned-ok", "--raw-archive"]);
const positional = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1]!.startsWith("--") && !BOOL_FLAGS.has(args[i - 1]!)));
const fail = (why: string): never => {
  console.error(`release-sign: ${why}`);
  process.exit(1);
};
const usage = (): never => {
  console.error("usage: release-sign.ts station OUT --build N --commit SHA [--node VERSION] PLATFORM=ARCHIVE[,NODE_DIST]… | rescue OUT --build N --commit SHA PLATFORM=FILE[,BUCKET_PATH]… | tui OUT --build N --commit SHA [PLATFORM=FILE | --meta PLATFORM=BUCKET_PATH,SHA256,SIZE]… | file FILE --kind KIND --build N [--name NAME] [--min-os VER] [--expires UNIX] [--raw RAW | --raw-archive] | keygen PRIVATE_FILE | keygen-pq PRIVATE_FILE");
  process.exit(2);
};

/// The sha256 of a stream's bytes, and how many there were.
function hashOf(stream: NodeJS.ReadableStream): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    let size = 0;
    stream.on("data", (b: Buffer) => {
      h.update(b);
      size += b.length;
    });
    stream.on("error", reject);
    stream.on("end", () => resolve({ sha256: h.digest("hex"), size }));
  });
}

const hashFile = (path: string) => hashOf(createReadStream(path));

/// The sha256 and size of an archive's raw form (scripts/delta.ts rawOf), the .tar.gz's tar hashed as it is gunzipped.
async function hashRaw(path: string): Promise<{ sha256: string; size: number }> {
  if (path.endsWith(".zip")) {
    const raw = storedZip(readFileSync(path));
    return { sha256: createHash("sha256").update(raw).digest("hex"), size: raw.length };
  }
  if (!/\.(tar\.gz|tgz)$/.test(path)) fail(`${path}: not a .tar.gz nor a .zip, whose raw form is known`);
  return hashOf(createReadStream(path).pipe(createGunzip()));
}

/// The sha256 of what `program args` writes (a file out of an archive).
async function hashOut(program: string, list: string[]): Promise<string> {
  const child = spawn(program, list, { stdio: ["ignore", "pipe", "inherit"] });
  const [hashed, code] = await Promise.all([hashOf(child.stdout), new Promise<number | null>((r) => child.on("close", r))]);
  if (code !== 0 || hashed.size === 0) fail(`${program} ${list.join(" ")} did not give the file (${code})`);
  return hashed.sha256;
}

/// The Node binary in a Node of scripts/node-dist.sh: bin/node in its tarball; node.exe in nodejs.org's zip (x64's or
/// ARM64's, node-v<version>-win-<arch>.zip, under the directory of its name).
const nodeBinarySha = (dist: string, version: string) =>
  dist.endsWith(".zip")
    ? hashOut("unzip", ["-p", dist, `node-v${version}-win-${/-win-arm64\.zip$/.test(dist) ? "arm64" : "x64"}/node.exe`])
    : hashOut("tar", ["-xzOf", dist, "bin/node"]);

/// What a build with no Node says of its Node binary: 64 hex digits, as stations from before require of every build.
const NO_NODE = "0".repeat(64);

const MLDSA87_SPKI_PREFIX = Buffer.from(MLDSA87_SPKI_PREFIX_HEX, "hex");

function exportMldsa87RawBase64(pub: ReturnType<typeof createPublicKey>): string {
  const spki = pub.export({ format: "der", type: "spki" });
  if (
    spki.length !== MLDSA87_SPKI_PREFIX.length + MLDSA87_PUBLIC_KEY_BYTES ||
    !spki.subarray(0, MLDSA87_SPKI_PREFIX.length).equals(MLDSA87_SPKI_PREFIX)
  ) {
    fail("unexpected ML-DSA-87 SPKI DER encoding");
  }
  return spki.subarray(MLDSA87_SPKI_PREFIX.length).toString("base64");
}

type LoadedKey = { key: ReturnType<typeof createPrivateKey>; entry: string; id: string };
type SigningKeys = { ed25519: LoadedKey | null; mldsa87: LoadedKey | null };

/// The keys to sign with (`$RELEASE_SIGNING_KEY` Ed25519 and optional `$RELEASE_SIGNING_KEY_PQ` ML-DSA-87);
/// null when neither is set.
function signingKeys(): SigningKeys | null {
  const edPem = process.env.RELEASE_SIGNING_KEY?.trim();
  const pqPem = process.env.RELEASE_SIGNING_KEY_PQ?.trim();
  if (!edPem && !pqPem) return null;

  let ed25519: LoadedKey | null = null;
  if (edPem) {
    const key = createPrivateKey(edPem);
    if (key.asymmetricKeyType !== "ed25519") fail(`RELEASE_SIGNING_KEY is ${key.asymmetricKeyType}, not Ed25519`);
    const raw = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("base64");
    const taken = RELEASE_KEYS.includes(raw) || RELEASE_KEYS.includes(`ed25519:${raw}`);
    if (!taken && process.env.CI) fail(`RELEASE_SIGNING_KEY's public key (${raw}) is not one of the keys stations take (shared/release-keys.ts RELEASE_KEYS)`);
    if (!taken) console.error(`release-sign: warning: the key ${raw} is not one of RELEASE_KEYS; only a station given it (STILLFAIL_RELEASE_KEYS) takes these releases`);
    ed25519 = { key, entry: raw, id: keyId(raw) };
  }

  let mldsa87: LoadedKey | null = null;
  if (pqPem) {
    const key = createPrivateKey(pqPem);
    if (key.asymmetricKeyType !== "ml-dsa-87") fail(`RELEASE_SIGNING_KEY_PQ is ${key.asymmetricKeyType}, not ml-dsa-87`);
    const raw = exportMldsa87RawBase64(createPublicKey(key));
    const entry = `ml-dsa-87:${raw}`;
    const taken = RELEASE_KEYS.includes(entry);
    if (!taken && process.env.CI) fail(`RELEASE_SIGNING_KEY_PQ's public key (${entry}) is not one of the keys stations take (shared/release-keys.ts RELEASE_KEYS)`);
    if (!taken) console.error(`release-sign: warning: the key ${entry} is not one of RELEASE_KEYS; only a station given it (STILLFAIL_RELEASE_KEYS) takes these releases`);
    mldsa87 = { key, entry, id: keyId(entry) };
  }

  return { ed25519, mldsa87 };
}

function trustedMapFor(k: SigningKeys): Map<string, string> {
  const map = new Map<string, string>();
  if (k.ed25519) map.set(k.ed25519.id, k.ed25519.entry);
  if (k.mldsa87) map.set(k.mldsa87.id, k.mldsa87.entry);
  return map;
}

function describeSignedBy(k: SigningKeys): string {
  const parts: string[] = [];
  if (k.ed25519) parts.push(k.ed25519.id);
  if (k.mldsa87) parts.push(`ml-dsa-87:${k.mldsa87.id}`);
  return parts.join(" + ");
}

/// `words` signed: what verifySigned reads.
function signed(words: object, k: SigningKeys) {
  const bytes = Buffer.from(JSON.stringify(words));
  const release = bytes.toString("base64");
  const signatures: ReleaseSignatureEntry[] = [];
  let legacy: { signature: string; key: string } | undefined;
  if (k.ed25519) {
    const sig = sign(null, bytes, k.ed25519.key).toString("base64");
    legacy = { signature: sig, key: k.ed25519.id };
    signatures.push({ alg: "ed25519", key: k.ed25519.id, sig });
  }
  if (k.mldsa87) {
    const sig = sign(null, bytes, k.mldsa87.key).toString("base64");
    signatures.push({ alg: "ml-dsa-87", key: k.mldsa87.id, sig });
  }
  const out = k.mldsa87
    ? { release, ...(legacy ?? {}), signatures }
    : { release, ...legacy! };
  // Checked as a station checks it, before anyone is given it.
  verifySigned(out, trustedMapFor(k));
  // When signing with a production key from RELEASE_KEYS, also verify against the compiled-in
  // production trust set so CI fails immediately if RELEASE_KEYS requires ML-DSA-87 and
  // RELEASE_SIGNING_KEY_PQ was omitted.
  const prodTrusted = trustedKeys({});
  const signsWithProdKey =
    (k.ed25519 != null && prodTrusted.has(k.ed25519.id)) ||
    (k.mldsa87 != null && prodTrusted.has(k.mldsa87.id));
  if (signsWithProdKey) verifySigned(out, prodTrusted);
  return out;
}

/// The key, or none (and the warning) when that is allowed here.
function keyOrNone() {
  const k = signingKeys();
  if (k) return k;
  if (process.env.CI) fail("RELEASE_SIGNING_KEY is not set: CI does not publish unsigned releases (scripts/release-sign.ts)");
  if (!args.includes("--unsigned-ok")) fail("RELEASE_SIGNING_KEY is not set (--unsigned-ok: an unsigned release for a dev cloud)");
  console.error("release-sign: warning: RELEASE_SIGNING_KEY is not set: the release is not signed, and no station updates to it");
  return null;
}

const build = () => {
  const n = Number(flag("--build"));
  return Number.isSafeInteger(n) && n > 0 ? n : usage();
};

switch (positional[0]) {
  case "station": {
    const out = positional[1] ?? usage();
    const n = build();
    const commit = flag("--commit") ?? usage();
    const given = positional.slice(2).map((g) => /^([a-z0-9-]+)=([^,]+)(?:,(.+))?$/.exec(g) ?? usage());
    const withNode = given.some(([, , , dist]) => dist !== undefined);
    // (the version of the Node the release runs on: only a release that carries one says it)
    const node = withNode ? (flag("--node") ?? usage()) : "";
    const version = `0.1.${n}`;
    const builds: Record<string, Required<Build>> = {};
    // (every platform's read side by side, kept in the order given)
    const hashed = await Promise.all(given.map(([, , archive, dist]) =>
      Promise.all([hashFile(archive!), hashRaw(archive!), dist === undefined ? NO_NODE : nodeBinarySha(dist, node)])));
    given.forEach(([, platform, archive], i) => {
      const [file, raw, nodeSha256] = hashed[i]!;
      if (file.size !== statSync(archive!).size) fail(`${archive} changed while it was read`);
      builds[platform!] = { ...file, nodeSha256, rawSha256: raw.sha256, rawSize: raw.size };
    });
    if (Object.keys(builds).length === 0) usage();
    const includedDir = flag("--included-dir");
    let included: ReleaseIncludedRef | undefined;
    if (includedDir) {
      const repo = flag("--repo") ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
      const written = writeReleaseIncluded(repo, includedDir, { rev: commit, build: n });
      included = { file: written.file, sha256: written.sha256, size: written.size };
    }
    const k = keyOrNone();
    const words = { kind: "stillfail-station-release", version, build: n, commit, node, builds, ...(included ? { included } : {}) };
    const feed = { version, build: n, commit, ...(k ? signed(words, k) : {}) };
    writeFileSync(out, `${JSON.stringify(feed)}\n`);
    console.error(`release-sign: ${out}: ${version}${k ? `, signed by ${describeSignedBy(k)}` : ", NOT signed"} (${Object.keys(builds).join(", ")})${included ? ` + ${included.file}` : ""}`);
    break;
  }
  case "rescue": {
    const out = positional[1] ?? usage();
    const n = build();
    const commit = flag("--commit") ?? usage();
    const given = positional.slice(2).map((g) => /^([a-z0-9-]+)=([^,]+)(?:,(.+))?$/.exec(g) ?? usage());
    if (given.length === 0) usage();
    const version = `0.1.${n}`;
    const builds: Record<string, RescueBuild> = {};
    const hashed = await Promise.all(given.map(([, , file]) => hashFile(file!)));
    given.forEach(([, platform, file, bucketPath], i) => {
      const h = hashed[i]!;
      if (h.size !== statSync(file!).size) fail(`${file} changed while it was read`);
      const ext = platform!.startsWith("win32-") ? ".exe" : "";
      const bucket = bucketPath ?? `rescue/stillfail-rescue-${version}-${platform}${ext}`;
      builds[platform!] = { file: bucket, sha256: h.sha256, size: h.size };
    });
    const k = keyOrNone();
    const words = { kind: "stillfail-rescue-release" as const, version, build: n, commit, builds };
    const feed = { version, build: n, commit, ...(k ? signed(words, k) : {}) };
    if (k) verifyRescueFeed(feed, trustedMapFor(k));
    writeFileSync(out, `${JSON.stringify(feed)}\n`);
    console.error(`release-sign: ${out}: rescue ${version}${k ? `, signed by ${describeSignedBy(k)}` : ", NOT signed"} (${Object.keys(builds).join(", ")})`);
    break;
  }
  case "tui": {
    const out = positional[1] ?? usage();
    const n = build();
    const commit = flag("--commit") ?? usage();
    const version = `0.1.${n}`;
    const builds: Record<string, TuiBuild> = {};
    const platformOf = (name: string) => {
      const platform = TUI_PLATFORMS.find((p) => name === p);
      if (!platform) return fail(`unsupported TUI platform: ${name}`);
      if (Object.hasOwn(builds, platform)) fail(`duplicate TUI platform: ${platform}`);
      return platform;
    };
    for (const arg of positional.slice(2)) {
      const [, name, path] = /^([^=]+)=(.+)$/.exec(arg) ?? usage();
      const platform = platformOf(name!);
      const hash = await hashFile(path!);
      if (hash.size !== statSync(path!).size) fail(`${path} changed while it was read`);
      builds[platform] = { file: `tui/${basename(path!)}`, ...hash };
    }
    for (const [i, arg] of args.entries()) {
      if (arg !== "--meta") continue;
      const [, name, file, sha256, size] = /^([^=]+)=([^,]+),([0-9a-f]{64}),([1-9][0-9]*)$/.exec(args[i + 1] ?? "") ?? usage();
      builds[platformOf(name!)] = { file: file!, sha256: sha256!, size: Number(size) };
    }
    let words;
    try {
      words = tuiReleaseWords({ kind: "monoid-tui-release", version, build: n, commit, builds });
    } catch (error) {
      fail(String(error));
    }
    const k = signingKeys() ?? fail("RELEASE_SIGNING_KEY is required for Monoid TUI releases");
    const feed = { version, build: n, commit, ...signed(words!, k) };
    verifyTuiFeed(feed, trustedMapFor(k));
    writeFileSync(out, `${JSON.stringify(feed)}\n`);
    console.error(`release-sign: ${out}: Monoid TUI ${version}, signed by ${describeSignedBy(k)}`);
    break;
  }
  case "file": {
    const file = positional[1] ?? usage();
    const kind = flag("--kind") ?? usage();
    const n = build();
    const name = flag("--name") ?? basename(file);
    if (!name || name === "." || name === ".." || /[\\/\0:]/.test(name)) fail(`invalid --name: ${name}`);
    const minOs = flag("--min-os");
    if (minOs !== undefined && !/^[0-9]+(\.[0-9]+){0,3}$/.test(minOs)) fail(`invalid --min-os: ${minOs}`);
    const expiresRaw = flag("--expires");
    let expires: number | undefined;
    if (expiresRaw !== undefined) {
      const parsed = Number(expiresRaw);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) fail(`invalid --expires: ${expiresRaw}`);
      expires = parsed;
    }
    const k = keyOrNone();
    if (!k) break;
    const rawFile = flag("--raw");
    const rawArchive = args.includes("--raw-archive");
    if (rawFile !== undefined && rawArchive) fail("pass either --raw or --raw-archive, not both");
    const [{ sha256, size }, raw] = await Promise.all([
      hashFile(file),
      rawFile !== undefined ? hashFile(rawFile) : rawArchive ? hashRaw(file) : null,
    ]);
    const words = {
      kind,
      version: `0.1.${n}`,
      build: n,
      file: name,
      sha256,
      size,
      ...(minOs !== undefined ? { min_os: minOs } : {}),
      ...(expires !== undefined ? { expires } : {}),
      ...(raw ? { raw } : {}),
    };
    writeFileSync(`${file}.sig`, `${JSON.stringify(signed(words, k))}\n`);
    console.error(`release-sign: ${file}.sig: signed by ${describeSignedBy(k)}`);
    break;
  }
  case "keygen": {
    const out = positional[1] ?? usage();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    writeFileSync(out, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("base64");
    console.log(`${raw}  (id ${keyId(raw)})`);
    break;
  }
  case "keygen-pq": {
    const out = positional[1] ?? usage();
    const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-87");
    writeFileSync(out, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
    const raw = exportMldsa87RawBase64(publicKey);
    const entry = `ml-dsa-87:${raw}`;
    console.log(`${entry}  (id ${keyId(entry)})`);
    break;
  }
  default:
    usage();
}
