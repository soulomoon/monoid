// Mechanical guardrail for post-quantum TLS / iroh QUIC key exchange across production Rust sources and Cargo manifests.
// Rejects classical-only `ring::default_provider()`, `Endpoint::builder(Minimal|N0)`, and native `tls-ring` / `rustls`
// without `aws_lc_rs` + `prefer-post-quantum` unless explicitly annotated with `// pq-exempt: <reason>` (or `# pq-exempt:`).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const SKIP_DIRS = ["vendor/", "target/"];
const SKIP_TEST_FILE = /(^|\/)(tests\/|.*_tests?\.rs$|tests\.rs$)/;
const EXEMPT_CARGO_FILES = new Set(["client/iroh-wasm/Cargo.toml", "station/tools/load/Cargo.toml"]);

/**
 * Strips Rust comments (`//`, nested `/* ... *\/`), string literals (`"..."`, `b"..."`, `r#"..."#`),
 * and char literals into spaces while preserving `\n` so character offsets map 1:1 to line numbers.
 */
function stripRustTrivia(src: string): string {
  const out: string[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    const next = src[i + 1];
    // Line comment
    if (c === "/" && next === "/") {
      while (i < n && src[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    // Nested block comment
    if (c === "/" && next === "*") {
      let depth = 1;
      out.push(" ", " ");
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth++;
          out.push(" ", " ");
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          out.push(" ", " ");
          i += 2;
        } else {
          out.push(src[i] === "\n" ? "\n" : " ");
          i++;
        }
      }
      continue;
    }
    // Raw string: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (c === "r" || ((c === "b" || c === "c") && next === "r")) {
      let j = c === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && src[j] === "#") {
        hashes++;
        j++;
      }
      if (j < n && src[j] === '"') {
        const prevCh = i > 0 ? src[i - 1]! : "";
        if (!/[A-Za-z0-9_]/.test(prevCh)) {
          while (i <= j) {
            out.push(" ");
            i++;
          }
          while (i < n) {
            if (src[i] === '"') {
              let k = 0;
              while (k < hashes && src[i + 1 + k] === "#") k++;
              if (k === hashes) {
                for (let m = 0; m <= hashes; m++) {
                  out.push(" ");
                  i++;
                }
                break;
              }
            }
            out.push(src[i] === "\n" ? "\n" : " ");
            i++;
          }
          continue;
        }
      }
    }
    // Regular string literal
    if (c === '"') {
      out.push(" ");
      i++;
      while (i < n) {
        if (src[i] === "\\") {
          out.push(" ");
          i++;
          if (i < n) {
            out.push(src[i] === "\n" ? "\n" : " ");
            i++;
          }
          continue;
        }
        if (src[i] === '"') {
          out.push(" ");
          i++;
          break;
        }
        out.push(src[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    // Char literal (avoid lifetimes like `'static` or `'a`)
    if (c === "'") {
      if (next === "\\") {
        let j = i + 2;
        while (j < n && src[j] !== "'" && src[j] !== "\n" && j - i < 12) j++;
        if (j < n && src[j] === "'") {
          while (i <= j) {
            out.push(" ");
            i++;
          }
          continue;
        }
      } else if (next && next !== "\n" && src[i + 2] === "'") {
        out.push(" ", " ", " ");
        i += 3;
        continue;
      }
    }
    out.push(c);
    i++;
  }
  return out.join("");
}

/**
 * Masks out `#[cfg(test)]` / `#[cfg(all(test, ...))]` module/fn bodies in trivia-stripped Rust code
 * while keeping line numbers intact.
 */
function maskCfgTestBlocks(clean: string): string {
  const chars = [...clean];
  const cfgRe = /#\[cfg\(\s*(?:test|all\([^)]*\btest\b[^)]*\))\s*\)\]/g;
  let m: RegExpExecArray | null;
  while ((m = cfgRe.exec(clean)) !== null) {
    // Advance past attributes/whitespace/signature to either `{` or `;`.
    let i = m.index + m[0].length;
    while (i < chars.length) {
      const ch = chars[i]!;
      if (ch === ";") {
        // `#[cfg(test)] mod foo;`
        break;
      }
      if (ch === "{") {
        let depth = 0;
        while (i < chars.length) {
          if (chars[i] === "{") depth++;
          else if (chars[i] === "}") depth--;
          if (chars[i] !== "\n") chars[i] = " ";
          i++;
          if (depth === 0) break;
        }
        break;
      }
      i++;
    }
  }
  return chars.join("");
}

function isExemptLine(rawLines: string[], lineIdx: number): boolean {
  if (rawLines[lineIdx]?.includes("pq-exempt:")) return true;
  for (let back = 1; back <= 3 && lineIdx - back >= 0; back++) {
    const prev = rawLines[lineIdx - back]!.trim();
    if (prev.includes("pq-exempt:")) return true;
    if (prev === "" || prev.startsWith("#[") || prev.startsWith("//")) continue;
    break;
  }
  return false;
}

const RUST_RULES: Array<{ re: RegExp; hint: string }> = [
  {
    re: /\bring::default_provider\b/g,
    hint: "use mesh_transport::pq_tls_provider() or rustls::crypto::aws_lc_rs::default_provider() instead of ring::default_provider",
  },
  {
    re: /\b(?:Iroh)?Endpoint::builder\s*\(\s*(?:(?:iroh::)?(?:endpoint::)?presets::)?(?:Minimal|N0)\b/g,
    hint: "use mesh_transport::pq_endpoint_builder() (or Endpoint::builder(Empty).crypto_provider(aws_lc_rs))",
  },
];

export function findViolations(relPath: string, source: string): string[] {
  if (SKIP_DIRS.some((p) => relPath.startsWith(p))) return [];
  if (relPath.endsWith("Cargo.toml")) return findCargoViolations(relPath, source);
  if (SKIP_TEST_FILE.test(relPath)) return [];

  const rawLines = source.split(/\r?\n/);
  const masked = maskCfgTestBlocks(stripRustTrivia(source));

  // Build line start offsets once.
  const lineStarts: number[] = [0];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "\n") lineStarts.push(i + 1);
  }
  const offsetToLine = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  const out: string[] = [];
  for (const rule of RUST_RULES) {
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(masked)) !== null) {
      const lineIdx = offsetToLine(m.index);
      if (isExemptLine(rawLines, lineIdx)) continue;
      out.push(`${relPath}:${lineIdx + 1}: ${rule.hint} (${rawLines[lineIdx]!.trim()})`);
    }
  }
  return out;
}

