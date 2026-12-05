// The station's relay token: what still.fail's relays ask of an endpoint before carrying its packets once they enforce
// it (cloud/src/grants.ts `signRelayToken`, bound to this station's endpoint id). The cloud gives it on the presence
// socket (`{ type: "relay_token", token, expires_at }`, cloud/src/station.ts) as the socket opens and again once half
// its life has gone. Kept in `<data>/mesh/relay-token.json` (0600) so an endpoint bound after a restart carries it from
// its first connect (mesh.ts), and given to every relay the endpoint is on as it changes (relays.ts `keepRelays`).
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { log } from "../ops/log.ts";

export type RelayToken = { token: string; expiresAt: number };

/// One station's relay token, its file and who listens for a new one.
export class RelayTokens {
  readonly #path: string;
  #current: RelayToken | null = null;
  #loaded: Promise<void> | null = null;
  #listeners = new Set<(token: RelayToken) => void>();
  #heard = new Set<(token: RelayToken) => void>();
  #seq = 0;
  #writing: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  /// The one kept on disk, read once (none, or one unreadable: none).
  load(): Promise<void> {
    return (this.#loaded ??= readFile(this.#path, "utf8").then(
      (text) => {
        const kept = tokenOf(JSON.parse(text));
        if (kept !== null && this.#current === null) this.#current = kept;
      },
      () => {},
    ).catch(() => {}));
  }

  /// The latest, unless it expired by `nowMs` (none then: a relay refuses an expired one as it does none).
  current(nowMs: number): RelayToken | null {
    const c = this.#current;
    return c !== null && c.expiresAt * 1000 > nowMs ? c : null;
  }

  /// A token the cloud gave (a frame's `token` and `expires_at`): kept, written, and told those listening when it is new.
  take(frame: unknown): boolean {
    const given = tokenOf(frame);
    if (given === null) return false;
    for (const listener of this.#heard) listener(given);
    if (this.#current?.token === given.token) return false;
    this.#current = given;
    void this.#save(given);
    for (const listener of this.#listeners) listener(given);
    return true;
  }

  /// Once every token taken so far is written.
  written(): Promise<void> {
    return this.#writing;
  }

  /// Told every token the cloud gives, the same again too (each presence socket's opening brings it).
  hear(listener: (token: RelayToken) => void): () => void {
    this.#heard.add(listener);
    return () => void this.#heard.delete(listener);
  }

  listen(listener: (token: RelayToken) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /// Written in turn, the newest last: never a token older than the one held left on disk.
  #save(token: RelayToken): Promise<void> {
    return (this.#writing = this.#writing.then(async () => {
      const tmp = `${this.#path}.${process.pid}.${++this.#seq}.tmp`;
      try {
        await mkdir(dirname(this.#path), { recursive: true });
        await writeFile(tmp, JSON.stringify({ token: token.token, expires_at: token.expiresAt }), { mode: 0o600 });
        await rename(tmp, this.#path);
      } catch (e) {
        log.warn("mesh", "the relay token was not kept", { error: (e as Error).message });
      }
    }));
  }
}

/// `{ token, expires_at }` as the cloud says it (expires_at in seconds), or none.
function tokenOf(v: unknown): RelayToken | null {
  const o = v as { token?: unknown; expires_at?: unknown } | null;
  if (typeof o?.token !== "string" || o.token.length === 0 || o.token.length > 8192) return null;
  if (typeof o.expires_at !== "number" || !Number.isFinite(o.expires_at)) return null;
  return { token: o.token, expiresAt: o.expires_at };
}

const kept = new WeakMap<object, RelayTokens>();

/// The relay token of the station whose data directory is `cloud.data` (one per cloud state, made on first use: a
/// state a test makes without its constructor has one too).
export function relayTokensOf(cloud: { data: string }): RelayTokens {
  let tokens = kept.get(cloud);
  if (tokens === undefined) kept.set(cloud, (tokens = new RelayTokens(join(cloud.data, "mesh", "relay-token.json"))));
  return tokens;
}
