import type { Plugin } from "esbuild";

// Wrangler supplies the compiled module. Miniflare and self-hosted workerd
// resolve this import from the API worker's module list.
export const rulesWasm: Plugin = {
  name: "rules-wasm",
  setup(build) {
    build.onResolve({ filter: /\/pion\/rules\/js\/rules\.wasm$/ }, () => ({ path: "./rules.wasm", external: true }));
  },
};
