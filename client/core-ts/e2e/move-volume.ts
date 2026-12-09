import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/// Put the stopped station's data on a dedicated filesystem whose free space the drill can control.
export function mountMoveVolume(work: string, data: string, sizeMiB: number, label: string, sparse = false): () => void {
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new Error(`disk move drills require Linux or macOS, got ${process.platform}`);
  }
  const linux = process.platform === "linux";
  const run = (command: string, args: string[]) => {
    execFileSync(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  };
  const dir = mkdtempSync(join(work, "move-volume-"));
  const image = join(dir, `volume.${linux ? "img" : sparse ? "sparseimage" : "dmg"}`);
  const saved = `${data}.orig`;
  let mounted = false;
  let moved = false;
  const unmount = () => {
    if (!mounted) return;
    if (linux) run("sudo", ["-n", "umount", data]);
    else run("hdiutil", ["detach", "-quiet", "-force", data]);
    mounted = false;
  };
  try {
    if (linux) {
      writeFileSync(image, "");
      truncateSync(image, sizeMiB * 1024 ** 2);
      run("/usr/sbin/mkfs.ext4", ["-q", "-m", "0", "-F", image]);
    } else {
      run("hdiutil", [
        "create", "-quiet", ...(sparse ? ["-type", "SPARSE"] : []),
        "-size", `${sizeMiB}m`, "-fs", "APFS", "-volname", label, image,
      ]);
    }
    rmSync(saved, { recursive: true, force: true });
    renameSync(data, saved);
    moved = true;
    mkdirSync(data);
    if (linux) run("sudo", ["-n", "mount", "-o", "loop,nosuid,nodev", image, data]);
    else run("hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", data, image]);
    mounted = true;
    if (linux) {
      run("sudo", ["-n", "chown", `${process.getuid!()}:${process.getgid!()}`, data]);
      // The fixture is empty. Remove the root-owned recovery directory before watching its tree.
      rmdirSync(join(data, "lost+found"));
    }
    run("cp", ["-a", `${saved}/.`, data]);
  } catch (error) {
    unmount();
    if (moved) {
      rmSync(data, { recursive: true, force: true });
      renameSync(saved, data);
    }
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  rmSync(saved, { recursive: true, force: true });
  return () => {
    unmount();
    rmSync(dir, { recursive: true, force: true });
  };
}
