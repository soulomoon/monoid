// client/iroh-wasm's Promise bindings (the web subset of iroh-bindings.ts).
// Each method takes its own Rust clone before yielding. free() drops the JS
// wrapper, not the operation, so a late open still needs close() or reset().
import type { NetworkCall } from "./pion-network.ts";

type Args = Record<string, unknown>;
type Entry = { entry: string; relay: string };
type Address = { id: string; relays?: string[]; meshScope?: string };
type Reason = { kind: string; reason: string };
type Stats = { rxBytes: number; txBytes: number };
type Bound = { free?(): void };
type BoundStream = Bound & {
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  stopped(): Promise<number | null>;
  reset(code: number): Promise<void>;
};
type BoundConnection = Bound & {
  remoteId(): string;
  paths(): { id: string; selected: boolean; relay: string | null; rttMs: number; txPackets: number; lostPackets: number }[];
  stats(): Stats;
  closeReason(): Reason | null;
  closedInfo(): Promise<Reason>;
  openBi(): Promise<BoundStream>;
  openUni(): Promise<BoundStream>;
  acceptBi(): Promise<BoundStream | null>;
  close(code: number, reason: string): void;
};
type BoundEndpoint = Bound & {
  id(): string;
  addAddr(addr: Address): void;
  relayStatus(): { url: string; connected: boolean; access: string }[];
  setRelayEntries(entries: Entry[]): Promise<void>;
  setDisabledRelays(peer: string, relays: string[]): Promise<void>;
  insertRelay(url: string, token?: string): Promise<void>;
  removeRelay(url: string): Promise<void>;
  networkChange(reconnectRelays?: boolean): Promise<void>;
  meshConfigure(config: Args): Promise<unknown>;
  meshUseLeaf(command: Args): Promise<void>;
  meshDetachLeaf(command: Args): Promise<void>;
  meshRemove(scope: string): Promise<void>;
  connect(addr: Address, alpn: Uint8Array, additional: Uint8Array[], givenUp: Promise<void>): Promise<BoundConnection>;
  close(): Promise<void>;
};
export type LoadIroh = () => Promise<{
  bind(options: {
    secretKey: Uint8Array; relayUrls: string[]; relayEntries?: Entry[]; relayAllowlist?: string[];
    relayToken?: string; backupKeepAliveMs?: number; backupIdleMs?: number;
  }): Promise<BoundEndpoint>;
}>;

const end = '{"end":true}';
class ShellError extends Error {}
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new ShellError("no handle");
  return value;
}
function string(value: unknown) {
  if (typeof value !== "string") throw new ShellError("invalid iroh argument");
  return value;
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(s => typeof s === "string")) throw new ShellError("invalid iroh list");
  return value;
}
function entries(value: unknown) {
  if (!Array.isArray(value)) throw new ShellError("invalid relay entries");
  return value.map(({ entry, relay }) => ({ entry: string(entry), relay: string(relay) }));
}
function address(value: unknown): Address {
  const { id, relays, meshScope, disabledRelays } = value as Args;
  if (disabledRelays !== undefined && strings(disabledRelays).length) throw new ShellError("unsupported dial relay filter");
  return { id: string(id), ...(relays !== undefined && { relays: strings(relays) }),
    ...(meshScope !== undefined && { meshScope: string(meshScope) }) };
}
function alpn(hex: string) {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new ShellError("invalid ALPN");
  return Uint8Array.from(hex.match(/../g) ?? [], pair => parseInt(pair, 16));
}

function free(resource: Bound) {
  try { resource.free?.() } catch { /* Continue releasing the other handles. */ }
}
async function discard(resource: BoundEndpoint | BoundConnection | BoundStream, code = 0) {
  try {
    if ("reset" in resource) await resource.reset(code);
    else if ("remoteId" in resource) resource.close(0, "");
    else await resource.close();
  } finally {
    free(resource);
  }
}

type Operations = Map<NetworkCall, string>;
function interrupt(operations: Operations) {
  for (const [call, op] of operations) {
    if (op === "istream.read" || op === "conn.acceptBi") call.answer(end);
    else call.fail(new ShellError("handle closed"));
  }
  operations.clear();
}
type Endpoint = { key: string; native?: BoundEndpoint; closing?: Promise<void>; pending: Operations };
type Connection = {
  parent: number; remote: string; native?: BoundConnection; closing: boolean; pending: Operations;
  closed: Promise<Reason | undefined>; reason?: Reason; stats?: Stats;
};
type Stream = {
  parent: number; native: BoundStream; uni: boolean; ended: boolean; finished: boolean; stopped: boolean; pending: Operations;
};

