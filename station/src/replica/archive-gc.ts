// The queue describes what to remove. Only a verified snapshot can authorize retirement.
// Old archive keys are read-only after the cutover. Their names never enter the new CAS.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Store } from "../store/store.ts";
import { queuedLegacy, type CloudDeleteItem, type CloudReceipt, type CloudRow } from "../store/cloud-archive.ts";
import { ArchiveRead, checkLegacyPaths } from "./archive-read.ts";
import { ArchiveWriter } from "./archive-write.ts";
import { assertDeleteTarget, assertReceiptTarget, deleteTargetScope, receiptTargetScope } from "./catalog-access.ts";
import { archiveManifest, archiveRefs } from "./catalog-bundles.ts";
import type { Catalog } from "./catalog.ts";
import type { UploadTransfer } from "../store/attachment-paths.ts";
import type { Manifest } from "./cloud-archive.ts";
import { FRAME_PLAIN_MAX, SFB1_FRAME_HEADER_LEN, SFB1_HEADER_LEN, SFB1_TAG_LEN, sfb1Open } from "./crypto.ts";
import { liveRoots } from "./live-roots.ts";
import type { S3Tombstone } from "./s3-fence.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function check(value: unknown): asserts value {
  if (!value) throw new Error("Cannot verify the archive roots");
}

// Paths in queue entries refer to this station. Only a matching chat row can
// move an object into another member's manifest. Keep the original stored bytes.
function transferUploads(m: Manifest, items: CloudDeleteItem[], members: string[]) {
  const moves = new Map<string, UploadTransfer & { source: string }>();
  for (const item of items) for (const t of item.transfers) {
    moves.set(t.thread + ":" + t.from, { ...t, source: item.sessionKey });
  }
  const nameOf = (path: string) => {
    const name = path.split(/[\\/]/).at(-1);
    check(name && name !== "." && name !== "..");
    return name;
  };
  const id = (session: string, name: string) => JSON.stringify([session, name]);
  const files = new Map(m.attachments.map(a => [id(a.session, a.name), a]));
  const attachments = m.attachments.filter(a => members.includes(a.session));
  const kept = new Map(attachments.map(a => [id(a.session, a.name), a]));
  function update(r: CloudRow["r"]) {
    if (!moves.size || !r.attachments || r.attachments === "[]") return;
    const refs = JSON.parse(String(r.attachments));
    check(Array.isArray(refs));
    let changed = false;
    for (const ref of refs) {
      if (typeof ref?.path !== "string") continue;
      const prefix = Number(r.thread) + ":";
      let move = moves.get(prefix + ref.path);
      if (!move) continue;
      const file = files.get(id(move.source, nameOf(move.from)));
      check(file);
      for (let n = 0; !members.includes(move.owner); n++) {
        const next = moves.get(prefix + move.to);
        check(n < items.length && next && next.source === move.owner);
        move = next;
      }
      const name = nameOf(move.to);
      const key = id(move.owner, name);
      const old = kept.get(key);
      if (old) check(old.sha256 === file.sha256);
      else {
        const copy = { ...file, name, session: move.owner };
        kept.set(key, copy);
        attachments.push(copy);
      }
      ref.path = move.to;
      changed = true;
    }
    if (changed) r.attachments = JSON.stringify(refs);
  }
  return { attachments, update };
}

async function* verifiedChat(read: ArchiveRead) {
  const digest = createHash("sha256");
  for await (const chunk of read.chat()) {
    digest.update(chunk);
    yield chunk;
  }
  check(digest.digest("hex") === read.manifest.chatBlob.sha256);
}

async function* chatRows(source: AsyncIterable<Buffer>) {
  const input = Readable.from(source);
  const lines = createInterface({ input, crlfDelay: Infinity });
  let complete = false;
  input.once("end", () => { complete = true; });
  try {
    for await (const line of lines) yield JSON.parse(line) as CloudRow;
    check(complete);
  } finally {
    lines.close();
    input.destroy();
  }
}

