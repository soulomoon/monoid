// URL policy for the isolated pool login context. Check a URL again whenever Chrome asks for it.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPublic } from "../links/preview.ts";
import { wall } from "../ops/fibers.ts";

export { poolCallbackPort } from "../ops/command-output.ts";

function parsed(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.username === "" && url.password === "" ? url : null;
  } catch {
    return null;
  }
}

function publicHost(host: string): boolean {
  if (isIP(host) !== 0) return isPublic(host);
  return host.includes(".") && ![".localhost", ".local", ".internal"].some((suffix) => host.endsWith(suffix));
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function poolRequestAllowed(raw: string, port: number | null): boolean {
  const url = parsed(raw);
  if (url === null) return false;
  if (url.protocol === "http:") {
    return port !== null && url.port === String(port) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  }
  return (url.protocol === "https:" || url.protocol === "wss:") && publicHost(hostOf(url));
}

/// Resolve the requested new tab before opening it. Chrome still checks every request, including redirects.
export async function poolTabUrl(raw: string, resolve: (host: string) => Promise<{ address: string }[]> = (host) => wall.within(2500, lookup(host, { all: true }), "the browser hostname did not resolve")): Promise<string | null> {
  const url = parsed(raw);
  if (!raw.toLowerCase().startsWith("https://") || url?.protocol !== "https:" || !poolRequestAllowed(raw, null)) return null;
  const host = hostOf(url);
  if (isIP(host) !== 0) return url.href;
  const addresses = await resolve(host).catch(() => []);
  return addresses.length > 0 && addresses.every(({ address }) => isPublic(address)) ? url.href : null;
}
