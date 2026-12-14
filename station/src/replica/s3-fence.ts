// Only the conditional PUT of fence.enc publishes a root, its owner and its deletion log.
// Stage immutable objects first. Never use a read of the fence to authorize a later overwrite
// or DELETE of a reusable key. A paused writer can outlive its epoch.
import { createHash, createHmac } from "node:crypto";
import { parseEncryptionKey, sfb1Open, sfb1Seal } from "./crypto.ts";
import { HASH, STATION, WORKSPACE } from "./format.ts";
import { S3Client, S3HttpError, verifyS3Conditions } from "./s3.ts";

export type S3Tombstone = { sessionTag: string; deletedAt: number; archiveId: string | null };
export type FencePin = Readonly<{ owner: string; epoch: number; revision: number; hash: string; ledger: string | null }>;
const scope = Symbol("scope");
export type FenceState = Readonly<{ pin: FencePin; root: string | null; etag: string | null; [scope]: string }>;

const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const probes = new WeakMap<S3Client, Map<string, Promise<void>>>();

function check(ok: boolean): asserts ok {
  if (!ok) throw new Error("Invalid S3 fence or deletion log");
}

function integer(n: number): number {
  check(Number.isSafeInteger(n) && n >= 0);
  return n;
}

function decimal(s: string) {
  const n = integer(Number(s));
  check(String(n) === s);
  return n;
}

function fingerprint(s: string | null) {
  check(s === null || HASH.test(s));
  return s;
}

function eventLine(event: S3Tombstone): string {
  check(HASH.test(event.sessionTag) && (event.archiveId === null || /^[0-9a-f]{32}$/.test(event.archiveId)));
  return [event.sessionTag, integer(event.deletedAt), event.archiveId ?? "-"].join(" ");
}

function eventOf(line: string): S3Tombstone {
  const [sessionTag, at, id] = line.split(" ");
  const event = { sessionTag, deletedAt: decimal(at), archiveId: id === "-" ? null : id };
  check(eventLine(event) === line);
  return event;
}

function validate(pin: FencePin) {
  check(STATION.test(pin.owner) && integer(pin.epoch) >= 1 && integer(pin.revision) >= pin.epoch && HASH.test(pin.hash));
  fingerprint(pin.ledger);
}

// Even the first conditional PUT can overwrite a user object on a target that ignores
// preconditions. Check the existing marker before any writes. Keep one key per scope.
async function probe(client: S3Client, base: string, secret: Buffer, binding: string) {
  const tag = (part: string) => createHmac("sha256", secret).update("probe/v1/" + part + "/" + binding).digest("hex");
  const key = base + "/" + tag("key") + ".probe";
  const body = Buffer.from(tag("0"));
  const alternate = Buffer.from(tag("1"));
  const existing = await client.getVersioned(key, 4096).catch((e) => {
    if (e instanceof S3HttpError && e.status === 404) return null;
    throw e;
  });
  if (existing && !existing.body.equals(body) && !existing.body.equals(alternate)) {
    throw new Error("Unexpected S3 probe marker");
  }
  const marker = existing ?? { body, etag: await client.putConditional(key, body, null) };
  check(marker.etag !== null);
  await verifyS3Conditions(client, key, body, marker.body.equals(body) ? alternate : body, marker.etag);
}

export class S3Fence {
  readonly base: string;
  readonly #client: S3Client;
  readonly #key: Buffer;
  readonly #ws: string;
  readonly #origin: string;
  readonly #scope: string;
  readonly #source: string;

