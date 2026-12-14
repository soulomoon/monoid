// Writes pion/client-core/test/fixtures/pc-scale.json.br: the real-size workspace's stations and their overviews as
// `client/core-ts/test/real-size.ts` makes them (its generator as it is, at its first size), what
// `test/pc-scale-gate.test.mjs` grows along each of its dimensions. Checked in, so the gate runs where
// `client/core-ts/test` is not checked out (`pion-client-core-test`'s sparse checkout). `--check` says whether it is
// current.
//
//   node pion/client-core/scripts/gen-pc-scale-fixture.mjs [--check]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const target = path.join(root, "pion/client-core/test/fixtures/pc-scale.json.br");
const { STATIONS, UP, overviewOf } = await import(path.join(root, "client/core-ts/test/real-size.ts"));

/// The moment every overview is made of (`real-size.ts`'s `now`).
const NOW = 1_800_000_000_000;
const fixture = {
  _: "The real-size workspace's stations and overviews (client/core-ts/test/real-size.ts), made by pion/client-core/scripts/gen-pc-scale-fixture.mjs; never edit it.",
  now: NOW,
  stations: STATIONS.map((s, i) => ({ id: s.id, name: s.name, online: UP.includes(`ws/${s.id}`), overview: overviewOf(NOW, i) })),
};
const json = JSON.stringify(fixture);
if (process.argv.includes("--check")) {
  const now = fs.existsSync(target) ? brotliDecompressSync(fs.readFileSync(target)).toString("utf8") : "";
  if (now !== json) {
    console.error(`${path.relative(root, target)} is not current: run node pion/client-core/scripts/gen-pc-scale-fixture.mjs`);
    process.exit(1);
  }
} else {
  fs.writeFileSync(target, brotliCompressSync(Buffer.from(json), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));
}
