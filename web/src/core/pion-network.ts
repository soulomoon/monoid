// One Pion shell's network calls. A call ID names one wait, a handle owns the connection.
import { pionIroh, type LoadIroh } from "./pion-iroh.ts";
import { openSocket, type Socket } from "./pion-socket.ts";

type Args = Record<string, unknown>;
type Frame = (id: bigint, text: string, bytes?: Uint8Array) => Uint8Array;
type Reader = ReadableStreamDefaultReader<Uint8Array>;
export type NetworkCall = {
  active(): boolean;
  cancellable: boolean;
  answer(text: string, bytes?: Uint8Array): void;
  fail(error: unknown): void;
  dispose(): void;
  deadline(ms: number | undefined, reason: string): void;
};

function ms(value: unknown) {
  return typeof value === "number" && value > 0 ? Math.trunc(value) : undefined;
}

function release(reader: Reader | undefined) {
  if (!reader) return;
  void reader.cancel().catch(() => {});
  reader.releaseLock();
}

// A browser cannot withdraw just one read() from a reader. Keep that pull (and at
// most one unclaimed result) for the next caller, even after a timeout or cancel.
function stream(reader: Reader | undefined, controller: AbortController) {
  const queue = new Map<NetworkCall, number | undefined>();
  let pulling = false;
  let piece: Uint8Array | undefined;
  let failure: { error: unknown } | undefined;
  let closed = false;

  function pump() {
    if (closed) return;
    for (const [call, stall] of queue) {
      if (failure) {
        call.fail(failure.error);
      } else if (!reader) {
        queue.delete(call);
        call.answer('{"end":true}');
      } else if (piece) {
        queue.delete(call);
        call.answer("{}", piece);
        piece = undefined;
      } else {
        call.deadline(stall, "nothing more came");
        if (!pulling) {
          pulling = true;
          reader.read().then(result => {
            if (closed) return;
            pulling = false;
            if (result.done) {
              reader?.releaseLock();
              reader = undefined;
            } else piece = result.value;
            pump();
          }, error => {
            if (closed) return;
            reader?.releaseLock();
            reader = undefined;
            controller.abort();
            failure = { error };
            pump();
          });
        }
        return;
      }
    }
  }

  return {
    read(call: NetworkCall, stall: number | undefined) {
      queue.set(call, stall);
      call.dispose = () => {
        const first = queue.keys().next().value === call;
        queue.delete(call);
        if (first && !failure) pump();
      };
      if (queue.size === 1) pump();
    },
    close() {
      closed = true;
      for (const call of queue.keys()) call.fail(new Error("cancelled"));
      release(reader);
      controller.abort();
    },
  };
}

