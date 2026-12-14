// What the console reads a page at a time of a cloud that serves it (cloud/src/directory/admin-pages.ts), made into
// what the console's views (views/admin.ts) read of the whole lists, so the pages draw the same:
// the first page's counts in the core's words (`overviewOf`, as `overview` says them), a user's or a workspace's own
// read as the lists `user` and `workspace` look into, and a list's pages as one list. A cloud from before answers
// none of these (store.ts falls back to the whole lists).
import { t } from "../../ui/src/words.ts";
import * as format from "../../../client/format.ts";

// (its own names for what types.ts says, so the cloud's tests, which hold these to the core, read no page of the console)
type List = "users" | "workspaces" | "invite-codes" | "feedback" | "audit" | "keys";
type Overview = {
  stats: { label: string; value: number; note: string; list: List; filter: string }[];
  weeks: { count: number; label: string }[];
  todo: { text: string; hint: string; tone: string; list: List; filter: string }[];
};

/** GET /v1/admin/overview (cloud/src/directory/admin-pages.ts `AdminOverview`). */
export type OverviewCounts = {
  now: number;
  users: { total: number; active7d: number; new7d: number; stuck: number };
  workspaces: { total: number; active7d: number; bare: number };
  stations: { total: number; active24h: number; stale7d: number; outdated: number; newest_version: string | null };
  invite_codes: { expiring3d: number };
  feedback: { fresh: number; replied: number };
  weeks: { start: number; end: number; count: number }[];
  /** When a count by the clock next holds otherwise (of the cloud's clock); a cloud from before says nothing. */
  next_expiry?: number | null;
};

/** Whether an answer is the cloud's first page (a cloud from before has none: its 404). */
export const isOverviewCounts = (v: unknown): v is OverviewCounts =>
  v !== null && typeof v === "object" && typeof (v as OverviewCounts).now === "number" && Array.isArray((v as OverviewCounts).weeks) && typeof (v as OverviewCounts).users === "object";

/** The console's first page from what the cloud counted, as views/admin.ts `overview` says it (its weeks by the cloud's now). */
export function overviewOf(o: OverviewCounts, offsetMin: number): Overview {
  const now = o.now;
  const weeks = o.weeks.map((w, i) => ({ count: w.count, label: i === o.weeks.length - 1 ? t("core-views.admin.overview.this_week") : format.dayLabelIn(t, w.start * 1000, now * 1000, offsetMin) }));
  const todo: Overview["todo"] = [];
  const want = (n: number, text: string, hint: string, tone: string, list: List, filter: string) => {
    if (n > 0) todo.push({ text, hint, tone, list, filter });
  };
  const { fresh, replied } = o.feedback;
  const { stuck } = o.users;
  const { bare } = o.workspaces;
  const { stale7d: stale, outdated, newest_version: newest } = o.stations;
  const expiring = o.invite_codes.expiring3d;
  want(fresh, t("core-views.admin.todo.fresh", { n: fresh }), t("core-views.admin.todo.fresh_hint"), "amber", "feedback", "new");
  want(replied, t("core-views.admin.todo.replied", { n: replied }), t("core-views.admin.todo.replied_hint"), "amber", "feedback", "replied");
  want(stuck, t("core-views.admin.todo.stuck", { n: stuck }), t("core-views.admin.todo.stuck_hint"), "amber", "users", "stuck");
  want(bare, t("core-views.admin.todo.bare", { n: bare }), t("core-views.admin.todo.bare_hint"), "amber", "workspaces", "bare");
  want(stale, t("core-views.admin.todo.stale", { n: stale }), t("core-views.admin.todo.stale_hint"), "neutral", "workspaces", "stale");
  want(outdated, t("core-views.admin.todo.outdated", { n: outdated }), newest !== null ? t("core-views.admin.todo.outdated_hint", { version: newest }) : "", "neutral", "workspaces", "outdated");
  want(expiring, t("core-views.admin.todo.expiring", { n: expiring }), t("core-views.admin.todo.expiring_hint"), "neutral", "invite-codes", "open");
  const users = o.users.total;
  const active = o.users.active7d;
  const pct = users === 0 ? 0 : Math.trunc((active * 100) / users);
  return {
    stats: [
      { label: t("core-views.admin.stat.users"), value: users, note: t("core-views.admin.stat.users_note", { n: o.users.new7d }), list: "users", filter: "all" },
      { label: t("core-views.admin.stat.active"), value: active, note: t("core-views.admin.stat.active_note", { percent: pct }), list: "users", filter: "active" },
      { label: "Workspace", value: o.workspaces.total, note: t("core-views.admin.stat.workspaces_note", { n: o.workspaces.active7d }), list: "workspaces", filter: "all" },
      { label: "Station", value: o.stations.total, note: t("core-views.admin.stat.stations_note", { n: o.stations.active24h }), list: "workspaces", filter: "all" },
    ],
    weeks,
    todo,
  };
}

