// CI hands over only metadata. Archives go straight to R2 before the feed is signed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TUI_PLATFORMS, type TuiBuild, type TuiPlatform } from "../shared/release-signed.ts";

const [command, buildText, commit, ...args] = process.argv.slice(2);
const build = Number(buildText);
if (!Number.isSafeInteger(build) || build <= 0 || String(build) !== buildText || !/^[0-9a-f]{40}$/.test(commit ?? "")) {
  throw new Error("Usage: tui-release.ts archive|feed BUILD COMMIT …");
}

type Metadata = TuiBuild & { platform: TuiPlatform; build: number; commit: string };

if (command === "archive") {
  const [target, bin, releaseDir, metaDir] = args;
  const platform = TUI_PLATFORMS.find((p) => p === target);
  if (!platform || !bin || basename(bin) !== "monoid-tui" || !releaseDir || !metaDir) {
    throw new Error("Usage: tui-release.ts archive BUILD COMMIT PLATFORM /path/to/monoid-tui RELEASE_DIR META_DIR");
  }
  mkdirSync(join(releaseDir, "tui"), { recursive: true });
  mkdirSync(metaDir, { recursive: true });
  const staged = resolve(releaseDir, `${platform}.part`);
  execFileSync("tar", ["-czf", staged, "-C", dirname(bin), "monoid-tui"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(staged)) {
    hash.update(chunk);
    size += chunk.length;
  }
  const sha256 = hash.digest("hex");
  const file = `tui/monoid-tui-0.1.${build}-${sha256.slice(0, 16)}-${platform}.tar.gz`;
  renameSync(staged, join(releaseDir, file));
  const metadata: Metadata = { platform, file, sha256, size, build, commit: commit! };
  writeFileSync(join(metaDir, `${platform}.json`), `${JSON.stringify(metadata)}\n`);
  console.log(`${file} (${size} bytes)`);
} else if (command === "feed") {
  const [out, ...paths] = args;
  if (!out || paths.length !== TUI_PLATFORMS.length) {
    throw new Error("Usage: tui-release.ts feed BUILD COMMIT OUT META_JSON META_JSON META_JSON");
  }
  const metas = paths.flatMap((path) => {
    const meta: Metadata = JSON.parse(readFileSync(path, "utf8"));
    if (meta.build !== build || meta.commit !== commit) throw new Error(`${path}: TUI build or commit does not match the release plan`);
    if (!TUI_PLATFORMS.includes(meta.platform) || typeof meta.file !== "string" || typeof meta.sha256 !== "string" ||
        !Number.isSafeInteger(meta.size) || meta.size <= 0) {
      throw new Error(`${path}: invalid TUI platform metadata`);
    }
    return ["--meta", `${meta.platform}=${meta.file},${meta.sha256},${meta.size}`];
  });
  mkdirSync(dirname(out), { recursive: true });
  const signer = fileURLToPath(new URL("./release-sign.ts", import.meta.url));
  execFileSync(process.execPath, [signer, "tui", out, "--build", buildText!, "--commit", commit!, ...metas], { stdio: "inherit" });
} else {
  throw new Error("Usage: tui-release.ts archive|feed BUILD COMMIT …");
}
