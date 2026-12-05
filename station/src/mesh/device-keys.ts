// Pre-registered device key descriptors for first-time personal vault setup TOFU (PUT/GET/DELETE /lock/device-keys).
// Stored separately from SeenDevices (`seen-devices.json`) and keyed by `(ws, sub, base)` so ephemeral endpoints never
// clobber a device's verified tuple, other members never see someone else's pre-registration keys, and per-person / global
// caps strictly bound memory and disk usage.
import { createHash, createPrivateKey, createPublicKey, diffieHellman } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical, signatureOk } from "../../../shared/lock.ts";
import {
  type PreRegDeviceKey,
  TAG_TOFU_BASE,
  TAG_TOFU_KEY,
  TAG_TOFU_SIGN,
  TOFU_FUTURE_SKEW_SECS,
  TOFU_PER_SUB_MAX,
  TOFU_STATION_MAX,
  TOFU_TTL_SECS,
  tofuBindForm,
  tofuKeyForm,
  tofuRecordShapeOk,
  tofuSameTuple,
} from "../../../shared/tofu-form.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { log } from "../ops/log.ts";

export type { PreRegDeviceKey };

const TAG_VAULT_BOX = "stillfail-vault-box/1";
const BOX_KEY_RE = /^x25519:[0-9a-f]{64}$/;
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const PROBE_X25519 = createPrivateKey({ key: Buffer.concat([PKCS8_X25519, Buffer.alloc(32, 9)]), format: "der", type: "pkcs8" });

function isCanonicalX25519(raw: Uint8Array): boolean {
  if (raw.length !== 32) return false;
  if ((raw[31]! & 0x80) !== 0) return false;
  if (raw[31] === 0x7f) {
    let allFF = true;
    for (let i = 1; i <= 30; i++) {
      if (raw[i] !== 0xff) {
        allFF = false;
        break;
      }
    }
    if (allFF && raw[0]! >= 0xed) return false;
  }
  return true;
}

function usableBoxKey(pub: string): boolean {
  if (!BOX_KEY_RE.test(pub)) return false;
  const raw = Buffer.from(pub.slice(7), "hex");
  if (!isCanonicalX25519(raw)) return false;
  try {
    const publicKey = createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
    const shared = diffieHellman({ privateKey: PROBE_X25519, publicKey });
    return shared.some((b) => b !== 0);
  } catch {
    return false;
  }
}

function taggedBytes(tag: string, canonicalJson: string): Buffer {
  return Buffer.concat([Buffer.from(`${tag}\0`), createHash("sha256").update(canonicalJson, "utf8").digest()]);
}

function boxCertSignedOk(cert: PreRegDeviceKey["box_cert"]): boolean {
  try {
    const { sig, ...rest } = cert;
    return signatureOk(sig.key, Buffer.from(sig.sig, "hex"), taggedBytes(TAG_VAULT_BOX, canonical(rest)));
  } catch {
    return false;
  }
}

/// Strictly verify a pre-registration device key descriptor against the authenticated caller's `(ws, sub, base)` and clock.
/// Returns a human-readable error reason, or `null` when valid.
export function verifyPreRegRecord(
  raw: unknown,
  expected: { ws: string; sub: string; base: string; nowSecs: number },
): string | null {
  if (!tofuRecordShapeOk(raw)) return "invalid pre-registration device key record";
  if (raw.ws !== expected.ws || raw.sub !== expected.sub) return "pre-registration record workspace or account mismatch";
  if (raw.base !== expected.base) return "pre-registration record base key mismatch";
  if (raw.at > expected.nowSecs + TOFU_FUTURE_SKEW_SECS) return "pre-registration timestamp is too far in the future";
  if (raw.at < expected.nowSecs - TOFU_TTL_SECS) return "pre-registration record has expired";
  if (!usableBoxKey(raw.box)) return "pre-registration box key is not a canonical usable x25519 key";

  const keyMsg = taggedBytes(TAG_TOFU_KEY, tofuKeyForm({ sub: raw.sub, base: raw.base, key: raw.key }));
  try {
    if (!signatureOk(raw.key, Buffer.from(raw.key_sig, "hex"), keyMsg)) {
      return "invalid personal pre-registration key signature";
    }
  } catch {
    return "invalid personal pre-registration key signature";
  }

  const bindJson = tofuBindForm({
    ws: raw.ws,
    sub: raw.sub,
    base: raw.base,
    key: raw.key,
    sign_key: raw.sign_key,
    box: raw.box,
    label: raw.label,
    at: raw.at,
  });

  try {
    if (!signatureOk(raw.sign_key, Buffer.from(raw.sign_sig, "hex"), taggedBytes(TAG_TOFU_SIGN, bindJson))) {
      return "invalid device signing key signature";
    }
  } catch {
    return "invalid device signing key signature";
  }

  try {
    if (!signatureOk(`ed25519:${raw.base}`, Buffer.from(raw.base_sig, "hex"), taggedBytes(TAG_TOFU_BASE, bindJson))) {
      return "invalid device base key signature";
    }
  } catch {
    return "invalid device base key signature";
  }

  if (!boxCertSignedOk(raw.box_cert)) return "invalid pre-registration box certificate signature";
  return null;
}

