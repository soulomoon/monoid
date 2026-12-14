// The mounts a Claude process is given besides `stillfail` (`sf-<display>` -> `/mcp/x/<mount>`): their form, and the
// display name that leaves every tool on them room within Claude's 64-character tool names. Kept apart from mcp.ts and
// managed-mcp-config.ts (which import each other) so both may use it. Pion: station_tools `managed_mcp.pion`.
import { createHash } from "node:crypto";

/// Claude Code / Anthropic API hard limit on full tool name length (`mcp__<server>__<tool>`).
export const CLAUDE_MAX_FULL_TOOL_NAME_LEN = 64;
/// What Claude's name of a mount begins with (`sf-<display>`).
export const CLAUDE_MCP_SERVER_PREFIX = "sf-";

/// The fewest characters a tool's own part of `mcp__sf-<display>__<tool>` is left: a longer display is shortened.
export const MIN_LOCAL_TOOL_NAME_LEN = 16;
/// The longest display name `sf-<display>` carries (38): `mcp__sf-` + display + `__` + 16 = 64.
export const MAX_MOUNT_DISPLAY_LEN = CLAUDE_MAX_FULL_TOOL_NAME_LEN - `mcp__${CLAUDE_MCP_SERVER_PREFIX}__`.length - MIN_LOCAL_TOOL_NAME_LEN;

/// What Claude is shown as `sf-<display>` for a server shown as `name`: itself, or one too long for its tools' names
/// shortened to `<head>_<hash6>` (sha256 of the whole name), the same bytes on the Pion station.
export function mountDisplayName(name: string): string {
  if (name.length <= MAX_MOUNT_DISPLAY_LEN) return name;
  return `${name.slice(0, MAX_MOUNT_DISPLAY_LEN - 7)}_${createHash("sha256").update(name).digest("hex").slice(0, 6)}`;
}

/// What Pi names the mount of a server shown as `display` (pi.ts `piSetup`). Pi keeps only `[A-Za-z0-9_]` of a server's
/// name in its tools' (`mcp__<server>__<tool>`), every other character `_`, so `sf-<display>` would make `dev-tools` and
/// `dev_tools` one name, and a server `plugins` the workspace's plugins' `sf_plugins`. A display that is already such a
/// name (not `plugins`, 45 at most, no `_` at either end and no `__`) is `sf_<display>`; any other is
/// `sfx_<head>_<hash8>` (sha256 of the display; its head that name with `_` runs folded, at most 35): never two alike,
/// whatever else is mounted, at most 48 with no `__`, so Pi's cut of a long tool name keeps it whole. The same bytes on
/// the Pion station (station_tools `pi_mount_name`).
const plainMount = (display: string): boolean =>
  display !== "" && display !== "plugins" && display.length <= 45 && !display.startsWith("_") && !display.endsWith("_") && !display.includes("__");

export function piMountName(display: string): string {
  const norm = display.replace(/[^A-Za-z0-9_]/g, "_");
  if (norm === display && plainMount(display)) return `sf_${display}`;
  const hash = createHash("sha256").update(display).digest("hex").slice(0, 8);
  const head = norm.replace(/_+/g, "_").replace(/^_+|_+$/g, "").slice(0, 35).replace(/_+$/, "");
  return head === "" ? `sfx_${hash}` : `sfx_${head}_${hash}`;
}

/// A mount a Claude process is given (`/mcp/x/<mount>`, shown as `sf-<display>`): `<display>=<server>`, this station's
/// (a session's or a managed one) and strictly that, or `<display>=<server>@<station>`, another station's pinned to it.
/// Every new mount carries `=`: a bare one is only ever a process's from before, resolved as it was. Read back by
/// `parseMount`.
export function mountOf(display: string, server: string, station?: string): string {
  return `${display}=${server}${station !== undefined ? `@${station}` : ""}`;
}

/// A mount's parts. `named` says the server was given by its real name after `<display>=`: exactly that one, never a
/// peer's for a local mount nor a tagged one for a pinned. Without it (a process's from before) a pinned
/// `<name>@<station>` may name the server with its station's tag (`<peerTag>_<server>`), and a bare one falls through
/// to a peer as it did.
export function parseMount(mount: string): { display: string; server: string; station?: string; named: boolean } {
  // (split as Pion `parse_mount` splits: neither a name nor a station id holds `@` or `=`)
  const at = mount.split("@");
  const pinned = at.length === 2 && at[0] !== "";
  const left = pinned ? at[0]! : mount;
  const eq = left.split("=");
  const named = eq.length === 2 && eq[0] !== "";
  const display = named ? eq[0]! : left;
  const server = named ? eq[1]! : left;
  return pinned ? { display, server, station: at[1]!, named } : { display, server, named };
}