// ── one item's page ─────────────────────────────────────────────────────

// deno-lint-ignore no-explicit-any
type J = any;
const isObj = (v: unknown): v is Record<string, J> => v !== null && typeof v === "object" && !Array.isArray(v);

/** GET /v1/admin/users/:id as the lists `user` reads (a user, the workspaces it is in, the codes it redeemed; or an email given rights). */
export function userLists(item: unknown): Record<"users" | "workspaces" | "invite-codes", unknown> | null {
  if (!isObj(item)) return null;
  if (isObj(item.pending)) return { users: { users: [], pending: [item.pending] }, workspaces: { workspaces: [] }, "invite-codes": { codes: [] } };
  if (!isObj(item.user) || !Array.isArray(item.workspaces) || !Array.isArray(item.codes)) return null;
  return { users: { users: [item.user], pending: [] }, workspaces: { workspaces: item.workspaces }, "invite-codes": { codes: item.codes } };
}

/**
 * GET /v1/admin/workspaces/:id as the lists `workspace` reads: the workspace, its people's last times, and, as a
 * workspace of no id holding one machine of that version, the newest version any machine runs (what the core says
 * its own are outdated by, of every workspace: views/admin.ts `newestVersion`).
 */
export function workspaceLists(item: unknown): Record<"workspaces" | "users", unknown> | null {
  if (!isObj(item) || !isObj(item.workspace) || !Array.isArray(item.users)) return null;
  const newest = typeof item.newest_version === "string" ? [{ id: "", name: "", stations: [{ id: "", version: item.newest_version }] }] : [];
  return { workspaces: { workspaces: [item.workspace, ...newest] }, users: { users: item.users } };
}

// ── a list's pages ──────────────────────────────────────────────────────

/** The lists read a page at a time, the rows each page holds (a user's page: accounts and emails given rights). */
export const PAGED: Partial<Record<List, string[]>> = { users: ["users", "pending"], workspaces: ["workspaces"], "invite-codes": ["codes"] };

/** A page as the cloud answers it (cloud/src/directory/admin-pages.ts `PageOf`). */
export type Page = { now: number; all: number; total: number; counts: Record<string, number>; filter: string; sort: string; next_cursor: string | null; has_more: boolean; next_expiry?: number | null; [rows: string]: unknown };

/** Whether an answer is a page (a cloud from before answers a `?limit=` with the whole list, which says none of this). */
export const isPage = (v: unknown): v is Page =>
  isObj(v) && typeof v.has_more === "boolean" && isObj(v.counts) && typeof v.total === "number" && typeof v.all === "number";

/** A row's id among a list's pages (an account's, an email's, a workspace's, a code's). */
const idOf = (row: unknown): string => (isObj(row) ? String(row.sub ?? row.id ?? row.code ?? (row.email !== undefined ? `email:${String(row.email)}` : "")) : "");

/** The pages read of a list, as one list of their rows for the core's `list`: a row read twice (it moved on in the
 * order between two pages) once, as the later page has it. */
export function pagesValue(list: List, pages: Page[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const key of PAGED[list] ?? []) {
    const rows = new Map<string, unknown>();
    for (const p of pages) for (const row of Array.isArray(p[key]) ? (p[key] as unknown[]) : []) {
      const id = idOf(row);
      rows.delete(id);
      rows.set(id, row);
    }
    out[key] = [...rows.values()];
  }
  return out;
}

/** The core's view of the rows read (`made`: views/admin.ts `list` of them, sorted as the cloud sorted them), said as
 * the cloud counted the whole list: how many there are, found, in each filter, the filter taken, and whether more are. */
export function pagedView<V extends { total: number; found: number; filter: string; filters: { id: string; count: number }[]; more: boolean }>(made: V, last: Page): V {
  return {
    ...made,
    total: last.all,
    found: last.total,
    filter: last.filter,
    filters: made.filters.map((f) => ({ ...f, count: last.counts[f.id] ?? 0 })),
    // (rows read past those shown, or more the cloud has)
    more: made.more || last.has_more,
  };
}
