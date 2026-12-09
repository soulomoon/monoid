import assert from "node:assert/strict";
import test from "node:test";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { betaNamed, serveWeb } from "../src/web.ts";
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
    assert.equal(answer.headers.get("content-type"), "text/javascript", origin);
    assert.equal(answer.headers.get("content-length"), null, origin);
    assert.equal(brotliDecompressSync(Buffer.from(await answer.arrayBuffer())).toString(), app, origin);
    const plain = await serveWeb(new Request(`${origin}/mbui/app.js?b=1`, { headers: { "accept-encoding": "gzip" } }), env, files);
    assert.equal(plain.headers.get("content-encoding"), null, origin);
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
