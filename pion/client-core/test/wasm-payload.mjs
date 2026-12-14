// Observe send's actual four i64 arguments in Wasm. Only send can run here. It forwards
// them to an import that can suspend, so we can check the allocations while Wasm waits.
import { loadPionCore, loadAsyncPionCore } from "../../../web/src/core/pion-host.ts";

function receiver() {
  const str = s => [s.length, ...new TextEncoder().encode(s)];
  const section = (id, ...data) => [id, data.length, ...data];
  const entry = (name, index) => [...str("pion_core_runtime_" + name), 0, index];
  return new WebAssembly.Module(Uint8Array.of(
    0,97,115,109,1,0,0,0,
    ...section(1, 2, 96,4,126,126,126,126,0, 96,0,0),
    ...section(2, 1, ...str("pion_rt"), ...str("bsh_ask"), 0,0),
    ...section(3, 2,0,1),
    ...section(5, 1,0,1),
    ...section(7, 5, ...str("memory"),2,0, ...entry("send",1),
      ...entry("start",2), ...entry("on_wake",2), ...entry("stop",2)),
    ...section(10, 2, 12,0,32,0,32,1,32,2,32,3,16,0,11, 3,0,0,11),
  ));
}

export async function probeSend() {
  const records = [];
  for (const load of [loadPionCore, loadAsyncPionCore]) {
    const async = load === loadAsyncPionCore;
    const live = new Map();
    let next = 8n, memory, fault;
    const check = (ok, reason) => { if (!ok) throw new Error(reason) };
    const unused = () => { throw new Error("unexpected import") };
    const api = {
      pion_ptr_alloc(size) {
        check(size > 0n, "zero sized allocation");
        const p = fault === "range" && live.size ? BigInt(memory.buffer.byteLength) + 1n : next;
        next += size;
        live.set(p, size);
        return p;
      },
      pion_ptr_free(p) { check(live.delete(p), "unexpected free") },
    };
    const core = await load(receiver(), () => ({
      imports: { pion_rt: api }, bindExports(exp) { memory = exp.memory },
    }), unused, view => ({
      bsh_wait: unused, pion_core_accounts_sync_dir: unused, pion_core_accounts_read: unused,
      pion_core_accounts_write_atomic: unused, pion_core_accounts_remove_atomic: unused,
      bsh_ask(j, jl, p, n) {
        function read() {
          check(!j || live.has(j), "JSON released early");
          check(!p || live.has(p), "payload released early");
          memory.grow(1);
          records.push({ async, args:[j,jl,p,n].map(Number), text:new TextDecoder().decode(view(j,jl)), data:[...view(p,n)] });
          if (fault === "send") throw new Error("send failed");
        }
        return async ? Promise.resolve().then(read) : read();
      },
    }));
    for (const data of [undefined, new Uint8Array(), Uint8Array.of(0,255,7)]) {
      const sent = core.send(data === undefined ? "" : "π", data);
      data?.fill(9);
      await sent;
      check(!live.size, "leaked send");
    }
    for (fault of ["send", "range"]) {
      let error;
      try { await core.send("{}", Uint8Array.of(1)) } catch (e) { error = e }
      check(!live.size && (fault === "send" ? error?.message === "send failed" : error instanceof RangeError),
        "missing failure or leaked allocation: " + fault);
    }
  }
  return records;
}