export function findCargoViolations(relPath: string, source: string): string[] {
  if (SKIP_DIRS.some((p) => relPath.startsWith(p)) || EXEMPT_CARGO_FILES.has(relPath)) return [];
  if (/(^|\/)tests\//.test(relPath)) return [];

  const lines = source.split(/\r?\n/);
  const out: string[] = [];
  let section = "";

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed.startsWith("#")) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]/);
    if (secMatch) {
      section = secMatch[1]!.trim();
      continue;
    }
    if (section !== "dependencies" && section !== "features" && !section.endsWith(".dependencies")) {
      continue;
    }
    const prev = i > 0 ? lines[i - 1]!.trim() : "";
    if (raw.includes("pq-exempt:") || prev.includes("pq-exempt:")) continue;

    // Strip inline TOML comments for matching.
    const code = raw.replace(/#.*$/, "");

    if (/\btls-ring\b/.test(code) || /"iroh\/default"/.test(code)) {
      out.push(`${relPath}:${i + 1}: native Cargo.toml must use iroh tls-aws-lc-rs instead of tls-ring / iroh/default (${trimmed})`);
    }
    if (/^\s*iroh\s*=/.test(code)) {
      if (!/default-features\s*=\s*false/.test(code)) {
        out.push(`${relPath}:${i + 1}: iroh dependency must set default-features = false and enable tls-aws-lc-rs (${trimmed})`);
      }
    }
    if (/^\s*rustls\s*=/.test(code)) {
      if (/"ring"/.test(code)) {
        out.push(`${relPath}:${i + 1}: native rustls dependency must use aws_lc_rs instead of ring (${trimmed})`);
      }
      if (/"aws[_-]lc[_-]rs"/.test(code) && !/"prefer-post-quantum"/.test(code)) {
        out.push(`${relPath}:${i + 1}: rustls aws_lc_rs dependency must also enable "prefer-post-quantum" (${trimmed})`);
      }
    }
    if (/^\s*tokio-rustls\s*=/.test(code) && /"ring"/.test(code)) {
      out.push(`${relPath}:${i + 1}: native tokio-rustls dependency must use aws_lc_rs instead of ring (${trimmed})`);
    }
  }
  return out;
}

if (import.meta.main) {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.rs", "*Cargo.toml"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter(Boolean);

  const violations: string[] = [];
  for (const rel of files) {
    let text: string;
    try {
      text = readFileSync(resolve(ROOT, rel), "utf8");
    } catch {
      continue;
    }
    violations.push(...findViolations(rel, text));
  }
  if (violations.length > 0) {
    console.error("pq-tls guard failed — classical-only TLS/QUIC constructor or feature found in production Rust:");
    for (const v of violations) console.error(`  ${v}`);
    process.exit(1);
  }
  console.log(`pq-tls guard: ok (${files.length} Rust/Cargo files checked)`);
}
