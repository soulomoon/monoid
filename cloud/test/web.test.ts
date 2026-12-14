import assert from "node:assert/strict";
import test from "node:test";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { betaNamed, serveAdmin, serveWeb } from "../src/web.ts";
import { PRODUCTS, STILLFAIL } from "../../client/i18n/brand.ts";

// src/web.ts `packed`, read as it answers (test/hosts.test.ts has it in Miniflare, which keeps an answer's encoding to
// itself): the file the build brotlied, sent as it is and said to be brotli.

const env = { PUBLIC_ORIGIN: "https://app.example", BETA_ORIGIN: "https://beta.example" };
const app = "// the app, as mbui-web built it";
const files = (request: Request): Response => {
  const path = new URL(request.url).pathname;
  if (path === "/mbui/app.js") return new Response(app, { headers: { "content-type": "text/javascript" } });
  if (path === "/mbui/app.js.br") return new Response(brotliCompressSync(app));
  return new Response("<title>still.fail</title>", { headers: { "content-type": "text/html; charset=utf-8" } });
};

test("the app's script goes as its build brotlied it, said to be brotli, to a browser that takes it", async () => {
  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN]) {
    const answer = await serveWeb(new Request(`${origin}/mbui/app.js?b=1`, { headers: { "accept-encoding": "gzip, br" } }), env, files);
    assert.equal(answer.headers.get("content-encoding"), "br", origin);
    assert.match(answer.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(answer.headers.get("content-type"), "text/javascript", origin);
    assert.equal(answer.headers.get("content-length"), null, origin);
    assert.equal(brotliDecompressSync(Buffer.from(await answer.arrayBuffer())).toString(), app, origin);
    const plain = await serveWeb(new Request(`${origin}/mbui/app.js?b=1`, { headers: { "accept-encoding": "gzip" } }), env, files);
    assert.equal(plain.headers.get("content-encoding"), null, origin);
    assert.doesNotMatch(plain.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(await plain.text(), app, origin);
  }
});

