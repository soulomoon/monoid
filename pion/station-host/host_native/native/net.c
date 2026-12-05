// See net.h. Each call has a pipe its answer is told on, so a waiter polls it beside the caller's wake descriptor
// (Windows: an event, waited on beside the wake socket's own event).
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#elif defined(__APPLE__)
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#elif !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "net.h"

#include <errno.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <winsock2.h>
#include <windows.h>
#include <bcrypt.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/random.h>
#endif
#endif

typedef void (*hn_complete)(void *ctx, uint64_t id, const uint8_t *json, size_t json_len, const uint8_t *error,
                            size_t error_len, const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes);
extern void *sf_shell_start(const char *data_dir, hn_complete complete, void *ctx);
extern void sf_shell_call(const void *shell, uint64_t id, const char *op, const uint8_t *json, size_t json_len,
                          const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes);
extern uint8_t *sf_shell_call_sync(const void *shell, const char *op, const uint8_t *json, size_t json_len,
                                   size_t *out_len);
extern void sf_free(uint8_t *ptr, size_t len);

struct hn_call {
  atomic_int refs;  // the caller's and, until it is answered, the shell's
  uint64_t id;
#ifdef _WIN32
  HANDLE done_event;  // set once the answer came (manual reset)
#else
  int fds[2];
#endif
  atomic_int done;
  char *json, *error;
  size_t json_len;
  uint8_t *bytes;
  size_t bytes_len;
  int has_bytes;
  const char *close_op;  // what lets go of the handle a successful answer names (NULL: it names none)
  atomic_int abandoned;  // released by its caller before its answer came
  atomic_int closed;     // its handle let go of on its behalf (once, by whichever of the two sides comes last)
  struct hn_call *next;
};

static void *shell;
static struct hn_call *calls;
static uint64_t next_id = 1;
#ifdef _WIN32
static INIT_ONCE once = INIT_ONCE_STATIC_INIT;
static SRWLOCK calls_lock = SRWLOCK_INIT;
static void lock_calls(void) { AcquireSRWLockExclusive(&calls_lock); }
static void unlock_calls(void) { ReleaseSRWLockExclusive(&calls_lock); }
#else
static pthread_once_t once = PTHREAD_ONCE_INIT;
static pthread_mutex_t calls_lock = PTHREAD_MUTEX_INITIALIZER;
static void lock_calls(void) { pthread_mutex_lock(&calls_lock); }
static void unlock_calls(void) { pthread_mutex_unlock(&calls_lock); }
#endif

int64_t hn_now_ms(void) {
#ifdef _WIN32
  return (int64_t)GetTickCount64();
#else
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
#endif
}

int hn_random(void *out, size_t n) {
#ifdef _WIN32
  for (size_t got = 0; got < n;) {
    ULONG take = n - got > 0x40000000u ? 0x40000000u : (ULONG)(n - got);
    if (!BCRYPT_SUCCESS(BCryptGenRandom(NULL, (PUCHAR)out + got, take, BCRYPT_USE_SYSTEM_PREFERRED_RNG))) return 0;
    got += take;
  }
  return 1;
#elif defined(__APPLE__)
  if (n) arc4random_buf(out, n);
  return 1;
#else
  for (size_t got = 0; got < n;) {
    ssize_t r = getrandom((char *)out + got, n - got, 0);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return 0;
    got += (size_t)r;
  }
  return 1;
#endif
}

static void unref(struct hn_call *c) {
  if (atomic_fetch_sub(&c->refs, 1) != 1) return;
#ifdef _WIN32
  CloseHandle(c->done_event);
#else
  close(c->fds[0]);
  close(c->fds[1]);
#endif
  free(c->json);
  free(c->error);
  free(c->bytes);
  free(c);
}

static char *copy(const uint8_t *p, size_t n) {
  char *out = malloc(n + 1);
  if (!out) return NULL;
  if (n) memcpy(out, p, n);
  out[n] = '\0';
  return out;
}

