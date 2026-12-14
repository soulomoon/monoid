import { hex, sha256, utf8 } from "../util.ts";

const managedUploadPath = /^(?:[A-Za-z]:)?[/\\](?:[^/\\]*[/\\])*session-uploads[/\\]([0-9a-f]{24})[/\\]([^/\\]+)$/;

/// The station keeps external workspace uploads in a directory named after the session's SHA-256.
/// Index the candidates once, and only when an attachment names one of those directories.
export function managedUploadOwner(keys: () => Iterable<string>): (path: string) => string | undefined {
  let owners: Map<string, string> | undefined;
  return (path) => {
    if (!path.includes("session-uploads")) return undefined;
    const match = managedUploadPath.exec(path);
    if (match === null || match[2] === "." || match[2] === "..") return undefined;
    if (owners === undefined) {
      owners = new Map();
      for (const key of keys()) owners.set(hex(sha256(utf8(key))).slice(0, 24), key);
    }
    return owners.get(match[1]!);
  };
}