  constructor(client: S3Client, ws: string, origin: string) {
    check(WORKSPACE.test(ws) && STATION.test(origin));
    this.#client = client;
    this.#ws = ws;
    this.#origin = origin;
    const { bucket, prefix, encryptionKey } = client.target;
    this.#key = parseEncryptionKey(encryptionKey);
    const tag = (s: string) => createHmac("sha256", this.#key).update(s).digest("hex").slice(0, 32);
    this.base = (prefix ? prefix + "/" : "") + "archive/" + tag("ws:" + ws) + "/" + tag("origin:" + origin);
    // The same bucket can move to another endpoint. Only the in-flight state binds to the endpoint.
    this.#scope = digest([bucket, this.base].join("\n"));
    this.#source = digest(client.target.endpoint + "\n" + this.#scope);
  }

  sessionTag(key: string, createdAt: number): string {
    return createHmac("sha256", this.#key).update(["session", this.#scope, integer(createdAt), key].join("\n")).digest("hex");
  }

  #ctx(name: string) {
    return { ws: this.#ws, origin: this.#origin, logicalPath: "archive/" + this.#scope + "/" + name };
  }

  #state(pin: FencePin, root: string | null, etag: string | null): FenceState {
    validate(pin);
    return Object.freeze({ pin: Object.freeze(pin), root: fingerprint(root), etag, [scope]: this.#source });
  }

  /// Apply each page idempotently, newest first. Persist the returned pin only after all
  /// pages and the local cache invalidation succeed. On failure restart from the old pin.
  async read(pin: FencePin | null, apply: (events: S3Tombstone[]) => Promise<void>): Promise<FenceState | null> {
    if (pin) validate(pin);
    const obj = await this.#client.getVersioned(this.base + "/fence.enc", 4096).catch((e) => {
      if (pin === null && e instanceof S3HttpError && e.status === 404) return null;
      throw e;
    });
    if (!obj) return null;
    const fields = sfb1Open(this.#key, this.#ctx("fence"), obj.body).toString().split(" ");
    check(fields.length === 6 && fields[0] === "F1");
    const [, owner, ep, rev, root, ledger] = fields;
    const epoch = decimal(ep);
    const revision = decimal(rev);
    const hash = digest(obj.body);
    const state = this.#state({ owner, epoch, revision, hash, ledger: ledger === "-" ? null : ledger }, root === "-" ? null : root, obj.etag);
    if (pin && (epoch < pin.epoch || revision - pin.revision < epoch - pin.epoch ||
        (epoch === pin.epoch && owner !== pin.owner) || (revision === pin.revision && hash !== pin.hash))) {
      throw new Error("S3 fence rollback or fork");
    }
    let next = state.pin.ledger;
    let maxEpoch = epoch;
    let maxRevision = revision;
    while (next !== (pin?.ledger ?? null)) {
      check(next !== null);
      const { body } = await this.#client.getVersioned(this.base + "/" + next + "/tombstones.enc", 65536);
      check(digest(body) === next);
      const lines = sfb1Open(this.#key, this.#ctx("tombstones"), body).toString().split("\n");
      check(lines.length >= 2 && lines.length <= 513);
      const header = lines[0].split(" ");
      check(header.length === 4 && header[0] === "T1");
      const pageEpoch = decimal(header[1]);
      const pageRevision = decimal(header[2]);
      check(pageEpoch >= (pin?.epoch ?? 1) && pageEpoch <= maxEpoch && pageRevision > (pin?.revision ?? 0) &&
        pageRevision <= maxRevision && pageRevision > pageEpoch);
      next = fingerprint(header[3] === "-" ? null : header[3]);
      maxEpoch = pageEpoch;
      maxRevision = pageRevision - 1;
      await apply(lines.slice(1).map(eventOf));
    }
    return state;
  }

  async claim(owner: string): Promise<FenceState> {
    check(owner === this.#origin);
    return this.#publish(null, owner, 1, null, []);
  }

  /// Only a verified restore can name its former station. Never claim on an ordinary retry.
  async claimFormerly(previous: FenceState | null, owner: string, expectedOwner: string): Promise<FenceState> {
    check(expectedOwner === (previous?.pin.owner ?? this.#origin) && expectedOwner !== owner);
    return this.#publish(previous, owner, (previous?.pin.epoch ?? 1) + 1, previous?.root ?? null, []);
  }

  /// On conflict, read and replay again, then rebuild the root from the new state.
  async commit(previous: FenceState, owner: string, root: string | null, events: S3Tombstone[]): Promise<FenceState> {
    if (previous.pin.owner !== owner) throw new Error("S3 fence owner changed");
    return this.#publish(previous, owner, previous.pin.epoch, root, events);
  }

  async #publish(previous: FenceState | null, owner: string, epoch: number, root: string | null, events: S3Tombstone[]) {
    check(STATION.test(owner) && events.length <= 512);
    if (previous) check(previous[scope] === this.#source && !!previous.etag);
    fingerprint(root);
    const revision = integer(previous ? previous.pin.revision + 1 : epoch);
    let ledger = previous?.pin.ledger ?? null;
    const lines = events.map(eventLine);
    const client = this.#client;
    const checked = probes.get(client) ?? new Map<string, Promise<void>>();
    let ready = checked.get(this.#scope);
    if (!ready) {
      ready = probe(client, this.base, this.#key, this.#scope).catch((e) => { checked.delete(this.#scope); throw e; });
      checked.set(this.#scope, ready);
      probes.set(client, checked);
    }
    await ready;
    if (lines.length) {
      const page = ["T1", epoch, revision, ledger ?? "-"].join(" ") + "\n" + lines.join("\n");
      const sealed = sfb1Seal(this.#key, this.#ctx("tombstones"), Buffer.from(page));
      ledger = digest(sealed);
      await client.putConditional(this.base + "/" + ledger + "/tombstones.enc", sealed, null);
    }
    const fence = ["F1", owner, epoch, revision, root ?? "-", ledger ?? "-"].join(" ");
    const body = sfb1Seal(this.#key, this.#ctx("fence"), Buffer.from(fence));
    const etag = await client.putConditional(this.base + "/fence.enc", body, previous?.etag ?? null);
    return this.#state({ owner, epoch, revision, hash: digest(body), ledger }, root, etag);
  }
}
