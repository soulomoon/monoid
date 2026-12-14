// The corpus the Pion core's scale gate replays (pion-scale-gate.test.mjs): the workspace at each size it measures, made
// by the TypeScript core's rig (scripts/real-size-corpus.mjs `--to`, a worker thread a size: real-size.ts makes its
// exports of its size as it loads), kept in a directory of corpora by what each is made of (`corpusKey`).
//
//   node pion/client-core/test/pion-scale-corpus.mjs --key          what every size's corpus is made of, one key (CI's cache)
//   node pion/client-core/test/pion-scale-corpus.mjs --inputs       what check.sh checks the checked-in corpus by
//   node pion/client-core/test/pion-scale-corpus.mjs --make <dir>   each size's made in <dir>, two at a time
//
// Runs where client/core-ts has its packages installed.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const CORPUS = new URL("../scripts/real-size-corpus.mjs", import.meta.url);

/// How many times each thing the workspace holds is at the larger size: three, ten in the daily run (`SCALE_FACTOR`).
export const FACTOR = Number(process.env.SCALE_FACTOR ?? "3");
/// The sizes measured: the workspace, and each thing it holds `FACTOR` times (topic-work.test.ts `KNOBS`).
export const KNOBS = { chats: { chats: FACTOR }, messages: { messages: FACTOR }, profiles: { profiles: FACTOR }, people: { people: FACTOR }, stations: { stations: FACTOR } };
export const SIZES = [["k = 1", {}], ...Object.entries(KNOBS)];

/// What every corpus is made of, held to it by pion-scale-corpus.test.mjs (each file the corpus script imports, as far
/// as its imports go, is in one of them): the corpus script and this file (how it is made), the replay's file it takes
/// its packing of, the TypeScript core whole (its sources, its tests the rig is, its words, its packages' versions, what
/// it takes of shared/, the rules and the avatars), the Node it runs on and the pinned Pion toolchain.
export const MADE_OF = {
  dirs: ["client/core-ts/src", "client/core-ts/test", "client/i18n", "shared"],
  files: [
    "pion/client-core/scripts/real-size-corpus.mjs",
    "pion/client-core/test/pion-scale-corpus.mjs",
    "pion/client-core/test/real-size-replay.mjs",
    "pion/client-core/test/parity-b6d2-budgets-support.mjs",
    "client/base64.ts",
    "client/calendar.ts",
    "client/client-auth.ts",
    "client/delta-apply.ts",
    "client/device-topics.ts",
    "client/format.ts",
    "client/host-sql.ts",
    "client/json.ts",
    "client/whitespace.ts",
    "client/core-ts/package.json",
    "client/core-ts/pnpm-lock.yaml",
    ".node-version",
    "pion/app/TOOLCHAIN",
    "web/public/avatars/index.json",
  ],
};

/// What the checked-in corpus (real-size-replay.mjs `REAL_SIZE_DIR`) is checked against as it is made again
/// (scripts/check.sh's "the checked-in real-size corpus made again", `real-size-corpus.mjs --check`): what every corpus
/// is made of, and the checked-in one itself. One list, printed by `--inputs` for check.sh to run it by and remember it.
export const CHECK_INPUTS = [...MADE_OF.dirs, ...MADE_OF.files, "pion/client-core/test/real-size"];

let made;
/// The files of `MADE_OF`, each with its bytes' digest, sorted (read once a process).
export function madeOf() {
  if (made) return made;
  const files = [...MADE_OF.files];
  for (const dir of MADE_OF.dirs) {
    for (const f of fs.readdirSync(path.join(repoRoot, dir), { recursive: true })) {
      const rel = path.join(dir, String(f));
      if (fs.statSync(path.join(repoRoot, rel)).isFile()) files.push(rel);
    }
  }
  made = files.sort().map((f) => [f, createHash("sha256").update(fs.readFileSync(path.join(repoRoot, f))).digest("hex")]);
  return made;
}

/// What one size's corpus is made of: its size and every file of `MADE_OF`.
export function corpusKey(realSize, files = madeOf()) {
  const h = createHash("sha256").update(JSON.stringify(realSize));
  for (const [f, d] of files) h.update(f).update(d);
  return h.digest("hex").slice(0, 16);
}

/// Where corpora are kept: `PION_SCALE_CORPUS_DIR` (CI's cache), else the machine's temp directory.
export const corpusDir = () => process.env.PION_SCALE_CORPUS_DIR ?? path.join(os.tmpdir(), "stillfail-scale-corpus");

/// The corpus at `realSize`, made in `dir` where none of the same is there; its directory.
export async function corpusIn(dir, realSize) {
  const at = path.join(dir, corpusKey(realSize));
  if (fs.existsSync(path.join(at, "done"))) return at;
  const making = `${at}.${process.pid}.making`;
  fs.rmSync(making, { recursive: true, force: true });
  await new Promise((resolve, reject) => {
    const w = new Worker(CORPUS, { workerData: { realSize }, argv: ["--to", making] });
    w.once("error", reject);
    w.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`the corpus at ${JSON.stringify(realSize)}: its worker exited ${code}`))));
  });
  fs.writeFileSync(path.join(making, "done"), "");
  fs.rmSync(at, { recursive: true, force: true });
  fs.renameSync(making, at);
  return at;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, dir] = process.argv.slice(2);
  if (mode === "--key") {
    const h = createHash("sha256");
    for (const [, size] of SIZES) h.update(corpusKey(size));
    console.log(h.digest("hex").slice(0, 24));
  } else if (mode === "--inputs") {
    console.log(CHECK_INPUTS.join(" "));
  } else if (mode === "--make" && dir) {
    // (two at a time, the costliest first: a runner's two cores)
    const t0 = Date.now();
    const queue = [...SIZES].reverse();
    const one = async () => {
      for (let s; (s = queue.shift()); ) {
        const begun = Date.now();
        await corpusIn(dir, s[1]);
        console.log(`[timing] corpus ${s[0]}: ${Date.now() - begun} ms`);
      }
    };
    await Promise.all([one(), one()]);
    console.log(`[timing] corpus: ${Date.now() - t0} ms`);
  } else {
    console.error("usage: pion-scale-corpus.mjs --key | --inputs | --make <dir>");
    process.exit(2);
  }
}
