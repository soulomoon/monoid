import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/// Where the Kiro CLI's own installer (cli.kiro.dev/install) reads its latest release: its packages, each with its file
/// (`download`, `<version>/<file>`) and size.
export const KIRO_MANIFEST = "https://prod.download.cli.kiro.dev/stable/latest/manifest.json";

/// What the installer names the directory it downloads into: `mktemp -d <place>/kiro-cli-install-XXXXXX`, and in the
/// home directory `.kiro-cli-install-XXXXXX`.
const STAGING = ["kiro-cli-install-", ".kiro-cli-install-"];

const UA = { "user-agent": "stillfail-station" };

/// Where the installer may make its download directory for `env`: `$TMPDIR` alone where that is set, else /tmp, else
/// the home directory.
export function kiroPlaces(env: Record<string, string | undefined>): string[] {
  if (env.TMPDIR) return [env.TMPDIR];
  return ["/tmp", ...(env.HOME ? [env.HOME] : [])];
}

/// The installer's download directories already in `places` (a run before this one left, or another's): not this one's.
export async function kiroStagingNow(places: string[]): Promise<Set<string>> {
  const there = new Set<string>();
  for (const place of places) for (const name of await stagingIn(place)) there.add(join(place, name));
  return there;
}

const stagingIn = (place: string): Promise<string[]> => readdir(place).then((names) => names.filter((n) => STAGING.some((s) => n.startsWith(s))), () => []);

export type KiroWatch = {
  manifest: string;
  places: string[];
  /// What was there before the installer ran (kiroStagingNow).
  before: Set<string>;
  /// Runs `f` after `ms` on the updates' clock; gives what cancels it.
  after: (ms: number, f: () => void) => () => void;
  /// How much of `version`'s package is in, as it is looked at (`total` its size).
  said: (version: string, got: number, total: number) => void;
};

/// Says how much of the Kiro CLI's package its installer has downloaded: the directory it makes for it (the first new
/// one), the file in it the manifest names and the size the manifest gives, looked at twice a second until that is
/// whole or this is stopped. Gives what stops it.
export function watchKiroDownload(o: KiroWatch): () => void {
  let stopped = false;
  let next: (() => void) | null = null;
  void (async () => {
    let version: string;
    let sizes: Map<string, number>;
    try {
      const m = await fetch(o.manifest, { headers: UA, signal: AbortSignal.timeout(15_000) });
      if (!m.ok) return;
      const manifest = (await m.json()) as { version?: unknown; packages?: unknown };
      if (typeof manifest.version !== "string" || !Array.isArray(manifest.packages)) return;
      version = manifest.version;
      sizes = new Map();
      for (const p of manifest.packages as { download?: unknown; size?: unknown }[]) {
        if (typeof p?.download === "string" && typeof p.size === "number" && p.size > 0) sizes.set(p.download.slice(p.download.lastIndexOf("/") + 1), p.size);
      }
    } catch {
      return;
    }
    let dir: string | null = null;
    let file: [string, number] | null = null;
    const look = async () => {
      next = null;
      if (dir === null) {
        for (const place of o.places) {
          const made = (await stagingIn(place)).map((n) => join(place, n)).find((d) => !o.before.has(d));
          if (made !== undefined) {
            dir = made;
            break;
          }
        }
      }
      if (dir !== null && file === null) {
        const names = await readdir(dir).catch(() => [] as string[]);
        const name = names.find((n) => sizes.has(n));
        if (name !== undefined) file = [join(dir, name), sizes.get(name)!];
      }
      let whole = false;
      if (file !== null) {
        const [at, total] = file;
        const got = await stat(at).then((s) => s.size, () => null);
        if (stopped) return;
        if (got !== null) o.said(version, Math.min(got, total), total);
        whole = got !== null && got >= total;
      }
      if (stopped || whole) return;
      // timer: a sample of this machine (another program, the installer, writing its download says nothing).
      next = o.after(500, () => void look());
    };
    if (!stopped) await look();
  })();
  return () => {
    stopped = true;
    next?.();
  };
}
