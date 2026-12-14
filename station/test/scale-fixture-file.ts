// The scale fixture of a size (scale-fixture.ts) as a database file, made once for what makes it (the fixture and
// every file it imports, as far as their imports go: the store's schema and writes, what they take) and kept in
// `SCALE_FIXTURE_DIR` (a CI cache's) or the machine's temp directory: what each scale test copies in as its station's.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ScaleSize, makeScaleStore } from "./scale-fixture.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
/// Each file of the repository `from` imports, as far as their imports go (static and dynamic relative specifiers;
/// packages are the lockfile's), sorted: what the fixture is made of.
function madeOf(from: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from\s+|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const to = resolve(dirname(file), m[1]!);
      if (!to.includes("/node_modules/") && existsSync(to) && statSync(to).isFile() && /\.(m?js|ts|json)$/.test(to)) walk(to);
    }
  };
  walk(from);
  return [...seen].sort();
}

let made: string | undefined;
/// The fixture of `size` as a file, made once for what makes it (`madeOf` the fixture) and kept in
/// `SCALE_FIXTURE_DIR` (a CI cache's) or the machine's temp directory.
export function fixtureOf(name: string, size: ScaleSize): string {
  if (made === undefined) {
    const h = createHash("sha256");
    for (const f of madeOf(join(here, "scale-fixture.ts"))) h.update(relative(here, f)).update(readFileSync(f));
    made = h.digest("hex");
  }
  const key = createHash("sha256").update(made).update(JSON.stringify(size)).digest("hex").slice(0, 16);
  const cache = process.env.SCALE_FIXTURE_DIR ?? join(tmpdir(), "stillfail-scale-fixture");
  mkdirSync(cache, { recursive: true });
  const file = join(cache, `${name}-${key}.db`);
  if (!existsSync(file)) {
    const making = join(cache, `${name}-${key}.${process.pid}.making`);
    const { store } = makeScaleStore(making, size);
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    store.close();
    renameSync(making, file);
  }
  return file;
}

