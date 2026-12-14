// Multiplex each browser tab's request and subscription IDs onto disjoint core IDs so multiple tabs sharing one
// worker never answer each other, and route each core message back to the tab and local ID it was asked under.
// A subscription let go of with `keep: true` stays routed until the core says its version (`{ id, v }`, a token or
// null): the app's client (pion/app's `Client::take`) waits for that word before it asks the topic again, and a word
// dropped here left the topic waiting for good. A subscription's `from` (another subscription of the same tab) is
// rewritten both ways, never pointing at another tab's subscription.
export type SubEntry = {
  client: number;
  localId: number;
  isSub: boolean;
  keeping?: boolean;
  composerPickedIds?: number[];
};

export type Outbound = {
  client: number;
  msg: Record<string, unknown>;
  // The picked files a refused `composer.add` registered, to let go of.
  release?: number[];
};

export class WorkerSubMux {
  private nextCoreId = 0;
  private readonly coreToClient = new Map<number, SubEntry>();
  private readonly clientSubs = new Map<number, Map<number, number>>();

  // A core ID no tab asked under (the worker's own calls).
  allocate(): number {
    return ++this.nextCoreId;
  }

  connect(client: number): void {
    if (!this.clientSubs.has(client)) this.clientSubs.set(client, new Map());
  }

  // What to send the core for a tab's message with a numeric `id`, in order (an earlier subscription the same local
  // ID replaces is let go of first). Empty when there is nothing to send.
  inbound(client: number, msg: Record<string, unknown>, composerPickedIds?: number[]): Record<string, unknown>[] {
    const localId = msg.id;
    const subs = this.clientSubs.get(client);
    if (typeof localId !== "number" || !subs) return [];
    if ("unsubscribe" in msg) {
      const coreId = subs.get(localId);
      if (coreId === undefined) return [];
      subs.delete(localId);
      const entry = this.coreToClient.get(coreId);
      if (msg.keep === true && entry) entry.keeping = true;
      else this.coreToClient.delete(coreId);
      return [{ ...msg, id: coreId }];
    }
    const out: Record<string, unknown>[] = [];
    const isSub = "subscribe" in msg;
    if (isSub) {
      const existing = subs.get(localId);
      if (existing !== undefined) {
        this.coreToClient.delete(existing);
        subs.delete(localId);
        out.push({ id: existing, unsubscribe: true });
      }
    }
    const coreId = ++this.nextCoreId;
    this.coreToClient.set(coreId, { client, localId, isSub, ...(composerPickedIds ? { composerPickedIds } : {}) });
    let rewritten: Record<string, unknown> = { ...msg, id: coreId };
    if (isSub && "from" in msg) {
      const fromCore = typeof msg.from === "number" ? subs.get(msg.from) : undefined;
      if (fromCore !== undefined) rewritten.from = fromCore;
      else {
        const { from: _, ...rest } = rewritten;
        rewritten = rest;
      }
    }
    if (isSub) subs.set(localId, coreId);
    out.push(rewritten);
    return out;
  }

  // Where a core message with a numeric `id` goes, rewritten to its tab's IDs; undefined when no tab waits for it.
  outbound(msg: Record<string, unknown>): Outbound | undefined {
    const id = msg.id;
    if (typeof id !== "number") return undefined;
    const entry = this.coreToClient.get(id);
    if (!entry) return undefined;
    let release: number[] | undefined;
    if (!entry.isSub && ("ok" in msg || "error" in msg)) {
      this.coreToClient.delete(id);
      if ("error" in msg && entry.composerPickedIds) release = entry.composerPickedIds;
    } else if (entry.keeping && "v" in msg) {
      this.coreToClient.delete(id);
    }
    let rewritten: Record<string, unknown> = { ...msg, id: entry.localId };
    if ("from" in msg) {
      const fromEntry = typeof msg.from === "number" ? this.coreToClient.get(msg.from) : undefined;
      if (fromEntry && fromEntry.client === entry.client) rewritten.from = fromEntry.localId;
      else {
        const { from: _, ...rest } = rewritten;
        rewritten = rest;
      }
    }
    return { client: entry.client, msg: rewritten, ...(release ? { release } : {}) };
  }

  // The tab's live subscriptions to let go of in the core; everything routed to it is forgotten.
  disconnect(client: number): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const subs = this.clientSubs.get(client);
    this.clientSubs.delete(client);
    if (subs) for (const coreId of subs.values()) out.push({ id: coreId, unsubscribe: true });
    for (const [coreId, entry] of this.coreToClient) {
      if (entry.client === client) this.coreToClient.delete(coreId);
    }
    return out;
  }

  // How many core IDs are still routed (tests).
  get routed(): number {
    return this.coreToClient.size;
  }

  clear(): void {
    this.coreToClient.clear();
    this.clientSubs.clear();
  }
}
