// The console's first page and its lists read here a page at a time (api.ts `GET /v1/admin/overview`, the lists'
// `?limit=`), and one user's or workspace's page by itself: what client/core-ts/src/views/admin.ts makes of the whole
// lists (`overview`, `list`, `user`, `workspace`), worked out in SQLite. Each list is one row an entity (an account or
// an email given rights, a workspace, a code) with what its filters look at (`f_*`) and its sort's key (`k*`: the
// core's order, then the whole list's own order for what it ties); a list's counts are one aggregate, its page what
// comes after the cursor's key in that order, to its limit, and only the page's rows are read whole (DirectoryAdmin
// `adminUsers`, `adminWorkspaces`, `inviteCodes` of their ids). A search, and the sort by name (both by JavaScript's
// lower case and its order of strings, which SQLite's are not), read the rows' words and key one row an entity and do
// the rest here. Each filter, sort and search is views/admin.ts's, held to it by test/admin-scale.test.ts: a change
// there is made here too.
import { isAdmin, redactInviteCode } from "../admin";
import { b64url, nowSeconds } from "../auth";
import type { AdminPending, AdminUser, AdminWorkspace, InviteCodeView } from "../types";
import type { DirectoryAdmin } from "./admin";
import type { DirectoryDb } from "./db";
import { COUNTED } from "./referrals";
import { emailLowers, workspaceLatestSeen } from "./schema";
import { FEEDBACK_LISTED, PLANS, fail, type Row } from "./types";

const DAY = 86_400;
/** The words of a search, split as the core splits them (client/core-ts/src/whitespace.ts: Unicode's White_Space). */
const splitWhitespace = (s: string) => s.split(/\p{White_Space}+/u).filter((w) => w !== "");
/** The most rows a page holds. */
export const PAGE_MOST = 200;

/** A page asked for: its size, where the one before ended (`cursor`), the words looked for, its filter and sort. */
export type PageAsk = { limit: number; cursor: string | null; q: string; filter: string | null; sort: string | null };

/** What a page of a list says besides its rows: how many there are at all (`all`), found (`total`, by its words and
 * filter), each filter's count by its words, the filter and sort it took, and where the next page begins. */
export type PageOf<K extends string, T> = { [key in K]: T[] } & {
  now: number; all: number; total: number; counts: Record<string, number>; filter: string; sort: string; next_cursor: string | null; has_more: boolean;
};

export type AdminOverview = {
  now: number;
  users: { total: number; active7d: number; new7d: number; stuck: number };
  workspaces: { total: number; active7d: number; bare: number };
  stations: { total: number; active24h: number; stale7d: number; outdated: number; newest_version: string | null };
  invite_codes: { expiring3d: number };
  feedback: { fresh: number; replied: number };
  /** The last twelve weeks, oldest first: accounts made in (start, end]. */
  weeks: { start: number; end: number; count: number }[];
  /** The first time after `now` a count by the clock above holds otherwise (a code expiring or coming within three
   * days of it, someone or a workspace's machines a week since seen or made, a station a day or a week since seen, an
   * account made into the week before):
   * the page read again then. null: none will. */
  next_expiry: number | null;
};

// ── as views/admin.ts compares versions ─────────────────────────────────

function versionKey(v: string): number[] {
  const out: number[] = [];
  for (const p of v.split(/[.\-+]/)) {
    if (!/^[0-9]+$/.test(p)) break;
    out.push(Number(p));
  }
  return out.length === 3 && out[0] === 0 ? [out[2]!] : out;
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

// ── keys, cursors and pages ─────────────────────────────────────────────

/** A row's place in its list's order: compared a part at a time (numbers as numbers, words as JavaScript orders them). */
type Key = (number | string)[];

function compareKey(a: Key, b: Key): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Where a page ended: its last row's key (an account's id, an email's or a code's row number at most: never a code). */
const cursorOf = (key: Key) => b64url(new TextEncoder().encode(JSON.stringify(key)));

/** A key's parts as a cursor says them: a number, a word, or (`t`) an account's id or an email's row by the part
 * before it (`p`: 0 an account, 1 an email given rights). */
type Shape = ("n" | "s" | "p" | "t")[];

/** The most a cursor may be (api.ts refuses longer), and a word in it: a name of 64@190 characters said in JSON (each
 * a control character written as six). */
export const CURSOR_MOST = 4096;
const WORD_MOST = 512;

function keyOfCursor(cursor: string | null, shape: Shape): Key | null {
  if (cursor === null) return null;
  let key: unknown;
  try {
    if (!new RegExp(`^[A-Za-z0-9_-]{1,${CURSOR_MOST}}$`).test(cursor)) throw new Error("cursor");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
    key = JSON.parse(text);
  } catch {
    return fail(400, "invalid_cursor");
  }
  const number = (k: unknown) => typeof k === "number" && Number.isFinite(k);
  const ok = Array.isArray(key) && key.length === shape.length && shape.every((part, i) => {
    const k = (key as unknown[])[i];
    if (part === "n") return number(k);
    if (part === "s") return typeof k === "string" && k.length <= WORD_MOST;
    if (part === "p") return k === 0 || k === 1;
    // (an account's id after 0, an email's row after 1)
    return (key as unknown[])[i - 1] === 0 ? typeof k === "string" && k.length <= WORD_MOST : Number.isSafeInteger(k);
  });
  if (!ok) fail(400, "invalid_cursor");
  return key as Key;
}

/** `limit` rows after `from` of rows in their order (each with its key). */
function after<T>(rows: { key: Key; row: T }[], from: Key | null, limit: number): { page: { key: Key; row: T }[]; more: boolean } {
  rows.sort((a, b) => compareKey(a.key, b.key));
  let start = 0;
  if (from !== null) {
    let [lo, hi] = [0, rows.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareKey(rows[mid]!.key, from) <= 0) lo = mid + 1;
      else hi = mid;
    }
    start = lo;
  }
  return { page: rows.slice(start, start + limit), more: start + limit < rows.length };
}

/** A key's parts in SQL, compared with the cursor's (`k0`, `k1`, … from parameter `at` on) and ordered by. */
const keyCols = (n: number) => Array.from({ length: n }, (_, i) => `k${i}`).join(", ");
const seek = (n: number) => `(${keyCols(n)}) > (${Array.from({ length: n }, () => "?").join(", ")})`;

/** One list's own: its filters (each a column of its rows), its sorts (the key of each, or null: its key here), and
 * what each sort's cursor holds. */
type Kind = { filters: readonly string[]; sorts: Record<string, string[] | null>; shapes: Record<string, Shape> };

/** What a list's page says: its counts, the filter and sort taken, its rows' keys, where the next begins. */
type Paged<T> = { rows: T[]; all: number; total: number; counts: Record<string, number>; filter: string; sort: string; next: string | null };

const created0 = "(CASE WHEN created > 0 THEN created ELSE 0 END)";
const flagCols = (filters: readonly string[]) => filters.map((f) => `COALESCE(SUM(f_${f}), 0) AS c_${f}`).join(", ");

// ── the lists' rows ─────────────────────────────────────────────────────

