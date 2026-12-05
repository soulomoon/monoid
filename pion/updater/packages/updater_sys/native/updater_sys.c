// Shared portable C11 helpers for `updater_sys`: streaming FIPS 180-4 SHA-256,
// persistent rotating log file, argv capture, and safe error formatting.
#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include "updater_sys.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <io.h>
#else
#include <unistd.h>
#ifdef __APPLE__
#include <crt_externs.h>
#endif
#endif

void up_free(void *ptr) {
  free(ptr);
}

void up_exit(int32_t code) {
  fflush(stdout);
  fflush(stderr);
  exit((int)code);
}

int64_t up_wall_unix(void) {
  return (int64_t)time(NULL);
}

int32_t up_write_stdout(const char *data, int64_t len) {
  if (!data || len <= 0) return 0;
  size_t w = fwrite(data, 1, (size_t)len, stdout);
  fflush(stdout);
  return (int64_t)w == len ? 0 : -1;
}

int32_t up_write_stderr(const char *data, int64_t len) {
  if (!data || len <= 0) return 0;
  size_t w = fwrite(data, 1, (size_t)len, stderr);
  fflush(stderr);
  return (int64_t)w == len ? 0 : -1;
}

char *up_args(int64_t *out_len) {
  if (out_len) *out_len = 0;
  size_t len = 0;
  char *all = NULL;
#if defined(_WIN32)
  int argc = 0;
  LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  for (int i = 0; argv != NULL && i < argc; i++) {
    int n = WideCharToMultiByte(CP_UTF8, 0, argv[i], -1, NULL, 0, NULL, NULL);
    if (n <= 0) continue;
    char *next = (char *)realloc(all, len + (size_t)n);
    if (!next) {
      free(all);
      LocalFree(argv);
      return NULL;
    }
    all = next;
    WideCharToMultiByte(CP_UTF8, 0, argv[i], -1, all + len, n, NULL, NULL);
    len += (size_t)n;
  }
  if (argv) LocalFree(argv);
#elif defined(__APPLE__)
  int argc = *_NSGetArgc();
  char **argv = *_NSGetArgv();
  for (int i = 0; i < argc; i++) {
    const char *s = argv[i] ? argv[i] : "";
    size_t n = strlen(s) + 1;
    char *next = (char *)realloc(all, len + n);
    if (!next) {
      free(all);
      return NULL;
    }
    all = next;
    memcpy(all + len, s, n);
    len += n;
  }
#else
  FILE *f = fopen("/proc/self/cmdline", "rb");
  if (f) {
    char buf[4096];
    size_t n = 0;
    while ((n = fread(buf, 1, sizeof buf, f)) > 0) {
      char *next = (char *)realloc(all, len + n);
      if (!next) {
        free(all);
        fclose(f);
        return NULL;
      }
      all = next;
      memcpy(all + len, buf, n);
      len += n;
    }
    fclose(f);
  }
#endif
  if (out_len) *out_len = (int64_t)len;
  return all;
}

char *up_getenv(const char *name, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (!name || !*name) return NULL;
#ifdef _WIN32
  int wn = MultiByteToWideChar(CP_UTF8, 0, name, -1, NULL, 0);
  if (wn <= 0) return NULL;
  wchar_t *wname = (wchar_t *)malloc((size_t)wn * sizeof(wchar_t));
  if (!wname) return NULL;
  MultiByteToWideChar(CP_UTF8, 0, name, -1, wname, wn);
  DWORD need = GetEnvironmentVariableW(wname, NULL, 0);
  if (need == 0) {
    free(wname);
    return NULL;
  }
  wchar_t *wval = (wchar_t *)malloc((size_t)(need + 1) * sizeof(wchar_t));
  if (!wval) {
    free(wname);
    return NULL;
  }
  DWORD got = GetEnvironmentVariableW(wname, wval, need + 1);
  free(wname);
  if (got == 0) {
    free(wval);
    return NULL;
  }
  int u8 = WideCharToMultiByte(CP_UTF8, 0, wval, (int)got, NULL, 0, NULL, NULL);
  if (u8 <= 0) {
    free(wval);
    return NULL;
  }
  char *out = (char *)malloc((size_t)u8 + 1);
  if (!out) {
    free(wval);
    return NULL;
  }
  WideCharToMultiByte(CP_UTF8, 0, wval, (int)got, out, u8, NULL, NULL);
  out[u8] = '\0';
  free(wval);
  if (out_len) *out_len = (int64_t)u8;
  return out;
#else
  const char *v = getenv(name);
  if (!v) return NULL;
  size_t n = strlen(v);
  char *out = (char *)malloc(n + 1);
  if (!out) return NULL;
  memcpy(out, v, n + 1);
  if (out_len) *out_len = (int64_t)n;
  return out;
#endif
}

