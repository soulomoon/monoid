// What a rig refusal is told as: the code of the words the station already wrote. The rig routes (rigs/module.ts) answer
// their own refusals, and what a rig's station refused them over the mesh (`PeerRefused`, only words), as text; the one
// place that writes them out as a body, `rigError`, finds the code here. The table is the main-line words exactly (a
// template by an anchored pattern): words not in it, or changed, say text alone, never a made-up code. It is this
// module's own, not the vault's (`request` words here end in `already`). The Pion twin is
// `pion/station-host/host_sessions/src/member_rigs.pion`.
import { type NoticeCode, code } from "../ops/notice-code.ts";

const K = (key: string) => code(key);

const TEXTS = new Map<string, string>([
  ["only the rig's owner decides who uses it", "station.refused.rig.ownerOnly"],
  ["only the rig's owner takes a grant of it back", "station.refused.rig.ownerOnly"],
  ["only the rig's owner changes its settings", "station.refused.rig.ownerOnly"],
  ["only the station's owner attaches devices to it", "station.refused.rig.ownerOnly"],
  ["only the rig's owner takes it into the workspace", "station.refused.rig.ownerOnly"],
  ["only its owner makes it a whole station", "station.refused.rig.ownerOnly"],
  ["only its owner adds it to another workspace", "station.refused.rig.ownerOnly"],
  ["only the workspace's owners and admins add a whole station", "station.refused.workspace.managersOnly"],
  ["no such rig in this workspace", "station.refused.rig.gone"],
  // (only these two timeouts: a station stopping, a mesh not ready or a request timed out is no rig's silence)
  ["the rig did not answer", "station.refused.rig.noAnswer"],
  ["it did not answer", "station.refused.rig.noAnswer"],
  ["its person is no member who adds rigs here", "station.refused.rig.ownerNotMember"],
  ["this workspace is not in security mode here: its rigs are the control plane's to say", "station.refused.rig.noSecurityMode"],
  ["the grant has expired", "station.refused.rig.grantExpired"],
  ["signed too long ago: join it again", "station.refused.rig.joinAgain"],
  ["signed too long ago: switch it again", "station.refused.rig.switchAgain"],
  ["already a rig in that workspace", "station.refused.rig.alreadyRig"],
  ["this rig is of another workspace", "station.refused.rig.notRigNow"],
  ["this machine is no rig of a workspace now", "station.refused.rig.notRigNow"],
  ["this station is not a whole station in this workspace", "station.refused.rig.notWholeStation"],
  ["no such request", "station.refused.request.gone"],
]);
const GONE_NAMED = /^no tasks-only station .+ in this workspace(?:; those it has: .+| \(it has none; a whole station needs no grant\))$/s;
const OTHER_WORKSPACE_TOKEN = /^enrollment token is for workspace .+, not .+$/s;
const REQUEST_ENDED = /^the request is (granted|denied|ended) already$/;
const REQUEST_ENDED_KEYS: Record<string, string> = {
  granted: "station.refused.request.granted",
  denied: "station.refused.request.denied",
  ended: "station.refused.request.ended",
};

/// The code of a rig route's refusal text (`the request is pending already` has none), or none.
export function rigRefusalCode(text: string): NoticeCode | undefined {
  const key = TEXTS.get(text);
  if (key !== undefined) return K(key);
  if (GONE_NAMED.test(text)) return K("station.refused.rig.gone");
  if (OTHER_WORKSPACE_TOKEN.test(text)) return K("station.refused.rig.tokenOtherWorkspace");
  const status = REQUEST_ENDED.exec(text)?.[1];
  return status === undefined ? undefined : K(REQUEST_ENDED_KEYS[status]!);
}

/// Every plain sentence the table takes as main's own, for the test that finds each in the station's source.
export const CLASSIFIED_TEXTS: string[] = [...TEXTS.keys()];