const USERS: Kind = {
  filters: ["all", "active", "new", "stuck", "dormant", "creators", "beta", "blocked", "pending"],
  sorts: {
    seen: ["-(CASE WHEN seen > 0 THEN seen ELSE 0 END)", `-${created0}`, "p", "t"],
    created: [`-${created0}`, "p", "t"],
    workspaces: ["-nws", `-${created0}`, "p", "t"],
    name: null,
  },
  shapes: { seen: ["n", "n", "p", "t"], created: ["n", "p", "t"], workspaces: ["n", "n", "p", "t"], name: ["s", "n", "p", "t"] },
};
const WORKSPACES: Kind = {
  filters: ["all", "bare", "stale", "outdated", "invited", "full", "hub"],
  sorts: { active: ["-COALESCE(latest, 0)", `-${created0}`, "t"], created: [`-${created0}`, "t"], members: ["-members", `-${created0}`, "t"], name: null },
  shapes: { active: ["n", "n", "s"], created: ["n", "s"], members: ["n", "n", "s"], name: ["s", "n", "s"] },
};
const CODES: Kind = { filters: ["all", "open", "used", "expired", "revoked"], sorts: { created: [`-${created0}`, "code"] }, shapes: { created: ["n", "n"] } };

/**
 * Every account (`p` 0, `t` its id, the whole list's order: newest first, then by id) and every email given rights
 * (`p` 1, `t` its row: newest first, then as added), with what the users' filters look at (views/admin.ts `userKind`)
 * and, for a search, the names of its workspaces. the first parameter the admin's accounts (JSON).
 */
function userRows(now: number, words: boolean): string {
  return `SELECT *,
      1 AS f_all,
      (p = 0 AND seen > 0 AND ${now} - seen < ${7 * DAY}) AS f_active,
      (p = 0 AND created > 0 AND ${now} - created < ${7 * DAY}) AS f_new,
      (p = 0 AND NOT admin AND admitted IS NULL AND nws = 0) AS f_stuck,
      (p = 0 AND (seen IS NULL OR seen <= 0 OR ${now} - seen > ${30 * DAY})) AS f_dormant,
      (CASE WHEN p = 1 THEN pmc ELSE (admin OR admitted IN ('code', 'granted', 'referral') OR (admitted IS NULL AND nws > 0)) END) AS f_creators,
      beta AS f_beta,
      (p = 0 AND blocked) AS f_blocked,
      (p = 1) AS f_pending
    FROM (
      SELECT 0 AS p, u.sub AS t, u.sub, u.name, u.email, u.created_at AS created, u.last_seen AS seen, COALESCE(ws.n, 0) AS nws,
        (u.sub IN (SELECT value FROM json_each(?))) AS admin, u.admitted, (COALESCE(u.beta, 0) <> 0) AS beta, (COALESCE(u.blocked, 0) <> 0) AS blocked, 0 AS pmc
        ${words ? ", (SELECT group_concat(name, char(31)) FROM (SELECT w.name FROM members m JOIN workspaces w ON w.id = m.workspace WHERE m.sub = u.sub ORDER BY w.created_at)) AS wsnames" : ""}
      FROM users u LEFT JOIN (SELECT m.sub, COUNT(*) AS n FROM members m JOIN workspaces w ON w.id = m.workspace GROUP BY m.sub) ws ON ws.sub = u.sub
      UNION ALL
      SELECT 1, pe.rowid, '', '', pe.email, pe.added_at, NULL, 0, 0, NULL, (COALESCE(pe.beta, 0) <> 0), 0, (COALESCE(pe.may_create, 0) <> 0)${words ? ", NULL" : ""}
      FROM pending pe WHERE pe.email <> ''
    )`;
}

/**
 * Every workspace (`t` its id; the whole list's order: newest first, then by id) with what the workspaces' filters look
 * at (views/admin.ts `workspaceKind`): its machines (whole stations and rigs), when one was last seen, whether one runs
 * a version older than the newest (the second parameter, those versions), its members, open invitations, and the people it may hold
 * (caps.ts `workspaceCapsOf` of its creator's plan; the first parameter the admin's accounts); for a search, its words.
 */
function workspaceRows(now: number, words: boolean): string {
  const [free, standard] = [PLANS.free.members, PLANS.standard.members];
  return `SELECT *,
      1 AS f_all,
      (machines = 0) AS f_bare,
      (machines > 0 AND (latest IS NULL OR ${now} - latest > ${7 * DAY})) AS f_stale,
      old AS f_outdated,
      (invited > 0) AS f_invited,
      (seats >= 0 AND members >= seats) AS f_full,
      hub AS f_hub
    FROM (
      SELECT w.id AS t, w.name, w.created_at AS created, COALESCE(mc.n, 0) AS machines, mc.latest, COALESCE(mc.old, 0) AS old, COALESCE(mm.n, 0) AS members,
        COALESCE(iv.n, 0) AS invited, (COALESCE(w.hub_enabled, 0) <> 0) AS hub, u.sub AS csub, u.name AS cname, u.email AS cemail,
        CASE WHEN w.max_members IS NOT NULL AND w.max_stations IS NOT NULL THEN w.max_members
          WHEN u.sub IS NULL THEN ${Math.min(standard, free)}
          WHEN u.sub IN (SELECT value FROM json_each(?)) THEN ${PLANS.admin.members}
          WHEN COALESCE(u.beta, 0) <> 0 THEN ${PLANS.beta.members}
          WHEN u.admitted IN ('code', 'granted', 'referral') OR (u.admitted IS NULL AND EXISTS (SELECT 1 FROM members mx WHERE mx.sub = u.sub)) THEN ${standard}
          ELSE MIN(${standard}, ${free} + COALESCE(rf.n, 0)) END AS seats
        ${words ? `,
        (SELECT group_concat(x, '') FROM (SELECT ' ' || COALESCE(mu.name, '') || ' ' || COALESCE(mu.email, '') AS x FROM members m2 LEFT JOIN users mu ON mu.sub = m2.sub WHERE m2.workspace = w.id ORDER BY m2.added_at)) AS mtext,
        (SELECT group_concat(x, '') FROM (SELECT ' ' || s2.name || ' ' || s2.station AS x FROM station_members s2 WHERE s2.workspace = w.id AND s2.rig IS NULL ORDER BY s2.enrolled_at, s2.rowid)) AS stext,
        (SELECT group_concat(x, '') FROM (SELECT ' ' || r2.name || ' ' || r2.station || ' ' || COALESCE(ou.name, '') || ' ' || COALESCE(ou.email, '') AS x FROM station_members r2 LEFT JOIN users ou ON ou.sub = r2.enrolled_by WHERE r2.workspace = w.id AND r2.rig = 1 ORDER BY r2.enrolled_at, r2.rowid)) AS rtext` : ""}
      FROM workspaces w LEFT JOIN users u ON u.sub = w.created_by
      LEFT JOIN (SELECT sm.workspace AS ws, COUNT(*) AS n, MAX(CASE WHEN s.last_seen > 0 THEN s.last_seen END) AS latest,
          MAX(CASE WHEN s.version IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END) AS old
        FROM station_members sm LEFT JOIN stations s ON s.id = sm.station WHERE sm.rig IS NULL OR sm.rig = 1 GROUP BY sm.workspace) mc ON mc.ws = w.id
      LEFT JOIN (SELECT workspace AS ws, COUNT(*) AS n FROM members GROUP BY workspace) mm ON mm.ws = w.id
      LEFT JOIN (SELECT workspace AS ws, COUNT(*) AS n FROM invitations WHERE expires_at > ${now} GROUP BY workspace) iv ON iv.ws = w.id
      LEFT JOIN (SELECT c.sub, COUNT(*) AS n FROM (${COUNTED}) c JOIN users ru ON ru.sub = c.sub WHERE ru.referral_revoked IS NULL GROUP BY c.sub) rf ON rf.sub = u.sub
    )`;
}