const rowKey = (ws: string, sub: string, base: string): string => `${ws}\0${sub}\0${base}`;

export interface PreRegRevocation {
  ws: string;
  sub: string;
  base: string;
  at: number;
}

export type PutPreRegResult =
  | { status: "stored" | "same" | "older"; record: PreRegDeviceKey }
  | { status: "conflict"; record: PreRegDeviceKey }
  | { status: "revoked"; revokedAt: number };

const HEX_64 = /^[0-9a-f]{64}$/;

function revocationShapeOk(raw: unknown): raw is PreRegRevocation {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.ws === "string" && r.ws.length > 0 && r.ws.length <= 128
    && typeof r.sub === "string" && r.sub.length > 0 && r.sub.length <= 200
    && typeof r.base === "string" && HEX_64.test(r.base)
    && typeof r.at === "number" && Number.isSafeInteger(r.at) && r.at >= 0
  );
}

export class PreRegDeviceKeys {
  readonly #path: string | null;
  #rows = new Map<string, PreRegDeviceKey>();
  #revoked = new Map<string, PreRegRevocation>();
  #tx: Promise<void> = Promise.resolve();

  constructor(path: string | null = null) {
    this.#path = path;
    if (path === null) return;
    try {
      const kept = JSON.parse(readFileSync(path, "utf8")) as unknown; // sync: read once before the station serves
      if (Array.isArray(kept)) {
        for (const r of kept) {
          if (tofuRecordShapeOk(r)) this.#rows.set(rowKey(r.ws, r.sub, r.base), r);
        }
      } else if (typeof kept === "object" && kept !== null) {
        const doc = kept as Record<string, unknown>;
        if (Array.isArray(doc.devices)) {
          for (const r of doc.devices) {
            if (tofuRecordShapeOk(r)) this.#rows.set(rowKey(r.ws, r.sub, r.base), r);
          }
        }
        if (Array.isArray(doc.revoked)) {
          for (const rv of doc.revoked) {
            if (revocationShapeOk(rv)) this.#revoked.set(rowKey(rv.ws, rv.sub, rv.base), rv);
          }
        }
      }
    } catch {}
  }

  /// Serialize every mutation through a single copy-on-write commit: clone committed maps, apply + prune on the
  /// candidate, persist to disk FIRST, and swap committed maps ONLY once disk commit succeeds. Readers (`of`,
  /// `revokedOf`) exclusively observe committed state, so failed writes never leak uncommitted rows or drop tombstones.
  #commit<T>(
    fn: (rows: Map<string, PreRegDeviceKey>, revoked: Map<string, PreRegRevocation>) => { dirty: boolean; result: T },
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const nextRows = new Map(this.#rows);
      const nextRevoked = new Map(this.#revoked);
      const { dirty, result } = fn(nextRows, nextRevoked);
      if (!dirty) return result;
      if (this.#path !== null) {
        const data = JSON.stringify({ v: 2, devices: [...nextRows.values()], revoked: [...nextRevoked.values()] });
        await writePrivateSoon(this.#path, data);
      }
      this.#rows = nextRows;
      this.#revoked = nextRevoked;
      return result;
    };
    const next = this.#tx.then(run, run);
    this.#tx = next.then(
      () => undefined,
      (e) => {
        log.warn("mesh", "pre-registration device keys were not kept", { error: (e as Error).message });
      },
    );
    return next;
  }