// The operation that lets go of what `op` makes (a socket, a listener, a stream): a call given up before its answer
// came still makes it, and nobody else would close it.
static const char *close_op_of(const char *op) {
  if (!strcmp(op, "tcp.listen")) return "listen.close";
  if (!strcmp(op, "tcp.dial") || !strcmp(op, "atv.tls") || !strcmp(op, "tls.connect") || !strcmp(op, "tls.upgrade_server") ||
      !strcmp(op, "tcp.accept") || !strcmp(op, "tcp.open"))
    return "tcp.close";
  if (!strcmp(op, "ws.open")) return "ws.close";
  if (!strcmp(op, "stream.open")) return "stream.close";
  return NULL;
}

// Lets go of an abandoned call's handle once both its answer came and its caller gave it up.
static void close_abandoned(struct hn_call *c) {
  // (`done` first: the answer's fields are the shell thread's until it is set)
  if (!c->close_op || !atomic_load(&c->done) || !atomic_load(&c->abandoned) || c->error) return;
  if (atomic_exchange(&c->closed, 1)) return;
  int64_t id = hn_int(c->json ? c->json : "{}", c->json_len, "id", -1);
  if (id < 0) return;
  char j[40];
  snprintf(j, sizeof j, "{\"id\":%lld}", (long long)id);
  hn_tell(c->close_op, j);
}

static void completed(void *ctx, uint64_t id, const uint8_t *json, size_t json_len, const uint8_t *error,
                      size_t error_len, const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes) {
  (void)ctx;
  lock_calls();
  struct hn_call **at = &calls, *c = NULL;
  for (; *at; at = &(*at)->next) {
    if ((*at)->id == id) { c = *at; *at = c->next; break; }
  }
  unlock_calls();
  if (!c) return;
  if (error_len) c->error = copy(error, error_len);
  else c->json = copy(json, json_len);
  if (!error_len && !c->json) c->error = copy((const uint8_t *)"out of memory", 13);
  c->json_len = c->json ? json_len : 0;
  if (has_bytes) {
    c->bytes = (uint8_t *)copy(bytes, bytes_len);
    c->bytes_len = c->bytes ? bytes_len : 0;
    c->has_bytes = c->bytes != NULL;
  }
  atomic_store(&c->done, 1);
  close_abandoned(c);
#ifdef _WIN32
  SetEvent(c->done_event);
#else
  ssize_t w;
  do w = write(c->fds[1], "", 1); while (w < 0 && errno == EINTR);
#endif
  unref(c);
}

#ifdef _WIN32
// A UTF-8 copy of what `wide` names (malloc'd; NULL when it cannot be made).
static char *utf8_of(const wchar_t *wide) {
  int n = WideCharToMultiByte(CP_UTF8, 0, wide, -1, NULL, 0, NULL, NULL);
  if (n <= 0) return NULL;
  char *out = malloc((size_t)n);
  if (out && WideCharToMultiByte(CP_UTF8, 0, wide, -1, out, n, NULL, NULL) != n) { free(out); out = NULL; }
  return out;
}

static wchar_t *wide_of(const char *utf8) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *out = malloc((size_t)n * sizeof(wchar_t));
  if (out && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, out, n) != n) { free(out); out = NULL; }
  return out;
}

// The environment's `name` in UTF-8 (malloc'd; NULL when unset or empty): getenv is the ANSI code page's.
static char *env_utf8(const wchar_t *name) {
  DWORD n = GetEnvironmentVariableW(name, NULL, 0);
  if (n <= 1) return NULL;
  wchar_t *w = malloc((size_t)n * sizeof(wchar_t));
  if (!w) return NULL;
  DWORD got = GetEnvironmentVariableW(name, w, n);
  char *out = got > 0 && got < n ? utf8_of(w) : NULL;
  free(w);
  return out;
}

// The shell's directory: the user's own temporary directory (GetTempPathW, which is per user as $TMPDIR/<uid> is).
static BOOL CALLBACK start_shell(PINIT_ONCE o, PVOID param, PVOID *ctx) {
  (void)o; (void)param; (void)ctx;
  wchar_t tmp[MAX_PATH + 1];
  DWORD n = GetTempPathW(MAX_PATH + 1, tmp);
  char *base = n > 0 && n <= MAX_PATH ? utf8_of(tmp) : NULL;
  if (!base) return TRUE;
  size_t len = strlen(base);
  while (len > 0 && (base[len - 1] == '\\' || base[len - 1] == '/')) base[--len] = '\0';
  char dir[4096];
  int w = snprintf(dir, sizeof dir, "%s\\stillfail-host-net", base);
  free(base);
  if (w > 0 && (size_t)w < sizeof dir) shell = sf_shell_start(dir, completed, NULL);
  return TRUE;
}
#else
static void start_shell(void) {
  const char *tmp = getenv("TMPDIR");
  char dir[4096];
  snprintf(dir, sizeof dir, "%s/stillfail-host-net-%ld", tmp && *tmp ? tmp : "/tmp", (long)getuid());
  shell = sf_shell_start(dir, completed, NULL);
}
#endif