int32_t up_setenv(const char *name, const char *val) {
  if (!name || !*name) return -1;
#ifdef _WIN32
  int wn = MultiByteToWideChar(CP_UTF8, 0, name, -1, NULL, 0);
  if (wn <= 0) return -1;
  wchar_t *wname = (wchar_t *)malloc((size_t)wn * sizeof(wchar_t));
  if (!wname) return -1;
  MultiByteToWideChar(CP_UTF8, 0, name, -1, wname, wn);
  wchar_t *wval = NULL;
  if (val) {
    int wv = MultiByteToWideChar(CP_UTF8, 0, val, -1, NULL, 0);
    if (wv > 0) {
      wval = (wchar_t *)malloc((size_t)wv * sizeof(wchar_t));
      if (wval) MultiByteToWideChar(CP_UTF8, 0, val, -1, wval, wv);
    }
  }
  BOOL ok = SetEnvironmentVariableW(wname, wval);
  free(wname);
  free(wval);
  return ok ? 0 : -1;
#else
  if (!val) return unsetenv(name) == 0 ? 0 : -1;
  return setenv(name, val, 1) == 0 ? 0 : -1;
#endif
}

// ---- Streaming FIPS 180-4 SHA-256 ----

typedef struct {
  uint32_t h[8];
  uint64_t len;
  unsigned char buf[64];
  size_t have;
} up_sha_ctx;

static const uint32_t UP_SHA_K[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

#define UP_ROR32(x, n) (((x) >> (n)) | ((x) << (32u - (n))))

static void up_sha_block(up_sha_ctx *c, const unsigned char *p) {
  uint32_t w[64];
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)p[4 * i] << 24) | ((uint32_t)p[4 * i + 1] << 16) |
           ((uint32_t)p[4 * i + 2] << 8) | (uint32_t)p[4 * i + 3];
  }
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = UP_ROR32(w[i - 15], 7u) ^ UP_ROR32(w[i - 15], 18u) ^ (w[i - 15] >> 3);
    uint32_t s1 = UP_ROR32(w[i - 2], 17u) ^ UP_ROR32(w[i - 2], 19u) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  uint32_t a = c->h[0], b = c->h[1], cc = c->h[2], d = c->h[3];
  uint32_t e = c->h[4], f = c->h[5], g = c->h[6], h = c->h[7];
  for (int i = 0; i < 64; i++) {
    uint32_t t1 = h + (UP_ROR32(e, 6u) ^ UP_ROR32(e, 11u) ^ UP_ROR32(e, 25u)) +
                  ((e & f) ^ (~e & g)) + UP_SHA_K[i] + w[i];
    uint32_t t2 = (UP_ROR32(a, 2u) ^ UP_ROR32(a, 13u) ^ UP_ROR32(a, 22u)) +
                  ((a & b) ^ (a & cc) ^ (b & cc));
    h = g; g = f; f = e; e = d + t1;
    d = cc; cc = b; b = a; a = t1 + t2;
  }
  c->h[0] += a; c->h[1] += b; c->h[2] += cc; c->h[3] += d;
  c->h[4] += e; c->h[5] += f; c->h[6] += g; c->h[7] += h;
}

static void up_sha_init(up_sha_ctx *c) {
  c->h[0] = 0x6a09e667u; c->h[1] = 0xbb67ae85u; c->h[2] = 0x3c6ef372u; c->h[3] = 0xa54ff53au;
  c->h[4] = 0x510e527fu; c->h[5] = 0x9b05688cu; c->h[6] = 0x1f83d9abu; c->h[7] = 0x5be0cd19u;
  c->len = 0;
  c->have = 0;
}

static void up_sha_update(up_sha_ctx *c, const unsigned char *p, size_t n) {
  c->len += (uint64_t)n;
  if (c->have > 0) {
    size_t k = 64 - c->have;
    if (k > n) k = n;
    memcpy(c->buf + c->have, p, k);
    c->have += k;
    p += k;
    n -= k;
    if (c->have < 64) return;
    up_sha_block(c, c->buf);
    c->have = 0;
  }
  while (n >= 64) {
    up_sha_block(c, p);
    p += 64;
    n -= 64;
  }
  if (n > 0) {
    memcpy(c->buf, p, n);
    c->have = n;
  }
}

