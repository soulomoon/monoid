import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

for (const scenario of ["public", "api", "api-anonymous", "api-redirect", "invalid-token", "broken-body", "wrong-digest", "json-body", "missing", "public-404", "public-404-ci-inbox", "rate-limited"] as const) test(`a native release download handles ${scenario}`, (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "native-release-fallback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), cache = join(dir, "cache"), files = join(dir, "files"), archive = join(dir, "asset.tar.gz");
  const inbox = join(dir, "inbox");
  mkdirSync(bin); mkdirSync(files); mkdirSync(inbox);
  // A stable key and a real tarball: the command must unpack the requested files into its normal cache.
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "git"), 0o755);
  writeFileSync(join(files, "libstillfail_shell.a"), "archive");
  writeFileSync(join(files, "libstillfail_shell.libs"), "libs");
  const packed = spawnSync("tar", ["-czf", archive, "-C", files, "."], { encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  const preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    import { readFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    let name;
    const scenario = ${JSON.stringify(scenario)};
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      if (url.hostname === 'app.still.fail') return new Response('', { status: 404 });
      if (url.hostname === 'github.com') {
        name = url.pathname.split('/').at(-1);
        if (scenario === 'public') return new Response(readFileSync(process.env.NATIVE_TEST_ARCHIVE));
        if (scenario === 'public-404' || scenario === 'public-404-ci-inbox') return new Response('', { status: 404 });
        if (scenario === 'broken-body') return new Response(new ReadableStream({ start(c) { c.error(new Error('cut short')); } }));
        return new Response('', { status: 504 });
      }
      if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases/tags/native-artifacts')) {
        const auth = new Headers(init.headers).get('authorization');
        if (scenario === 'rate-limited') {
          if (auth !== null && auth !== 'Bearer native-test-token') throw new Error('wrong metadata authorization');
          return new Response('', { status: 403 });
        }
        if (scenario === 'invalid-token' && auth) return new Response('', { status: 401 });
        if ((scenario === 'api-anonymous' || scenario === 'invalid-token') ? auth !== null : auth !== 'Bearer native-test-token') throw new Error('wrong metadata authorization');
        if (scenario === 'missing') return Response.json({ assets: [] });
        const digest = scenario === 'wrong-digest' ? '0'.repeat(64) : createHash('sha256').update(readFileSync(process.env.NATIVE_TEST_ARCHIVE)).digest('hex');
        return Response.json({ assets: [{ id: 123, name, digest: 'sha256:' + digest }] });
      }
      if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases/assets/123') &&
          new Headers(init.headers).get('accept') === 'application/octet-stream') {
        const auth = new Headers(init.headers).get('authorization');
        if (scenario === 'invalid-token' && auth) return new Response('', { status: 401 });
        if ((scenario === 'api-anonymous' || scenario === 'invalid-token') ? auth !== null : auth !== 'Bearer native-test-token') throw new Error('wrong asset authorization');
        if (scenario === 'api-redirect') {
          if (init.redirect !== 'manual') throw new Error('asset redirect did not keep authorization at the API');
          return new Response(null, { status: 302, headers: { location: 'https://assets.example.test/asset' } });
        }
        if (scenario === 'json-body') return Response.json({ id: 123, name });
        return new Response(readFileSync(process.env.NATIVE_TEST_ARCHIVE), { headers: { 'content-type': 'application/octet-stream' } });
      }
      if (url.hostname === 'assets.example.test' && scenario === 'api-redirect') {
        if (new Headers(init.headers).has('authorization')) throw new Error('authorization went to the asset host');
        return new Response(readFileSync(process.env.NATIVE_TEST_ARCHIVE));
      }
      throw new Error('unexpected native request');
    };
  `);
  const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "fetch", "shell-apple", "darwin-arm64"], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NATIVE_TEST_ARCHIVE: archive,
      STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE: "", STILLFAIL_NATIVE_INBOX: scenario === "public-404-ci-inbox" ? inbox : "", STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_STORE: "https://app.still.fail/releases/natives", STILLFAIL_NATIVE_REPO: "AFK-surf/monoid", STILLFAIL_NATIVE_RETRY_MS: "0",
      STILLFAIL_NATIVE_RELEASE: "native-artifacts", STILLFAIL_NATIVE_CACHE_MAX_BYTES: "0",
      GH_TOKEN: scenario === "api-anonymous" ? "" : "native-test-token", GITHUB_TOKEN: "" },
  });
  // (public-404-ci-inbox: a CI consumer job, its inbox empty, the download endpoint's edge still answering 404 for a
  // part just published: the API gives it; public-404 elsewhere asks no API and fails)
  if (["public", "api", "api-anonymous", "api-redirect", "invalid-token", "broken-body", "public-404-ci-inbox"].includes(scenario)) {
    assert.equal(run.status, 0, run.stderr);
    const cached = run.stdout.trim();
    assert.equal(readFileSync(join(cached, "libstillfail_shell.a"), "utf8"), "archive");
    assert.equal(existsSync(join(cached, "manifest.json")), true);
  } else {
    assert.notEqual(run.status, 0, "a missing or corrupt artifact cannot become a cache entry");
    if (scenario === "wrong-digest") assert.match(run.stderr, /different digest/);
    if (scenario === "json-body") assert.match(run.stderr, /did not give a gzip archive/);
    if (scenario === "rate-limited") assert.match(run.stderr, /release API answered 403/);
  }
});

test("ensure does not ask the download endpoint for a part the release and the store lack", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "native-ensure-no-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), cache = join(dir, "cache"), outbox = join(dir, "outbox");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "git"), 0o755);
  const preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    globalThis.fetch = async (at) => {
      const url = new URL(at);
      if (url.hostname === 'app.still.fail') return new Response('', { status: 404 });
      if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases/tags/native-artifacts')) return Response.json({ assets: [] });
      if (url.hostname === 'github.com') throw new Error('unexpected github.com probe');
      throw new Error('unexpected native request');
    };
  `);
  // A target this machine cannot build: buildHere stops at once, saying it is not prebuilt, with nothing compiled.
  const target = process.platform === "linux" ? "shell:win32-x64" : "shell:linux-x64";
  const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "ensure", "--outbox", outbox, target], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CI: "",
      STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE: "", STILLFAIL_NATIVE_INBOX: "", STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_STORE: "https://app.still.fail/releases/natives", STILLFAIL_NATIVE_REPO: "AFK-surf/monoid", STILLFAIL_NATIVE_RETRY_MS: "0",
      STILLFAIL_NATIVE_RELEASE: "native-artifacts", STILLFAIL_NATIVE_CACHE_MAX_BYTES: "0",
      GH_TOKEN: "native-test-token", GITHUB_TOKEN: "" },
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /is not prebuilt/);
  assert.doesNotMatch(run.stderr, /unexpected github\.com probe/);
});

