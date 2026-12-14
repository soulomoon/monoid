// The station's daily answer. The summary can stand alone. Only the last block switches the detail reader.
// The two heads share identical bodies by digest. A reader opens at most one of them.
import type { AccountDb } from "./account.ts";
import { frozen, type J } from "./collection.ts";
import { hex, isObject, sha256, utf8 } from "../util.ts";
import { isUsageRollup } from "../views/usage-rollup.ts";

export type Block = { day: string; part: number; bytes: number; sha256: string };
type Snapshot = { blocks: Block[]; head: string };
export type Daily = Snapshot & {
  scope: string; tz: number; lang: string; path: string; etag: string | null;
  complete: boolean; previous: Snapshot | null; remote: boolean;
  /// What the station said of the rows before its last day and of the owners: asked with again, so it leaves out what it
  /// would send the same (`prefixKept`, `ownersKept`). Both are taken back of what is held, never hashed here.
  prefix?: { before: string; sha: string } | null; owners?: string | null;
};
const DIGEST = /^[0-9a-f]{64}$/;
const WAIT = frozen({ detailsPreparing: true });
const decoded = new WeakMap<Snapshot, J>();

export function usageIndex(db: AccountDb, address: string): Daily | undefined {
  return db.stationDoc(address, "usage_index");
}

function present(db: AccountDb, address: string, scope: string): Set<string> {
  return new Set(db.sql.all("SELECT digest FROM usage_block WHERE address = ? AND scope = ?", [address, scope]).map(([hash]) => String(hash)));
}

export function missingBlocks(db: AccountDb, address: string, index: Daily): Block[] {
  const have = present(db, address, index.scope);
  const batch: Block[] = [];
  let size = 0;
  for (let i = index.blocks.length - 1; i >= 0; --i) {
    const b = index.blocks[i]!;
    if (have.has(b.sha256)) continue;
    if (batch.length === 16 || (batch.length > 0 && size + b.bytes > 1048576)) break;
    batch.push(b);
    size += b.bytes;
  }
  return batch;
}

function publish(db: AccountDb, address: string, index: Daily, now: number): void {
  const previous = index.complete ? null : index.previous;
  const hashes = index.blocks.map((b) => b.sha256);
  if (previous) for (const b of previous.blocks) hashes.push(b.sha256);
  db.sql.run("DELETE FROM usage_block WHERE address = ? AND (scope <> ? OR digest NOT IN (SELECT value FROM json_each(?)))", [address, index.scope, JSON.stringify(hashes)]);
  if (!previous) db.dropStationDoc(address, index.head === "usage_head0" ? "usage_head1" : "usage_head0", null);
  if (index.complete) db.dropStationDoc(address, "usage", null);
  db.putStationDoc(address, "usage_index", { ...index, previous }, now, { topic: "stationUsage", station: address }, true, undefined, true);
}

function commit(db: AccountDb, address: string, write: () => void): boolean {
  let ran = false;
  db.fromStation(address, () => db.batch(() => {
    write();
    ran = !db.failedWrite();
  }));
  const settled = db.settle();
  return ran && settled === "committed";
}

/// What an index read asks of the station beyond its path: the prefix and owners held, where they were said for the same read.
export function indexAsk(index: Daily | undefined, path: string, lang: string): string {
  if (!index || index.path !== path || index.lang !== lang) return "";
  return (index.prefix ? "&prefix=" + index.prefix.sha : "") + (index.owners ? "&owners=" + index.owners : "");
}

/// The rows and owners left out of an answer, put back of what is held. Undefined where what is held is not what was said.
function keptBack(db: AccountDb, address: string, answer: J, old: Daily | undefined): { rollup: J; owners: J } | undefined {
  let { rollup, owners } = answer;
  if (answer.prefixKept === true) {
    const before = answer.prefixBefore;
    const held = db.stationDoc(address, "usage_summary");
    if (!old || old.scope !== answer.scope || typeof before !== "string" || !old.prefix || old.prefix.before !== before || old.prefix.sha !== answer.prefixSha ||
        held?.tz !== old.tz || !isUsageRollup(held?.rollup) || !isUsageRollup(rollup) || rollup.rows.some((r: J) => r[0] < before)) return undefined;
    // The station keeps a prefix only of rows before the last day: none held here is no prefix of its.
    const older = held.rollup.rows.filter((r: J) => r[0] < before);
    if (!older.length) return undefined;
    rollup = { ...rollup, rows: older.concat(rollup.rows) };
  }
  if (answer.ownersKept === true) {
    const sha = answer.ownersSha;
    const header = old && old.scope === answer.scope && typeof sha === "string" && old.owners === sha ? db.stationDoc(address, old.head) : undefined;
    if (!isObject(header?.owners)) return undefined;
    owners = header.owners;
  }
  return { rollup, owners };
}

