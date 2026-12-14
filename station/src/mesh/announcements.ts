// Signed, scoped address announcements can pass through other workspace stations.
// A third party cannot replace a newer address or change a forwarding capability.
import { createPublicKey, verify } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { MeshDescriptor } from "./endpoint.ts";
const KEY = /^[0-9a-f]{64}$/;
const DOMAIN = "mesh-announcement/v1\0";
const LIMIT = 16 * 1024;
export type Announcement = { body: string; signature: string };
export type Announced = { scope: string; node: string; revision: number; descriptor: MeshDescriptor };
import { ANNOUNCEMENT_TABLE } from "../store/mesh-schema.ts";
export { ANNOUNCEMENT_TABLE } from "../store/mesh-schema.ts";
const bytes = (raw: unknown, length: number): raw is number[] => Array.isArray(raw) && raw.length === length && raw.every((b) => Number.isInteger(b) && b >= 0 && b <= 255);
function validSignature(node: string, body: Buffer, signature: Buffer): boolean {
  try {
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(node, "hex")]), format: "der", type: "spki" });
    return verify(null, body, key, signature);
  } catch { return false; }
}
export function descriptorOf(raw: any, scope: string, node: string, minimumGeneration = 0): MeshDescriptor {
  const b = raw?.binding;
  if (!KEY.test(scope) || !KEY.test(node) || !b || !bytes(b.scope, 32) || !bytes(b.policy, 32) || !bytes(b.endpoint, 32) || !bytes(b.neighbor, 32) || !bytes(b.signature, 64)
      || !Number.isSafeInteger(b.generation) || b.generation < minimumGeneration || b.generation < 1 || typeof b.transit !== "boolean"
      || Buffer.from(b.scope).toString("hex") !== scope || Buffer.from(b.endpoint).toString("hex") !== node
      || Buffer.from(b.neighbor).equals(Buffer.from(b.endpoint))) throw new Error("invalid scoped mesh binding");
  const generation = Buffer.alloc(8); generation.writeBigUInt64BE(BigInt(b.generation));
  const message = Buffer.concat([Buffer.from("mesh-neighbor-binding/v2\0"), Buffer.from(b.scope), Buffer.from(b.policy), Buffer.from(b.endpoint), Buffer.from(b.neighbor), generation, Buffer.from([b.transit ? 1 : 0])]);
  if (!validSignature(node, message, Buffer.from(b.signature))) throw new Error("invalid mesh binding signature");
  if (!raw.address || raw.address.id !== Buffer.from(b.neighbor).toString("hex") || !Array.isArray(raw.address.addrs) || raw.address.addrs.length > 8
      || Buffer.byteLength(JSON.stringify(raw)) > LIMIT) throw new Error("invalid mesh neighbor address");
  for (const addr of raw.address.addrs) {
    if (!addr || typeof addr !== "object" || Object.keys(addr).length !== 1
        || !(typeof addr.Ip === "string" && addr.Ip.length <= 128 || typeof addr.Relay === "string" && addr.Relay.length <= 2048)) {
      throw new Error("invalid mesh underlay address");
    }
  }
  return structuredClone(raw);
}
export function announcementOf(raw: any, scope: string, allowed: ReadonlySet<string>, minimumGeneration = 0): Announced {
  if (allowed.size > 256) throw new Error("too many mesh identities");
  if (typeof raw?.body !== "string" || Buffer.byteLength(raw.body) > LIMIT || typeof raw.signature !== "string" || !/^[0-9a-f]{128}$/i.test(raw.signature)) throw new Error("invalid mesh announcement");
  const value = JSON.parse(raw.body);
  if (value?.scope !== scope || !KEY.test(value.node) || !allowed.has(value.node) || !Number.isSafeInteger(value.revision) || value.revision < 1) throw new Error("mesh announcement is outside the admitted directory");
  if (!validSignature(value.node, Buffer.from(DOMAIN + raw.body), Buffer.from(raw.signature, "hex"))) throw new Error("invalid mesh announcement signature");
  return { scope, node: value.node, revision: value.revision, descriptor: descriptorOf(value.descriptor, scope, value.node, minimumGeneration) };
}
export class Announcements {
  readonly db: DatabaseSync;
  readonly #cache = new Map<string, Map<string, Announcement>>();
  #rosterVersion = 0;
  readonly #read: (scope: string, nodes: string[]) => Promise<Announcement[]>;
  #selectRevStmt: StatementSync | null = null;
  #selectRowStmt: StatementSync | null = null;
  #upsertStmt: StatementSync | null = null;
  constructor(db: DatabaseSync, read: (scope: string, nodes: string[]) => Promise<Announcement[]> = async () => []) {
    this.db = db; this.#read = read; db.exec(ANNOUNCEMENT_TABLE);
  }
  #selectRev(scope: string, node: string): { revision: unknown } | undefined {
    this.#selectRevStmt ??= this.db.prepare("SELECT revision FROM mesh_announcements WHERE scope = ? AND node = ?");
    return this.#selectRevStmt.get(scope, node) as { revision: unknown } | undefined;
  }
  #selectRow(scope: string, node: string): { revision: unknown; body: unknown; signature: unknown } | undefined {
    this.#selectRowStmt ??= this.db.prepare("SELECT revision, body, signature FROM mesh_announcements WHERE scope = ? AND node = ?");
    return this.#selectRowStmt.get(scope, node) as { revision: unknown; body: unknown; signature: unknown } | undefined;
  }
  #upsert(): StatementSync {
    this.#upsertStmt ??= this.db.prepare(`INSERT INTO mesh_announcements(scope, node, revision, body, signature) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope, node) DO UPDATE SET revision = excluded.revision, body = excluded.body, signature = excluded.signature
      WHERE excluded.revision > mesh_announcements.revision`);
    return this.#upsertStmt;
  }
  #rememberFromRow(scope: string, node: string, row: { revision: unknown; body: unknown; signature: unknown } | undefined): boolean {
    if (!row || typeof row.body !== "string" || typeof row.signature !== "string") return false;
    const signed: Announcement = { body: row.body, signature: row.signature };
    try {
      const value = announcementOf(signed, scope, new Set([node]));
      if (value.revision !== Number(row.revision)) return false;
      return this.#remember(scope, signed);
    } catch {
      return false;
    }
  }
  async load(scope: string, allowed: ReadonlySet<string>): Promise<void> {
    if (allowed.size > 256) throw new Error("too many mesh identities");
    const rosterVersion = this.#rosterVersion;
    const records = await this.#read(scope, [...allowed]);
    if (rosterVersion !== this.#rosterVersion) return;
    if (!Array.isArray(records) || records.length > 256) throw new Error("invalid stored mesh directory");
    for (const record of records) announcementOf(record, scope, allowed);
    for (const record of records) this.#remember(scope, record);
  }
  retain(scopes: ReadonlyMap<string, ReadonlySet<string>>): void {
    this.#rosterVersion++;
    for (const [scope, nodes] of this.#cache) {
      const allowed = scopes.get(scope);
      if (!allowed) { this.#cache.delete(scope); continue; }
      for (const node of nodes.keys()) if (!allowed.has(node)) nodes.delete(node);
    }
  }
  #remember(scope: string, signed: Announcement): boolean {
    const value = JSON.parse(signed.body);
    let nodes = this.#cache.get(scope);
    if (!nodes) {
      if (this.#cache.size >= 32) throw new Error("too many cached mesh scopes");
      this.#cache.set(scope, nodes = new Map());
    }
    const old = nodes.get(value.node);
    if (old && JSON.parse(old.body).revision >= value.revision) return false;
    if (!old && nodes.size >= 256) throw new Error("too many cached mesh identities");
    nodes.set(value.node, { ...signed });
    return true;
  }
  publish(scope: string, descriptor: MeshDescriptor, signer: { id: string; sign(text: string): string }): Announcement {
    descriptorOf(descriptor, scope, signer.id);
    const cached = this.#cache.get(scope)?.get(signer.id);
    if (cached) {
      const cachedBody = JSON.parse(cached.body);
      if (JSON.stringify(cachedBody.descriptor) === JSON.stringify(descriptor)) {
        const current = this.#selectRev(scope, signer.id);
        if (current && Number(current.revision) === cachedBody.revision) return { ...cached };
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const old = this.#selectRow(scope, signer.id);
      if (old && JSON.stringify(JSON.parse(String(old.body)).descriptor) === JSON.stringify(descriptor)) {
        this.db.exec("COMMIT"); committed = true;
        const signed = { body: String(old.body), signature: String(old.signature) };
        this.#remember(scope, signed);
        return signed;
      }
      const revision = Number(old?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) throw new Error("mesh announcement revision exhausted");
      const body = JSON.stringify({ scope, node: signer.id, revision, descriptor });
      if (Buffer.byteLength(body) > LIMIT) throw new Error("mesh announcement too large");
      const signed = { body, signature: signer.sign(DOMAIN + body) };
      announcementOf(signed, scope, new Set([signer.id]));
      this.#keep(scope, signer.id, revision, signed);
      this.db.exec("COMMIT"); committed = true;
      this.#remember(scope, signed);
      return signed;
    } catch (error) { if (!committed) this.db.exec("ROLLBACK"); throw error; }
  }
  take(raw: Announcement, scope: string, allowed: ReadonlySet<string>): boolean {
    return this.takeMany([raw], scope, allowed);
  }
  takeMany(records: readonly Announcement[], scope: string, allowed: ReadonlySet<string>, generations?: ReadonlyMap<string, number>): boolean {
    return this.takeManyDetailed(records, scope, allowed, generations).changed;
  }
  takeManyDetailed(
    records: readonly Announcement[],
    scope: string,
    allowed: ReadonlySet<string>,
    generations?: ReadonlyMap<string, number>,
  ): { changed: boolean; cacheUpdated: boolean } {
    if (allowed.size > 256) throw new Error("too many mesh identities");
    if (this.db.isTransaction) throw new Error("cannot take mesh announcements inside an active transaction");
    if (records.length === 0) return { changed: false, cacheUpdated: false };
    // Validate the complete batch before keeping any part of it, then deduplicate by node keeping highest revision.
    const newest = new Map<string, { value: Announced; raw: Announcement }>();
    for (const raw of records) {
      const value = announcementOf(raw, scope, allowed);
      if (generations && value.descriptor.binding.generation < (generations.get(value.node) ?? 0)) {
        throw new Error("stale mesh binding generation");
      }
      const prev = newest.get(value.node);
      if (!prev || value.revision > prev.value.revision) newest.set(value.node, { value, raw });
    }
    const pending: { value: Announced; raw: Announcement }[] = [];
    const scopeCache = this.#cache.get(scope);
    let cacheUpdated = false;
    for (const entry of newest.values()) {
      const cached = scopeCache?.get(entry.value.node);
      if (cached && JSON.parse(cached.body).revision >= entry.value.revision) continue;
      // Read-only WAL check avoids acquiring a write lock on cache miss when DB already holds >= revision, and warms cache.
      const existing = this.#selectRow(scope, entry.value.node);
      if (existing && Number(existing.revision) >= entry.value.revision) {
        if (this.#rememberFromRow(scope, entry.value.node, existing)) cacheUpdated = true;
        continue;
      }
      pending.push(entry);
    }
    if (pending.length === 0) return { changed: false, cacheUpdated };
    const written: Announcement[] = [];
    const raced: string[] = [];
    // Another writer holding the write lock fails this batch at once instead of stalling the main thread for
    // busy_timeout; the exchange that brought it tries again with its backoff.
    const timeout = Number(this.db.prepare("PRAGMA busy_timeout").get()!.timeout);
    this.db.exec("PRAGMA busy_timeout=0");
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const entry of pending) {
          if (this.#keep(scope, entry.value.node, entry.value.revision, entry.raw)) written.push(entry.raw);
          else raced.push(entry.value.node);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        if (this.db.isTransaction) {
          try { this.db.exec("ROLLBACK"); } catch { /* the first error is the one told */ }
        }
        throw error;
      }
    } finally { this.db.exec(`PRAGMA busy_timeout=${timeout}`); }
    for (const raw of written) if (this.#remember(scope, raw)) cacheUpdated = true;
    for (const node of raced) if (this.#rememberFromRow(scope, node, this.#selectRow(scope, node))) cacheUpdated = true;
    return { changed: written.length > 0, cacheUpdated };
  }
  #keep(scope: string, node: string, revision: number, signed: Announcement) {
    const result = this.#upsert().run(scope, node, revision, signed.body, signed.signature);
    return Number(result.changes) === 1;
  }
  list(scope: string, allowed: ReadonlySet<string>): Announcement[] {
    if (allowed.size > 256) throw new Error("too many mesh identities");
    const nodes = this.#cache.get(scope);
    const result: Announcement[] = [];
    for (const node of allowed) {
      const record = nodes?.get(node);
      if (record) result.push({ ...record });
    }
    return result;
  }
}
