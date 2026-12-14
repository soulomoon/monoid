// Rebuild the restore filter from the authenticated ledger even when this machine has an up-to-date writer pin.
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Catalog } from "./catalog.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

export async function stageLiveFilter(cat: Catalog, dir: string) {
  const ledger = cat.ledger;
  if (ledger === null) return undefined;
  let pages = 0;
  let digest = ledger;
  const state = await cat.fence.read(null, async (events) => {
    const page = events.map(e => e.sessionTag).join("\n");
    await writeFile(join(dir, "live-" + pages++), page, { mode: 0o600, flag: "wx" });
    digest = sha(digest + "\n" + page);
  });
  if (!pages || !state || state.pin.hash !== cat.revisionHash || state.pin.ledger !== ledger) {
    throw new Error("The S3 copy changed. Restore it again.");
  }
  const { id, bucket } = cat.client.target;
  return { target: id, binding: sha(bucket + "\n" + cat.base), ledger, revision: state.pin.hash, pages, digest };
}
