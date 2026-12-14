// Which item a list's page has open: its path's segment after the list's (`/users/<id>`), decoded once, as the list's
// links encode it (`encodeURIComponent`, console.tsx): an item's id holds `:` `@` `+` `%` (an email given rights before
// anyone signed in with it, `email:lin+1@example.test`), which wouter's own decoding (decodeURI) leaves encoded or
// decodes twice. Read from the router's location as it is, never as wouter decoded it.
import { useRouter } from "wouter-preact";

/** The open item's id under `base` in `pathname`, decoded once (a malformed one as it is); none where none is open. */
export function detailId(pathname: string, base: string): string | undefined {
  if (!pathname.startsWith(`${base}/`)) return undefined;
  const segment = pathname.slice(base.length + 1).split("/")[0] ?? "";
  if (segment === "") return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The open item's id under `base`, from the router's location as it is. */
export function useDetailId(base: string): string | undefined {
  const router = useRouter();
  const [path] = (router.hook as (r: typeof router) => [string, unknown])(router);
  return detailId(path, base);
}