/** Every code (`r` its row), in the whole list's order (newest first, then by code), by its state (views/admin.ts `codeState`). */
function codeRows(now: number): string {
  return `SELECT *,
      1 AS f_all, (state = 'open') AS f_open, (state = 'used') AS f_used, (state = 'expired') AS f_expired, (state = 'revoked') AS f_revoked
    FROM (
      SELECT c.rowid AS r, c.code, c.note, c.created_at AS created, c.expires_at AS exp, u.sub AS usub, u.name AS uname, u.email AS uemail, w.id AS wid, w.name AS wname,
        CASE WHEN COALESCE(c.used_at, 0) > 0 OR u.sub IS NOT NULL THEN 'used' WHEN COALESCE(c.revoked_at, 0) > 0 THEN 'revoked'
          WHEN c.expires_at > 0 AND c.expires_at <= ${now} THEN 'expired' ELSE 'open' END AS state
      FROM invite_codes c LEFT JOIN users u ON u.sub = c.used_by LEFT JOIN workspaces w ON w.id = c.workspace
    )`;
}

// ── a page by its sort's index ──────────────────────────────────────────
// Where nothing is searched and a list is sorted as an index keeps it (users by when seen or made, workspaces and
// codes by when made), a page is read along that index from the cursor's key, to its limit, each filter a condition
// of the row there (what the lists' rows above say of it, said of one row): a page reads as many rows as it holds,
// however many there are. A cursor is sought as ranges of the index read one after another (the rest of its second,
// then before it), each in the index's order to what the page still wants: an OR of them SQLite would read as several
// and sort, and a range with a condition on its later columns would read past what it keeps. (A row made at no time, `created_at` 0 or less, is not one there is.)

/** A query and its parameters. */
export type Query = [string, SqlStorageValue[]];

const DAYS = (n: number) => n * DAY;
/** A time `by` after `at`, if there is one. */
const plus = (at: number | null, by: number) => (at === null ? null : at + by);
/** The first of `times` after `now` (null: none): when what a page counts by the clock next holds otherwise (`next_expiry`). */
const earliest = (times: (number | null)[], now: number) => times.reduce<number | null>((min, t) => (t !== null && t > now && (min === null || t < min) ? t : min), null);
/** An account in a workspace (views/admin.ts: its `workspaces`). */
const MEMBER = "SELECT 1 FROM members m JOIN workspaces mw ON mw.id = m.workspace WHERE m.sub = u.sub";

/** The users' filters said of an account (`u`) and of an email given rights (`pe`); null where none is one. */
function userWhere(filter: string, now: number, admins: string): { users: Query | null; pending: Query | null } {
  const users: Record<string, Query | null> = {
    all: ["1", []],
    // (one lower bound each, which SQLite seeks to: of two, it may take 0)
    active: [`u.last_seen > ${Math.max(0, now - DAYS(7))}`, []],
    new: [`u.created_at > ${Math.max(0, now - DAYS(7))}`, []],
    stuck: [`u.sub NOT IN (SELECT value FROM json_each(?)) AND u.admitted IS NULL AND NOT EXISTS (${MEMBER})`, [admins]],
    dormant: [`(u.last_seen IS NULL OR u.last_seen <= 0 OR u.last_seen < ${now - DAYS(30)})`, []],
    creators: [`(u.sub IN (SELECT value FROM json_each(?)) OR u.admitted IN ('code', 'granted', 'referral') OR (u.admitted IS NULL AND EXISTS (${MEMBER})))`, [admins]],
    beta: ["COALESCE(u.beta, 0) <> 0", []],
    blocked: ["COALESCE(u.blocked, 0) <> 0", []],
    pending: null,
  };
  const pending: Record<string, Query | null> = {
    all: ["1", []], pending: ["1", []], creators: ["COALESCE(pe.may_create, 0) <> 0", []], beta: ["COALESCE(pe.beta, 0) <> 0", []],
  };
  return { users: users[filter] ?? null, pending: pending[filter] ?? null };
}

/**
 * Accounts last seen (`last_seen` > 0), by when, from the cursor's (`at`: when seen, made, the account's id): those of
 * the same second and made then after its id, then those of the same second made before, then those seen before, each
 * a range of the index read in its order.
 */
export function usersBySeen(where: Query, since: number, before: number | null, at: [number, number, string] | null, limit: number): Query[] {
  // (seen after `since`, the one lower bound of the index's range: 0, or a week ago for those active; and before
  // `before`, its one upper bound, for those dormant: a month ago)
  const read = (seek: string, args: SqlStorageValue[]): Query => [`SELECT 0 AS p, u.sub AS t, u.sub, u.email, u.created_at AS created, u.last_seen AS seen FROM users u INDEXED BY users_by_seen
    WHERE u.last_seen > ? AND (${where[0]})${seek} ORDER BY u.last_seen DESC, u.created_at DESC, u.sub LIMIT ?`, [Math.max(0, since), ...where[1], ...args, limit]];
  if (at === null) return [before === null ? read("", []) : read(" AND u.last_seen < ?", [before])];
  // (a cursor at or past the upper bound: from the bound on; one within it, its ranges all within it)
  if (before !== null && at[0] >= before) return [read(" AND u.last_seen < ?", [before])];
  return [
    read(" AND u.last_seen = ? AND u.created_at = ? AND u.sub > ?", [at[0], at[1], at[2]]),
    read(" AND u.last_seen = ? AND u.created_at < ?", [at[0], at[1]]),
    read(" AND u.last_seen < ?", [at[0]]),
  ];
}

/** Accounts by when made (`unseen`: those never seen alone, along their own index), from the cursor's (`at`: when
 * made, 0 and the account's id, or 1: after every account made then). */
export function usersByMade(where: Query, unseen: boolean, at: [number, number, number | string] | null, limit: number): Query[] {
  const read = (seek: string, args: SqlStorageValue[]): Query => [`SELECT 0 AS p, u.sub AS t, u.sub, u.email, u.created_at AS created, u.last_seen AS seen
    FROM users u INDEXED BY ${unseen ? "users_unseen_by_created" : "users_by_created"}
    WHERE ${unseen ? "(u.last_seen IS NULL OR u.last_seen <= 0) AND " : ""}(${where[0]})${seek} ORDER BY u.created_at DESC, u.sub LIMIT ?`, [...where[1], ...args, limit]];
  if (at === null) return [read("", [])];
  return [...(at[1] === 0 ? [read(" AND u.created_at = ? AND u.sub > ?", [at[0], at[2]])] : []), read(" AND u.created_at < ?", [at[0]])];
}