for (const releaseOk of [false, true] as const) test(`a stalled store download ${releaseOk ? "fails over to the release before retrying the store" : "retries the store when the release returns 404"}`, (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "native-stall-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), cache = join(dir, "cache"), files = join(dir, "files"), archive = join(dir, "asset.tar.gz"), trace = join(dir, "trace.json");
  mkdirSync(bin); mkdirSync(files);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "git"), 0o755);
  writeFileSync(join(files, "libstillfail_shell.a"), "archive");
  writeFileSync(join(files, "libstillfail_shell.libs"), "libs");
  const packed = spawnSync("tar", ["-czf", archive, "-C", files, "."], { encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  const preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    import { readFileSync, writeFileSync } from 'node:fs';
    const hits = [];
    let storeTries = 0;
    const record = (tag) => { hits.push(tag); writeFileSync(${JSON.stringify(trace)}, JSON.stringify(hits)); };
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      if (url.hostname === 'app.still.fail') {
        storeTries++;
        record('store:' + storeTries);
        if (storeTries === 1) {
          return new Response(new ReadableStream({
            start(c) {
              init.signal?.addEventListener('abort', () => c.error(init.signal.reason), { once: true });
            },
          }), { status: 200 });
        }
        return new Response(readFileSync(process.env.NATIVE_TEST_ARCHIVE), { status: 200 });
      }
      if (url.hostname === 'github.com') {
        record('github');
        return ${releaseOk ? "new Response(readFileSync(process.env.NATIVE_TEST_ARCHIVE), { status: 200 })" : "new Response('', { status: 404 })"};
      }
      throw new Error('unexpected native request: ' + at);
    };
  `);
  const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "fetch", "shell-apple", "darwin-arm64"], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NATIVE_TEST_ARCHIVE: archive,
      STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE: "", STILLFAIL_NATIVE_INBOX: "", STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_STORE: "https://app.still.fail/releases/natives", STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
      STILLFAIL_NATIVE_RETRY_MS: "0", STILLFAIL_NATIVE_STALLED_MS: "40",
      STILLFAIL_NATIVE_RELEASE: "native-artifacts", STILLFAIL_NATIVE_CACHE_MAX_BYTES: "0",
      GH_TOKEN: "native-test-token", GITHUB_TOKEN: "" },
  });
  assert.equal(run.status, 0, run.stderr);
  const cached = run.stdout.trim();
  assert.equal(readFileSync(join(cached, "libstillfail_shell.a"), "utf8"), "archive");
  assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), releaseOk ? ["store:1", "github"] : ["store:1", "github", "store:2"]);
});

for (const burst of [false, true] as const) test(`a ${burst ? "burst-then-trickle" : "steady slow-trickle"} store download fails over to the release once recent rate drops below SLOWEST_BYTES_PER_S`, (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "native-slow-failover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), cache = join(dir, "cache"), files = join(dir, "files"), archive = join(dir, "asset.tar.gz"), trace = join(dir, "trace.json");
  mkdirSync(bin); mkdirSync(files);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "git"), 0o755);
  writeFileSync(join(files, "libstillfail_shell.a"), "archive");
  writeFileSync(join(files, "libstillfail_shell.libs"), "libs");
  const packed = spawnSync("tar", ["-czf", archive, "-C", files, "."], { encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  const preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    import { readFileSync, writeFileSync } from 'node:fs';
    const hits = [];
    const record = (tag) => { hits.push(tag); writeFileSync(${JSON.stringify(trace)}, JSON.stringify(hits)); };
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      if (url.hostname === 'app.still.fail') {
        record('store');
        return new Response(new ReadableStream({
          start(c) {
            if (${burst}) c.enqueue(new Uint8Array(500_000));
            const iv = setInterval(() => c.enqueue(new Uint8Array(100)), 20);
            init.signal?.addEventListener('abort', () => { clearInterval(iv); c.error(init.signal.reason); }, { once: true });
          },
        }), { status: 200 });
      }
      if (url.hostname === 'github.com') {
        record('github');
        return new Response(readFileSync(process.env.NATIVE_TEST_ARCHIVE), { status: 200 });
      }
      throw new Error('unexpected native request: ' + at);
    };
  `);
  const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "fetch", "shell-apple", "darwin-arm64"], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NATIVE_TEST_ARCHIVE: archive,
      STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE: "", STILLFAIL_NATIVE_INBOX: "", STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_STORE: "https://app.still.fail/releases/natives", STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
      STILLFAIL_NATIVE_RETRY_MS: "0", STILLFAIL_NATIVE_STALLED_MS: "2000",
      STILLFAIL_NATIVE_SLOW_AFTER_MS: "80", STILLFAIL_NATIVE_SLOWEST_BYTES_PER_S: "500000",
      STILLFAIL_NATIVE_RELEASE: "native-artifacts", STILLFAIL_NATIVE_CACHE_MAX_BYTES: "0",
      GH_TOKEN: "native-test-token", GITHUB_TOKEN: "" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(run.stdout.trim(), "libstillfail_shell.a"), "utf8"), "archive");
  assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), ["store", "github"]);
  if (burst) {
    assert.match(run.stderr, /in last /);
  } else {
    assert.match(run.stderr, /MB in \d+ s\)/);
    assert.doesNotMatch(run.stderr, /in last /);
  }
});