export function pionIroh(load: LoadIroh | undefined, allocate: () => number) {
  const endpoints = new Map<number, Endpoint>();
  const connections = new Map<number, Connection>();
  const streams = new Map<number, Stream>();

  function ask(op: string, args: Args) {
    try {
      if (op === "istream.datagrams" || op === "tap.opus") return false;
      const id = args.id;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) throw new ShellError("missing id");
      if (op.startsWith("iroh.")) {
        const e = required(endpoints.get(id));
        if (op === "iroh.endpointId") return e.key;
        if (op === "iroh.relayStatus") return e.native?.relayStatus() ?? [];
        if (op === "iroh.addAddr") {
          e.native?.addAddr(address(args.addr));
          return null;
        }
      } else {
        const c = required(connections.get(id));
        if (op === "conn.remoteId") return c.remote;
        if (op === "conn.paths") return c.native?.paths().map(p => ({ ...p, ip: null })) ?? [];
        if (op === "conn.stats") return c.native?.stats() ?? required(c.stats);
        if (op === "conn.closeReason") return c.native ? c.native.closeReason() ?? null : required(c.reason);
      }
      throw new ShellError("unsupported iroh operation");
    } catch (error) {
      throw error instanceof ShellError ? error : new Error("iroh query failed");
    }
  }

  function reset(id: number, s: Stream, code: number) {
    streams.delete(id);
    interrupt(s.pending);
    return discard(s.native, code);
  }

  function releaseStreams(id: number, c: Connection) {
    interrupt(c.pending);
    for (const [key, s] of streams) {
      if (s.parent === id) void reset(key, s, 0).catch(() => {});
    }
  }

  function closeConnection(id: number, c: Connection, code: number, reason: string, forget: boolean) {
    if (c.native && !c.closing) {
      c.closing = true;
      releaseStreams(id, c);
      try { c.native.close(code, reason) } catch {
        connections.delete(id);
        free(c.native);
        delete c.native;
        throw new ShellError("connection close failed");
      }
    }
    if (forget) {
      connections.delete(id);
      if (c.native) free(c.native);
      delete c.native;
    }
  }

  function closeEndpoint(id: number, e: Endpoint) {
    if (e.native) {
      const endpoint = e.native;
      delete e.native;
      interrupt(e.pending);
      for (const [key, c] of connections) {
        if (c.parent !== id || !c.native) continue;
        try { closeConnection(key, c, 0, "", false) } catch { /* Endpoint close retires it too. */ }
      }
      e.closing = discard(endpoint);
    }
    return e.closing;
  }

  // One native watch even if nobody is waiting. As in Shell::release_conn,
  // keep only the values a Gone handle can still answer until forget.
  function keepConnection(parent: number, native: BoundConnection) {
    const remote = native.remoteId();
    const watch = native.closedInfo();
    const id = allocate();
    const c: Connection = { parent, remote, native, closing: false, pending: new Map(),
      closed: watch.catch(() => undefined).then(reason => {
        if (c.native) {
          if (reason) c.reason = reason;
          try { c.stats = native.stats() } catch { /* The connection is gone. */ }
          releaseStreams(id, c);
          delete c.native;
          if (reason || c.closing) free(native);
          else void discard(native).catch(() => {});
        }
        return reason;
      }),
    };
    connections.set(id, c);
    return id;
  }

  async function bind(args: Args, bytes: Uint8Array | undefined, call: NetworkCall) {
    if (!load) throw new ShellError("iroh unavailable");
    if (bytes?.length !== 32) throw new ShellError("invalid endpoint key");
    if (args.allowPublicRelays || args.discovery || args.dscp != null || strings(args.alpns ?? []).length) {
      throw new ShellError("unsupported browser endpoint options");
    }
    // Page bindings also carry the native lookup and DHT preferences. Like
    // webIroh, use only the relay routes and their explicit allowlist.
    const module = await load();
    if (!call.active()) return;
    const native = await module.bind({
      secretKey: bytes, relayUrls: strings(args.relayUrls),
      ...(args.relayEntries !== undefined && { relayEntries: entries(args.relayEntries) }),
      ...(args.relayAllowlist !== undefined && { relayAllowlist: strings(args.relayAllowlist) }),
      ...(typeof args.relayToken === "string" && args.relayToken.length > 0 && { relayToken: args.relayToken }),
      ...(typeof args.backupKeepAliveMs === "number" && { backupKeepAliveMs: args.backupKeepAliveMs }),
      ...(typeof args.backupIdleMs === "number" && { backupIdleMs: args.backupIdleMs }),
    });
    let kept = false;
    try {
      if (!call.active()) return;
      const key = native.id();
      const id = allocate();
      call.answer(JSON.stringify({ id }));
      endpoints.set(id, { key, native, pending: new Map() });
      kept = true;
    } finally {
      if (!kept) await discard(native);
    }
  }

  async function operate(op: string, args: Args, bytes: Uint8Array | undefined, call: NetworkCall) {
    if (op === "iroh.bind") return bind(args, bytes, call);
    if (op === "iroh.accept") throw new ShellError("browser endpoints cannot accept connections");
    const { id, ...fields } = args;
    if (typeof id !== "number" || !Number.isSafeInteger(id)) throw new ShellError("missing id");
    const code = typeof args.code === "number" ? args.code : 0;
    let pending: Operations | undefined;
    try {
      if (op.startsWith("iroh.")) {
        const e = endpoints.get(id);
        if (op === "iroh.close") {
          if (e) {
            try { await closeEndpoint(id, e) } finally { if (args.forget === true) endpoints.delete(id) }
          }
          return call.answer("{}");
        }
        if (!e) throw new ShellError("no handle");
        const native = e.native;
        if (!native) {
          if (op === "iroh.setRelayEntries" || op === "iroh.networkChange") return call.answer("{}");
          throw new ShellError("endpoint closed");
        }
        pending = e.pending;
        pending.set(call, op);
        switch (op) {
          case "iroh.connect": {
            const promise = new Promise<void>(resolve => { call.dispose = resolve });
            const conn = await native.connect(address(args.addr), bytes ?? new Uint8Array(),
              strings(args.additional ?? []).map(alpn), promise);
            if (!call.active()) return discard(conn);
            try {
              const handle = keepConnection(id, conn);
              return call.answer(JSON.stringify({ id: handle }));
            } catch (error) {
              await discard(conn);
              throw error;
            }
          }
          case "iroh.setRelayEntries": await native.setRelayEntries(entries(args.entries)); break;
          case "iroh.disabledRelays":
            if (args.public) throw new ShellError("unsupported public relay filter");
            await native.setDisabledRelays(string(args.peer), strings(args.relays));
            break;
          case "iroh.insertRelay":
            if (args.token === undefined) await native.insertRelay(string(args.url));
            else await native.insertRelay(string(args.url), string(args.token));
            break;
          case "iroh.removeRelay": await native.removeRelay(string(args.url)); break;
          case "iroh.networkChange":
            if (args.reconnectRelays === true) await native.networkChange(true);
            else await native.networkChange();
            break;
          case "iroh.meshConfigure": return call.answer(JSON.stringify(await native.meshConfigure(fields)));
          case "iroh.meshUseLeaf": await native.meshUseLeaf(fields); break;
          case "iroh.meshDetachLeaf": await native.meshDetachLeaf(fields); break;
          case "iroh.meshRemove": await native.meshRemove(string(args.scope)); break;
          default: throw new ShellError("unsupported iroh operation");
        }
      } else if (op.startsWith("conn.")) {
        const c = required(connections.get(id));
        if (op === "conn.closed") return call.answer(JSON.stringify(required(await c.closed)));
        if (op === "conn.close") {
          closeConnection(id, c, code, typeof args.reason === "string" ? args.reason : "", args.forget === true);
          return call.answer("{}");
        }
        const accept = op === "conn.acceptBi";
        if (!c.native || c.closing) {
          if (accept) return call.answer(end);
          throw new ShellError("connection closed");
        }
        pending = c.pending;
        pending.set(call, op);
        const uni = op === "conn.openUni";
        let stream: BoundStream | null;
        if (accept) stream = await c.native.acceptBi();
        else if (uni) stream = await c.native.openUni();
        else if (op === "conn.openBi") stream = await c.native.openBi();
        else throw new ShellError("unsupported connection operation");
        if (!stream) return call.answer(end);
        if (!call.active()) return discard(stream);
        const handle = allocate();
        streams.set(handle, { parent: id, native: stream, uni, ended: uni, finished: false, stopped: false, pending: new Map() });
        return call.answer(JSON.stringify({ id: handle }));
      } else {
        const s = streams.get(id);
        if (op === "istream.reset") {
          if (s) await reset(id, s, code);
          return call.answer("{}");
        }
        const stream = required(s);
        pending = stream.pending;
        pending.set(call, op);
        let result = "{}";
        switch (op) {
          case "istream.tap": return call.answer('{"tapped":false}');
          case "istream.receiveMediaDatagrams": return call.answer("false");
          case "istream.read": {
            const chunk = stream.ended ? null : await stream.native.read();
            if (chunk != null) return call.answer("{}", chunk);
            stream.ended = true;
            result = end;
            break;
          }
          case "istream.write":
            if (stream.finished) throw new ShellError("stream finished");
            await stream.native.write(bytes ?? new Uint8Array());
            break;
          case "istream.finish":
            await stream.native.finish();
            stream.finished = true;
            break;
          case "istream.stopped":
            result = JSON.stringify({ code: await stream.native.stopped() ?? null });
            stream.stopped = true;
            break;
          default: throw new ShellError("unsupported stream operation");
        }
        // A measurement still asks for stopped after finish on a uni stream.
        if (stream.finished && (stream.uni ? stream.stopped : stream.ended) && streams.delete(id)) free(stream.native);
        return call.answer(result);
      }
      call.answer("{}");
    } finally {
      pending?.delete(call);
    }
  }

  return {
    ask,
    call(op: string, args: Args, body: Uint8Array | undefined, call: NetworkCall) {
      void operate(op, args, body, call).catch(error => {
        call.fail(error instanceof ShellError ? error : new Error("iroh operation failed"));
      });
    },
    shutdown() {
      for (const [id, c] of connections) {
        try { closeConnection(id, c, 0, "", true) } catch { /* Continue with the other connections. */ }
      }
      for (const [id, e] of endpoints) void closeEndpoint(id, e)?.catch(() => {});
      endpoints.clear();
    },
  };
}