/** Emails given rights by when, from the cursor's (`at`: when, 0: those then and after, or 1 and its row). */
export function pendingByMade(where: Query, at: [number, number, number | string] | null, limit: number): Query[] {
  const read = (seek: string, args: SqlStorageValue[]): Query => [`SELECT 1 AS p, pe.rowid AS t, '' AS sub, pe.email, pe.added_at AS created, NULL AS seen, pe.beta, pe.may_create FROM pending pe INDEXED BY pending_by_added
    WHERE pe.email <> '' AND (${where[0]})${seek} ORDER BY pe.added_at DESC, pe.rowid LIMIT ?`, [...where[1], ...args, limit]];
  if (at === null) return [read("", [])];
  return [at[1] === 0 ? read(" AND pe.added_at = ?", [at[0]]) : read(" AND pe.added_at = ? AND pe.rowid > ?", [at[0], at[2]]), read(" AND pe.added_at < ?", [at[0]])];
}

/** A machine of a workspace (`w`): a whole station or a rig of it. */
const MACHINE = "SELECT 1 FROM station_members sm LEFT JOIN stations s ON s.id = sm.station WHERE sm.workspace = w.id AND (sm.rig IS NULL OR sm.rig = 1)";

/** The workspaces' filters said of one workspace (`w`, its creator `u`). */
function workspaceWhere(filter: string, now: number, admins: string, older: string): Query {
  const [free, standard] = [PLANS.free.members, PLANS.standard.members];
  const steps = `CASE WHEN u.referral_revoked IS NULL THEN (SELECT COUNT(*) FROM referrals r WHERE r.activated_at IS NOT NULL AND r.inviter_sub = u.sub)
    + (SELECT COUNT(*) FROM referrals r WHERE r.activated_at IS NOT NULL AND r.invitee_sub = u.sub) ELSE 0 END`;
  const seats = `(CASE WHEN w.max_members IS NOT NULL AND w.max_stations IS NOT NULL THEN w.max_members
    WHEN u.sub IS NULL THEN ${Math.min(standard, free)}
    WHEN u.sub IN (SELECT value FROM json_each(?)) THEN ${PLANS.admin.members}
    WHEN COALESCE(u.beta, 0) <> 0 THEN ${PLANS.beta.members}
    WHEN u.admitted IN ('code', 'granted', 'referral') OR (u.admitted IS NULL AND EXISTS (SELECT 1 FROM members mx WHERE mx.sub = u.sub)) THEN ${standard}
    ELSE MIN(${standard}, ${free} + ${steps}) END)`;
  const where: Record<string, Query> = {
    all: ["1", []],
    bare: [`NOT EXISTS (${MACHINE})`, []],
    stale: [`EXISTS (${MACHINE}) AND NOT EXISTS (${MACHINE} AND s.last_seen > 0 AND s.last_seen >= ${now - DAYS(7)})`, []],
    outdated: [`EXISTS (${MACHINE} AND s.version IN (SELECT value FROM json_each(?)))`, [older]],
    invited: [`EXISTS (SELECT 1 FROM invitations i WHERE i.workspace = w.id AND i.expires_at > ${now})`, []],
    full: [`${seats} >= 0 AND (SELECT COUNT(*) FROM members mm WHERE mm.workspace = w.id) >= ${seats}`, [admins, admins]],
    hub: ["COALESCE(w.hub_enabled, 0) <> 0", []],
  };
  return where[filter]!;
}

/** Workspaces by when made, from the cursor's (`at`: when made, its id). */
export function workspacesByMade(where: Query, at: [number, string] | null, limit: number): Query[] {
  const read = (seek: string, args: SqlStorageValue[]): Query => [`SELECT w.id AS t, w.created_at AS created FROM workspaces w INDEXED BY workspaces_by_created LEFT JOIN users u ON u.sub = w.created_by
    WHERE (${where[0]})${seek} ORDER BY w.created_at DESC, w.id LIMIT ?`, [...where[1], ...args, limit]];
  if (at === null) return [read("", [])];
  return [read(" AND w.created_at = ? AND w.id > ?", [at[0], at[1]]), read(" AND w.created_at < ?", [at[0]])];
}

/**
 * Workspaces whose machines were seen (`latest_seen` > 0, schema.ts), by when last, from the cursor's (`at`: when seen,
 * made, its id): those of the same second made then after its id, then those of the same second made before, then
 * those seen before, each a range of the index read in its order (as usersBySeen; `since` its lower bound, `before` its
 * upper: a week ago, for those stale). The index holds those seen alone, so `> 0` is said too, after the bound it
 * seeks to: SQLite seeks to the first of two.
 */
export function workspacesByActive(where: Query, since: number, before: number | null, at: [number, number, string] | null, limit: number): Query[] {
  const read = (seek: string, args: SqlStorageValue[]): Query => [`SELECT w.id AS t, w.created_at AS created, w.latest_seen AS latest FROM workspaces w INDEXED BY workspaces_by_active LEFT JOIN users u ON u.sub = w.created_by
    WHERE w.latest_seen > ? AND w.latest_seen > 0 AND (${where[0]})${seek} ORDER BY w.latest_seen DESC, w.created_at DESC, w.id LIMIT ?`, [Math.max(0, since), ...where[1], ...args, limit]];
  if (at === null) return [before === null ? read("", []) : read(" AND w.latest_seen < ?", [before])];
  if (before !== null && at[0] >= before) return [read(" AND w.latest_seen < ?", [before])];
  return [
    read(" AND w.latest_seen = ? AND w.created_at = ? AND w.id > ?", [at[0], at[1], at[2]]),
    read(" AND w.latest_seen = ? AND w.created_at < ?", [at[0], at[1]]),
    read(" AND w.latest_seen < ?", [at[0]]),
  ];
}

/** Workspaces none of whose machines was seen (`latest_seen` 0: none, or none seen), by when made, from the cursor's
 * (`at`: when made, its id). */
export function workspacesUnseenByMade(where: Query, at: [number, string] | null, limit: number): Query[] {
  const read = (seek: string, args: SqlStorageValue[]): Query => [`SELECT w.id AS t, w.created_at AS created, NULL AS latest FROM workspaces w INDEXED BY workspaces_unseen_by_created LEFT JOIN users u ON u.sub = w.created_by
    WHERE w.latest_seen = 0 AND (${where[0]})${seek} ORDER BY w.created_at DESC, w.id LIMIT ?`, [...where[1], ...args, limit]];
  if (at === null) return [read("", [])];
  return [read(" AND w.created_at = ? AND w.id > ?", [at[0], at[1]]), read(" AND w.created_at < ?", [at[0]])];
}

/** The codes' filters said of one code (`c`): its state (views/admin.ts `codeState`). */
function codeWhere(filter: string, now: number): Query {
  const used = "(COALESCE(c.used_at, 0) > 0 OR EXISTS (SELECT 1 FROM users cu WHERE cu.sub = c.used_by))";
  const revoked = "COALESCE(c.revoked_at, 0) > 0";
  const expired = `(c.expires_at > 0 AND c.expires_at <= ${now})`;
  const where: Record<string, string> = {
    all: "1", used, revoked: `NOT ${used} AND ${revoked}`, expired: `NOT ${used} AND NOT ${revoked} AND ${expired}`, open: `NOT ${used} AND NOT ${revoked} AND NOT ${expired}`,
  };
  return [where[filter]!, []];
}

