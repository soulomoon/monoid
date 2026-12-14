// Host adapter: a release file fetched through the shell (host_native's hn_http). A cloud entry's race
// (`connect_to`, cloud_entry.pion) is the shell's, its 1 s hedge as station/src/cloud/transport.ts `dialCloud`'s;
// `wake` cancels the request at any point (its DNS, connect, TLS or an interval without body data).
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#elif defined(__APPLE__)
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#elif !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include "../../host_native/native/net.h"

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef _WIN32
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

// SHA-256 (FIPS 180-4) over the body as it comes.
typedef struct { uint32_t st[8]; uint8_t buf[64]; size_t fill; uint64_t bits; } sha256;

static const uint32_t K[64] = {
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

#define ROTR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void block(uint32_t st[8], const uint8_t *p) {
  uint32_t w[64], a = st[0], b = st[1], c = st[2], d = st[3], e = st[4], f = st[5], g = st[6], h = st[7];
  for (int i = 0; i < 16; ++i) w[i] = (uint32_t)p[4 * i] << 24 | (uint32_t)p[4 * i + 1] << 16 | (uint32_t)p[4 * i + 2] << 8 | p[4 * i + 3];
  for (int i = 16; i < 64; ++i) {
    uint32_t s0 = ROTR(w[i - 15], 7) ^ ROTR(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint32_t s1 = ROTR(w[i - 2], 17) ^ ROTR(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  for (int i = 0; i < 64; ++i) {
    uint32_t t1 = h + (ROTR(e, 6) ^ ROTR(e, 11) ^ ROTR(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i];
    uint32_t t2 = (ROTR(a, 2) ^ ROTR(a, 13) ^ ROTR(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
    h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
  }
  st[0] += a; st[1] += b; st[2] += c; st[3] += d; st[4] += e; st[5] += f; st[6] += g; st[7] += h;
}

static void sha_init(sha256 *s) {
  static const uint32_t iv[8] = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 };
  memcpy(s->st, iv, sizeof iv);
  s->fill = 0;
  s->bits = 0;
}

static void sha_update(sha256 *s, const uint8_t *p, size_t n) {
  s->bits += (uint64_t)n * 8;
  while (n) {
    size_t take = 64 - s->fill < n ? 64 - s->fill : n;
    memcpy(s->buf + s->fill, p, take);
    s->fill += take;
    p += take;
    n -= take;
    if (s->fill == 64) { block(s->st, s->buf); s->fill = 0; }
  }
}

static void sha_hex(sha256 *s, char out[65]) {
  uint64_t bits = s->bits;
  uint8_t pad = 0x80, zero = 0, len[8];
  sha_update(s, &pad, 1);
  while (s->fill != 56) sha_update(s, &zero, 1);
  for (int i = 0; i < 8; ++i) len[i] = (uint8_t)(bits >> (56 - 8 * i));
  sha_update(s, len, 8);
  for (int i = 0; i < 8; ++i) snprintf(out + 8 * i, 9, "%08x", s->st[i]);
}

#ifdef _WIN32
static wchar_t *dl_utf8_to_wide(const char *s) {
  if (!s) return NULL;
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
  if (!w) return NULL;
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n) <= 0) {
    free(w);
    return NULL;
  }
  return w;
}

struct sink { HANDLE hfile; sha256 digest; int64_t bytes, limit; };

static int write_chunk(void *ctx, const uint8_t *p, size_t n) {
  struct sink *s = (struct sink *)ctx;
  if (n > (uint64_t)(s->limit - s->bytes)) return 0;
  sha_update(&s->digest, p, n);
  size_t off = 0;
  while (off < n) {
    DWORD chunk = (n - off > 65536U) ? 65536U : (DWORD)(n - off);
    DWORD written = 0;
    if (!WriteFile(s->hfile, p + off, chunk, &written, NULL) || written == 0) return 0;
    off += (size_t)written;
  }
  s->bytes += (int64_t)n;
  return 1;
}

static int is_local_http_error(const char *err) {
  if (!err || !err[0]) return 0;
  return strcmp(err, "cancelled") == 0
    || strcmp(err, "the answer is too large") == 0
    || strcmp(err, "the answer could not be kept") == 0
    || strcmp(err, "the CA file SSL_CERT_FILE or NODE_EXTRA_CA_CERTS names cannot be read") == 0
    || strcmp(err, "unsupported URL") == 0
    || strcmp(err, "too many redirects") == 0
    || strcmp(err, "unsupported redirect") == 0
    || strcmp(err, "out of memory") == 0
    || strcmp(err, "the network shell did not start") == 0
    || strcmp(err, "no stream") == 0;
}

// dest must be a new file in the actor's private staging directory. `connect_to`: its cloud entry ("": none).
// Returns 1 on 2xx + valid size/SHA, -1 on transport/timeout error, 0 on HTTP non-2xx (*status_out set) or local/SHA error.
int upkeep_download_status(const char *url, const char *dest, int64_t limit,
                           const char *sha, const char *connect_to, int wake, int timeout_ms,
                           int32_t *status_out) {
  if (status_out) *status_out = 0;
  if (!url || !dest || !sha || limit < 0 || wake < 0 || timeout_ms <= 0) return 0;
  wchar_t *wdest = dl_utf8_to_wide(dest);
  if (!wdest) return 0;
  HANDLE h = CreateFileW(wdest, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) {
    free(wdest);
    return 0;
  }
  struct sink s;
  memset(&s, 0, sizeof(s));
  s.hfile = h;
  s.limit = limit;
  sha_init(&s.digest);
  hn_request rq;
  memset(&rq, 0, sizeof(rq));
  rq.method = "GET";
  rq.url = url;
  rq.headers = "User-Agent: stillfail-station";
  rq.timeout_ms = timeout_ms;
  rq.follow = 1;
  rq.connect_to = connect_to;
  rq.wake = wake;
  rq.sink = write_chunk;
  rq.sink_ctx = &s;
  hn_response rs;
  memset(&rs, 0, sizeof(rs));
  int http_ok = hn_http(&rq, &rs);
  int ok = http_ok && rs.status >= 200 && rs.status < 300;
  int net_err = !http_ok && !is_local_http_error(rs.error);
  if (http_ok && !ok && status_out) *status_out = (int32_t)rs.status;
  hn_response_free(&rs);
  if (ok && sha[0]) {
    char hex[65];
    ok = s.bytes == limit;
    if (ok) {
      sha_hex(&s.digest, hex);
      ok = strcmp(hex, sha) == 0;
    }
  }
  if (ok && !FlushFileBuffers(h)) ok = 0;
  if (!CloseHandle(h)) ok = 0;
  if (!ok) DeleteFileW(wdest);
  free(wdest);
  return ok ? 1 : (net_err ? -1 : 0);
}

int upkeep_download(const char *url, const char *dest, int64_t limit,
                    const char *sha, const char *connect_to, int wake, int timeout_ms) {
  return upkeep_download_status(url, dest, limit, sha, connect_to, wake, timeout_ms, NULL) == 1;
}

char *upkeep_private_dir(const char *parent, int *length) {
  if (!parent || !length) return NULL;
  size_t plen = strlen(parent);
  while (plen > 0 && (parent[plen - 1] == '/' || parent[plen - 1] == '\\')) plen--;
  size_t cap = plen + sizeof("\\stillfail-handed.12345678");
  char *dir = (char *)malloc(cap);
  if (!dir) return NULL;
  for (int attempt = 0; attempt < 16; ++attempt) {
    unsigned char rnd[4];
    if (!hn_random(rnd, sizeof(rnd))) break;
    snprintf(dir, cap, "%.*s\\stillfail-handed.%02x%02x%02x%02x",
             (int)plen, parent, rnd[0], rnd[1], rnd[2], rnd[3]);
    wchar_t *wdir = dl_utf8_to_wide(dir);
    if (!wdir) break;
    BOOL ok = CreateDirectoryW(wdir, NULL);
    DWORD err = ok ? 0 : GetLastError();
    free(wdir);
    if (ok) {
      *length = (int)strlen(dir);
      return dir;
    }
    if (err != ERROR_ALREADY_EXISTS) break;
  }
  free(dir);
  return NULL;
}
#else
struct sink { FILE *out; sha256 digest; int64_t bytes, limit; };

static int write_chunk(void *ctx, const uint8_t *p, size_t n) {
  struct sink *s = ctx;
  if (n > (uint64_t)(s->limit - s->bytes)) return 0;
  sha_update(&s->digest, p, n);
  if (fwrite(p, 1, n, s->out) != n) return 0;
  s->bytes += (int64_t)n;
  return 1;
}

static int is_local_http_error(const char *err) {
  if (!err || !err[0]) return 0;
  return strcmp(err, "cancelled") == 0
    || strcmp(err, "the answer is too large") == 0
    || strcmp(err, "the answer could not be kept") == 0
    || strcmp(err, "the CA file SSL_CERT_FILE or NODE_EXTRA_CA_CERTS names cannot be read") == 0
    || strcmp(err, "unsupported URL") == 0
    || strcmp(err, "too many redirects") == 0
    || strcmp(err, "unsupported redirect") == 0
    || strcmp(err, "out of memory") == 0
    || strcmp(err, "the network shell did not start") == 0
    || strcmp(err, "no stream") == 0;
}

// dest must be a new file in the actor's private staging directory. `connect_to`: its cloud entry ("": none).
// Returns 1 on 2xx + valid size/SHA, -1 on transport/timeout error, 0 on HTTP non-2xx (*status_out set) or local/SHA error.
int upkeep_download_status(const char *url, const char *dest, int64_t limit,
                           const char *sha, const char *connect_to, int wake, int timeout_ms,
                           int32_t *status_out) {
  if (status_out) *status_out = 0;
  if (limit < 0 || wake < 0 || timeout_ms <= 0) return 0;
  int fd = open(dest, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
  if (fd < 0) return 0;
  struct sink s = { .out = fdopen(fd, "wb"), .limit = limit };
  sha_init(&s.digest);
  int ok = 0;
  int net_err = 0;
  if (s.out) {
    hn_request rq = {
      .method = "GET", .url = url, .headers = "User-Agent: stillfail-station", .timeout_ms = timeout_ms,
      .follow = 1, .connect_to = connect_to, .wake = wake, .sink = write_chunk, .sink_ctx = &s,
    };
    hn_response rs;
    int http_ok = hn_http(&rq, &rs);
    ok = http_ok && rs.status >= 200 && rs.status < 300;
    net_err = !http_ok && !is_local_http_error(rs.error);
    if (http_ok && !ok && status_out) *status_out = (int32_t)rs.status;
    hn_response_free(&rs);
    if (ok && sha[0]) {
      char hex[65];
      ok = s.bytes == limit;
      if (ok) {
        sha_hex(&s.digest, hex);
        ok = strcmp(hex, sha) == 0;
      }
    }
  }
  if (s.out) {
    if (fflush(s.out) || (ok && fsync(fd))) ok = 0;
    if (fclose(s.out)) ok = 0;
  } else { close(fd); }
  if (!ok) unlink(dest);
  return ok ? 1 : (net_err ? -1 : 0);
}

int upkeep_download(const char *url, const char *dest, int64_t limit,
                    const char *sha, const char *connect_to, int wake, int timeout_ms) {
  return upkeep_download_status(url, dest, limit, sha, connect_to, wake, timeout_ms, NULL) == 1;
}

char *upkeep_private_dir(const char *parent, int *length) {
  size_t len = strlen(parent) + sizeof "/stillfail-handed.XXXXXX";
  char *dir = malloc(len);
  if (!dir) return NULL;
  snprintf(dir, len, "%s/stillfail-handed.XXXXXX", parent);
  if (!mkdtemp(dir)) { free(dir); return NULL; }
  *length = (int)strlen(dir);
  return dir;
}
#endif