test("a console's request to add a station lets only a listed console in its form-action, and refuses another", async () => {
  const listed = { ...env, CONNECT_CONSOLES: "https://console.example, https://other.example" };
  const ask = (back: string) => new Request(`${env.PUBLIC_ORIGIN}/connect/station?return=${encodeURIComponent(back)}&state=sc_1&name=m1`);
  const csp = (answer: Response) => answer.headers.get("content-security-policy") ?? "";

  const taken = await serveWeb(ask("https://console.example/connect/station"), listed, files);
  assert.equal(taken.status, 200);
  assert.match(csp(taken), /form-action 'self' https:\/\/console\.example https:\/\/accounts\.google\.com;/);
  // A console asking for a provisioning key (`mode=provision`, web/src/pages/connect.tsx) is let in as the same console.
  const provision = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/connect/station?return=${encodeURIComponent("https://console.example/connect/station")}&state=sc_2&name=fleet&mode=provision`), listed, files);
  assert.equal(provision.status, 200);
  assert.match(csp(provision), /form-action 'self' https:\/\/console\.example https:\/\/accounts\.google\.com;/);

  for (const back of ["https://evil.example/connect/station", "https://console.example/other", "https://console.example/connect/station?x=1", "nonsense"]) {
    const refused = await serveWeb(ask(back), listed, files);
    assert.equal(refused.status, 302, back);
    assert.equal(refused.headers.get("location"), `${env.PUBLIC_ORIGIN}/connect/station?refused=1`, back);
  }
  // Listing none: every console refused. Any other page keeps the form-action it had.
  assert.equal((await serveWeb(ask("https://console.example/connect/station"), env, files)).status, 302);
  const other = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/login?return=${encodeURIComponent("https://console.example/connect/station")}`), listed, files);
  assert.doesNotMatch(csp(other), /console\.example/);
  assert.doesNotMatch(csp(await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/connect/station?refused=1`), listed, files)), /console\.example/);
});

test("the test channel's pages say its name, for monoid's (app.monoid.zone) as for still.fail's: the word, never a host or an address", () => {
  const monoid = PRODUCTS[0]!.product;
  assert.equal(betaNamed("monoid · the app", monoid), "monoid.zone · the app");
  assert.equal(betaNamed("still.fail · the app", STILLFAIL), "youdid.wtf · the app");
  for (const kept of ["https://app.monoid.build/x", "hi@monoid.build", "app.monoid.zone", "monoid.site.locale", "@monoid/ui"]) assert.equal(betaNamed(kept, monoid), kept);
  for (const kept of ["https://app.still.fail/x", "hi@still.fail", "stillfail"]) assert.equal(betaNamed(kept, STILLFAIL), kept);
});

test("a Brotli GET reads only the packed wasm and keeps the app's headers", async () => {
  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN]) {
    const seen: string[] = [];
    const req = new Request(origin + "/mbui/stillfail_web.wasm?b=abc", { headers: { "accept-encoding": "gzip" } });
    Object.assign(req, { cf: { clientAcceptEncoding: "gzip, BR; q=0.8" } });
    const bytes = Uint8Array.of(0, 97, 115, 109);
    const answer = await serveWeb(req, env, (r) => {
      seen.push(new URL(r.url).pathname);
      return new Response(brotliCompressSync(bytes), { headers: { "content-type": "application/octet-stream", "content-length": "8" } });
    });
    assert.deepEqual(seen, ["/mbui/stillfail_web.wasm.br"]);
    assert.equal(answer.headers.get("content-type"), "application/wasm");
    assert.equal(answer.headers.get("content-encoding"), "br");
    assert.equal(answer.headers.get("content-length"), null);
    assert.match(answer.headers.get("vary") ?? "", /accept-encoding/i);
    assert.match(answer.headers.get("cache-control") ?? "", /immutable/);
    assert.match(answer.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(answer.headers.get("x-robots-tag"), origin === env.BETA_ORIGIN ? "noindex, nofollow" : null);
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(brotliDecompressSync(Buffer.from(await answer.arrayBuffer())), Buffer.from(bytes));
  }
});

test("Brotli exclusions, ranges, preconditions and other methods use only the original", async () => {
  const cases: [string, Record<string, string>, string?][] = [
    ["GET", {}, "br;q=0, gzip"], ["GET", {}, ""], ["GET", { "accept-encoding": "gzip, br ; q=0.000" }],
    ["GET", { range: "bytes=0-7" }], ["HEAD", {}], ["POST", {}],
  ];
  for (const field of ["if-none-match", "if-match", "if-range", "if-modified-since", "if-unmodified-since"]) cases.push(["GET", { [field]: "*" }]);
  for (const [method, headers, original] of cases) {
    const request = new Request(env.PUBLIC_ORIGIN + "/mbui/app.js", { method, headers: { "accept-encoding": "br", ...headers } });
    if (original !== undefined) Object.assign(request, { cf: { clientAcceptEncoding: original } });
    const answer = await serveWeb(request, env, (r) => {
      assert.equal(r, request);
      return files(r);
    });
    assert.equal(answer.headers.get("content-encoding"), null);
    assert.match(answer.headers.get("vary") ?? "", /accept-encoding/i);
  }
});

test("a missing, encoded or HTML Brotli copy falls back to the original response", async () => {
  for (const copy of [new Response(null, { status: 404 }), files(new Request(env.PUBLIC_ORIGIN)), new Response("encoded", { headers: { "content-encoding": "gzip" } })]) {
    const paths: string[] = [];
    const request = new Request(env.PUBLIC_ORIGIN + "/mbui/host.js?b=1", { headers: { "accept-encoding": "br" } });
    const answer = await serveWeb(request, env, (r) => {
      const path = new URL(r.url).pathname;
      paths.push(path);
      return path.endsWith(".br") ? copy : new Response("plain", { headers: { "content-type": "text/javascript" } });
    });
    assert.deepEqual(paths, ["/mbui/host.js.br", "/mbui/host.js"]);
    assert.doesNotMatch(answer.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(answer.headers.get("content-encoding"), null);
    assert.equal(answer.headers.get("content-type"), "text/javascript");
    assert.equal(await answer.text(), "plain");
  }
});

test("only successful versioned app files and hashed Vite assets can stay in the cache", async () => {
  const cache = async (path: string, type: string, status = 200) => {
    const response = await serveWeb(new Request(env.PUBLIC_ORIGIN + path), env, () => new Response("", { status, headers: { "content-type": type } }));
    return response.headers.get("cache-control") ?? "";
  };
  for (const [name, type] of [["core-Dh_7sT-2.js", "text/javascript"], ["inter-B0987aCd.woff2", "font/woff2"], ["sqlite3-BkFhSGt9.wasm", "application/wasm"], ["main-DGw3jgp1.css", "text/css"]]) {
    const path = "/assets/" + name;
    assert.match(await cache(path, type), /immutable/);
    assert.doesNotMatch(await cache(path, type, 404), /immutable/);
    assert.equal(await cache(path, "text/html; charset=utf-8"), "no-store");
  }
  for (const path of ["/assets/main.js", "/assets/a-short.js", "/main-Dh_7sT-2.js", "/assets/a-Dh_7sT-2.json", "/build.json", "/sw.js", "/mbui/app.js", "/mbui/host.js?b="]) {
    assert.doesNotMatch(await cache(path, "text/javascript"), /immutable/, path);
  }
});

test("the core gets the correct MIME type and other assets never probe for a copy", async () => {
  for (const path of ["/assets/worker-Dh_7sT-2.js", "/assets/sqlite3-BkFhSGt9.wasm", "/assets/stillfail_iroh_wasm_bg-BkFhSGt9.wasm"]) {
    const request = new Request(env.PUBLIC_ORIGIN + path, { headers: { "accept-encoding": "br" } });
    Object.assign(request, { cf: { clientAcceptEncoding: null } });
    const answer = await serveWeb(request, env, (r) => {
      assert.equal(new URL(r.url).pathname, path + ".br");
      return new Response(brotliCompressSync(path));
    });
    assert.equal(answer.headers.get("content-type"), path.endsWith(".wasm") ? "application/wasm" : "text/javascript");
    assert.match(answer.headers.get("cache-control") ?? "", /immutable/);
    assert.equal(answer.headers.get("content-encoding"), "br");
    assert.equal(brotliDecompressSync(Buffer.from(await answer.arrayBuffer())).toString(), path);
  }
  for (const path of ["/assets/worker.js", "/assets/worker-Dh_7sT-2.wasm", "/assets/main-Dh_7sT-2.js", "/mbui/pdf-worker.wasm", "/mbui/ghostty-vt.wasm"]) {
    const request = new Request(env.PUBLIC_ORIGIN + path, { headers: { "accept-encoding": "br" } });
    await serveWeb(request, env, (r) => {
      assert.equal(r, request);
      return new Response("plain");
    });
  }
});

test("the console keeps its hashed files for good, its page never, and a hashed file that is gone is a 404 kept nowhere", async () => {
  const origin = "https://admin.example";
  const page = "<!doctype html><title>console</title>";
  // (the console's files as Cloudflare serves them: what is not there falls back to its page, 200)
  const built: Record<string, [string, string]> = {
    "/assets/index-AAAAAAAA.js": ["text/javascript", "// v1"],
    "/assets/index-BGOKHVID.css": ["text/css", "a{}"],
    "/assets/inter-latin-wght-normal-Dx4kXJAl.woff2": ["font/woff2", "font"],
    "/assets/main.js": ["text/javascript", "// unhashed"],
  };
  const consoleFiles = (request: Request): Response => {
    const file = built[new URL(request.url).pathname];
    return file ? new Response(file[1], { headers: { "content-type": file[0] } }) : new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
  };
  const ask = (path: string) => serveAdmin(new Request(`${origin}${path}`), consoleFiles);
  for (const path of ["/assets/index-AAAAAAAA.js", "/assets/index-BGOKHVID.css", "/assets/inter-latin-wght-normal-Dx4kXJAl.woff2"]) {
    const answer = await ask(path);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.headers.get("cache-control"), "public, max-age=31536000, immutable", path);
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff", path);
  }
  const gone = await ask("/assets/gone-BBBBBBBB.js");
  assert.equal(gone.status, 404);
  assert.equal(gone.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(await gone.text(), /<title>/);
  for (const path of ["/", "/overview", "/users/u1?q=a"]) {
    const answer = await ask(path);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.headers.get("cache-control"), "no-store", path);
    assert.match(answer.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, path);
    assert.equal(answer.headers.get("referrer-policy"), "no-referrer", path);
    assert.equal(await answer.text(), page, path);
  }
  assert.doesNotMatch((await ask("/assets/main.js")).headers.get("cache-control") ?? "", /immutable/, "an unhashed file is not kept for good");
  // A build rolled back: the same name is the file again, never the page a browser kept for it meanwhile.
  delete built["/assets/index-AAAAAAAA.js"];
  assert.equal((await ask("/assets/index-AAAAAAAA.js")).status, 404);
  built["/assets/index-AAAAAAAA.js"] = ["text/javascript", "// v1"];
  const back = await ask("/assets/index-AAAAAAAA.js");
  assert.equal([back.status, await back.text()].join(" "), "200 // v1");
});
