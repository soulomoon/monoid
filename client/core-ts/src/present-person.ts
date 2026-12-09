// Pure person presentation helpers (`present.ts` `isViewer`, `memberOf`, `memberName`, `person`)
// kept free of runtime/npm dependencies so pure view modules and cross-core parity tests can import them directly.
import { t } from "./i18n.ts";
import { get as getU, isObject, str } from "./util.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const get = (v: unknown, k: string | number): J => getU(v, k);

export function isViewer(me: J, person: string, slackUsers: string[]): boolean {
  const id = str(get(me, "id"));
  const email = str(get(me, "email"));
  return id === person || (email !== undefined && email.toLowerCase() === person.toLowerCase()) || slackUsers.includes(person);
}

/// A members list's members by their e-mail in lower case, the first of each, while the list is as long as it was
/// (a workspace's is shared and never changed in place). Looked up for every person of every row of a list: each a
/// scan of the list, both sides lowered at every step, was a third of making a row (13 ms of 42 for 420 rows in
/// Hermes, 2026-11-11).
const membersByEmail = new WeakMap<J[], { length: number; of: Map<string, J> }>();

/// The member whose e-mail is `email`, whatever its case: the first in the list.
export function memberOf(members: J[], email: string): J {
  let kept = membersByEmail.get(members);
  if (kept === undefined || kept.length !== members.length) {
    const of = new Map<string, J>();
    for (const m of members) {
      const e = get(m, "email");
      if (typeof e !== "string") continue;
      const key = e.toLowerCase();
      if (!of.has(key)) of.set(key, m);
    }
    kept = { length: members.length, of };
    membersByEmail.set(members, kept);
  }
  return kept.of.get(email.toLowerCase());
}

export function memberName(members: J[], email: string): string | null {
  const m = memberOf(members, email);
  const name = str(get(m, "name"));
  return name ? name : null;
}

/// A person as the clients show them (`shown`).
export function person(p: J, me: J, members: J[]): J {
  if (!isObject(p)) return p;
  const strOf = (k: string): string | null => {
    const v = (p as J)[k];
    return typeof v === "string" && v !== "" ? v : null;
  };
  const id = strOf("id") ?? "";
  const email = strOf("email");
  const key = email ?? id;
  const member = memberOf(members, key);
  const mName = str(get(member, "name")) || null;
  const name = id === "local" ? t("core-views.present.local_page") : (mName ?? strOf("name") ?? email ?? id);
  const mine = isViewer(me, id, []) || (email !== null && isViewer(me, email, []));
  // A Slack person's own picture, as their Slack shows it; else their workspace account's.
  const picture = strOf("picture") ?? (str(get(member, "picture")) || null);
  return { ...p, shown: { name, display: mine ? t("core-views.present.you") : name, picture, mine } };
}
