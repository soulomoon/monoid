// Dismissible failures, including user actions stranded by older offline queues. Legacy offline rows never authorize a write.
import type { Entry } from "./lock.ts";
import { CoreError } from "./error.ts";
import { t } from "./i18n.ts";

export const FAILED_MOST = 8;

/// Bound the wait for a Cloud write even when the connection stays open.
export const CLOUD_WRITE_MS = 15_000;

/// The cloud did not answer a write a person waits on by CLOUD_WRITE_MS: nothing saved, try again.
export const cloudSilent = (): CoreError => new CoreError("cloud_silent", t("core-misc.lock.pending.cloudSilent"));

/// Whether a Cloud write error leaves commit outcome uncertain (response may have dropped after Cloud committed):
/// includes production `host` transport disconnects (`HostError` via `asCoreError`), timeouts, network errors, and 5xx.
export function isUncertainCloudTransport(err: CoreError): boolean {
  return err.code === "cloud_silent" || err.code === "host" || err.code === "network" || err.code === "timeout" || (err.status ?? 0) >= 500;
}

/// Splits a linear sequence of lock entries into bounded CAS chunks respecting Cloud's 256-entry and 256 KiB body limits
/// (defaults: <= 128 entries and <= 192 KiB JSON UTF-8 bytes per chunk; always yields >= 1 entry per chunk).
export function chunkLockEntries(entries: readonly Entry[], maxCount = 128, maxBytes = 192 * 1024): Entry[][] {
  const chunks: Entry[][] = [];
  let cur: Entry[] = [];
  let bytes = 32; // envelope overhead: {"entries":[],"cas":true}
  for (const e of entries) {
    const size = new TextEncoder().encode(JSON.stringify(e)).length + 1;
    if (cur.length > 0 && (cur.length >= maxCount || bytes + size > maxBytes)) {
      chunks.push(cur);
      cur = [];
      bytes = 32;
    }
    cur.push(e);
    bytes += size;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/// What a pending entry does, in words (`core-misc.lock.pending.act.*`); null: the core's own, which no one asked for
/// (a person's lock bound, their devices kept to it, an entry of this device's signed again): kept and brought, not
/// shown. `handOver`: the statements of a handover and its `moved` (安全模式的升级); `enable`: a moved workspace turned on
/// again.
export type Act = "removeDevice" | "renew" | "approve" | "addMember" | "setRole" | "removeMember" | "protectStation" | "removeStation" | "disable" | "handOver" | "enable" | "switchToMonoid";

/// A failed action kept beside the chain, keyed by the original signature.
export type Pending = {
  id: string;
  entry: Entry;
  act: Act | null;
  name: string;
  role?: string;
  at: number;
  state: "failed";
  what?: string;
  why?: string;
  as?: "trusted" | "off";
};

/// Keep the topic wire shape for older clients.
export type PendingRow = { id: string; text: string; state: "waiting" | "failed"; stations: string[]; why?: string; dismissText?: string };

/// Apply the same filter on load and save, including mixed records from older cores.
export function failedRows(raw: unknown): Pending[] {
  if (!Array.isArray(raw)) return [];
  const rows: Pending[] = [];
  for (const x of raw) {
    if (!x || typeof x.id !== "string" || !x.entry || typeof x.entry !== "object") continue;
    if (x.state === "failed") rows.push(x);
    else if (x.state === "waiting" && typeof x.act === "string" && x.act.length > 0) {
      const { id, entry, act, name, role, at } = x;
      rows.push({ id, entry, act, name, ...(role ? { role } : {}), at, state: "failed", what: name });
    }
  }
  return rows.slice(-FAILED_MOST);
}

/// What it does, in words.
export function actText(p: Pick<Pending, "act" | "name" | "role">): string {
  if (p.act === null) return "";
  return t(`core-misc.lock.pending.act.${p.act}`, { name: p.name, role: p.role ?? "" });
}

export function pendingRow(p: Pending): PendingRow {
  const action = actText(p);
  // (each says that it failed and what to do next; a name in the words is set off as one, `failed`'s 「{what}」)
  const dismissText = t("core-misc.lock.pending.dismiss");
  if (p.why !== undefined) return { id: p.id, text: t("core-misc.lock.pending.failedWhy", { action }), state: "failed", stations: [], why: p.why, dismissText };
  if (p.as === "off") return { id: p.id, text: t("core-misc.lock.pending.failedOff", { action }), state: "failed", stations: [], dismissText };
  if (p.as === "trusted") return { id: p.id, text: t("core-misc.lock.pending.failedTrusted", { action }), state: "failed", stations: [], dismissText };
  return { id: p.id, text: t("core-misc.lock.pending.failed", { action, what: p.what ?? p.name }), state: "failed", stations: [], dismissText };
}

/// A lock topic's fields of what is pending (`pending`, and `pendingText` its heading while there are any).
export function pendingFields(rows: PendingRow[]): { pending: PendingRow[]; pendingText?: string } {
  return rows.length === 0 ? { pending: rows } : { pending: rows, pendingText: t("core-misc.lock.pending.header") };
}