hn_call *hn_start(const char *op, const char *json, size_t json_len, const void *bytes, size_t bytes_len, int has_bytes) {
#ifdef _WIN32
  InitOnceExecuteOnce(&once, start_shell, NULL, NULL);
#else
  pthread_once(&once, start_shell);
#endif
  if (!shell) return NULL;
  struct hn_call *c = calloc(1, sizeof *c);
  if (!c) return NULL;
#ifdef _WIN32
  c->done_event = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!c->done_event) { free(c); return NULL; }
#else
  if (pipe(c->fds) != 0) { free(c); return NULL; }
  for (int i = 0; i < 2; ++i) fcntl(c->fds[i], F_SETFD, FD_CLOEXEC);
#endif
  atomic_init(&c->refs, 2);
  atomic_init(&c->done, 0);
  atomic_init(&c->abandoned, 0);
  atomic_init(&c->closed, 0);
  c->close_op = close_op_of(op);
  lock_calls();
  c->id = next_id++;
  c->next = calls;
  calls = c;
  unlock_calls();
  sf_shell_call(shell, c->id, op, (const uint8_t *)json, json_len, bytes, bytes_len, has_bytes ? 1 : 0);
  return c;
}

#ifdef _WIN32
// `wake` is a Winsock socket (pion_rt.c's wakeup pair, a cancellation's reader): readable, or its peer gone, once
// woken. Its readiness is given an event of its own for the wait (WSAEventSelect records FD_READ at once when data is
// already there), taken off again before returning so the runtime's WSAPoll of it is as it was.
static int wake_ready(SOCKET s) {
  WSAPOLLFD p = { .fd = s, .events = POLLRDNORM };
  return WSAPoll(&p, 1, 0) > 0 && (p.revents & (POLLRDNORM | POLLHUP | POLLERR | POLLNVAL));
}

int hn_wait(hn_call *const *cs, int n, int wake, int64_t deadline_ms) {
  if (n < 1 || n > 8) return HN_FAILED;
  HANDLE events[9];
  for (int i = 0; i < n; ++i) events[i] = cs[i]->done_event;
  SOCKET ws = wake >= 0 ? (SOCKET)(uintptr_t)(unsigned)wake : INVALID_SOCKET;
  WSAEVENT wev = WSA_INVALID_EVENT;
  int k = n, rc = HN_FAILED;
  if (ws != INVALID_SOCKET) {
    wev = WSACreateEvent();
    if (wev == WSA_INVALID_EVENT || WSAEventSelect(ws, wev, FD_READ | FD_CLOSE) != 0) {
      if (wev != WSA_INVALID_EVENT) WSACloseEvent(wev);
      return HN_FAILED;
    }
    events[k++] = wev;
  }
  for (;;) {
    for (int i = 0; i < n; ++i) if (atomic_load(&cs[i]->done)) { rc = i; goto out; }
    if (ws != INVALID_SOCKET && wake_ready(ws)) { rc = HN_WOKEN; goto out; }
    DWORD ms = INFINITE;
    if (deadline_ms > 0) {
      int64_t left = deadline_ms - hn_now_ms();
      if (left <= 0) { rc = HN_TIMEOUT; goto out; }
      ms = left > 60000 ? 60000 : (DWORD)left;
    }
    DWORD got = WaitForMultipleObjects((DWORD)k, events, FALSE, ms);
    if (got == WAIT_FAILED) { rc = HN_FAILED; goto out; }
    for (int i = 0; i < n; ++i) if (atomic_load(&cs[i]->done)) { rc = i; goto out; }
    if (wev != WSA_INVALID_EVENT && got == WAIT_OBJECT_0 + (DWORD)n) {
      WSANETWORKEVENTS what;
      if (WSAEnumNetworkEvents(ws, wev, &what) != 0 || (what.lNetworkEvents & (FD_READ | FD_CLOSE))) {
        rc = HN_WOKEN;
        goto out;
      }
    }
  }
out:
  if (wev != WSA_INVALID_EVENT) {
    WSAEventSelect(ws, NULL, 0);
    WSACloseEvent(wev);
  }
  return rc;
}
#else
int hn_wait(hn_call *const *cs, int n, int wake, int64_t deadline_ms) {
  struct pollfd fds[9];
  if (n < 1 || n > 8) return HN_FAILED;
  for (;;) {
    for (int i = 0; i < n; ++i) if (atomic_load(&cs[i]->done)) return i;
    int k = 0;
    for (; k < n; ++k) fds[k] = (struct pollfd){ .fd = cs[k]->fds[0], .events = POLLIN };
    if (wake >= 0) fds[k++] = (struct pollfd){ .fd = wake, .events = POLLIN };
    int ms = -1;
    if (deadline_ms > 0) {
      int64_t left = deadline_ms - hn_now_ms();
      if (left <= 0) return HN_TIMEOUT;
      ms = left > 60000 ? 60000 : (int)left;
    }
    int rc = poll(fds, (nfds_t)k, ms);
    if (rc < 0 && errno != EINTR) return HN_FAILED;
    for (int i = 0; i < n; ++i) if (atomic_load(&cs[i]->done)) return i;
    if (rc > 0 && wake >= 0 && (fds[n].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL))) return HN_WOKEN;
  }
}
#endif

