// The static build and the static Worker must agree on which URLs have a Brotli copy.
const APP = /^\/mbui\/(?:(?:app|host)\.js|stillfail_web\.wasm)$/;
const CORE = /^\/assets\/(?:worker-[\w-]{8}\.js|(?:sqlite3|stillfail_iroh_wasm_bg)-[\w-]{8}\.wasm)$/;
export const hasBrotliCopy = (path: string): boolean => APP.test(path) || CORE.test(path);
