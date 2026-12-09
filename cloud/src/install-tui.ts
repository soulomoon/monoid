import { RELEASE_KEYS } from "../../shared/release-keys.ts";
import type { Lang } from "./i18n.ts";

export const TUI_FEED = /^tui\/(beta\/)?latest\.json$/;
export const TUI_ARCHIVE = /^tui\/monoid-tui-[0-9.]+-[0-9a-f]{16}-(darwin-arm64|linux-x64|linux-arm64)\.tar\.gz$/;
const TUI_PLATFORMS = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const MAX_FEED_BYTES = 65536;

function decodeBase64Strict(value: string): Uint8Array<ArrayBuffer> | null {
  if (!value || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) return null;
  try {
    const raw = atob(value);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
    return btoa(binary) === value ? bytes : null;
  } catch {
    return null;
  }
}

async function trustedTuiKeys(extraKeys?: string): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
  const all = [
    ...RELEASE_KEYS.filter((k) => !k.startsWith("__")),
    ...(extraKeys ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ];
  const keys = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const raw of all) {
    const bytes = decodeBase64Strict(raw);
    if (!bytes || bytes.length !== 32) continue;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    let id = "";
    for (let i = 0; i < 8; i++) id += digest[i]!.toString(16).padStart(2, "0");
    keys.set(id, bytes);
  }
  return keys;
}

async function readBoundedBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const lengthHeader = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(lengthHeader) && lengthHeader > limit) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const body = response.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Verify a TUI release feed's Ed25519 signature and signed payload before serving it to installers.
 * Both local R2 reads and upstream fallback reads pass through this check.
 */