void hn_cancel(hn_call *c) {
  if (!c || atomic_load(&c->done)) return;
  char json[48];
  int n = snprintf(json, sizeof json, "{\"id\":%llu}", (unsigned long long)c->id);
  size_t len = 0;
  uint8_t *out = sf_shell_call_sync(shell, "fetch.cancel", (const uint8_t *)json, (size_t)n, &len);
  if (out) sf_free(out, len);
}

void hn_release(hn_call *c) { if (c) unref(c); }

void hn_abandon(hn_call *c) {
  if (!c) return;
  atomic_store(&c->abandoned, 1);
  close_abandoned(c);
  unref(c);
}
const char *hn_error(const hn_call *c) { return c->error; }
const char *hn_json(const hn_call *c, size_t *len) { *len = c->json_len; return c->json ? c->json : "{}"; }
const uint8_t *hn_bytes(const hn_call *c, size_t *len) { *len = c->bytes_len; return c->has_bytes ? c->bytes : NULL; }

hn_call *hn_run(const char *op, const char *json, size_t json_len, const void *bytes, size_t bytes_len, int has_bytes,
                int wake, int64_t timeout_ms, int *status) {
  *status = HN_FAILED;
  hn_call *c = hn_start(op, json, json_len, bytes, bytes_len, has_bytes);
  if (!c) return NULL;
  int rc = hn_wait(&c, 1, wake, timeout_ms > 0 ? hn_now_ms() + timeout_ms : 0);
  if (rc == 0) { *status = 0; return c; }
  *status = rc;
  hn_cancel(c);
  hn_abandon(c);
  return NULL;
}

void hn_tell(const char *op, const char *json) { hn_abandon(hn_start(op, json, strlen(json), NULL, 0, 0)); }

void hn_put(hn_buf *b, const char *s, size_t n) {
  if (b->oom) return;
  if (b->len + n + 1 > b->cap) {
    size_t cap = b->cap ? b->cap : 256;
    while (cap < b->len + n + 1) cap *= 2;
    char *p = realloc(b->p, cap);
    if (!p) { b->oom = 1; return; }
    b->p = p;
    b->cap = cap;
  }
  memcpy(b->p + b->len, s, n);
  b->len += n;
  b->p[b->len] = '\0';
}

void hn_puts(hn_buf *b, const char *s) { hn_put(b, s, strlen(s)); }

