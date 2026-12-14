import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { platform } from "../src/platform/index.ts";

export const fixture = join(import.meta.dirname, "fixtures/thumbs/photo-small.jpg");

/// A machine whose only maker of posters is an ffmpeg that writes a JPEG and counts how often it ran.
export function machine() {
  const dir = mkdtempSync(join(tmpdir(), "posters-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const runs = join(dir, "runs");
  writeFileSync(join(bin, "ffmpeg"), `#!/bin/sh\necho x >> '${runs}'\nfor last; do :; done\n/bin/cp '${fixture}' "$last"\n`);
  chmodSync(join(bin, "ffmpeg"), 0o755);
  const video = join(dir, "film.mp4");
  writeFileSync(video, "not really a film");
  const quickLook = platform.hasQuickLook;
  const path = process.env.PATH;
  (platform as { hasQuickLook: boolean }).hasQuickLook = false;
  process.env.PATH = `${bin}${delimiter}${path ?? ""}`;
  return {
    dir,
    bin,
    video,
    thumbs: join(dir, "thumbs"),
    runs: () => (existsSync(runs) ? readFileSync(runs, "utf8").split("\n").filter(Boolean).length : 0),
    close: () => {
      (platform as { hasQuickLook: boolean }).hasQuickLook = quickLook;
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
