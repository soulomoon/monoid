// A WebCore seen from its ports. The host can emit while connect is still running
// (the synchronous FakeHost), or to an old client after disconnect. Neither reaches a page.
import type { WebCore } from "../src/hosts/web.ts";

type Frame = {
  id: number; auth?: { conn: number }; conn?: number; authGen?: number;
  value?: unknown; ok?: unknown; v?: string | null; same?: boolean;
  from?: number; delta?: unknown[]; error?: { code: string }; bytes?: Uint8Array;
};

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}

export function ports() {
  const live = new Map<number, string>();
  const log: { client: number; to: string | undefined; frame: Frame }[] = [];
  let changed = Promise.withResolvers<void>();
  function emit(client: number, message: unknown) {
    log.push({ client, to: live.get(client), frame: message as Frame });
    changed.resolve();
    changed = Promise.withResolvers<void>();
  }
  // A worker waits on actual output. A TestClock host can drain its own work instead.
  async function until(done: () => boolean) {
    while (!done()) await changed.promise;
  }
  function connect(core: WebCore, label: string) {
    const client = core.connect();
    check(!live.has(client), "duplicate live client");
    live.set(client, label);
    return client;
  }
  function disconnect(core: WebCore, client: number) {
    live.delete(client);
    core.disconnect(client);
  }
  return { log, emit, connect, disconnect, until };
}

export async function checkPorts(
  core: WebCore,
  route: ReturnType<typeof ports>,
  timing: "registered" | "inline",
  drain = route.until,
) {
  const { log, connect, disconnect } = route;
  let next = 0;
  async function batch(count: number) {
    // Disconnect can finish a cancelled stream on its old client. Keep it in
    // the host log, but it has no registered port to receive it.
    const pending = () => log.slice(next).filter(r => r.to !== undefined || r.frame.auth);
    await drain(() => pending().length >= count);
    const frames = pending();
    next = log.length;
    check(frames.length === count, "unexpected number of replies: " + JSON.stringify(frames.map(f => [f.client, f.frame.id])));
    return frames;
  }
  const a = connect(core, "A"), b = connect(core, "B");
  const connections = new Map<number, number>();
  async function handshake(clients: [number, string][]) {
    const first = await batch(clients.length);
    for (const [client, label] of clients) {
      const record = first.find(r => r.client === client);
      check(record && record.to === (timing === "inline" ? undefined : label), "initial auth delivery");
      const { id, auth } = record.frame;
      check(id === 0 && auth && Number.isSafeInteger(auth.conn) && auth.conn > 0, "missing initial auth");
      connections.set(client, auth.conn);
      core.receive(client, { id: 1, call: "client.syncAuth" });
    }
    const replies = await batch(2 * clients.length);
    for (const [client, label] of clients) {
      const pair = replies.filter(r => r.to === label && r.client === client);
      check(pair.length === 2 && pair[0].frame.id === 0 && pair[0].frame.auth?.conn === connections.get(client), "syncAuth snapshot");
      check(pair[1].frame.id === 1 && pair[1].frame.ok === null, "syncAuth reply");
    }
  }
  await handshake([[a, "A"], [b, "B"]]);
  check(connections.get(a)! < connections.get(b)!, "connection order");
  async function paired(id: number, extra: object) {
    for (const client of [a, b]) core.receive(client, { id, subscribe: { topic: "changelog" }, keyed: true, ...extra });
    const replies = await batch(2);
    return [a, b].map((client, i) => {
      const r = replies.find(x => x.client === client);
      check(r && r.to === ["A", "B"][i] && r.frame.id === id && r.frame.conn === connections.get(client), "subscription route");
      return r.frame;
    });
  }
  const initial = await paired(2, {});
  check(initial.every(m => "value" in m), "missing whole topic");
  core.receive(a, { id: 2, unsubscribe: true, keep: true });
  const [kept] = await batch(1);
  const have = kept.frame.v;
  check(kept.client === a && kept.to === "A" && kept.frame.id === 2 && kept.frame.conn === connections.get(a) && typeof have === "string", "keep");
  // Only B still has source 2. Only A received its token.
  const [whole, delta] = await paired(3, { from: 2 });
  check("value" in whole && delta.from === 2 && Array.isArray(delta.delta), "from crossed clients");
  const [same, other] = await paired(4, { have });
  check(same.same === true && "value" in other, "have crossed clients");
  return {
    a, b, connections,
    async reconnect() {
      disconnect(core, a);
      next = log.length;
      const c = connect(core, "C");
      check(c !== a, "old client reused");
      await handshake([[c, "C"]]);
      check(connections.get(c)! > connections.get(b)!, "reconnected client did not advance");
      core.receive(c, { id: 2, subscribe: { topic: "changelog" }, keyed: true, have });
      const [reply] = await batch(1);
      check(reply.client === c && reply.to === "C" && reply.frame.id === 2 && reply.frame.conn === connections.get(c) && "value" in reply.frame, "C inherited A's token");
      return c;
    },
  };
}
