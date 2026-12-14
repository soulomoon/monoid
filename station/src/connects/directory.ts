// The workspace's connect directory (`<data>/connects-directory.json`): what every station of a workspace knows of each
// connect of it, by `(workspace, origin, id)`, none of its secrets: which station holds it now (`holder`), in which term
// (`epoch`), by which secret (`fingerprint`, hashed), and what the pages show of it (its name, bot, platform workspace,
// mode, the stations it starts conversations on). Each station keeps its own copy and tells the others (`connect.claim`,
// `connect.directory`); copies merge by one total order (`wins`): the larger `epoch`, then the larger `claimHash`, so
// every station that heard the same claims keeps the same one, whatever order they came in.
//
// A claim changes only by an authoritative act of the station that holds the connect or takes it: an add, an edit, a
// delete (`removed`), a move (`connect.take`), an owner's or admin's takeover (`POST /connects/takeover`). Each act sets
// `epoch` one past every epoch it saw (`nextClaimEpoch`). Nothing claims a connect because another station went quiet:
// there is no heartbeat and no lease (pion/station-host host_upkeep `connect_directory.pion` keeps the same file and
// order; `station/test/connect-directory.test.ts` and its Pion contract test share their vectors).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";
import type { Known } from "./remote.ts";

type Json = any;

export const DIRECTORY_FILE = "connects-directory.json";
export const MAX_ALLOWLIST = 512;

/// One connect as the workspace's directory has it.
export type ConnectClaim = {
  known: Known;
  workspace: string;
  kind: string;
  /// The hash of its secret (workspace.ts `fingerprint`); null: one that has none yet.
  fingerprint: string | null;
  name: string;
  botImage: string | null;
  team: string | null;
  mode: string;
  /// The stations its new conversations start on (`stations`, else `station`), bare ids.
  allowlist: string[];
  holder: string;
  epoch: number;
  removed: boolean;
  claimHash: string;
};

const isEpoch = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/// The hash a claim is ordered by among those of the same epoch: of what makes it this claim (never a time), each part
/// on a line of its own (ids, stations and workspaces have no line breaks).
export function claimHashOf(c: { workspace: string; known: Known; holder: string; epoch: number; fingerprint: string | null; removed: boolean }): string {
  const text = ["connect-claim/1", c.workspace, c.known.id, c.known.origin, c.holder, String(c.epoch), c.fingerprint ?? "", c.removed ? "1" : "0"].join("\n");
  return createHash("sha256").update(text).digest("hex");
}

/// A claim with its hash made.
export function sealed(c: Omit<ConnectClaim, "claimHash">): ConnectClaim {
  return { ...c, claimHash: claimHashOf(c) };
}

/// Which of two claims of one connect the workspace keeps: > 0 `a`, < 0 `b`, 0 the same one.
export function compareClaims(a: Pick<ConnectClaim, "epoch" | "claimHash">, b: Pick<ConnectClaim, "epoch" | "claimHash">): number {
  if (a.epoch !== b.epoch) return a.epoch > b.epoch ? 1 : -1;
  return a.claimHash === b.claimHash ? 0 : a.claimHash > b.claimHash ? 1 : -1;
}

/// The epoch of an authoritative act on a connect: one past the directory's and its entry's.
export function nextClaimEpoch(directory: number | null | undefined, entry: unknown): number {
  return Math.max(isEpoch(directory) ? directory : 0, isEpoch(entry) ? entry : 0, 0) + 1;
}

/// A claim as another station sent it or the file kept it, checked whole (its hash made again: one that does not match
/// is no claim); null: not one.
export function claimIn(v: Json): ConnectClaim | null {
  const id = str(v?.known?.id);
  const origin = str(v?.known?.origin);
  const workspace = str(v?.workspace);
  const holder = str(v?.holder);
  if (id === null || origin === null || workspace === null || holder === null || !isEpoch(v?.epoch) || typeof v?.removed !== "boolean") return null;
  const fingerprint = v?.fingerprint === null || v?.fingerprint === undefined ? null : str(v.fingerprint);
  if (v?.fingerprint !== null && v?.fingerprint !== undefined && fingerprint === null) return null;
  const allowlist = Array.isArray(v?.allowlist) ? [...new Set<string>(v.allowlist.filter((s: unknown): s is string => typeof s === "string" && s !== ""))].slice(0, MAX_ALLOWLIST) : [];
  const c = sealed({
    known: { id, origin },
    workspace,
    kind: str(v?.kind) ?? "slack",
    fingerprint,
    name: typeof v?.name === "string" ? v.name.slice(0, 200) : id,
    botImage: str(v?.botImage),
    team: str(v?.team),
    mode: v?.mode === "single-session" ? "single-session" : "multi-session",
    allowlist,
    holder,
    epoch: v.epoch,
    removed: v.removed,
  });
  return v?.claimHash === c.claimHash ? c : null;
}

const keyOf = (workspace: string, k: Known) => `${workspace}\0${k.origin}\0${k.id}`;

