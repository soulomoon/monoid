#!/usr/bin/env node
// End-to-end verification of still.fail Web PDF preview pipeline:
//   createPdfProvider -> pdf_worker.mjs (Node Worker adapter) -> real compiled Folio pdf-worker.wasm
// Verifies:
//   1. Zero wasm fetches at boot (lazy load only on first open).
//   2. Multi-page PDF with vector graphics, text, and /Rotate 90 + CropBox opens with exact page sizes.
//   3. Rendering page 0 produces non-blank RGBA pixels at expected dimensions.
//   4. Corrupt PDF settles with error (never hangs) and failed wasm fetch is not cached.
//   5. close() terminates the dedicated worker immediately.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { createPdfProvider } from "../web/pdf_provider.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");
const wasmPath = process.env.PDF_WASM_PATH || join(repoRoot, "web/public/mbui/pdf-worker.wasm");
const workerSource = readFileSync(join(here, "../web/pdf_worker.mjs"), "utf8");
const wasmBytes = readFileSync(wasmPath);

function buildSamplePdf() {
  const parts = ["%PDF-1.4\n%\xE2\xE3\xCF\xD3\n"];
  const offsets = [0];
  let len = Buffer.byteLength(parts[0], "latin1");
  const pushObj = (body) => {
    offsets.push(len);
    const id = offsets.length - 1;
    const s = `${id} 0 obj\n${body}\nendobj\n`;
    parts.push(s);
    len += Buffer.byteLength(s, "latin1");
  };
  pushObj("<< /Type /Catalog /Pages 2 0 R >>");
  pushObj("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
  pushObj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>");
  pushObj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /CropBox [10 10 190 90] /Rotate 90 /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>");
  pushObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const p1 = "0.1 0.35 0.85 rg 10 10 80 40 re f 0 0 0 rg BT /F1 16 Tf 20 65 Td (Hello PDF) Tj ET";
  pushObj(`<< /Length ${p1.length} >>\nstream\n${p1}\nendstream`);
  const p2 = "0.85 0.2 0.2 rg 15 15 50 30 re f";
  pushObj(`<< /Length ${p2.length} >>\nstream\n${p2}\nendstream`);
  const xref = len;
  parts.push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    parts.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Uint8Array(Buffer.from(parts.join(""), "latin1"));
}

function installMockBrowser({ failFirstFetch = false } = {}) {
  let fetches = 0;
  let workersCreated = 0;
  let workersTerminated = 0;

  globalThis.fetch = async (url) => {
    fetches++;
    if (failFirstFetch && fetches === 1) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        async arrayBuffer() {
          return new TextEncoder().encode("<html>SPA fallback</html>").buffer;
        },
        clone() {
          return this;
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/wasm" }),
      async arrayBuffer() {
        return wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength);
      },
      clone() {
        return this;
      },
    };
  };

  class MockWorker {
    constructor(_url, _opts) {
      workersCreated++;
      this.terminated = false;
      this.mainListeners = new Map();
      this.workerListeners = new Map();
      const workerSelf = {
        addEventListener: (type, fn) => {
          const list = this.workerListeners.get(type) || [];
          list.push(fn);
          this.workerListeners.set(type, list);
        },
        postMessage: (data) => {
          if (this.terminated) return;
          queueMicrotask(() => {
            if (this.terminated) return;
            for (const fn of this.mainListeners.get("message") || []) fn({ data });
          });
        },
      };
      vm.runInNewContext(workerSource, {
        self: workerSelf,
        fetch: globalThis.fetch,
        WebAssembly,
        Uint8Array,
        Float32Array,
        Float64Array,
        DataView,
        TextDecoder,
        Error,
        Promise,
        console,
      });
    }
    addEventListener(type, fn) {
      const list = this.mainListeners.get(type) || [];
      list.push(fn);
      this.mainListeners.set(type, list);
    }
    postMessage(data) {
      if (this.terminated) return;
      queueMicrotask(() => {
        if (this.terminated) return;
        for (const fn of this.workerListeners.get("message") || []) fn({ data });
      });
    }
    terminate() {
      if (!this.terminated) {
        this.terminated = true;
        workersTerminated++;
      }
    }
  }
  globalThis.Worker = MockWorker;
  return {
    stats: () => ({ fetches, workersCreated, workersTerminated }),
  };
}

test("pdf_provider + pdf_worker + real Folio pdf-worker.wasm end-to-end", async () => {
  const env = installMockBrowser();
  const provider = createPdfProvider({
    workerUrl: "https://app.still.fail/mbui/pdf_worker.mjs?b=1",
    wasmUrl: "https://app.still.fail/mbui/pdf-worker.wasm?b=1",
  });
  // Zero boot-time fetch or worker
  assert.deepEqual(env.stats(), { fetches: 0, workersCreated: 0, workersTerminated: 0 });

  const opened = await provider.open(buildSamplePdf());
  assert.equal(opened.pages, 2);
  assert.deepEqual([...opened.sizes], [200, 100, 80, 180]);
  assert.equal(env.stats().fetches, 1);
  assert.equal(env.stats().workersCreated, 1);

  const page0 = await provider.render(opened.handle, 0, 400);
  assert.equal(page0.w, 400);
  assert.equal(page0.h, 200);
  let nonWhite = 0;
  for (let i = 0; i < page0.rgba.length; i += 4) {
    if (page0.rgba[i] !== 255 || page0.rgba[i + 1] !== 255 || page0.rgba[i + 2] !== 255) nonWhite++;
  }
  assert.ok(nonWhite > 10000, `expected non-blank PDF page 0, got ${nonWhite} non-white pixels`);

  // Close terminates worker immediately
  provider.close(opened.handle);
  assert.equal(env.stats().workersTerminated, 1);

  // Corrupt PDF rejects cleanly and terminates its worker
  await assert.rejects(() => provider.open(new Uint8Array([0, 1, 2, 3])), /pdf open failed/);
  assert.equal(env.stats().workersTerminated, 2);
});

test("HTML SPA fallback on pdf-worker.wasm fails cleanly without caching failure", async () => {
  const env = installMockBrowser({ failFirstFetch: true });
  const provider = createPdfProvider({
    workerUrl: "https://app.still.fail/mbui/pdf_worker.mjs?b=1",
    wasmUrl: "https://app.still.fail/mbui/pdf-worker.wasm?b=1",
  });

  await assert.rejects(() => provider.open(buildSamplePdf()), /returned HTML/);
  assert.equal(env.stats().fetches, 1);

  // Second attempt retries fresh and succeeds
  const opened = await provider.open(buildSamplePdf());
  assert.equal(opened.pages, 2);
  assert.equal(env.stats().fetches, 2);
  provider.close(opened.handle);
});
