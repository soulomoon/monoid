// A station's membership token on its presence socket (grants.ts `membershipFrame`), given by its own object
// (station.ts) or by the Directory where the sockets are its (directory/sockets.ts), the same way: always for what the
// station's state frame says now, never for what an earlier token said.
//
// Each socket keeps in its attachment what it was last given (`member`) and what it is to be given (`memberWant`, with
// a generation raised for each). The want is written before the token is signed; a signing that comes back after a
// newer want was written is dropped, so one that finished late never sends an older list of workspaces over a newer
// one, and one that failed leaves the want to be given again by the next heartbeat, read again from the state.
import { MEMBERSHIP_TTL_SEC, membershipFrame, wholeWorkspacesOf } from "./grants";
import type { Env } from "./env";

/** The membership token a presence socket was last given: when, for which workspaces and origin. */
export type MemberGiven = { at: number; ws: string[]; aud: string };
/** What a presence socket is to be given, the latest asked (`gen`). */
export type MemberWant = { gen: number; ws: string[]; aud: string };
export type MemberAttachment = { station: string; member?: MemberGiven; memberWant?: MemberWant };

/** A socket's token is given again once half its life has gone. */
export const MEMBERSHIP_RENEW_MS = (MEMBERSHIP_TTL_SEC * 1000) / 2;

/** Whether a socket is due a token at `now` whatever its state says: none given (one from before tokens too), half its
 * life gone, or one asked for that was not given (its signing failed or came back late). */
export function membershipDue(att: MemberAttachment, now: number): boolean {
  const had = att.member;
  if (had === undefined || now - had.at >= MEMBERSHIP_RENEW_MS) return true;
  const want = att.memberWant;
  return want !== undefined && (want.aud !== had.aud || want.ws.join(",") !== had.ws.join(","));
}

/**
 * Gives socket `ws` its membership token for state frame `frame` (the station's as it is now), where its workspaces or
 * origin are not those it was last given or half its life has gone at `now` (ms). `sign`: the frame to send (tests make
 * it fail or late).
 */
export async function giveMembership(env: Env, ws: WebSocket, frame: string | null, now: number, sign = membershipFrame): Promise<void> {
  if (frame === null) return;
  const workspaces = wholeWorkspacesOf(frame);
  if (workspaces === null) return;
  let aud: string;
  try {
    aud = String((JSON.parse(frame) as { origin?: unknown }).origin ?? env.PUBLIC_ORIGIN);
  } catch {
    return;
  }
  const att = ws.deserializeAttachment() as MemberAttachment;
  const had = att.member;
  if (had !== undefined && had.aud === aud && had.ws.join(",") === workspaces.join(",") && now - had.at < MEMBERSHIP_RENEW_MS) {
    // (the state back to what was given: a signing asked meanwhile for another list is dropped as it comes back)
    const want = att.memberWant;
    if (want !== undefined && (want.aud !== aud || want.ws.join(",") !== workspaces.join(","))) ws.serializeAttachment({ ...att, memberWant: { gen: want.gen + 1, ws: workspaces, aud } } satisfies MemberAttachment);
    return;
  }
  const gen = (att.memberWant?.gen ?? 0) + 1;
  ws.serializeAttachment({ ...att, memberWant: { gen, ws: workspaces, aud } } satisfies MemberAttachment);
  let token: string;
  try {
    token = await sign(env, aud, att.station, workspaces);
  } catch {
    // (not given: the next heartbeat gives it, for the state as it is then)
    return;
  }
  if (ws.readyState !== WebSocket.OPEN) return;
  const now2 = ws.deserializeAttachment() as MemberAttachment;
  if (now2.memberWant?.gen !== gen) return;
  ws.serializeAttachment({ ...now2, member: { at: now, ws: workspaces, aud } } satisfies MemberAttachment);
  try {
    ws.send(token);
  } catch {
    // Closing already: it is given one as it connects again.
  }
}
