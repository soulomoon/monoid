// Two logs share a thread but neither one's attachment corrections follow its message numbers.
// The station's memory documents are shared with the Pion core. Only unfinished work has a pending key.
import type { AccountDb } from "../db/account.ts";
import { equal, get, isObject } from "../util.ts";

export type Revisions = [number, number];
export const prefix = "memory\nattachmentPending/";
/// The first kind after every pending one (keyset paging of a station's pending reads).
export const prefixEnd = "memory\nattachmentPending0";
export const pending = (id: number) => prefix + id;
export const applied = (id: number) => `memory\nattachmentRevision/${id}`;
export const logs = ["entry", "letter"] as const;
export type Log = 0 | 1;
const count = (n: unknown): number => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
const pair = (v: unknown): Revisions => [count(get(v, 0)), count(get(v, 1))];
export const versions = (view: unknown): Revisions => [count(get(view, "entryRevision")), count(get(view, "letterRevision"))];
export const any = ([e, l]: Revisions) => e > 0 || l > 0;
export const done = (db: AccountDb, station: string, id: number) => pair(db.stationDoc(station, applied(id)));
export const goal = (db: AccountDb, station: string, id: number) => pair(db.stationDoc(station, pending(id)));

// The event cursor can advance before the summary arrives. A zero pair means to read it on resume.
export function check(db: AccountDb, station: string, id: number): void {
  db.putStationDoc(station, pending(id), [0, 0], null, null);
}

export function remember(db: AccountDb, station: string, id: number, view: unknown, checked = false): Revisions | undefined {
  const prior = db.stationDoc(station, pending(id));
  const was = pair(prior);
  if (!checked && prior !== undefined && !any(was)) return;
  // A list can have advanced the target while a single-thread summary was out. The stored
  // summary preserves the higher versions, even across a restart with just a zero pair.
  const target = versions(checked ? db.thread(station, id) ?? view : view);
  const have = done(db, station, id);
  for (const log of [0, 1] as const) target[log] = Math.max(target[log], was[log]);
  if (target[0] <= have[0] && target[1] <= have[1]) {
    if (prior !== undefined) db.dropStationDoc(station, pending(id), null);
    return;
  }
  if (target[0] !== was[0] || target[1] !== was[1]) db.putStationDoc(station, pending(id), target, null, null);
  return target;
}

function file(value: unknown): boolean {
  return isObject(value) && typeof value.name === "string" && typeof value.path === "string" &&
    typeof value.size === "number" && Number.isSafeInteger(value.size) && value.size >= 0;
}

export const limit = 8;
export function page(answer: unknown, id: number, log: Log, after: number) {
  const rows = get(answer, log === 0 ? "entries" : "letters");
  const through = count(get(answer, "revisedThrough"));
  const last = get(answer, "last");
  if (!Array.isArray(rows) || typeof last !== "number" || !Number.isSafeInteger(last) || last < 0) return;
  // A handover can roll back a row after the station recorded its correction.
  // Those revisions count against the page limit but never say to delete a local row.
  const missing = get(answer, "revisedMissing");
  if (missing !== undefined && !count(missing)) return;
  const scanned = rows.length + count(missing);
  if (!scanned || scanned > limit || scanned > through - after) return;
  const items: [number, unknown][] = [];
  const seen = new Set<number>();
  for (const row of rows) {
    const n = count(get(row, "n"));
    if (!isObject(row) || row.thread !== id || !n || n > last || seen.has(n) ||
        (row.kind !== "message" && !(log === 0 && row.kind === "edit" && count(row.target) > 0 && count(row.target) < n)) ||
        typeof row.author !== "string" || typeof row.authorKind !== "string" || typeof row.at !== "number" ||
        (row.text !== null && typeof row.text !== "string") || !Array.isArray(row.attachments) || !row.attachments.every(file)) return;
    seen.add(n);
    items.push([n, row]);
  }
  return { items, through, last };
}

// Match the station's public Attachment. Never copy preview sources or local markers.
function publicFile(value: unknown) {
  const shown: Record<string, unknown> = { name: get(value, "name"), path: get(value, "path"), size: get(value, "size") };
  const thumbhash = get(value, "thumbhash");
  if (typeof thumbhash === "string") shown.thumbhash = thumbhash;
  for (const key of ["width", "height", "duration", "frames"]) {
    const field = get(value, key);
    if (typeof field === "number") shown[key] = field;
  }
  return shown;
}

// A merged message retains its original seq, even after a file-only edit with no
// editedAt. Only the last log item can prove which version supplies its attachments.
// A correction page can see a later edit than the summary. Both tails must
// agree. A live push has no page and can only use the held tail.
export function tail(view: unknown, items: [number, unknown][], pageLast?: number) {
  const last = count(get(view, "last"));
  const seq = count(get(get(view, "lastMessage"), "seq"));
  if (!seq || seq > last) return;
  let relevant = false;
  for (const [n, item] of items) {
    if (!isObject(item) || item.thread !== get(view, "id")) continue;
    const original = item.kind === "message" && n === seq;
    const edit = item.kind === "edit" && item.target === seq && n > seq;
    if (!original && !edit) continue;
    relevant = true;
    if (n !== last || (pageLast !== undefined && n !== pageLast)) continue;
    if (!Array.isArray(item.attachments) || !item.attachments.every(file)) continue;
    return { last, seq, attachments: item.attachments.map(publicFile), revision: get(view, "entryRevision") };
  }
  return relevant ? "merged" as const : undefined;
}

// Called only after validating the complete page. The row changes, originals and cursor share a write.
export function apply(db: AccountDb, station: string, id: number, log: Log, items: [number, unknown][] | null, through: number, pageLast = 0) {
  let needSummary = false;
  db.fromStation(station, () => db.batch(() => {
    // null fences history already in flight for a cache with no local rows.
    // An explicitly empty page only advances its cursor.
    if (items === null || items.length) db.reviseHeld(logs[log], station, String(id), items ?? []);
    const have = done(db, station, id);
    have[log] = through;
    db.putStationDoc(station, applied(id), have, null, null);
    const target = goal(db, station, id);
    if (log === 0 && items?.length && through >= target[0]) {
      const view = db.thread(station, id);
      const known = versions(view)[0];
      const files = through >= known ? tail(view, items, pageLast) : undefined;
      if (files === "merged") needSummary = through > known;
      else if (files && (through > known || !equal(view.lastMessage.attachments, files.attachments))) {
        const lastMessage = { ...view.lastMessage, attachments: files.attachments };
        db.putThread(station, { ...view, lastMessage, entryRevision: through });
      }
    }
    // The cursor must not outlive the obligation to read the merged summary.
    // That read restores both targets, including any unfinished letters.
    if (needSummary) check(db, station, id);
    else if (target[0] <= have[0] && target[1] <= have[1]) db.dropStationDoc(station, pending(id), null);
  }));
  return needSummary;
}