export function pionNetwork(frame: Frame, loadIroh?: LoadIroh) {
  const pending = new Map<bigint, NetworkCall>();
  const streams = new Map<number, ReturnType<typeof stream>>();
  const sockets = new Map<number, Socket>();
  let next = 0;
  const iroh = pionIroh(loadIroh, () => ++next);

  function run(id: bigint, start: (call: NetworkCall) => void) {
    if (pending.has(id)) throw new Error("duplicate call");
    return new Promise<Uint8Array>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      function finish() {
        if (pending.get(id) !== call) return false;
        pending.delete(id);
        clearTimeout(timer);
        return true;
      }
      const call: NetworkCall = {
        active: () => pending.get(id) === call,
        cancellable: true,
        dispose() {},
        answer(text, bytes) {
          if (!call.active()) return;
          const answer = frame(id, text, bytes);
          if (finish()) resolve(answer);
        },
        fail(error) {
          if (!finish()) return;
          reject(error);
          call.dispose();
        },
        deadline(ms, reason) {
          clearTimeout(timer);
          timer = undefined;
          if (ms === undefined) return;
          // Browser timers take a signed 32-bit delay. A longer wait must not expire immediately.
          const arm = (left: number) => {
            const delay = Math.min(left, 0x7fffffff);
            timer = setTimeout(() => {
              if (left > delay) arm(left - delay);
              else call.fail(new Error(`${reason} within ${ms} ms`));
            }, delay);
          };
          arm(ms);
        },
      };
      pending.set(id, call);
      try { start(call) } catch (error) { call.fail(error) }
    });
  }

  async function send(call: NetworkCall, open: boolean, url: string, init: RequestInit, args: Args) {
    const controller = new AbortController();
    let reader: Reader | undefined;
    call.dispose = () => {
      release(reader);
      controller.abort();
    };
    call.deadline(ms(args.timeoutMs), "no answer");
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (controller.signal.aborted) {
      await response.body?.cancel();
      return;
    }
    if (response.type === "opaqueredirect" || response.status === 0) {
      void response.body?.cancel().catch(() => {});
      throw new Error("HTTP response unavailable to the browser");
    }
    const head = {
      status: response.status, headers: [...response.headers.entries()], redirected: response.redirected,
    };
    reader = response.body?.getReader();
    if (open) {
      const id = ++next;
      call.answer(JSON.stringify({ ...head, id }));
      streams.set(id, stream(reader, controller));
      return;
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    const stall = ms(args.stallMs);
    while (reader) {
      call.deadline(stall, "nothing more came");
      const part = await reader.read();
      if (controller.signal.aborted) return;
      if (part.done) {
        reader.releaseLock();
        reader = undefined;
        break;
      }
      chunks.push(part.value);
      length += part.value.length;
    }
    if (chunks.length === 1) return call.answer(JSON.stringify(head), chunks[0]);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    call.answer(JSON.stringify(head), bytes);
  }

  return {
    ask: iroh.ask,
    iroh(id: bigint, op: string, args: Args, body?: Uint8Array) {
      return run(id, call => {
        // Only handshakes have a givenUp signal. The core discards interrupted
        // bind and stream opens by closing or resetting the returned handle.
        call.cancellable = op === "iroh.connect";
        iroh.call(op, args, body, call);
      });
    },
    call(id: bigint, op: string, args: Args, body?: Uint8Array<ArrayBuffer>) {
      if (op === "ws.open") {
        return run(id, call => {
          call.deadline(ms(args.timeoutMs) ?? 20_000, "websocket: open timed out");
          openSocket(args, call, socket => {
            const handle = ++next;
            call.answer(JSON.stringify({ id: handle }));
            sockets.set(handle, socket);
          });
        });
      }
      if (op === "fetch" || op === "stream.open") {
        const { method, url, redirect } = args;
        if (typeof method !== "string") throw new Error("missing method");
        if (typeof url !== "string") throw new Error("missing url");
        const headers = new Headers();
        if (Array.isArray(args.headers)) {
          for (const pair of args.headers) {
            if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
              headers.append(pair[0], pair[1]);
            }
          }
        }
        const init: RequestInit = {
          method, headers, redirect: redirect === "follow" || redirect === "error" ? redirect : "manual",
        };
        if (body) init.body = body;
        return run(id, call => {
          void send(call, op === "stream.open", url, init, args).catch(call.fail);
        });
      }
      const handle = args.id;
      if (typeof handle !== "number" || !Number.isSafeInteger(handle) || handle < 0) throw new Error("missing id");
      if (op === "ws.close") {
        const socket = sockets.get(handle);
        sockets.delete(handle);
        socket?.close();
        return frame(id, "{}");
      }
      if (op === "ws.next" || op === "ws.send") {
        const socket = sockets.get(handle);
        if (!socket) throw new Error("no handle " + handle);
        if (op === "ws.next") return run(id, socket.next);
        if (body) socket.send(body);
        else if (typeof args.text === "string") socket.send(args.text);
        else throw new Error("missing text");
        return frame(id, "{}");
      }
      const response = streams.get(handle);
      if (op === "stream.close") {
        streams.delete(handle);
        response?.close();
        return frame(id, "{}");
      }
      if (!response) throw new Error("no handle " + handle);
      return run(id, call => response.read(call, ms(args.stallMs) ?? ms(args.timeoutMs)));
    },
    cancel(text: string) {
      // Shell::give_up sends exactly one Int64. JSON.parse would round adjacent IDs above 2^53.
      const match = /^\s*\{\s*"id"\s*:\s*(0|[1-9]\d*)\s*\}\s*$/.exec(text);
      if (!match) throw new Error("missing id");
      const call = pending.get(BigInt(match[1]!));
      if (!call?.cancellable) return false;
      call.fail(new Error("cancelled"));
      return true;
    },
    shutdown() {
      iroh.shutdown();
      for (const socket of sockets.values()) socket.close();
      sockets.clear();
      for (const response of streams.values()) response.close();
      streams.clear();
      for (const call of pending.values()) call.fail(new Error("cancelled"));
    },
  };
}
