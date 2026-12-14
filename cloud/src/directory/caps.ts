import { RIGS_PER_WORKSPACE } from "../../../client/limits.ts";
import { PLANS, type AccountCaps, type WorkspaceCaps } from "./types";

// ── what accounts and workspaces may hold, computed once ────────────────
// Pure: the Directory's one-account reads (workspaces.ts accountCaps, workspaceCaps) and the console's whole lists
// (admin.ts) give these the same facts, so what is listed is what refuses.

/** Whether an account is on the standard plan by what is kept of it: a code, the admin's say, three referrals, or
 * being in a workspace from before codes (no admission on record). */
export function standardOf(admitted: unknown, member: boolean): boolean {
  return admitted === "code" || admitted === "granted" || admitted === "referral" || (admitted === null && member);
}

/** The free plan raised by `steps` referrals, never beyond the standard plan. */
export function freeCaps(steps: number): AccountCaps {
  const free = PLANS.free, top = PLANS.standard;
  return {
    plan: "free",
    workspaces: Math.min(top.workspaces, free.workspaces + steps),
    members: Math.min(top.members, free.members + steps),
    stations: Math.min(top.stations, free.stations + steps * 3),
    rigs: Math.min(top.rigs, free.rigs + steps * 3),
  };
}

/** What an account may create, and each workspace it created may hold: the admin's, the test channel's (`beta`, its
 * account let in: above the standard plan, whatever its own), the standard plan's, or the free one's raised by referrals. */
export function capsOf(admin: boolean, beta: boolean, standard: boolean, steps: number): AccountCaps {
  if (admin) return { plan: "admin", ...PLANS.admin };
  if (beta) return { plan: "beta", ...PLANS.beta };
  if (standard) return { plan: "standard", ...PLANS.standard };
  return freeCaps(steps);
}

/** What a workspace may hold: its own limits (one the admin made for a company, rigs the shared cap), else its
 * creator's (none left: the free plan's). */
export function workspaceCapsOf(own: Readonly<Record<string, unknown>>, creator: AccountCaps | null): WorkspaceCaps {
  if (own.max_members != null && own.max_stations != null) return { plan: "enterprise", members: own.max_members as number, stations: own.max_stations as number, rigs: RIGS_PER_WORKSPACE };
  const { workspaces: _, ...caps } = creator ?? freeCaps(0);
  return caps;
}