/** Codes by when made, from the cursor's (`at`: when made and the code, or when made alone: from those then on). */
export function codesByMade(where: Query, at: [number, string] | [number] | null, limit: number): Query[] {
  const read = (seek: string, args: SqlStorageValue[]): Query => [`SELECT c.rowid AS r, c.code, c.created_at AS created FROM invite_codes c INDEXED BY invite_codes_by_created
    WHERE (${where[0]})${seek} ORDER BY c.created_at DESC, c.code LIMIT ?`, [...where[1], ...args, limit]];
  if (at === null) return [read("", [])];
  return [at.length === 2 ? read(" AND c.created_at = ? AND c.code > ?", [at[0], at[1]]) : read(" AND c.created_at = ?", [at[0]]), read(" AND c.created_at < ?", [at[0]])];
}

/** Every version a station runs, the next after each read along stations_by_version (as many reads as versions). */
export const RUN_VERSIONS = `WITH RECURSIVE v(ver) AS (
    SELECT (SELECT MIN(version) FROM stations INDEXED BY stations_by_version WHERE version IS NOT NULL)
    UNION ALL SELECT (SELECT MIN(version) FROM stations INDEXED BY stations_by_version WHERE version > v.ver) FROM v WHERE v.ver IS NOT NULL
  ) SELECT ver FROM v WHERE ver IS NOT NULL`;
/** Whether a machine of a workspace runs a version (the parameter): its stations sought by it. */
export const RUN_BY_MACHINE = `SELECT EXISTS (SELECT 1 FROM stations s INDEXED BY stations_by_version JOIN station_members m ON m.station = s.id JOIN workspaces w ON w.id = m.workspace
    WHERE s.version = ? AND (m.rig IS NULL OR m.rig = 1)) AS x`;

/** The haystack views/admin.ts searches a row in: its own words, then its workspaces', members', stations', rigs'. */
const searched = (text: string) => text.toLowerCase();

/** The narrow reads of the console's lists and first page, their pages read whole (`DirectoryAdmin`). */
export class DirectoryAdminPages {
  #db: DirectoryDb;
  #admin: DirectoryAdmin;

  constructor(db: DirectoryDb, admin: DirectoryAdmin) {
    this.#db = db;
    this.#admin = admin;
  }

  /** The ranges read one after another, each to what is still wanted (its last parameter, the limit). */
  #query(ranges: Query[]): Row[] {
    const out: Row[] = [];
    for (const [sql, args] of ranges) {
      const limit = args.at(-1) as number;
      if (out.length >= limit) break;
      out.push(...this.#db.rows(sql, ...args.slice(0, -1), limit - out.length));
    }
    return out;
  }

  /** ADMIN_EMAIL's accounts (admin.ts `isAdmin`): the console lists them as the admin's, found by their email as
   * JavaScript lowers it (schema.ts `emailLowers`, any not lowered yet lowered first). */
  #admins(): string {
    const env = this.#db.env;
    if (!env.ADMIN_EMAIL) return "[]";
    emailLowers(this.#db);
    const found = this.#db.rows("SELECT sub, email FROM users WHERE email_lower = ?", env.ADMIN_EMAIL.toLowerCase());
    return JSON.stringify(found.filter((r) => isAdmin(env, r.email as string, r.sub as string)).map((r) => r.sub as string));
  }