  /// Transactionally store a verified pre-registration record. Rejects late PUTs at or before a persisted revocation
  /// tombstone (`at <= revokedAt`) with `"revoked"` so a delayed PUT after sign-out `DELETE` can never resurrect it.
  put(rec: PreRegDeviceKey, nowSecs: number): Promise<PutPreRegResult> {
    return this.#commit<PutPreRegResult>((rows, revoked) => {
      const k = rowKey(rec.ws, rec.sub, rec.base);
      const rev = revoked.get(k);
      if (rev !== undefined && rev.at >= nowSecs - TOFU_TTL_SECS) {
        if (rec.at <= rev.at) return { dirty: false, result: { status: "revoked", revokedAt: rev.at } };
        revoked.delete(k);
      } else if (rev !== undefined) {
        revoked.delete(k);
      }
      const had = rows.get(k);
      if (had !== undefined) {
        if (rec.at < had.at) return { dirty: false, result: { status: "older", record: had } };
        if (rec.at === had.at) {
          if (tofuSameTuple(had, rec) && had.label === rec.label) return { dirty: false, result: { status: "same", record: had } };
          return { dirty: false, result: { status: "conflict", record: had } };
        }
      }
      rows.delete(k);
      rows.set(k, rec);
      pruneMaps(rows, revoked, nowSecs, rec.ws, rec.sub);
      return { dirty: true, result: { status: "stored", record: rec } };
    });
  }

  /// Fresh committed pre-registration records strictly for `(ws, sub)`, newest signed `at` first.
  of(ws: string, sub: string, nowSecs: number): PreRegDeviceKey[] {
    const minAt = nowSecs - TOFU_TTL_SECS;
    const maxAt = nowSecs + TOFU_FUTURE_SKEW_SECS;
    const out: PreRegDeviceKey[] = [];
    for (const r of this.#rows.values()) {
      if (r.ws === ws && r.sub === sub && r.at >= minAt && r.at <= maxAt) out.push(r);
    }
    return out.sort((a, b) => (b.at !== a.at ? b.at - a.at : a.base < b.base ? -1 : a.base > b.base ? 1 : 0));
  }

  /// Active committed revocation tombstones for `(ws, sub)` so initiating devices veto stale copies on other stations.
  /// Security boundary: tombstones are unsigned station advisories — a compromised station forging tombstones cannot
  /// inject keys or weaken authenticity; it can only suppress TOFU pre-registration and degrade to face-to-face approval.
  revokedOf(ws: string, sub: string, nowSecs: number): { base: string; at: number }[] {
    const minAt = nowSecs - TOFU_TTL_SECS;
    const out: { base: string; at: number }[] = [];
    for (const r of this.#revoked.values()) {
      if (r.ws === ws && r.sub === sub && r.at >= minAt) out.push({ base: r.base, at: r.at });
    }
    return out.sort((a, b) => (b.at !== a.at ? b.at - a.at : a.base < b.base ? -1 : a.base > b.base ? 1 : 0));
  }

  /// Transactionally remove one `(ws, sub, base)` record and persist a monotonic revocation tombstone
  /// (`at = max(nowSecs, priorAt, boundedMinAt)`) so a delayed in-flight PUT (even future-skewed) cannot resurrect it.
  remove(ws: string, sub: string, base: string, nowSecs: number, minAt?: number): Promise<boolean> {
    return this.#commit((rows, revoked) => {
      const k = rowKey(ws, sub, base);
      const had = rows.get(k);
      const existed = rows.delete(k);
      const prevRev = revoked.get(k);
      const boundedMin =
        minAt !== undefined && Number.isSafeInteger(minAt) && minAt >= 0
          ? Math.min(minAt, nowSecs + TOFU_FUTURE_SKEW_SECS)
          : 0;
      const revokedAt = Math.max(nowSecs, had?.at ?? 0, prevRev?.at ?? 0, boundedMin);
      if (prevRev === undefined || revokedAt > prevRev.at || existed) {
        revoked.set(k, { ws, sub, base, at: revokedAt });
        pruneMaps(rows, revoked, nowSecs, ws, sub);
        return { dirty: true, result: existed };
      }
      return { dirty: false, result: existed };
    });
  }

  /// Transactionally remove all pre-registration records and tombstones for `sub` once a personal chain is recorded.
  clearSub(sub: string): Promise<number> {
    return this.#commit((rows, revoked) => {
      let removed = 0;
      for (const [k, r] of rows) {
        if (r.sub === sub) {
          rows.delete(k);
          removed++;
        }
      }
      let revRemoved = 0;
      for (const [k, r] of revoked) {
        if (r.sub === sub) {
          revoked.delete(k);
          revRemoved++;
        }
      }
      return { dirty: removed > 0 || revRemoved > 0, result: removed };
    });
  }

  /// Resolves once all currently queued commits have settled.
  written(): Promise<void> {
    return this.#tx;
  }
}

function pruneMaps(
  rows: Map<string, PreRegDeviceKey>,
  revoked: Map<string, PreRegRevocation>,
  nowSecs: number,
  ws: string,
  sub: string,
): void {
  const minAt = nowSecs - TOFU_TTL_SECS;
  for (const [k, r] of rows) {
    if (r.at < minAt) rows.delete(k);
  }
  for (const [k, r] of revoked) {
    if (r.at < minAt) revoked.delete(k);
  }
  const forSub: [string, PreRegDeviceKey][] = [];
  for (const entry of rows) {
    if (entry[1].ws === ws && entry[1].sub === sub) forSub.push(entry);
  }
  if (forSub.length > TOFU_PER_SUB_MAX) {
    forSub.sort((a, b) => a[1].at - b[1].at);
    for (const [k] of forSub.slice(0, forSub.length - TOFU_PER_SUB_MAX)) rows.delete(k);
  }
  const revForSub: [string, PreRegRevocation][] = [];
  for (const entry of revoked) {
    if (entry[1].ws === ws && entry[1].sub === sub) revForSub.push(entry);
  }
  if (revForSub.length > TOFU_PER_SUB_MAX) {
    revForSub.sort((a, b) => a[1].at - b[1].at);
    for (const [k] of revForSub.slice(0, revForSub.length - TOFU_PER_SUB_MAX)) revoked.delete(k);
  }
  if (rows.size > TOFU_STATION_MAX) {
    const all = [...rows.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [k] of all.slice(0, all.length - TOFU_STATION_MAX)) rows.delete(k);
  }
  if (revoked.size > TOFU_STATION_MAX) {
    const all = [...revoked.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [k] of all.slice(0, all.length - TOFU_STATION_MAX)) revoked.delete(k);
  }
}