/// What a station keeps of its workspaces' directories, by `(workspace, origin, id)`: one claim each, the winner of all it
/// heard; written whole, 0600, as it changes.
export class ConnectDirectory {
  readonly #file: PrivateFile;
  readonly #claims = new Map<string, ConnectClaim>();
  /// One more at each change: what a station was last told is told again only once it changed since.
  version = 0;

  constructor(data: string) {
    this.#file = new PrivateFile(join(data, DIRECTORY_FILE));
    try {
      const raw = JSON.parse(readFileSync(this.#file.path, "utf8")); // sync: read once, before the station serves
      for (const v of Array.isArray(raw?.claims) ? raw.claims : []) {
        const c = claimIn(v);
        if (c !== null) this.#keep(c);
      }
    } catch {}
  }

  #keep(c: ConnectClaim): boolean {
    const k = keyOf(c.workspace, c.known);
    const had = this.#claims.get(k);
    // (the same claim again, its shown fields changed: only the holder changes those, and it makes a new epoch to)
    if (had !== undefined && compareClaims(c, had) <= 0) return false;
    this.#claims.set(k, c);
    return true;
  }

  get(workspace: string, k: Known): ConnectClaim | undefined {
    return this.#claims.get(keyOf(workspace, k));
  }

  /// Every claim of `workspace`.
  of(workspace: string): ConnectClaim[] {
    return [...this.#claims.values()].filter((c) => c.workspace === workspace);
  }

  /// `c` merged: the claims that won and are kept now (none: it changed nothing).
  merge(cs: ConnectClaim[]): ConnectClaim[] {
    const won: ConnectClaim[] = [];
    for (const c of cs) if (this.#keep(c)) won.push(c);
    if (won.length > 0) this.#changed();
    return won;
  }

  #text(): string {
    return JSON.stringify({ v: 1, claims: [...this.#claims.values()] }) + "\n";
  }

  #changed(): void {
    this.version++;
    this.#file.write(this.#text()).catch((e) => log.warn("connects", "the connect directory was not written", { error: (e as Error).message }));
  }

  /// `merge`, kept only once on disk: a write that fails puts back what it changed in memory, the version as it was, and
  /// throws, so the same claims merged again write it then (as feishu/threads.ts `importSnapshot` does).
  async mergeDurable(cs: ConnectClaim[]): Promise<ConnectClaim[]> {
    const before = new Map<string, ConnectClaim | undefined>();
    const won: ConnectClaim[] = [];
    for (const c of cs) {
      const k = keyOf(c.workspace, c.known);
      const had = this.#claims.get(k);
      if (!this.#keep(c)) continue;
      if (!before.has(k)) before.set(k, had);
      won.push(c);
    }
    if (won.length === 0) return won;
    try {
      await this.#file.write(this.#text());
    } catch (e) {
      for (const [k, had] of before) {
        if (had === undefined) this.#claims.delete(k);
        else this.#claims.set(k, had);
      }
      throw e;
    }
    this.version++;
    return won;
  }

  writing(): boolean {
    return this.#file.writing();
  }

  written(): Promise<void> {
    return this.#file.written();
  }
}

/// What an entry of config.json (`entry`, of station `here`, of workspace `workspace`) claims as this station holds it,
/// in term `epoch`.
export function claimOfEntry(entry: Json, known: Known, workspace: string, here: string, epoch: number, fingerprint: string | null): ConnectClaim {
  const kind = str(entry?.kind) ?? "slack";
  const own = entry?.[kind];
  const stations = Array.isArray(entry?.stations) ? entry.stations : typeof entry?.station === "string" ? [entry.station] : [];
  const bare = (s: string) => s.slice(s.lastIndexOf("/") + 1).trim();
  return sealed({
    known,
    workspace,
    kind,
    fingerprint,
    name: str(entry?.name) ?? str(own?.botName) ?? known.id,
    botImage: str(own?.botImage),
    team: str(own?.team?.name) ?? str(own?.tenant?.name),
    mode: entry?.mode === "single-session" ? "single-session" : "multi-session",
    allowlist: [...new Set<string>(stations.filter((s: unknown): s is string => typeof s === "string").map(bare).filter((s: string) => s !== ""))].slice(0, MAX_ALLOWLIST),
    holder: here,
    epoch,
    removed: false,
  });
}

/// Whether two claims of one holder say the same of the connect (shown fields too): one that does not is an edit.
export function sameClaim(a: ConnectClaim, b: ConnectClaim): boolean {
  return a.holder === b.holder && a.removed === b.removed && a.fingerprint === b.fingerprint && a.kind === b.kind && a.name === b.name && a.botImage === b.botImage &&
    a.team === b.team && a.mode === b.mode && a.allowlist.join("\n") === b.allowlist.join("\n");
}

/// A claim as the overview shows it (`connectDirectory`): no hash of its secret, none of its term's.
export function shownClaim(c: ConnectClaim, here: string): Json {
  return { id: c.known.id, origin: c.known.origin, local: c.known.origin === here ? c.known.id : `${c.known.id}@${c.known.origin}`, kind: c.kind, name: c.name, botImage: c.botImage, team: c.team, mode: c.mode, allowlist: c.allowlist, holder: c.holder, epoch: c.epoch };
}
