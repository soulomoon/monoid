// The real-size secure corpus (`real-size/secure.json.br`, written by `scripts/real-size-secure.mjs` from the
// TypeScript core on its test host) replayed on the Pion core: the safe-mode pages (`SECURE_NAMES`) and what changes
// them (`SECURE_CAUSES`), of a lock and a vault signed as a device signs them, which the main corpus holds apart. Each
// run begins with no account database: its steps (the cloud's and the station's answers as said, this device's keys
// as its host keeps them) make it. Nothing here reads `client/core-ts`.
import fs from "node:fs";
import { REAL_SIZE_DIR, SECURE_CAUSES, SECURE_FIELDS, SECURE_NAMES, replayed, unpacked } from "./real-size-replay.mjs";

export { SECURE_CAUSES, SECURE_FIELDS, SECURE_NAMES };
export const SECURE_VERSION = 2;
export const SECURE_FILE = new URL("secure.json.br", REAL_SIZE_DIR);

export function loadSecure(file = SECURE_FILE) {
  const corpus = JSON.parse(unpacked(fs.readFileSync(file)));
  if (corpus.version !== SECURE_VERSION) throw new Error(`real-size secure corpus version ${corpus.version}, this replay reads ${SECURE_VERSION}`);
  return corpus;
}

/// Each value of the secure corpus the Pion core says otherwise (`{at, diff}`, as `replayed`'s), and every request it
/// made that the TypeScript core's run did not (`budget.unanswered`: `{at: "unanswered/<to>", diff}`).
export async function replayedSecure(pion, corpus = loadSecure(), out = null) {
  const faults = await replayed(pion, corpus, REAL_SIZE_DIR, out, { fresh: true, unanswered: true });
  return faults;
}
