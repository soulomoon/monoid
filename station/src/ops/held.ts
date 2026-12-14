// Whether another station process runs this data directory, for a process started with no launcher (`main.js run` from
// a checkout, a script): the launcher's lock (native/launcher run.rs, run/station.lock) is not taken then, and the
// loopback port falls back to a free one where 4760 is taken (main.ts Loopback), so nothing else stops a second whole
// station beside the first, both on its key (2026-11-16). The launcher's pid (run/station.json) and the process holding
// the sessions (run/hub.json) say who runs it; one of them still there is the station running.
import { join } from "node:path";
import { readMark, thereNow, type HubMark } from "./previous.ts";

/// `run`'s exit when another station runs the data directory: the launcher's (native/launcher main.rs `HELD`), which
/// the desktop app reads.
export const HELD = 3;

/// Whether the process a run/ file names is there and is still that process (ops/previous.ts `thereNow`: another
/// user's, or a pid another process has since the machine restarted, is no station of this data directory).
function there(_pid: number, read: { mark: HubMark; writtenAt: number | null }): boolean {
  return thereNow(read) === "there";
}

/// The pid of another process running the station of `data`, or null.
export function heldBy(data: string, self = process.pid, alive: (pid: number, read: { mark: HubMark; writtenAt: number | null }) => boolean = there): number | null {
  for (const name of ["station.json", "hub.json"]) {
    const read = readMark(join(data, "run", name)); // before it serves (before anything is made)
    if (read !== null && read.mark.pid !== self && alive(read.mark.pid, read)) return read.mark.pid;
  }
  return null;
}