static void up_sha_final(up_sha_ctx *c, unsigned char out[32]) {
  uint64_t bits = c->len * 8u;
  c->buf[c->have++] = 0x80u;
  if (c->have > 56) {
    memset(c->buf + c->have, 0, 64 - c->have);
    up_sha_block(c, c->buf);
    c->have = 0;
  }
  memset(c->buf + c->have, 0, 56 - c->have);
  for (int i = 0; i < 8; i++) {
    c->buf[56 + i] = (unsigned char)(bits >> (56 - 8 * i));
  }
  up_sha_block(c, c->buf);
  for (int i = 0; i < 32; i++) {
    out[i] = (unsigned char)(c->h[i / 4] >> (24 - 8 * (i % 4)));
  }
}

static FILE *up_fopen_utf8(const char *path, const char *mode) {
  if (!path || !*path || !mode) return NULL;
#ifdef _WIN32
  int wn = MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0);
  int wm = MultiByteToWideChar(CP_UTF8, 0, mode, -1, NULL, 0);
  if (wn <= 0 || wm <= 0) return NULL;
  wchar_t *wpath = (wchar_t *)malloc((size_t)wn * sizeof(wchar_t));
  wchar_t *wmode = (wchar_t *)malloc((size_t)wm * sizeof(wchar_t));
  if (!wpath || !wmode) {
    free(wpath);
    free(wmode);
    return NULL;
  }
  MultiByteToWideChar(CP_UTF8, 0, path, -1, wpath, wn);
  MultiByteToWideChar(CP_UTF8, 0, mode, -1, wmode, wm);
  FILE *f = _wfopen(wpath, wmode);
  free(wpath);
  free(wmode);
  return f;
#else
  return fopen(path, mode);
#endif
}

char *up_file_sha256(const char *path, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (!path || !*path) return NULL;
  FILE *f = up_fopen_utf8(path, "rb");
  if (!f) return NULL;
  unsigned char *buf = (unsigned char *)malloc(65536);
  if (!buf) {
    fclose(f);
    return NULL;
  }
  up_sha_ctx ctx;
  up_sha_init(&ctx);
  int io_err = 0;
  for (;;) {
    size_t n = fread(buf, 1, 65536, f);
    if (n > 0) up_sha_update(&ctx, buf, n);
    if (n < 65536) {
      if (ferror(f)) io_err = 1;
      break;
    }
  }
  free(buf);
  fclose(f);
  if (io_err) return NULL;
  unsigned char digest[32];
  up_sha_final(&ctx, digest);
  char *hex = (char *)malloc(65);
  if (!hex) return NULL;
  static const char HEX[] = "0123456789abcdef";
  for (int i = 0; i < 32; i++) {
    hex[2 * i] = HEX[(digest[i] >> 4) & 0xF];
    hex[2 * i + 1] = HEX[digest[i] & 0xF];
  }
  hex[64] = '\0';
  if (out_len) *out_len = 64;
  return hex;
}

// ---- Persistent rotating updater log ----

enum { UP_LOG_MAX_BYTES = 1048576 }; // 1 MiB per log file, 1 rotated backup (.1)

int32_t up_log_append(const char *log_path, const char *line, int64_t len) {
  if (!log_path || !*log_path || !line || len < 0) return -1;
  // Ensure parent directory exists
  const char *slash = strrchr(log_path, '/');
#ifdef _WIN32
  const char *bslash = strrchr(log_path, '\\');
  if (bslash && (!slash || bslash > slash)) slash = bslash;
#endif
  if (slash && slash > log_path) {
    size_t dn = (size_t)(slash - log_path);
    char *dir = (char *)malloc(dn + 1);
    if (dir) {
      memcpy(dir, log_path, dn);
      dir[dn] = '\0';
      (void)up_mkdir_p(dir);
      free(dir);
    }
  }
  // Rotate if log exceeds UP_LOG_MAX_BYTES
  int64_t cur = up_file_size(log_path);
  if (cur >= UP_LOG_MAX_BYTES) {
    size_t plen = strlen(log_path);
    char *bak = (char *)malloc(plen + 3);
    if (bak) {
      memcpy(bak, log_path, plen);
      bak[plen] = '.';
      bak[plen + 1] = '1';
      bak[plen + 2] = '\0';
      (void)up_rename(log_path, bak);
      free(bak);
    }
  }
  FILE *f = up_fopen_utf8(log_path, "ab");
  if (!f) return -1;
  time_t now = time(NULL);
  struct tm tm_utc;
#ifdef _WIN32
  gmtime_s(&tm_utc, &now);
#else
  gmtime_r(&now, &tm_utc);
#endif
  char ts[32];
  strftime(ts, sizeof ts, "%Y-%m-%dT%H:%M:%SZ", &tm_utc);
  fprintf(f, "%s [pid=%lld] ", ts, (long long)up_pid());
  if (len > 0) (void)fwrite(line, 1, (size_t)len, f);
  if (len == 0 || line[len - 1] != '\n') fputc('\n', f);
  fflush(f);
  fclose(f);
  return 0;
}
