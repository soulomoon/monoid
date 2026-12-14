// Fixed behavior of the web worker. No native sockets, Apple performance counters,
// E2E environment or secure-store self-test. The device mode is supplied separately.
import { collate } from "../../../client/collate.ts";
import type { PionMemory } from "./pion-host.ts";

const decode = new TextDecoder("utf-8", { fatal: true });
const encode = new TextEncoder();

export function pionCapabilities(mem: PionMemory) {
  return {
    pion_core_log_warn(ptr: bigint, len: bigint) {
      if (ptr && len > 0n) console.warn("[pion-core] " + decode.decode(mem.view(ptr, len)));
    },
    pion_core_thread_cpu_us: () => -1n,
    pion_core_dscp_supported: () => 0,
    // Non-Apple and non-E2E branches of core_runtime_bridge.c.
    pion_core_perf_on: () => 0,
    pion_core_perf_note(_ptr: bigint, _len: bigint) {},
    pion_core_e2e_handover_auto: () => 0,
    pion_core_e2e_handover_by_tests: () => 0,
    pion_core_e2e_trace_requests: () => 0,
    pion_core_e2e_use_mesh: () => 0,
    pion_core_e2e_hub_timeout_ms: (_which: number) => 0,
    pion_core_e2e_emit_trace_line(_ptr: bigint, _len: bigint) {},
    pion_core_secure_test_asked: () => 0,
    // The web host cannot create native TCP listeners (core_app_calls.h).
    pion_core_listen_can: () => 0,
    pion_core_listen_close_all() {},

    // browse_collation.pion expects a rank per input, including equal ranks for ties.
    pion_core_collate_names(ptr: bigint, len: bigint, out: bigint) {
      if (!ptr || !len) return mem.answer(undefined, out);
      const text = decode.decode(mem.view(ptr, len));
      let ask;
      try { ask = JSON.parse(text) } catch { return mem.answer(undefined, out) }
      const names: unknown = ask?.names;
      if (!Array.isArray(names) || !names.every(name => typeof name === "string")) {
        return mem.answer(undefined, out);
      }
      return mem.answer(encode.encode(JSON.stringify({ value: collate(names) })), out);
    },
    // The collation answer shares the allocator and release contract of core_secure.h.
    pion_core_secure_free(ptr: bigint, len: bigint) {
      if (!ptr) return;
      mem.view(ptr, len).fill(0);
      mem.free(ptr);
    },
  };
}