void hn_put_str(hn_buf *b, const char *s, size_t n) {
  static const char hex[] = "0123456789abcdef";
  hn_put(b, "\"", 1);
  size_t from = 0;
  for (size_t i = 0; i < n; ++i) {
    unsigned char ch = (unsigned char)s[i];
    if (ch >= 0x20 && ch != '"' && ch != '\\') continue;
    hn_put(b, s + from, i - from);
    char esc[6] = { '\\', 'u', '0', '0', hex[ch >> 4], hex[ch & 15] };
    if (ch == '"' || ch == '\\') { esc[1] = (char)ch; hn_put(b, esc, 2); }
    else if (ch == '\n') hn_put(b, "\\n", 2);
    else if (ch == '\r') hn_put(b, "\\r", 2);
    else if (ch == '\t') hn_put(b, "\\t", 2);
    else hn_put(b, esc, 6);
    from = i + 1;
  }
  hn_put(b, s + from, n - from);
  hn_put(b, "\"", 1);
}

void hn_put_int(hn_buf *b, int64_t v) {
  char s[24];
  hn_put(b, s, (size_t)snprintf(s, sizeof s, "%lld", (long long)v));
}

void hn_buf_free(hn_buf *b) { free(b->p); *b = (hn_buf){ 0 }; }

// ── Reading the shell's answers (well-formed JSON, written by serde) ──

static size_t skip_ws(const char *s, size_t i, size_t n) {
  while (i < n && (s[i] == ' ' || s[i] == '\n' || s[i] == '\r' || s[i] == '\t')) ++i;
  return i;
}

// The end of the value starting at `i`.
static size_t value_end(const char *s, size_t i, size_t n) {
  if (i >= n) return n;
  if (s[i] == '"') {
    for (++i; i < n; ++i) {
      if (s[i] == '\\') ++i;
      else if (s[i] == '"') return i + 1;
    }
    return n;
  }
  if (s[i] == '{' || s[i] == '[') {
    int depth = 0;
    for (; i < n; ++i) {
      if (s[i] == '"') { i = value_end(s, i, n) - 1; continue; }
      if (s[i] == '{' || s[i] == '[') ++depth;
      else if ((s[i] == '}' || s[i] == ']') && --depth == 0) return i + 1;
    }
    return n;
  }
  while (i < n && s[i] != ',' && s[i] != '}' && s[i] != ']' && s[i] != ' ' && s[i] != '\n') ++i;
  return i;
}

const char *hn_find(const char *s, size_t n, const char *key, size_t *vlen) {
  size_t i = skip_ws(s, 0, n), klen = strlen(key);
  if (i >= n || s[i] != '{') return NULL;
  for (++i;;) {
    i = skip_ws(s, i, n);
    if (i >= n || s[i] != '"') return NULL;
    size_t kend = value_end(s, i, n);
    int match = kend - i == klen + 2 && memcmp(s + i + 1, key, klen) == 0;
    i = skip_ws(s, kend, n);
    if (i >= n || s[i] != ':') return NULL;
    i = skip_ws(s, i + 1, n);
    size_t vend = value_end(s, i, n);
    if (match) { *vlen = vend - i; return s + i; }
    i = skip_ws(s, vend, n);
    if (i >= n || s[i] != ',') return NULL;
    ++i;
  }
}

int64_t hn_int(const char *s, size_t n, const char *key, int64_t none) {
  size_t vlen;
  const char *v = hn_find(s, n, key, &vlen);
  if (!v || !vlen || (v[0] != '-' && (v[0] < '0' || v[0] > '9'))) return none;
  return strtoll(v, NULL, 10);
}

int hn_true(const char *s, size_t n, const char *key) {
  size_t vlen;
  const char *v = hn_find(s, n, key, &vlen);
  return v && vlen == 4 && memcmp(v, "true", 4) == 0;
}

static int hex4(const char *p) {
  int v = 0;
  for (int i = 0; i < 4; ++i) {
    char c = p[i];
    v <<= 4;
    if (c >= '0' && c <= '9') v |= c - '0';
    else if (c >= 'a' && c <= 'f') v |= c - 'a' + 10;
    else if (c >= 'A' && c <= 'F') v |= c - 'A' + 10;
    else return -1;
  }
  return v;
}

