// Registries and station answers of `GET /plugins` as the plugins' tests and pion/client-core/scripts/gen-plugins-parity.mjs
// make them: every value made up (`lin@example.com`'s workspace), each one a station could serve (ids, versions and
// hashes as `pion/plugin_registry` `parse_registry` takes them).
import { Effect } from "effect";
import { type InstalledPlugin, type PluginRegistry, canonicalJson } from "../src/plugin-registry.ts";
import type { PluginsEnv } from "../src/views/plugins.ts";

export const WS = "ws-plugins";
export const SUB = "sub-lin";

const hex64 = (n: number): string => (n.toString(16).padStart(8, "0") + "ab").repeat(7).slice(0, 64);

/// A manifest's text: its name and summary as given (to weigh them), the rest fixed.
export function manifestOf(id: string, o: { name?: string; summary?: string; pad?: number; views?: unknown[] } = {}): string {
  return JSON.stringify({
    schema: 1,
    id,
    version: "0.1.0",
    name: o.name ?? `Plugin ${id}`,
    summary: o.summary ?? "Scores stations for a workspace's chats",
    abi: "monoid-plugin-v1",
    ...(o.pad ? { padding: "x".repeat(o.pad) } : {}),
    ...(o.views ? { contributes: { views: o.views } } : {}),
  });
}

/// A plugin installed at `epoch`, granted `grants` (`[key, params]` each).
export function entryOf(i: number, o: { id?: string; enabled?: boolean; grants?: [string, string[]][]; manifest?: string; tier?: string; signed?: boolean } = {}): InstalledPlugin {
  const id = o.id ?? `dev.example.p${String(i).padStart(3, "0")}`;
  const grants = o.grants ?? [["sched.hooks", ["filter", "score"]], ["net.http", ["https://api.example.com/"]]];
  return {
    id,
    version: "0.1.0",
    enabled: o.enabled ?? true,
    manifest_json: o.manifest ?? manifestOf(id),
    manifest_sha256: hex64(i * 2 + 1),
    wasm_sha256: hex64(i * 2 + 2),
    wasm_size: 4096 + i,
    tier: o.tier ?? "Tier2Networked",
    granted_caps: JSON.stringify(grants.map(([key, params]) => ({ key, params }))),
    installed_by: SUB,
    installed_epoch: 1,
    approval_sig: o.signed ? { key_id: `ed25519:${hex64(9)}`, signer_sub: SUB, sig_hex: hex64(10) + hex64(11) } : null,
  };
}

export function registryOf(entries: InstalledPlugin[], epoch = 3, ws = WS): PluginRegistry {
  return { schema: 1, workspace: ws, epoch, entries: [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), head_sig: null };
}

/// A station's answer to `GET /plugins` for `reg`: each plugin's state (`ready` unless given), those quarantined.
export function answerOf(reg: PluginRegistry, o: { headOk?: boolean; states?: Record<string, [string, string]>; quarantined?: Record<string, [string, number, number]> } = {}): unknown {
  return {
    ok: true,
    workspace: reg.workspace,
    epoch: reg.epoch,
    registry: canonicalJson(reg),
    headOk: o.headOk ?? true,
    plugins: reg.entries.map((e) => {
      const [state, why] = o.states?.[e.id] ?? [e.enabled ? "ready" : "disabled", ""];
      return { id: e.id, state, why };
    }),
    local: {
      workspace: reg.workspace,
      plugins: Object.entries(o.quarantined ?? {}).map(([id, [reason, trap_count, at_ms]]) => ({ id, traps: [], quarantined: { reason, trap_count, at_ms } })),
    },
  };
}

/// What an env that reads no module holds of one (`plugin.module`'s, plugin-module.test.ts has its own).
export const NO_MODULES: Pick<PluginsEnv, "held" | "hold" | "modules"> = {
  held: () => null,
  hold: () => {},
  modules: { get: () => Effect.succeed(null), put: () => Effect.succeed({ kept: false, path: null }), forget: () => Effect.void, touch: () => Effect.void },
};
