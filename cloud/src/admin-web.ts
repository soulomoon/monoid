// The operator's console's Worker (stillfail-admin, wrangler.admin.jsonc): its static files (dist/cloud-admin) through
// src/web.ts `serveAdmin`, ahead of them, so a hashed file is kept for good and nothing else is.
import { serveAdmin } from "./web.ts";

export default {
  fetch(request: Request, env: { ASSETS: Fetcher }): Promise<Response> {
    return serveAdmin(request, (r) => env.ASSETS.fetch(r));
  },
};
