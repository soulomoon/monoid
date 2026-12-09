// Advanced mesh settings, read when the station starts. An absent choice uses the default BBRv3 controller.
export type Congestion = "cubic" | "bbr";
export const BACKUP_KEEP_ALIVE_MS = 5000;
export const BACKUP_IDLE_MS = 15000;

export function congestionOf(raw: any): Congestion {
  return raw?.network?.congestion === "cubic" ? "cubic" : "bbr";
}
export function backupSlowTimingOf(raw: any, allow = true): boolean {
  return allow && raw?.network?.backupSlowTiming !== false;
}
export function backupTimingOf(raw: any, allow = true): { backupKeepAliveMs: number; backupIdleMs: number } | {} {
  return backupSlowTimingOf(raw, allow) ? { backupKeepAliveMs: BACKUP_KEEP_ALIVE_MS, backupIdleMs: BACKUP_IDLE_MS } : {};
}
export function checkNetwork(raw: any): void {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("network: expected an object");
  if (raw.congestion !== undefined && raw.congestion !== "cubic" && raw.congestion !== "bbr") throw new Error("network.congestion: expected cubic or bbr");
  if (raw.backupSlowTiming !== undefined && typeof raw.backupSlowTiming !== "boolean") throw new Error("network.backupSlowTiming: expected a boolean");
}
export const networkView = (raw: any) => ({ congestion: congestionOf(raw) });
