// Operations needing a mesh connection (device proofs, bulk/file lanes, and duplex IO).
export function hubAdminPath(path: string): string {
  return path.startsWith("/admin/api/") ? path.slice("/admin/api".length) : path;
}

export function hubIrohOnlyPath(path: string): boolean {
  const route = hubAdminPath(path).split("?", 1)[0]!;
  return route === "/lock" || route.startsWith("/lock/") || route.startsWith("/mesh/leaf")
    || route === "/drive/read" || route === "/drive/upload" || route.startsWith("/preview/");
}