export function takeIndex(db: AccountDb, address: string, answer: J, path: string, etag: string | null, lang: string, tz: number, now: number, from: number, first: string): boolean | "refresh" {
  if (!isObject(answer as unknown)) return false;
  const old = usageIndex(db, address);
  const back = keptBack(db, address, answer, old);
  if (!back) return "refresh";
  const { rollup, owners } = back;
  const { scope, blocks } = answer;
  if (answer.daily !== 1 || typeof scope !== "string" || !DIGEST.test(scope) || !Array.isArray(blocks) ||
      !isUsageRollup(rollup) || rollup.detailsPreparing || rollup.from !== from || typeof answer.to !== "number" ||
      rollup.hasRemoteRuns !== Array.isArray(answer.remoteRuns) || rollup.hasOwners !== isObject(owners)) return false;
  let day = "", part = -1;
  for (const b of blocks) {
    if (!b || typeof b.day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(b.day) || b.day < first || b.day < day ||
        b.part !== (b.day === day ? part + 1 : 0) || !Number.isSafeInteger(b.bytes) || b.bytes <= 0 ||
        typeof b.sha256 !== "string" || !DIGEST.test(b.sha256)) return false;
    day = b.day;
    part = b.part;
  }
  const prefix = typeof answer.prefixBefore === "string" && typeof answer.prefixSha === "string" && DIGEST.test(answer.prefixSha)
    ? { before: answer.prefixBefore, sha: answer.prefixSha } : null;
  const ownersSha = isObject(owners) && typeof answer.ownersSha === "string" && DIGEST.test(answer.ownersSha) ? answer.ownersSha : null;
  const previous = old?.scope === scope ? old.complete ? { head: old.head, blocks: old.blocks } : old.previous : null;
  const head = previous?.head === "usage_head0" ? "usage_head1" : "usage_head0";
  const have = present(db, address, scope);
  const complete = blocks.every((b: Block) => have.has(b.sha256));
  const header = { from, to: answer.to, since: rollup.since, detailSince: rollup.detailSince, reading: rollup.reading,
    prices: rollup.prices, people: rollup.people, profiles: rollup.profiles, history: rollup.history,
    ...(rollup.historyUnavailable ? { historyUnavailable: true } : {}), owners, remoteRuns: answer.remoteRuns };
  return commit(db, address, () => {
    db.putStationDoc(address, head, header, null, null, false);
    db.putStationDoc(address, "usage_summary", { tz, rollup }, null, null, true, undefined, true);
    publish(db, address, { scope, blocks, head, previous, complete, tz, lang, path, etag, remote: rollup.hasRemoteRuns, prefix, owners: ownersSha }, now);
  });
}

// A 304 confirms only the index. Check the covering index again after a restart or an interrupted batch.
export function confirmIndex(db: AccountDb, address: string, index: Daily, now: number): boolean {
  if (usageIndex(db, address)?.etag !== index.etag || usageIndex(db, address)?.path !== index.path) return false;
  return commit(db, address, () => {
    const complete = missingBlocks(db, address, index).length === 0;
    if (complete !== index.complete) publish(db, address, { ...index, complete }, now);
    else db.sql.run("UPDATE station SET confirmed = ? WHERE address = ? AND kind = 'usage_index'", [now, address]);
  });
}

function parseBlock(body: string, scope: string, block: Block): J {
  let v;
  try { v = JSON.parse(body); } catch { return null; }
  if (v?.scope !== scope || v.day !== block.day || v.part !== block.part || !Array.isArray(v.rows) ||
      !v.rows.length || !isObject(v.threads) || !v.rows.every((r: J) => r?.day === block.day)) return null;
  return v;
}

export const blockName = (b: Pick<Block, "day" | "part">) => b.day + "." + b.part;

export function takeBlocks(db: AccountDb, address: string, index: Daily, asked: Block[], answer: J, now: number): "ok" | "refresh" | "error" {
  if (answer.daily !== 1 || answer.scope !== index.scope || !Array.isArray(answer.blocks)) return "refresh";
  const expected = new Map(asked.map((b) => [blockName(b), b]));
  const valid = new Map<string, string>();
  for (const got of answer.blocks) {
    if (!got) return "refresh";
    const b = expected.get(blockName(got));
    if (!b || got.day !== b.day || got.part !== b.part) return "refresh";
    expected.delete(blockName(b));
    if (typeof got.body !== "string") continue;
    const bytes = utf8(got.body);
    if (bytes.length === b.bytes && hex(sha256(bytes)) === b.sha256 && parseBlock(got.body, index.scope, b)) valid.set(b.sha256, got.body);
  }
  const current = usageIndex(db, address);
  if (current !== index && JSON.stringify(current) !== JSON.stringify(index)) return "refresh";
  if (!valid.size) return "refresh";
  if (!commit(db, address, () => {
    for (const [hash, body] of valid) db.sql.run("INSERT OR IGNORE INTO usage_block (address, scope, digest, body) VALUES (?, ?, ?, ?)", [address, index.scope, hash, body]);
    if (!missingBlocks(db, address, index).length) publish(db, address, { ...index, complete: true }, now);
  })) return "error";
  return valid.size === asked.length ? "ok" : "refresh";
}

export function usageDetails(db: AccountDb, address: string, offline = false): J {
  const index = usageIndex(db, address);
  if (!index) return db.stationDoc(address, "usage");
  const snap = index.complete ? index : offline ? index.previous : null;
  if (!snap) return offline ? db.stationDoc(address, "usage") ?? WAIT : WAIT;
  const cached = decoded.get(snap);
  if (cached) return cached;
  const header = db.stationDoc(address, snap.head);
  if (!header) return WAIT;
  const blocks = db.sql.all("SELECT b.digest, b.body FROM json_each(?) AS k CROSS JOIN usage_block AS b WHERE b.address = ? AND b.scope = ? AND b.digest = k.value",
    [JSON.stringify(snap.blocks.map((b) => b.sha256)), address, index.scope]);
  const byDigest = new Map<string, string>();
  for (const row of blocks) byDigest.set(String(row[0]), String(row[1]));
  const rows = [], threads = Object.create(null);
  for (let i = 0; i < snap.blocks.length; i++) {
    const block = snap.blocks[i]!;
    const body = byDigest.get(block.sha256);
    if (body === undefined) return WAIT;
    const v = parseBlock(body, index.scope, block);
    if (!v) return WAIT;
    for (const r of v.rows) rows.push(r);
    Object.assign(threads, v.threads);
  }
  const doc = frozen({ ...header, rows, threads: { ...threads } });
  decoded.set(snap, doc);
  return doc;
}