test("a slow store-only download still completes on retryStalled when the release returns 404", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "native-slow-retry-404-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), cache = join(dir, "cache"), files = join(dir, "files"), archive = join(dir, "asset.tar.gz"), trace = join(dir, "trace.json");
  mkdirSync(bin); mkdirSync(files);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "git"), 0o755);
  writeFileSync(join(files, "libstillfail_shell.a"), "archive");
  writeFileSync(join(files, "libstillfail_shell.libs"), "libs");
  const packed = spawnSync("tar", ["-czf", archive, "-C", files, "."], { encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  const preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    import { readFileSync, writeFileSync } from 'node:fs';
    const hits = [];
    let storeTries = 0;
    const record = (tag) => { hits.push(tag); writeFileSync(${JSON.stringify(trace)}, JSON.stringify(hits)); };
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      if (url.hostname === 'app.still.fail') {
        storeTries++;
        record('store:' + storeTries);
        const data = readFileSync(process.env.NATIVE_TEST_ARCHIVE);
        // Deliver slowly (5 chunks x 30 ms = 150 ms > SLOW_AFTER_MS=80 ms, rate < SLOWEST_BYTES_PER_S=500000):
        // Pass 1 fails over to github; after github 404s, retryStalled relaxes minRate and completes cleanly.
        const step = Math.max(1, Math.ceil(data.length / 5));
        let offset = 0;
        return new Response(new ReadableStream({
          start(c) {
            const iv = setInterval(() => {
              if (offset >= data.length) { clearInterval(iv); c.close(); return; }
              c.enqueue(data.subarray(offset, Math.min(data.length, offset + step)));
              offset += step;
            }, 30);
            init.signal?.addEventListener('abort', () => { clearInterval(iv); c.error(init.signal.reason); }, { once: true });
          },
        }), { status: 200 });
      }
      if (url.hostname === 'github.com') {
        record('github');
        return new Response('', { status: 404 });
      }
      throw new Error('unexpected native request: ' + at);
    };
  `);
  const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "fetch", "shell-apple", "darwin-arm64"], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NATIVE_TEST_ARCHIVE: archive,
      STILLFAIL_NATIVE_CACHE: cache, STILLFAIL_NATIVE: "", STILLFAIL_NATIVE_INBOX: "", STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_STORE: "https://app.still.fail/releases/natives", STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
      STILLFAIL_NATIVE_RETRY_MS: "0", STILLFAIL_NATIVE_STALLED_MS: "2000",
      STILLFAIL_NATIVE_SLOW_AFTER_MS: "80", STILLFAIL_NATIVE_SLOWEST_BYTES_PER_S: "500000",
      STILLFAIL_NATIVE_RELEASE: "native-artifacts", STILLFAIL_NATIVE_CACHE_MAX_BYTES: "0",
      GH_TOKEN: "native-test-token", GITHUB_TOKEN: "" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(run.stdout.trim(), "libstillfail_shell.a"), "utf8"), "archive");
  assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), ["store:1", "github", "store:2"]);
});