static size_t put_utf8(char *o, uint32_t cp) {
  if (cp < 0x80) { o[0] = (char)cp; return 1; }
  if (cp < 0x800) { o[0] = (char)(0xc0 | cp >> 6); o[1] = (char)(0x80 | (cp & 63)); return 2; }
  if (cp < 0x10000) {
    o[0] = (char)(0xe0 | cp >> 12); o[1] = (char)(0x80 | ((cp >> 6) & 63)); o[2] = (char)(0x80 | (cp & 63));
    return 3;
  }
  o[0] = (char)(0xf0 | cp >> 18); o[1] = (char)(0x80 | ((cp >> 12) & 63));
  o[2] = (char)(0x80 | ((cp >> 6) & 63)); o[3] = (char)(0x80 | (cp & 63));
  return 4;
}

char *hn_string(const char *v, size_t vlen, size_t *out_len) {
  if (vlen < 2 || v[0] != '"') return NULL;
  char *out = malloc(vlen);
  if (!out) return NULL;
  size_t o = 0;
  for (size_t i = 1; i + 1 < vlen; ++i) {
    if (v[i] != '\\') { out[o++] = v[i]; continue; }
    char e = v[++i];
    switch (e) {
      case 'n': out[o++] = '\n'; break;
      case 'r': out[o++] = '\r'; break;
      case 't': out[o++] = '\t'; break;
      case 'b': out[o++] = '\b'; break;
      case 'f': out[o++] = '\f'; break;
      case 'u': {
        int cp = i + 4 < vlen ? hex4(v + i + 1) : -1;
        if (cp < 0) { free(out); return NULL; }
        i += 4;
        if (cp >= 0xd800 && cp < 0xdc00 && i + 6 < vlen && v[i + 1] == '\\' && v[i + 2] == 'u') {
          int lo = hex4(v + i + 3);
          if (lo >= 0xdc00 && lo < 0xe000) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
            i += 6;
          }
        }
        o += put_utf8(out + o, (uint32_t)cp);
        break;
      }
      default: out[o++] = e;
    }
  }
  out[o] = '\0';
  if (out_len) *out_len = o;
  return out;
}

char *hn_pairs_lines(const char *v, size_t vlen, size_t *out_len) {
  hn_buf b = { 0 };
  hn_put(&b, "", 0);
  size_t i = skip_ws(v, 0, vlen);
  if (i < vlen && v[i] == '[') ++i;
  while (i < vlen) {
    i = skip_ws(v, i, vlen);
    if (i >= vlen || v[i] != '[') break;
    size_t pend = value_end(v, i, vlen), j = skip_ws(v, i + 1, vlen);
    size_t kend = value_end(v, j, pend);
    size_t vs = skip_ws(v, kend, pend);
    if (vs < pend && v[vs] == ',') vs = skip_ws(v, vs + 1, pend);
    size_t vend = value_end(v, vs, pend), kl = 0, vl = 0;
    char *k = hn_string(v + j, kend - j, &kl), *val = hn_string(v + vs, vend - vs, &vl);
    if (k && val) {
      hn_put(&b, k, kl);
      hn_put(&b, ": ", 2);
      hn_put(&b, val, vl);
      hn_put(&b, "\n", 1);
    }
    free(k);
    free(val);
    i = skip_ws(v, pend, vlen);
    if (i < vlen && v[i] == ',') ++i;
  }
  if (b.oom) { hn_buf_free(&b); return NULL; }
  *out_len = b.len;
  return b.p;
}

int hn_env_ca(char **out) {
  *out = NULL;
#ifdef _WIN32
  char *named = env_utf8(L"SSL_CERT_FILE");
  if (!named) named = env_utf8(L"NODE_EXTRA_CA_CERTS");
  if (!named) return 1;
  wchar_t *wpath = wide_of(named);
  free(named);
  FILE *f = wpath ? _wfopen(wpath, L"rb") : NULL;
  free(wpath);
#else
  const char *path = getenv("SSL_CERT_FILE");
  if (!path || !*path) path = getenv("NODE_EXTRA_CA_CERTS");
  if (!path || !*path) return 1;
  FILE *f = fopen(path, "rb");
#endif
  if (!f) return 0;
  hn_buf b = { 0 };
  char chunk[16384];
  size_t got;
  while ((got = fread(chunk, 1, sizeof chunk, f)) > 0 && b.len < (64u << 20)) hn_put(&b, chunk, got);
  int ok = !ferror(f) && !b.oom && b.len > 0;
  fclose(f);
  if (!ok) { hn_buf_free(&b); return 0; }
  *out = b.p;
  return 1;
}