export async function verifyTuiFeedResponse(response: Response, extraKeys?: string): Promise<Response> {
  const invalid = () => new Response(JSON.stringify({ error: "invalid_tui_release" }), {
    status: 502,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
  if (response.status === 206) {
    await response.body?.cancel().catch(() => {});
    return invalid();
  }
  if (response.status !== 200) return response;
  const raw = await readBoundedBytes(response, MAX_FEED_BYTES);
  if (!raw || raw.length === 0) return invalid();
  let feed: any;
  try {
    feed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return invalid();
  }
  if (!feed || typeof feed !== "object" || typeof feed.release !== "string" || typeof feed.signature !== "string" || typeof feed.key !== "string") {
    return invalid();
  }
  const releaseBytes = decodeBase64Strict(feed.release);
  const sigBytes = decodeBase64Strict(feed.signature);
  if (!releaseBytes || !sigBytes || sigBytes.length !== 64) return invalid();
  const keys = await trustedTuiKeys(extraKeys);
  const pubBytes = keys.get(feed.key);
  if (!pubBytes) return invalid();
  let valid = false;
  try {
    const pubKey = await crypto.subtle.importKey("raw", pubBytes, { name: "Ed25519" }, false, ["verify"]);
    valid = await crypto.subtle.verify("Ed25519", pubKey, sigBytes, releaseBytes);
  } catch {
    valid = false;
  }
  if (!valid) return invalid();
  let words: any;
  try {
    words = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(releaseBytes));
  } catch {
    return invalid();
  }
  if (!words || typeof words !== "object" || words.kind !== "monoid-tui-release" ||
      !Number.isSafeInteger(words.build) || words.build <= 0 || words.version !== `0.1.${words.build}` ||
      typeof words.commit !== "string" || !COMMIT_RE.test(words.commit) ||
      !words.builds || typeof words.builds !== "object" || Object.keys(words.builds).length !== TUI_PLATFORMS.length) {
    return invalid();
  }
  for (const platform of TUI_PLATFORMS) {
    const b = words.builds[platform];
    if (!b || typeof b.file !== "string" || typeof b.sha256 !== "string" || !SHA256_RE.test(b.sha256) ||
        b.file !== `tui/monoid-tui-${words.version}-${b.sha256.slice(0, 16)}-${platform}.tar.gz` ||
        !Number.isSafeInteger(b.size) || b.size <= 0) {
      return invalid();
    }
  }
  if (feed.version !== words.version || feed.build !== words.build || feed.commit !== words.commit) return invalid();
  const canonical = { version: words.version, build: words.build, commit: words.commit, release: feed.release, signature: feed.signature, key: feed.key };
  return new Response(`${JSON.stringify(canonical)}\n`, {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export function tuiInstallScript(origin: string, channel: "stable" | "beta" = "stable", lang: Lang = "zh"): string {
  const say = (en: string, zh: string) => lang.startsWith("zh") ? zh : en;
  const defaultOrigin = "'" + origin.replaceAll("'", "'\\''") + "'";
  return `#!/bin/sh
# curl -fsSL <origin>/install-tui.sh | sh
# Choose beta with ?channel=beta or MONOID_TUI_CHANNEL=beta.
set -eu
umask 077

default_origin=${defaultOrigin}
origin="\${MONOID_TUI_ORIGIN:-$default_origin}"
origin="\${origin%/}"
channel="\${MONOID_TUI_CHANNEL:-${channel}}"
install_dir="\${MONOID_TUI_INSTALL_DIR:-$HOME/.local/bin}"
case "$install_dir" in /*) ;; *) install_dir="$PWD/$install_dir" ;; esac
fail() { printf '%s\\n' "$*" >&2; exit 1; }

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
  *) fail "${say("Use Apple Silicon macOS or x64/arm64 Linux to install Monoid TUI", "请在 Apple 芯片的 macOS 或 x64/arm64 Linux 上安装 Monoid TUI")} ($(uname -sm))." ;;
esac
case "$channel" in
  stable) feed=tui/latest.json ;;
  beta) feed=tui/beta/latest.json ;;
  *) fail "${say("Set MONOID_TUI_CHANNEL to stable or beta.", "请将 MONOID_TUI_CHANNEL 设为 stable 或 beta。")}" ;;
esac

tmp=$(mktemp -d "\${TMPDIR:-/tmp}/monoid-tui.XXXXXX")
stage=
trap 'rm -rf "$tmp"; if [ -n "$stage" ]; then rm -f "$stage"; fi' EXIT
trap 'exit 1' HUP INT TERM

status=$(curl -sSL -w '%{http_code}' -o "$tmp/feed" --max-filesize 65536 -- "$origin/releases/$feed") ||
  fail "${say("Could not download the release feed. Check your connection and retry.", "无法下载发布清单，请检查网络后重试。")}"
if [ "$status" = 404 ] && [ "$channel" = stable ]; then
  fail "${say("Stable has not been published yet. Install the beta with", "稳定版尚未发布。运行以下命令安装测试版")} curl -fsSL '$origin/install-tui.sh?channel=beta' | MONOID_TUI_CHANNEL=beta sh"
fi
[ "$status" = 200 ] || fail "${say("Could not download the release feed. Check your connection and retry.", "无法下载发布清单，请检查网络后重试。")} (HTTP $status)"

# Read a string at an exact object path. Feed keys and selected values are simple ASCII
# emitted by release-sign.ts. Other JSON strings and nested fields are skipped.
json_string() {
  LC_ALL=C awk -v wanted="$1" '
    function next_token(    token) {
      sub(/^[[:space:]]+/, "", rest)
      if (!match(rest, /^("([^"\\\\]|\\\\.)*"|[{}\\[\\],:]|true|false|null|-?[0-9]+([.][0-9]+)?([eE][-+]?[0-9]+)?)/)) return ""
      token = substr(rest, 1, RLENGTH)
      rest = substr(rest, RLENGTH + 1)
      return token
    }
    function value(path, depth, token,    key, name, sep) {
      if (depth > 24 || token == "") exit 1
      if (path == wanted) {
        if (found++ || token !~ /^"[^"\\\\]*"$/) exit 1
        result = substr(token, 2, length(token) - 2)
      }
      if (token == "{") {
        key = next_token()
        if (key == "}") return
        while (1) {
          if (key !~ /^"/ || next_token() != ":") exit 1
          name = substr(key, 2, length(key) - 2)
          value(path "/" (index(name, "/") ? "?" : name), depth + 1, next_token())
          sep = next_token()
          if (sep == "}") return
          if (sep != ",") exit 1
          key = next_token()
        }
      }
      if (token == "[") {
        key = next_token()
        if (key == "]") return
        while (1) {
          value(path "/[]", depth + 1, key)
          sep = next_token()
          if (sep == "]") return
          if (sep != ",") exit 1
          key = next_token()
        }
      }
      if (token ~ /^[}\\],:]$/) exit 1
    }
    { rest = rest $0 "\\n"; if (length(rest) > 65536) { bad = 1; exit 1 } }
    END {
      if (bad || next_token() != "{") exit 1
      value("", 0, "{")
      if (!found || rest !~ /^[[:space:]]*$/) exit 1
      print result
    }
  ' "$2"
}
release=$(json_string /release "$tmp/feed") || fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"
printf '%s' "$release" | base64 -d > "$tmp/release" 2>/dev/null ||
  printf '%s' "$release" | base64 -D > "$tmp/release" 2>/dev/null ||
  fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"

kind=$(json_string /kind "$tmp/release") || fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"
version=$(json_string /version "$tmp/release") || fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"
file=$(json_string "/builds/$platform/file" "$tmp/release") || fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"
sha=$(json_string "/builds/$platform/sha256" "$tmp/release") || fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"
[ "$kind" = monoid-tui-release ] &&
  printf '%s\\n' "$version" | grep -Eq '^0\\.1\\.[1-9][0-9]*$' || fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"
[ "\${#sha}" -eq 64 ] || fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"
case "$sha" in *[!0-9a-f]*) fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}" ;; esac
prefix=$(printf '%.16s' "$sha")
[ "$file" = "tui/monoid-tui-$version-$prefix-$platform.tar.gz" ] || fail "${say("Invalid Monoid TUI release feed. Fetch the installer again and retry.", "Monoid TUI 发布清单无效，请重新获取安装脚本后重试。")}"

curl -fsSL -o "$tmp/monoid-tui.tar.gz" -- "$origin/releases/$file" || fail "${say("Could not download or extract Monoid TUI. Check your connection and retry.", "无法下载或解压 Monoid TUI，请检查网络后重试。")}"
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum < "$tmp/monoid-tui.tar.gz")
elif command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 < "$tmp/monoid-tui.tar.gz")
else
  fail "${say("Install sha256sum or shasum and retry.", "请安装 sha256sum 或 shasum 后重试。")}"
fi
[ "\${actual%% *}" = "$sha" ] || fail "${say("SHA-256 mismatch. Download a fresh copy and retry.", "SHA-256 校验不匹配，请重新下载安装。")}"

mkdir -p "$install_dir"
dest="$install_dir/monoid-tui"
[ ! -d "$dest" ] || fail "${say("Choose another MONOID_TUI_INSTALL_DIR. A directory already exists at", "请选择其他 MONOID_TUI_INSTALL_DIR。以下路径已是目录")} $dest"
stage=$(mktemp "$install_dir/.monoid-tui.XXXXXX")
tar -xzOf "$tmp/monoid-tui.tar.gz" monoid-tui > "$stage" || fail "${say("Could not download or extract Monoid TUI. Check your connection and retry.", "无法下载或解压 Monoid TUI，请检查网络后重试。")}"
chmod 0755 "$stage"
[ "$("$stage" --version </dev/null)" = "monoid-tui $version" ] || fail "${say("The downloaded binary cannot run or report its release version. Check that your system meets the platform requirements.", "下载的程序无法运行或报告发布版本，请检查系统是否符合平台要求。")}"
mv -f "$stage" "$dest"
stage=
printf '%s\\n' "monoid-tui $version" "${say("Installed at", "已安装到")} $dest"
case ":$PATH:" in
  *":$install_dir:"*) ;;
  *) printf '%s\\n' "${say("Add this directory to PATH", "请将此目录加入 PATH")} $install_dir" ;;
esac
`;
}
