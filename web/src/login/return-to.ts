/** Where a page given `?return_to=` goes once signed in: a path of this origin, else its root. */
export function returnTo(query: string): string {
  const to = new URLSearchParams(query).get("return_to") ?? "/";
  if (!to.startsWith("/") || to.startsWith("//")) return "/";
  // Resolve as the browser does: a backslash or an ignored control character can turn a path into another host.
  const base = "https://return.invalid";
  try {
    const url = new URL(to, base);
    const path = url.pathname;
    if (url.origin !== base || path.startsWith("//") || path.startsWith("/auth/") || path.startsWith("/login")) return "/";
    return path + url.search + url.hash;
  } catch {
    return "/";
  }
}

/** The sign-in page's address for a page at `at`, which it comes back to whole once signed in: its path, query and
 * fragment (an invitation's token is its fragment, `/invite#<token>`). */
export function signInFrom(at: { pathname: string; search: string; hash: string }): string {
  return `/login?return_to=${encodeURIComponent(at.pathname + at.search + at.hash)}`;
}

/** Where a sign-in kept as `raw` (signin.ts's pending record, this tab's) began: where trying it again goes back to,
 * the root for a record that is none or not one. */
export function begunAt(raw: string | null): string {
  try {
    const to = (JSON.parse(raw ?? "null") as { returnTo?: unknown } | null)?.returnTo;
    return typeof to === "string" ? returnTo(new URLSearchParams({ return_to: to }).toString()) : "/";
  } catch {
    return "/";
  }
}
