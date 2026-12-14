/// What an npm install of a runtime downloads that is worth measuring: the package at its latest and, where it has one
/// for this machine, its build (an optional dependency named for the platform: `<pkg>-linux-x64`, or Codex's own
/// `npm:@openai/codex@<version>-linux-x64`), fetched by the station so how much is in can be said, then put in npm's
/// cache for the install to take. What else it depends on (small, or many) npm downloads itself, unmeasured.

export type NpmBuilds = { version: string; tarballs: string[] };

/// The builds of `pkg` at its latest in `registry` for `platform` (`linux-x64`…; null: none), `musl` where the machine's
/// libc is (a build for glibc is then not this machine's: none measured, npm picks it). Null where the registry does
/// not say them; a build it cannot say is left to npm.
export async function npmBuildsOf(registry: string, pkg: string, platform: string | null, musl: boolean, fetchJson: (url: string) => Promise<any>): Promise<NpmBuilds | null> {
  const latest = await fetchJson(`${registry}/${pkg}/latest`);
  const version = latest?.version;
  if (typeof version !== "string" || version === "") return null;
  const tarballs: string[] = [];
  if (typeof latest?.dist?.tarball === "string") tarballs.push(latest.dist.tarball);
  for (const build of platform === null ? [] : buildSpecs(pkg, latest?.optionalDependencies, platform, musl)) {
    try {
      const said = await fetchJson(`${registry}/${build.name}/${build.version}`);
      // (on musl, a build named for the platform alone only where it does not keep to another libc)
      if (build.anyLibc && Array.isArray(said?.libc) && !said.libc.includes("musl")) continue;
      if (typeof said?.dist?.tarball === "string") {
        tarballs.push(said.dist.tarball);
        break;
      }
    } catch {}
  }
  return tarballs.length === 0 ? null : { version, tarballs };
}

/// Which of `optional` (a package's optionalDependencies) may be its build for `platform`, each with its name and exact
/// version, in the order to try them: on musl Linux one named for musl, then one named for the platform alone
/// (`anyLibc`: taken where its own document keeps it to no other libc, as Codex's is); none named for it, or naming a
/// range (which the registry is not asked by), none.
export function buildSpecs(pkg: string, optional: unknown, platform: string, musl: boolean): { name: string; version: string; anyLibc: boolean }[] {
  if (optional === null || typeof optional !== "object") return [];
  const deps = optional as Record<string, unknown>;
  const [os, arch] = platform.split("-");
  const names: [string, boolean][] = musl && os === "linux" ? [[`${pkg}-${platform}-musl`, false], [`${pkg}-linuxmusl-${arch}`, false], [`${pkg}-${platform}`, true]] : [[`${pkg}-${platform}`, false]];
  const specs: { name: string; version: string; anyLibc: boolean }[] = [];
  for (const [key, anyLibc] of names) {
    const spec = deps[key];
    if (typeof spec !== "string") continue;
    let found: { name: string; version: string } | null;
    if (spec.startsWith("npm:")) {
      const aliased = spec.slice("npm:".length);
      const at = aliased.lastIndexOf("@");
      found = at <= 0 ? null : exact(aliased.slice(0, at), aliased.slice(at + 1));
    } else {
      found = exact(key, spec);
    }
    if (found !== null) specs.push({ ...found, anyLibc });
  }
  return specs;
}

const exact = (name: string, version: string) => (/^\d+\.\d+\.\d+[-+.\w]*$/.test(version) ? { name, version } : null);

/// The registry npm installs `pkg` from, as `npm config get registry [<scope>:registry]` said it: the scope's where it
/// has one; null where it said none.
export function registryIn(said: string, pkg: string): string | null {
  const lines = said.split(/\r?\n/).map((l) => l.trim());
  const url = (v: string | undefined) => (v !== undefined && /^https?:\/\/\S+$/.test(v) ? v.replace(/\/+$/, "") : null);
  const scope = scopeOf(pkg);
  if (scope === null) return url(lines.filter((l) => /^https?:\/\//.test(l)).at(-1));
  const keyed = (k: string) => lines.find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1);
  return url(keyed(`${scope}:registry`)) ?? url(keyed("registry"));
}

/// What `npm config get` is asked for `pkg`'s registry.
export const registryAsk = (pkg: string): string[] => {
  const scope = scopeOf(pkg);
  // (as a global install reads it: no project's .npmrc where npm runs)
  return ["config", "get", "--global", "registry", ...(scope === null ? [] : [`${scope}:registry`])];
};

const scopeOf = (pkg: string): string | null => (pkg.startsWith("@") && pkg.includes("/") ? pkg.slice(0, pkg.indexOf("/")) : null);
