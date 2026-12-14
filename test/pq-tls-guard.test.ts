import assert from "node:assert/strict";
import test from "node:test";
import { findCargoViolations, findViolations } from "../scripts/pq-tls-guard.ts";

test("pq-tls guard rejects classical ring::default_provider and Endpoint::builder(Minimal|N0) forms", () => {
  const src = [
    "use rustls::crypto::ring::default_provider;",
    "fn a() { let _ = rustls::crypto::ring::default_provider(); }",
    "fn b() { let _ = ring::default_provider(); }",
    "fn c() { let _ = Endpoint::builder(Minimal); }",
    "fn d() { let _ = IrohEndpoint::builder(presets::Minimal); }",
    "fn e() { let _ = Endpoint::builder(\n    iroh::endpoint::presets::N0\n); }",
  ].join("\n");

  const hits = findViolations("client/shell/src/example.rs", src);
  assert.equal(hits.length, 6, `expected 6 hits, got: ${hits.join("; ")}`);
  assert.match(hits[0]!, /aws_lc_rs/);
  assert.match(hits[1]!, /aws_lc_rs/);
  assert.match(hits[2]!, /aws_lc_rs/);
  assert.match(hits[3]!, /pq_endpoint_builder/);
  assert.match(hits[4]!, /pq_endpoint_builder/);
  assert.match(hits[5]!, /pq_endpoint_builder/);
});

test("pq-tls guard skips #[cfg(test)] even with unbalanced braces inside strings/comments", () => {
  const src = [
    "#[cfg(test)]",
    "mod tests {",
    '    const S: &str = "}"; // }',
    "    fn legacy() { let _ = Endpoint::builder(Minimal); let _ = ring::default_provider(); }",
    "}",
    "fn prod_after_tests() {",
    "    let _ = Endpoint::builder(presets::Minimal);",
    "}",
  ].join("\n");

  const hits = findViolations("client/shell/src/example.rs", src);
  assert.equal(hits.length, 1, `expected only prod_after_tests to trigger, got: ${hits.join("; ")}`);
  assert.match(hits[0]!, /:7:/);
});

test("pq-tls guard allows pq-exempt lines, test files, and vendor/", () => {
  const src = [
    "// pq-exempt: local LAN embedded BoringSSL",
    "fn ok() { let _ = rustls::crypto::ring::default_provider(); }",
    "fn ok2() { let _ = Endpoint::builder(Minimal); } // pq-exempt: wasm32",
    "fn ok3() { let _ = Endpoint::builder(Empty).crypto_provider(mesh_transport::pq_tls_provider()); }",
  ].join("\n");

  assert.deepEqual(findViolations("client/shell/src/android_tv_tls.rs", src), []);
  assert.deepEqual(
    findViolations("client/shell/src/tests.rs", "let _ = Endpoint::builder(Minimal);"),
    [],
  );
  assert.deepEqual(
    findViolations("vendor/libadb/src/tls.rs", "let _ = ring::default_provider();"),
    [],
  );
});

test("pq-tls guard checks native Cargo.toml manifests and exempts wasm32 / dev-dependencies", () => {
  const badToml = [
    "[features]",
    'native = ["iroh/default"]',
    "[dependencies]",
    'iroh = { version = "=1.0.3" }',
    'rustls = { version = "0.23", default-features = false, features = ["aws_lc_rs", "std"] }',
    'tokio-rustls = { version = "0.26", default-features = false, features = ["ring"] }',
    "[dev-dependencies]",
    'iroh = { version = "=1.0.3", features = ["test-utils"] }',
  ].join("\n");

  const hits = findCargoViolations("station/native/mesh/Cargo.toml", badToml);
  assert.equal(hits.length, 4, `expected 4 Cargo.toml hits, got: ${hits.join("; ")}`);

  const goodToml = [
    "[dependencies]",
    'iroh = { version = "=1.0.3", default-features = false, features = ["metrics", "tls-aws-lc-rs"] }',
    'rustls = { version = "0.23", default-features = false, features = ["aws_lc_rs", "prefer-post-quantum", "std", "tls12"] }',
    'tokio-rustls = { version = "0.26", default-features = false, features = ["aws_lc_rs", "tls12"] }',
  ].join("\n");

  assert.deepEqual(findCargoViolations("client/shell/Cargo.toml", goodToml), []);
  assert.deepEqual(
    findCargoViolations(
      "client/iroh-wasm/Cargo.toml",
      '[dependencies]\niroh = { version = "=1.0.3", default-features = false, features = ["tls-ring"] }',
    ),
    [],
  );
});