async function chatTags(cat: Catalog, m: Manifest, chat: string) {
  const instances = new Map<string, number>();
  for await (const { t, r } of chatRows(createReadStream(chat))) {
    if (t !== "sessions") continue;
    check(typeof r.key === "string" && !instances.has(r.key) && Number.isSafeInteger(r.created_at));
    instances.set(r.key, Number(r.created_at));
  }
  check(instances.size === m.members.length);
  return m.members.map(key => {
    const created = instances.get(key);
    check(created !== undefined);
    return cat.fence.sessionTag(key, created);
  });
}

async function* retained(source: AsyncIterable<Buffer>, removed: Set<string>, threads: Set<number>, survivor: string,
  update: (row: CloudRow["r"]) => void) {
  for await (const { t, r } of chatRows(source)) {
    if (threads.has(Number(t === "threads" ? r.id : r.thread))) continue;
    if (removed.has(String(t === "sessions" ? r.key : r.session_key))) continue;
    if (t === "thread_sessions" && removed.has(String(r.session))) continue;
    if (t === "opened_chats" && (removed.has(String(r.child)) || removed.has(String(r.parent)))) continue;
    if (t === "sessions") r.conv = survivor;
    if (t === "threads" && removed.has(String(r.home))) r.home = survivor;
    if (t === "entries" || t === "letters") update(r);
    yield Buffer.from(JSON.stringify({ t, r }) + "\n");
  }
}

function withdraws(item: CloudDeleteItem, id: string, sha: string) {
  return !item.sessionKey || (!item.survivor && item.archiveId === id && item.manifestSha256 === sha);
}

async function rewrite(cat: Catalog, store: Store, m: Manifest, items: CloudDeleteItem[], tags: string[],
  sha: string, receipt?: CloudReceipt, chat?: string) {
  const removed = new Set(items.map((i) => i.sessionKey));
  const threads = new Set(items.flatMap((i) => i.removedThreads));
  const members = m.members.filter((k) => !removed.has(k));
  if (!members.length || items.some(i => withdraws(i, m.archiveId, sha))) return null;
  const survivor = [...items.map(i => i.survivor), receipt?.conversationKey, m.conversationKey]
    .find(key => key !== undefined && members.includes(key)) ?? members[0]!;
  const { attachments, update } = transferUploads(m, items, members);
  const writer = new ArchiveWriter(cat, store, () => {});
  const source = () => chat === undefined ? verifiedChat(new ArchiveRead(cat, m)) : createReadStream(chat);
  const chatBlob = await writer.chat(survivor, m.archiveId, () => retained(source(), removed, threads, survivor, update));
  const old = m.chatBlob.key;
  if (old.startsWith("q:") && old === chatBlob.key) throw new Error("Reused archive chat id");
  const kept = { ...m, conversationKey: survivor, chatBlob, members,
    threads: m.threads.filter((t) => !threads.has(t)),
    maxEntryNByThread: Object.fromEntries(Object.entries(m.maxEntryNByThread).filter(([t]) => !threads.has(Number(t)))),
    attachments,
    transcripts: m.transcripts.filter((t) => !removed.has(t.session)),
  };
  if (tags.length) await cat.set("m:" + m.archiveId, tags.filter((_, i) => !removed.has(m.members[i])).join(" "));
  return kept;
}

async function verifyRoots(cat: Catalog, store: Store, sweepAt?: number) {
  const { client, ws, origin } = cat;
  const roots = sweepAt === undefined ? await liveRoots(client, ws, origin, cat) : await cat.sweep(sweepAt);
  const receipts = new Map<string, CloudReceipt>();
  const binding = deleteTargetScope(client.target);
  const ids = store.db.prepare("SELECT DISTINCT target_id FROM cloud_archives WHERE target_scope=? OR (target_scope='' AND target_id=?)")
    .all(binding, client.target.id);
  for (const row of ids) {
    let cursor = 0;
    for (;;) {
      const page = store.cloudArchivesForTarget(String(row.target_id), cursor, 500);
      for (const r of page.receipts) {
        if (r.ws !== ws || (r.origin || origin) !== origin) continue;
        const held = receiptTargetScope(store, r);
        if (held && held !== binding) continue;
        assertReceiptTarget(store, r, client.target);
        receipts.set(r.archiveId, r);
      }
      if (page.receipts.length < 500) break;
      check(page.lastRowid > cursor);
      cursor = page.lastRowid;
    }
  }
  return { roots, receipts };
}

