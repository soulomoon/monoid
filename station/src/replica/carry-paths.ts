import { isAbsolute, join, relative, resolve, sep } from "node:path";

/// Whether `name` is a safe single filename (no path separators, `:`, NUL, `.`, `..`, or Windows device names).
const WIN_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
export function validSingleFilename(name: string): boolean {
  if (name === "" || name === "." || name === "..") return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c === 0 || c === 47 || c === 92 || c === 58) return false;
  }
  const base = name.split(".")[0]!.replace(/ +$/, "");
  return !WIN_DEVICE.test(base);
}

/// Extract exact 2-level `<root>/sessions/<connect>/<id>` room for a path under `dataDir`, or null.
export function sessionRoomOfPath(dataDir: string, path: string): string | null {
  const root = resolve(dataDir);
  const sessionsRoot = join(root, "sessions");
  const rel = relative(sessionsRoot, resolve(path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  if (parts.length < 2 || !parts[0] || !parts[1] || parts[0] === "." || parts[0] === ".." || parts[1] === "." || parts[1] === "..") return null;
  return join(sessionsRoot, parts[0], parts[1]);
}
