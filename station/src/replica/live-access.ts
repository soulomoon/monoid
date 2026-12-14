import type { Store } from "../store/store.ts";
import type { NormalizedBackupConfig, NormalizedS3Target } from "./backup-config.ts";
import { Catalog } from "./catalog.ts";
import { catalogAccess, exportWatermark } from "./catalog-access.ts";
import type { S3Client } from "./s3.ts";

export class StaleExport extends Error {
  readonly rebuild: boolean;
  constructor(rebuild = true) {
    super("The backup changed during export. Export it again.");
    this.rebuild = rebuild;
  }
}

export type LiveStamp = { watermark: number; ledger: string | null };

export function liveStamp(store: Store, target: NormalizedS3Target, ws: string, owner: string, backup: () => NormalizedBackupConfig): LiveStamp {
  const access = catalogAccess(store, target, ws, owner, owner, [], backup);
  return { watermark: exportWatermark(store, ws), ledger: access.pin?.ledger ?? null };
}

export async function openLive(client: S3Client, store: Store, ws: string, owner: string, stamp: LiveStamp | undefined, backup: () => NormalizedBackupConfig) {
  const access = catalogAccess(store, client.target, ws, owner, owner, [], backup);
  let opened = false;
  const check = () => {
    access.check();
    if (!opened) return;
    const now = liveStamp(store, client.target, ws, owner, backup);
    if (!stamp || now.watermark !== stamp.watermark || now.ledger !== stamp.ledger) {
      // A first claim on a sibling target also invalidates this export. With no ledger
      // to replay, a fresh pass can keep the generation and its immutable batches.
      throw new StaleExport(!stamp || stamp.ledger !== null || now.ledger !== null);
    }
  };
  const cat = await Catalog.open(client, ws, owner, { ...access, check });
  opened = true;
  if (cat.replayed) throw new StaleExport();
  check();
  return cat;
}