const manifestPath = (cat: Catalog, id: string) => cat.base + "/conv/" + id + "/manifest.json.enc";
const validId = (id: string) => /^[0-9a-f]{32}$/.test(id);

async function readLegacy(cat: Catalog, id: string, budget?: { left: number }) {
  const { ws, origin } = cat;
  check(validId(id));
  const limit = budget?.left ?? (32 << 20);
  const overhead = SFB1_HEADER_LEN + Math.ceil(limit / FRAME_PLAIN_MAX) * (SFB1_FRAME_HEADER_LEN + SFB1_TAG_LEN);
  const enc = await cat.client.getObject(manifestPath(cat, id), limit + overhead);
  const plain = sfb1Open(cat.key, { ws, origin, logicalPath: "archive/conv/" + id + "/manifest" }, enc);
  if (budget) {
    budget.left -= plain.length;
    check(budget.left >= 0);
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
  const m = archiveManifest(cat, "a:" + id, text);
  checkLegacyPaths(m, cat.key, cat.base);
  check(m.members.every(k => typeof k === "string" && k) && new Set(m.members).size === m.members.length);
  return { m, text };
}

// Include orphaned chats and local receipts. An absent manifest cannot prove
// that a shared blob has no remaining owner.
async function proveLegacy(cat: Catalog, store: Store, receipts: Map<string, CloudReceipt>, roots: Set<string>, adopt: boolean, cursor?: { next: number }) {
  const prefix = cat.base + "/conv/";
  const ids = new Set(receipts.keys());
  const queued = new Map<string, string>();
  const target = cat.client.target;
  for (const row of queuedLegacy(store.db, deleteTargetScope(target), target.id, cat.ws, cat.origin)) {
    const id = String(row.archive_id);
    if (!validId(id) || row.manifest_key !== manifestPath(cat, id)) continue;
    ids.add(id);
    const sha = String(row.manifest_sha256);
    queued.set(id, queued.has(id) && queued.get(id) !== sha ? "" : sha);
  }
  let complete = true;
  try {
    const listed = await cat.client.listPrefixPages(prefix, keys => {
      for (const key of keys) {
        if (!key.endsWith("/manifest.json.enc") && !key.endsWith("/chat.jsonl.zst.enc")) continue;
        const id = key.slice(prefix.length).split("/")[0];
        if (!key.startsWith(prefix) || !validId(id) || !cat.isArchivePath(key)) { complete = false; continue; }
        ids.add(id);
      }
      return true;
    });
    if (!listed) return false;
  } catch { return false; }
  const visible: string[] = [];
  for await (const id of cat.visibleLegacy(ids)) {
    visible.push(id);
    if (!adopt && visible.length > 16) return false;
  }
  // Rotate the starting point so a page of unreadable manifests cannot starve the rest.
  const budget = { left: 32 << 20 };
  const start = cursor?.next ?? 0;
  for (let n = 0; n < visible.length; n++) {
    if (n === 128 || budget.left <= 0) return false;
    const id = visible[(start + n) % visible.length];
    if (cursor) cursor.next = (start + n + 1) % visible.length;
    check(!await cat.get("a:" + id));
    let entry;
    try { entry = await readLegacy(cat, id, budget); } catch { complete = false; continue; }
    const { m, text } = entry;
    const receipt = receipts.get(id);
    const sha = hash(text);
    if ((queued.has(id) && queued.get(id) !== sha) ||
        (receipt && (sha !== receipt.manifestSha256 || !m.members.includes(receipt.conversationKey)))) {
      complete = false;
      continue;
    }
    receipts.delete(id);
    for (const ref of archiveRefs(m)) roots.add(ref);
    if (adopt) {
      await cat.set("a:" + id, text);
      await cat.set("x:" + id, sha);
    }
  }
  return complete && !receipts.size;
}

// Only an unreadable named v1 archive can be isolated. Keep every row
// sharing its conversation, instance or upload transfer in the same group.
function related(items: CloudDeleteItem[]) {
  const groups = new Map<string, Set<CloudDeleteItem>>();
  const ids = (i: CloudDeleteItem) => [
    ...(i.archiveId ? ["a:" + i.archiveId] : []),
    ...[i.conversationKey, i.sessionKey, i.survivor, ...i.transfers.map(t => t.owner)].filter(Boolean).map(k => "s:" + k),
    ...i.transfers.flatMap(t => [t.from, t.to].map(path => JSON.stringify([t.thread, path]))),
  ];
  for (const item of items) {
    const keys = ids(item);
    const matches = new Set(keys.map(k => groups.get(k)).filter(g => g !== undefined));
    const group = matches.values().next().value ?? new Set<CloudDeleteItem>();
    for (const other of matches) if (group !== other) for (const row of other) {
      group.add(row);
      for (const key of ids(row)) groups.set(key, group);
    }
    group.add(item);
    for (const key of keys) groups.set(key, group);
  }
  return new Set(groups.values());
}

async function prepareLegacy(cat: Catalog, items: CloudDeleteItem[], failed: Map<number, string>) {
  // Above the cache budget, authenticate again against the same receipt on use.
  const cache = new Map<string, Awaited<ReturnType<typeof readLegacy>>>();
  let left = 32 << 20;
  for (const group of related(items)) {
    const checked = new Set<string>();
    for (const item of group) {
      const id = item.archiveId;
      if (!id || item.manifestKey !== manifestPath(cat, id) || checked.has(id)) continue;
      checked.add(id);
      if (await cat.get("x:" + id) !== null) continue;
      check(await cat.get("a:" + id) === null);
      try {
        const entry = await readLegacy(cat, id);
        const sha = hash(entry.text);
        for (const job of group) if (job.archiveId === id) {
          check(job.manifestSha256 === sha && (!job.sessionKey || entry.m.members.includes(job.sessionKey)));
        }
        left -= Buffer.byteLength(entry.text);
        if (left >= 0) cache.set(id, entry);
      } catch (error) {
        for (const row of group) failed.set(row.id, (error as Error).message);
        break;
      }
    }
  }
  return cache;
}

// Use the same partition as cloudDeleteQueueList. Only transfers without a receipt share a slot.
export function deleteChain(i: CloudDeleteItem) {
  const slot = i.archiveId ? "a:" + i.archiveId : i.transfers.length ? "t:" : "r:" + i.id;
  return JSON.stringify([i.targetScope || "id:" + i.targetId, i.ws, i.origin, slot]);
}

export async function markArchives(cat: Catalog, store: Store, items: CloudDeleteItem[], sweepAt?: number, cursor?: { next: number }, deferShared = false) {
  const { client, origin, ws } = cat;
  const { roots, receipts } = await verifyRoots(cat, store, sweepAt);
  for (const item of items) {
    assertDeleteTarget(item, client.target);
    check(item.ws === ws && item.origin === origin);
    if (item.archiveId) check(validId(item.archiveId) && (item.manifestKey === "a:" + item.archiveId ||
      item.manifestKey === manifestPath(cat, item.archiveId)));
  }
  const failed = new Map<number, string>();
  const named = items.some(i => i.archiveId && i.manifestKey === manifestPath(cat, i.archiveId));
  const prepared = named ? await prepareLegacy(cat, items, failed) : null;
  if (failed.size) {
    const blocked = new Map<string, string>();
    for (const item of items) {
      const key = deleteChain(item);
      const error = failed.get(item.id);
      if (error !== undefined) blocked.set(key, error);
      else if (blocked.has(key)) failed.set(item.id, blocked.get(key)!);
    }
    items = items.filter(i => !failed.has(i.id));
    if (!items.length) return failed;
  }
  const events: S3Tombstone[] = [];
  const byTag = new Map<string, CloudDeleteItem[]>();
  const byName = new Map<string, CloudDeleteItem[]>();
  const byId = new Map<string, CloudDeleteItem[]>();
  const legacy = new Set<string>();
  const changed = new Map<string, string>();
  const seen = new Set<string>();
  for (const item of items) {
    if (item.sessionKey) {
      const sessionTag = cat.fence.sessionTag(item.sessionKey, item.sessionCreatedAt);
      events.push({ sessionTag, archiveId: item.archiveId || null, deletedAt: item.createdAt });
      if (!byTag.has(sessionTag)) byTag.set(sessionTag, []);
      byTag.get(sessionTag)!.push(item);
      if (!byName.has(item.sessionKey)) byName.set(item.sessionKey, []);
      byName.get(item.sessionKey)!.push(item);
    }
    if (item.archiveId) {
      if (!byId.has(item.archiveId)) byId.set(item.archiveId, []);
      byId.get(item.archiveId)!.push(item);
    }
  }

  const visit = async (m: Manifest, text: string, old: boolean) => {
    const id = m.archiveId;
    check(validId(id) && !seen.has(id));
    seen.add(id);
    const refs = archiveRefs(m);
    const paths = new Set(refs.filter(k => cat.isArchivePath(k)));
    if (paths.size) checkLegacyPaths(m, cat.key, cat.base, paths);
    const receipt = receipts.get(id);
    const sha = hash(text);
    if (receipt) {
      check(m.members.includes(receipt.conversationKey));
      check(receipt.manifestSha256 === sha || await cat.get("u:" + id + ":" + receipt.manifestSha256) === "1");
      receipts.delete(id);
    }
    if (!items.length) {
      for (const path of paths) roots.add(path);
      return;
    }
    let tags = (await cat.get("m:" + id))?.split(" ") ?? [];
    check(!tags.length || (tags.length === m.members.length && tags.every(t => /^[0-9a-f]{64}$/.test(t))));
    const named = byId.get(id) ?? [];
    for (const i of named) {
      check(i.manifestSha256 && (sha === i.manifestSha256 || await cat.get("u:" + id + ":" + i.manifestSha256) === "1"));
      if (i.sessionKey && !m.members.includes(i.sessionKey)) check(sha !== i.manifestSha256);
    }
    const matchAndRewrite = async (chat?: string) => {
      const match = new Set(named.filter(i => !i.sessionKey || m.members.includes(i.sessionKey)));
      for (const i of match) if (i.sessionKey) {
        check(tags[m.members.indexOf(i.sessionKey)] === cat.fence.sessionTag(i.sessionKey, i.sessionCreatedAt));
      }
      for (const tag of tags) for (const i of byTag.get(tag) ?? []) match.add(i);
      if (match.size) return rewrite(cat, store, m, [...match], tags, sha, receipt, chat);
      if (chat !== undefined) await cat.set("m:" + id, tags.join(" "));
      return m;
    };
    const directWithdrawal = !tags.length && named.some(i => i.manifestSha256 === sha && withdraws(i, id, sha));
    let next: Manifest | null = m;
    if (directWithdrawal) next = null;
    else if (tags.length) next = await matchAndRewrite();
    else if (named.length || m.members.some(key => byName.has(key))) {
      const dir = await mkdtemp(join(tmpdir(), "archive-gc-"));
      try {
        const chat = join(dir, "chat.jsonl");
        await pipeline(Readable.from(verifiedChat(new ArchiveRead(cat, m))), createWriteStream(chat, { flags: "wx", mode: 0o600 }));
        tags = await chatTags(cat, m, chat);
        next = await matchAndRewrite(chat);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    if (next === m) {
      for (const path of paths) roots.add(path);
      return;
    }
    check(!receipt || next);
    if (old || paths.has(m.chatBlob.key)) {
      legacy.add(manifestPath(cat, id));
      if (old) await cat.set("x:" + id, sha);
      else check(await cat.get("x:" + id) === sha);
    }
    for (const ref of archiveRefs(m)) {
      if (cat.isArchivePath(ref)) legacy.add(ref);
      else await cat.release(ref);
    }
    if (next) {
      for (const ref of archiveRefs(next)) if (cat.isArchivePath(ref)) roots.add(ref);
      await cat.set("u:" + id + ":" + sha, "1");
      const body = JSON.stringify(next);
      await cat.set("a:" + id, body);
      changed.set(id, body);
    } else {
      if (directWithdrawal) await cat.set("x:" + id, sha);
      await cat.set("a:" + id, null);
      await cat.set("m:" + id, null);
    }
  };
  for await (const [key, text] of cat.scan("a:")) {
    const m = archiveManifest(cat, key, text);
    await visit(m, text, false);
  }
  for (const [id, jobs] of byId) {
    if (seen.has(id)) continue;
    const hidden = await cat.get("x:" + id);
    if (hidden !== null) {
      check(/^[0-9a-f]{64}$/.test(hidden));
      for (const item of jobs) check(hidden === item.manifestSha256 ||
        await cat.get("u:" + id + ":" + item.manifestSha256) === "1");
      continue;
    }
    if (jobs.every(i => i.manifestKey === "a:" + id)) continue; // already withdrawn
    const { m, text } = prepared?.get(id) ?? await readLegacy(cat, id);
    await visit(m, text, true);
  }
  for (const [id, r] of receipts) check(validId(id) && r.manifestKey === manifestPath(cat, id));
  if (!items.length) {
    if (await cat.get("v:pending") !== "1") return;
    const complete = await proveLegacy(cat, store, receipts, roots, true, cursor);
    if (!complete) return;
    for await (const [mark] of cat.scan("w:")) {
      const key = mark.slice(2);
      if (!roots.has(key)) await cat.retireLegacy(key);
      await cat.set(mark, null);
    }
    await cat.set("v:pending", null);
    return;
  }
  for (const item of items) {
    if (item.manifestKey && item.manifestKey !== "a:" + item.archiveId) check(await cat.get("x:" + item.archiveId));
    for (const key of item.candidates ?? []) {
      check(item.targetScope && cat.isArchivePath(key));
      if (!cat.sharedLegacy(key)) {
        const id = key.slice((cat.base + "/conv/").length).split("/")[0];
        check(item.archiveId === id && await cat.get("x:" + id));
      }
      legacy.add(key);
    }
  }
  const shared = new Set<string>();
  for (const key of legacy) if (!roots.has(key)) {
    if (cat.sharedLegacy(key)) shared.add(key);
    else await cat.retireLegacy(key);
  }
  if (shared.size) {
    const complete = !deferShared && await proveLegacy(cat, store, receipts, roots, false);
    for (const key of shared) if (!roots.has(key)) {
      if (complete) await cat.retireLegacy(key);
      else {
        await cat.set("w:" + key, "1");
        await cat.set("v:pending", "1");
      }
    }
  }
  await cat.commit(events, Math.min(...items.map((i) => i.createdAt)));
  // If the process stops after the CAS, the signed u: record lets a survivor
  // use its previous receipt until the next successful local update.
  for (const [id, body] of changed) {
    const m: Manifest = JSON.parse(body);
    const r = store.cloudReceipts(m.conversationKey).find((r) => {
      if (r.archiveId !== id) return false;
      const binding = receiptTargetScope(store, r);
      return binding ? binding === deleteTargetScope(client.target) : r.targetId === client.target.id;
    });
    if (r) store.putCloudReceiptIf({ ...r, manifestKey: "a:" + id, manifestSha256: hash(body), maxN: m.maxEntryNByThread },
      (c) => c.evicted || (r.touchedAt !== null && c.members.length > 0), deleteTargetScope(client.target));
  }
  return failed;
}