  /** Every version a station runs, each sought once along its index (however many stations run it). */
  #runVersions(): string[] {
    return this.#db.rows(RUN_VERSIONS).map((r) => r.ver).filter((v): v is string => typeof v === "string");
  }

  /** Whether a machine of a workspace (a whole station or a rig) runs `version`. */
  #runByMachine(version: string): boolean {
    return this.#db.one(RUN_BY_MACHINE, version)?.x === 1;
  }

  /** The newest version any machine of any workspace runs (views/admin.ts `newestVersion`), its versions newest first
   * until one a machine runs. */
  #newestVersion(): string | null {
    // (of two the same as compared, the later in SQLite's order, as #versions takes)
    const versions = this.#runVersions().sort((a, b) => compareVersions(versionKey(b), versionKey(a)) || (a < b ? 1 : a > b ? -1 : 0));
    return versions.find((v) => this.#runByMachine(v)) ?? null;
  }

  /** The newest version any machine of any workspace runs (views/admin.ts `newestVersion`), and every version older. */
  #versions(): { newest: string | null; older: string } {
    const versions = this.#runVersions().filter((v) => this.#runByMachine(v));
    let newest: string | null = null;
    for (const v of versions) if (newest === null || compareVersions(versionKey(v), versionKey(newest)) >= 0) newest = v;
    const older = newest === null ? [] : versions.filter((v) => compareVersions(versionKey(v), versionKey(newest!)) < 0);
    return { newest, older: JSON.stringify(older) };
  }

  /**
   * A page of `rows` (the list's SQL, its parameters `args`): its counts in one aggregate, then without words and by a
   * sort SQLite keys, the page after the cursor; with words, or by name, each row's words and key read and the rest
   * done here (`text`: a row's haystack, `name`: its name to sort by).
   */
  #page(kind: Kind, rows: string, args: SqlStorageValue[], ask: PageAsk, text: (r: Row) => string, name: (r: Row) => string, tail: (r: Row) => Key,
    indexed?: (filter: string, sort: string, from: Key | null, limit: number) => { row: Row; key: Key }[] | null): Paged<Row> {
    const filter = kind.filters.includes(ask.filter ?? "") ? ask.filter! : kind.filters[0]!;
    const sorts = Object.keys(kind.sorts);
    const sort = sorts.includes(ask.sort ?? "") ? ask.sort! : sorts[0]!;
    const keyed = kind.sorts[sort]!;
    const words = splitWhitespace(ask.q.toLowerCase());
    if (words.length === 0 && keyed !== null) {
      const c = this.#db.one(`SELECT COUNT(*) AS c_n, ${flagCols(kind.filters)} FROM (${rows})`, ...args)!;
      const counts = Object.fromEntries(kind.filters.map((f) => [f, c[`c_${f}`] as number]));
      const from = keyOfCursor(ask.cursor, kind.shapes[sort]!);
      const seeked = indexed?.(filter, sort, from, ask.limit + 1);
      if (seeked) {
        const shown = seeked.slice(0, ask.limit);
        return {
          rows: shown.map((r) => r.row), all: c.c_n as number, total: counts[filter]!, counts, filter, sort,
          next: seeked.length > ask.limit && shown.length > 0 ? cursorOf(shown.at(-1)!.key) : null,
        };
      }
      const page = this.#db.rows(`SELECT *, ${keyed.map((k, i) => `${k} AS k${i}`).join(", ")} FROM (${rows}) WHERE f_${filter}
        ${from === null ? "" : `AND ${seek(keyed.length)}`} ORDER BY ${keyCols(keyed.length)} LIMIT ?`, ...args, ...(from ?? []), ask.limit + 1);
      const shown = page.slice(0, ask.limit);
      const last = shown.at(-1);
      return {
        rows: shown, all: c.c_n as number, total: counts[filter]!, counts, filter, sort,
        next: page.length > ask.limit && last ? cursorOf(keyed.map((_, i) => last[`k${i}`] as number | string)) : null,
      };
    }
    // By words, or by name: one row an entity, its words and key here.
    const all = this.#db.rows(`SELECT *${keyed === null ? "" : `, ${keyed.map((k, i) => `${k} AS k${i}`).join(", ")}`} FROM (${rows})`, ...args);
    const matched = words.length === 0 ? all : all.filter((r) => { const t = text(r); return words.every((w) => t.includes(w)); });
    const counts = Object.fromEntries(kind.filters.map((f) => [f, matched.filter((r) => Boolean(r[`f_${f}`])).length]));
    const keyOf = (r: Row): Key => (keyed === null ? [name(r), ...tail(r)] : keyed.map((_, i) => r[`k${i}`] as number | string));
    const { page, more } = after(matched.filter((r) => Boolean(r[`f_${filter}`])).map((r) => ({ key: keyOf(r), row: r })), keyOfCursor(ask.cursor, kind.shapes[sort]!), ask.limit);
    return { rows: page.map((p) => p.row), all: all.length, total: counts[filter]!, counts, filter, sort, next: more && page.length > 0 ? cursorOf(page.at(-1)!.key) : null };
  }

  /**
   * A page of the users' list by when seen or made, along their indexes (`from`: the cursor's key): the accounts and
   * the emails given rights each read to `limit`, in the list's order together (an account seen before any never
   * seen; then by when made, an account before an email of the same second).
   */
  #usersIndexed(filter: string, sort: string, from: Key | null, limit: number, now: number, admins: string): { row: Row; key: Key }[] {
    const where = userWhere(filter, now, admins);
    const out: { row: Row; key: Key }[] = [];
    const made = (r: Row): Key => [-(r.created as number), r.p as number, r.t as number | string];
    let after: [number, number, number | string] | null = from === null ? null : [-(from[sort === "seen" ? 1 : 0] as number), from[sort === "seen" ? 2 : 1] as number, from[sort === "seen" ? 3 : 2] as number | string];
    if (sort === "seen") {
      const seen = from === null || (from[0] as number) < 0;
      if (seen && where.users) {
        const at: [number, number, string] | null = from === null ? null : [-(from[0] as number), -(from[1] as number), from[3] as string];
        // (active: seen this week, said as the range's lower bound, not as a condition besides)
        // (and dormant: seen before a month ago, its upper bound; never seen, it is among those after)
        const [active, dormant] = [filter === "active", filter === "dormant"];
        const seenWhere: Query = active || dormant ? ["1", []] : where.users;
        for (const row of this.#query(usersBySeen(seenWhere, active ? now - DAYS(7) : 0, dormant ? now - DAYS(30) : null, at, limit))) out.push({ row, key: [-(row.seen as number), ...made(row)] });
        if (out.length >= limit) return out;
      }
      // (then those never seen, from the first of them where the cursor is among those seen)
      if (seen) after = null;
    }
    const rest: { row: Row; key: Key }[] = [];
    // (seen this week: none never seen is, nor an email)
    if (filter === "active" && sort === "seen") return out;
    const key = (r: Row): Key => (sort === "seen" ? [0, ...made(r)] : made(r));
    if (where.users) for (const row of this.#query(usersByMade(where.users, sort === "seen", after, limit))) rest.push({ row, key: key(row) });
    if (where.pending) for (const row of this.#query(pendingByMade(where.pending, after, limit))) rest.push({ row: { ...row, pmc: row.may_create }, key: key(row) });
    rest.sort((a, b) => compareKey(a.key, b.key));
    return [...out, ...rest].slice(0, limit);
  }

  /**
   * A page of the workspaces' list by when a machine of theirs was last seen (`latest_seen`, schema.ts), along its
   * indexes: those seen, then those none of whose machines was (the cursor's key: minus when seen or 0, minus when made,
   * its id). Bare ones have no machine seen; stale ones were seen before a week ago, said as the range's upper bound.
   */
  #workspacesActive(filter: string, from: Key | null, limit: number, now: number, admins: string, older: string): { row: Row; key: Key }[] {
    const out: { row: Row; key: Key }[] = [];
    const seen = from === null || (from[0] as number) < 0;
    const stale = filter === "stale";
    if (seen && filter !== "bare") {
      const at: [number, number, string] | null = from === null ? null : [-(from[0] as number), -(from[1] as number), from[2] as string];
      const where: Query = stale ? ["1", []] : workspaceWhere(filter, now, admins, older);
      for (const row of this.#query(workspacesByActive(where, 0, stale ? now - DAYS(7) : null, at, limit))) out.push({ row, key: [-(row.latest as number), -(row.created as number), row.t as string] });
      if (out.length >= limit) return out;
    }
    const at: [number, string] | null = seen ? null : [-(from![1] as number), from![2] as string];
    // (none seen: stale where it has a machine at all)
    const where: Query = stale ? [`EXISTS (${MACHINE})`, []] : workspaceWhere(filter, now, admins, older);
    for (const row of this.#query(workspacesUnseenByMade(where, at, limit - out.length))) out.push({ row, key: [0, -(row.created as number), row.t as string] });
    return out;
  }

  /** The first time after `now` a user's filter by time (active, new: a week; dormant: a month) holds otherwise of one. */
  #usersTurn(now: number): number | null {
    const first = (sql: string, ...args: SqlStorageValue[]) => (this.#db.one(sql, ...args)?.x as number | null | undefined) ?? null;
    return earliest([
      // (active and new while within a week: no longer so at a week after; dormant once past a month, a second after)
      plus(first("SELECT MIN(last_seen) AS x FROM users INDEXED BY users_by_seen WHERE last_seen > ?", Math.max(0, now - DAYS(7))), DAYS(7)),
      plus(first("SELECT MIN(created_at) AS x FROM users INDEXED BY users_by_created WHERE created_at > ?", Math.max(0, now - DAYS(7))), DAYS(7)),
      plus(first("SELECT MIN(last_seen) AS x FROM users INDEXED BY users_by_seen WHERE last_seen >= ?", Math.max(1, now - DAYS(30))), DAYS(30) + 1),
    ], now);
  }

  /** The first time after `now` a workspace's filter by time holds otherwise of one: stale a week and a second after its
   * machines were last seen, invited no longer as its first invitation ends. */
  #workspacesTurn(now: number): number | null {
    const first = (sql: string, ...args: SqlStorageValue[]) => (this.#db.one(sql, ...args)?.x as number | null | undefined) ?? null;
    return earliest([
      plus(first("SELECT MIN(latest_seen) AS x FROM workspaces INDEXED BY workspaces_by_active WHERE latest_seen >= ? AND latest_seen > 0", now - DAYS(7)), DAYS(7) + 1),
      first("SELECT MIN(expires_at) AS x FROM invitations INDEXED BY invitations_by_expires WHERE expires_at > ?", now),
    ], now);
  }

  // ── a list's page ─────────────────────────────────────────────────────

  /** A page of the users' list (`users`, and `pending` the emails given rights on it), in views/admin.ts `list`'s order. */
  adminUsersPage(ask: PageAsk): PageOf<"users", AdminUser> & { pending: AdminPending[]; next_expiry: number | null } {
    const now = nowSeconds();
    const words = splitWhitespace(ask.q).length > 0;
    const admins = this.#admins();
    const page = this.#page(USERS, userRows(now, words), [admins], ask,
      (r) => searched(`${r.name as string} ${r.email as string} ${r.sub as string}${typeof r.wsnames === "string" ? (r.wsnames as string).split("\u001f").map((n) => ` ${n}`).join("") : ""}`),
      (r) => ((r.name as string) || (r.email as string)).toLowerCase(),
      (r) => [-((r.created as number) > 0 ? (r.created as number) : 0), r.p as number, r.t as number | string],
      (filter, sort, from, limit) => (sort === "seen" || sort === "created" ? this.#usersIndexed(filter, sort, from, limit, now, admins) : null));
    const subs = page.rows.filter((r) => r.p === 0).map((r) => r.sub as string);
    const whole = new Map(this.#admin.adminUsers(subs).map((u) => [u.sub, u]));
    return {
      users: subs.map((s) => whole.get(s)).filter((u): u is AdminUser => u !== undefined),
      pending: page.rows.filter((r) => r.p === 1).map((r) => ({ email: r.email as string, beta: Boolean(r.beta), may_create: Boolean(r.pmc), added_at: r.created as number })),
      next_expiry: this.#usersTurn(now),
      now, all: page.all, total: page.total, counts: page.counts, filter: page.filter, sort: page.sort, next_cursor: page.next, has_more: page.next !== null,
    };
  }

  /** A page of the workspaces' list, in views/admin.ts `list`'s order, with the newest version its machines run. */
  adminWorkspacesPage(ask: PageAsk): PageOf<"workspaces", AdminWorkspace> & { newest_version: string | null; next_expiry: number | null } {
    const now = nowSeconds();
    workspaceLatestSeen(this.#db);
    const { newest, older } = this.#versions();
    const admins = this.#admins();
    const page = this.#page(WORKSPACES, workspaceRows(now, splitWhitespace(ask.q).length > 0), [admins, older], ask,
      (r) => searched(`${r.name as string} ${r.t as string} ${r.csub === null ? " " : `${r.cname as string} ${r.cemail as string}`}${(r.mtext as string | null) ?? ""}${(r.stext as string | null) ?? ""}${(r.rtext as string | null) ?? ""}`),
      (r) => (r.name as string).toLowerCase(),
      (r) => [-((r.created as number) > 0 ? (r.created as number) : 0), r.t as string],
      (filter, sort, from, limit) => {
        if (sort === "active") return this.#workspacesActive(filter, from, limit, now, admins, older);
        if (sort !== "created") return null;
        const rows = this.#query(workspacesByMade(workspaceWhere(filter, now, admins, older), from === null ? null : [-(from[0] as number), from[1] as string], limit));
        return rows.map((row) => ({ row, key: [-(row.created as number), row.t as string] }));
      });
    const ids = page.rows.map((r) => r.t as string);
    const whole = new Map(this.#admin.adminWorkspaces(ids).map((w) => [w.id, w]));
    return {
      workspaces: ids.map((id) => whole.get(id)).filter((w): w is AdminWorkspace => w !== undefined),
      newest_version: newest,
      next_expiry: this.#workspacesTurn(now),
      now, all: page.all, total: page.total, counts: page.counts, filter: page.filter, sort: page.sort, next_cursor: page.next, has_more: page.next !== null,
    };
  }

  /**
   * A page of the invite codes (`redact`: as a read-only key sees them, its search too: api.ts `canSeeInviteCodes`).
   * Its cursor names the last code's row, never the code: the code it is ordered by is read back here by its row (one
   * gone, the next page begins after its second).
   */
  adminInviteCodesPage(ask: PageAsk, redact: boolean): PageOf<"codes", InviteCodeView> & { next_expiry: number | null } {
    const now = nowSeconds();
    const rows = codeRows(now);
    const words = splitWhitespace(ask.q.toLowerCase());
    const from = keyOfCursor(ask.cursor, CODES.shapes.created!);
    let at: Key | null = null;
    if (from !== null) {
      const code = this.#db.one("SELECT code FROM invite_codes WHERE rowid = ?", from[1]!)?.code;
      at = typeof code === "string" ? [from[0]!, code] : [from[0]!];
    }
    const filter = CODES.filters.includes(ask.filter ?? "") ? ask.filter! : "all";
    let found: Row[];
    let counts: Record<string, number>;
    let all: number;
    let more: boolean;
    let nextExpiry: number | null = null;
    if (words.length === 0) {
      const c = this.#db.one(`SELECT COUNT(*) AS c_n, ${flagCols(CODES.filters)}, MIN(CASE WHEN state = 'open' AND exp > ${now} THEN exp END) AS next_expiry FROM (${rows})`)!;
      counts = Object.fromEntries(CODES.filters.map((f) => [f, c[`c_${f}`] as number]));
      all = c.c_n as number;
      nextExpiry = (c.next_expiry as number | null) ?? null;
      const page = this.#query(codesByMade(codeWhere(filter, now), at === null ? null : at.length === 2 ? [-(at[0] as number), at[1] as string] : [-(at[0] as number)], ask.limit + 1));
      more = page.length > ask.limit;
      found = page.slice(0, ask.limit);
    } else {
      const shown = (code: string) => (redact ? redactInviteCode(code) : code);
      const every = this.#db.rows(rows);
      all = every.length;
      for (const r of every) if (r.state === "open" && (r.exp as number) > now && (nextExpiry === null || (r.exp as number) < nextExpiry)) nextExpiry = r.exp as number;
      const matched = every.filter((r) => {
        const t = searched(`${shown(r.code as string)} ${r.note as string} ${r.usub === null ? " " : `${r.uname as string} ${r.uemail as string}`} ${r.wid === null ? "" : (r.wname as string)}`);
        return words.every((w) => t.includes(w));
      });
      counts = Object.fromEntries(CODES.filters.map((f) => [f, matched.filter((r) => Boolean(r[`f_${f}`])).length]));
      const created = (r: Row) => -((r.created as number) > 0 ? (r.created as number) : 0);
      const page = after(matched.filter((r) => Boolean(r[`f_${filter}`])).map((r) => ({ key: [created(r), r.code as string], row: r })), at, ask.limit);
      found = page.page.map((p) => p.row);
      more = page.more;
    }
    const whole = new Map(this.#admin.inviteCodes(null, found.map((r) => r.code as string)).map((c) => [c.code, c]));
    const last = found.at(-1);
    return {
      codes: found.map((r) => whole.get(r.code as string)).filter((c): c is InviteCodeView => c !== undefined).map((c) => (redact ? { ...c, code: redactInviteCode(c.code) } : c)),
      now, all, total: counts[filter]!, counts, filter, sort: "created", next_expiry: nextExpiry,
      next_cursor: more && last ? cursorOf([-((last.created as number) > 0 ? (last.created as number) : 0), last.r as number]) : null,
      has_more: more && last !== undefined,
    };
  }

  // ── one item's page ───────────────────────────────────────────────────

  /**
   * A user's page as views/admin.ts `user` makes it: the account, the workspaces it is in, the code it came in by;
   * `email:<address>`, an email given rights (`pending`). 404 user_not_found.
   */
  adminUser(id: string): { user: AdminUser; workspaces: AdminWorkspace[]; codes: InviteCodeView[] } | { pending: AdminPending } {
    if (id.startsWith("email:")) {
      const r = this.#db.one("SELECT email, beta, may_create, added_at FROM pending WHERE email = ?", id.slice("email:".length));
      if (!r || r.email === "") fail(404, "user_not_found");
      return { pending: { email: r!.email as string, beta: Boolean(r!.beta), may_create: Boolean(r!.may_create), added_at: r!.added_at as number } };
    }
    const user = this.#admin.adminUsers([id])[0] ?? fail(404, "user_not_found");
    const workspaces = this.#admin.adminWorkspaces(user.workspaces.map((w) => w.id));
    return { user, workspaces, codes: this.#admin.inviteCodes(id) };
  }

  /**
   * A workspace's page as views/admin.ts `workspace` makes it: the workspace, when each of its members and its creator
   * was last seen, and the newest version any machine runs (what its own are outdated by). 404 workspace_not_found.
   */
  adminWorkspace(id: string): { workspace: AdminWorkspace; users: { sub: string; last_seen: number | null }[]; newest_version: string | null } {
    const workspace = this.#admin.adminWorkspaces([id])[0] ?? fail(404, "workspace_not_found");
    const subs = [...workspace.members.map((m) => m.sub), ...(workspace.created_by ? [workspace.created_by.sub] : [])];
    const users = this.#db.rows("SELECT sub, last_seen FROM users WHERE sub IN (SELECT value FROM json_each(?))", JSON.stringify(subs)).map((r) => ({ sub: r.sub as string, last_seen: (r.last_seen as number | null) ?? null }));
    return { workspace, users, newest_version: this.#newestVersion() };
  }

  // ── the first page ────────────────────────────────────────────────────

  /** What views/admin.ts `overview` counts of the four lists, each one aggregate of SQLite's. */
  adminOverview(): AdminOverview {
    const now = nowSeconds();
    const ends: number[] = [];
    for (let ago = 11; ago >= 0; ago--) ends.push(now - ago * 7 * DAY);
    workspaceLatestSeen(this.#db);
    const u = this.#db.one(`SELECT COUNT(*) AS total, COALESCE(SUM(f_active), 0) AS active, COALESCE(SUM(f_new), 0) AS made, COALESCE(SUM(f_stuck), 0) AS stuck,
      MIN(CASE WHEN f_active THEN seen END) AS active_from, MIN(CASE WHEN f_new THEN created END) AS new_from,
      MIN(CASE WHEN created > ${now - 12 * 7 * DAY} AND created <= ${now} THEN created + ((${now} - created) / ${7 * DAY} + 1) * ${7 * DAY} END) AS weeks_turn,
      ${ends.map((end, i) => `COALESCE(SUM(created > 0 AND created > ${end - 7 * DAY} AND created <= ${end}), 0) AS w${i}`).join(", ")}
      FROM (${userRows(now, false)}) WHERE p = 0`, this.#admins())!;
    const { newest, older } = this.#versions();
    // (active: a machine seen within the week, along workspaces_by_active; bare: none at all, each looked up by its own)
    const w = this.#db.one(`SELECT COUNT(*) AS total, COALESCE(SUM(NOT EXISTS (${MACHINE})), 0) AS bare,
      (SELECT COUNT(*) FROM workspaces INDEXED BY workspaces_by_active WHERE latest_seen > ? AND latest_seen > 0) AS active,
      (SELECT MIN(latest_seen) FROM workspaces INDEXED BY workspaces_by_active WHERE latest_seen > ? AND latest_seen > 0) AS active_from
      FROM workspaces w`, Math.max(0, now - DAYS(7)), Math.max(0, now - DAYS(7)))!;
    // (a machine in several workspaces is one: views/admin.ts `machinesOnce`)
    const s = this.#db.one(`SELECT COUNT(*) AS total, COALESCE(SUM(s.last_seen > 0 AND ${now} - s.last_seen < ${DAY}), 0) AS today,
      COALESCE(SUM(s.last_seen IS NULL OR s.last_seen <= 0 OR ${now} - s.last_seen > ${7 * DAY}), 0) AS stale,
      MIN(CASE WHEN s.last_seen > 0 AND ${now} - s.last_seen < ${DAY} THEN s.last_seen END) AS today_from,
      MIN(CASE WHEN s.last_seen > 0 AND ${now} - s.last_seen <= ${7 * DAY} THEN s.last_seen END) AS fresh_from,
      COALESCE(SUM(s.version IN (SELECT value FROM json_each(?))), 0) AS old
      FROM (SELECT DISTINCT m.station AS id FROM station_members m JOIN workspaces w ON w.id = m.workspace WHERE m.rig IS NULL OR m.rig = 1) d LEFT JOIN stations s ON s.id = d.id`, older)!;
    const c = this.#db.one(`SELECT COALESCE(SUM(f_open AND exp > 0 AND exp - ${now} < ${3 * DAY}), 0) AS n,
      MIN(CASE WHEN f_open AND exp > ${now} THEN exp END) AS ends, MIN(CASE WHEN f_open AND exp - ${now} >= ${3 * DAY} THEN exp END) AS nears FROM (${codeRows(now)})`)!;
    const f = this.#db.one(`SELECT COALESCE(SUM(f.status = 'new' OR f.status IS NULL), 0) AS fresh,
      COALESCE(SUM((SELECT r.author FROM feedback_replies r WHERE r.feedback = f.id ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) IS NOT 'team'
        AND EXISTS (SELECT 1 FROM feedback_replies r WHERE r.feedback = f.id)), 0) AS replied
      FROM (SELECT id, status FROM feedback ORDER BY number DESC LIMIT ${FEEDBACK_LISTED}) f`)!;
    return {
      now,
      users: { total: u.total as number, active7d: u.active as number, new7d: u.made as number, stuck: u.stuck as number },
      workspaces: { total: w.total as number, active7d: w.active as number, bare: w.bare as number },
      stations: { total: s.total as number, active24h: s.today as number, stale7d: s.stale as number, outdated: s.old as number, newest_version: newest },
      invite_codes: { expiring3d: c.n as number },
      feedback: { fresh: f.fresh as number, replied: f.replied as number },
      weeks: ends.map((end, i) => ({ start: end - 7 * DAY, end, count: u[`w${i}`] as number })),
      // (each the second it changes: within a week (a day) no longer at a week (a day) after; stale a second past a
      // week; a code within three days a second past three days before it ends, expired as it ends; an account made
      // in the twelve weeks into the week before as its week's (end - 7 days, end] passes it)
      next_expiry: earliest([
        u.weeks_turn as number | null,
        plus(u.active_from as number | null, DAYS(7)), plus(u.new_from as number | null, DAYS(7)), plus(w.active_from as number | null, DAYS(7)),
        plus(s.today_from as number | null, DAY), plus(s.fresh_from as number | null, DAYS(7) + 1),
        c.ends as number | null, plus(c.nears as number | null, -DAYS(3) + 1),
      ], now),
    };
  }
}
