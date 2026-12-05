// Sockets the shell holds (`tcp.*`, `tls.*`, net.h), named by their shell handle, for a thread that waits on each step
// (host_native's ShellSocket, src/net.pion). `wake` (-1: none) and `ms` (0: none) bound every step; a read or an
// accept given up closes its socket, the one way the shell lets go of such a call.
#ifdef __APPLE__
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#elif !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "net.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#else
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <pthread.h>
#include <stdatomic.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#endif

static void tell_id(const char *op, int64_t id) {
  char j[40];
  snprintf(j, sizeof j, "{\"id\":%lld}", (long long)id);
  hn_tell(op, j);
}

static int64_t id_answer(hn_call *c) {
  if (!c) return -1;
  int64_t id = -1;
  if (!hn_error(c)) {
    size_t n;
    const char *a = hn_json(c, &n);
    id = hn_int(a, n, "id", -1);
  }
  hn_release(c);
  return id;
}

static int64_t run_id(hn_buf *j, const void *bytes, size_t n, int has, const char *op, int wake, int ms) {
  if (j->oom) { hn_buf_free(j); return -1; }
  int status;
  hn_call *c = hn_run(op, j->p, j->len, bytes, n, has, wake, ms, &status);
  hn_buf_free(j);
  return id_answer(c);
}

// A listener the shell binds on 127.0.0.1 at a free port (`*port`); its handle or -1. Where the shell cannot take a
// descriptor (Windows: `tcp.listen` takes an `fd` on Unix alone) this is how a listener of its own is had.
int64_t host_sock_listen_local(int *port) {
  *port = -1;
  int status;
  hn_call *c = hn_run("tcp.listen", "{\"port\":0}", 10, NULL, 0, 0, -1, 10000, &status);
  if (!c) return -1;
  int64_t id = -1;
  if (!hn_error(c)) {
    size_t n;
    const char *a = hn_json(c, &n);
    id = hn_int(a, n, "id", -1);
    int64_t p = hn_int(a, n, "port", -1);
    if (id >= 0 && (p <= 0 || p > 65535)) {
      tell_id("listen.close", id);
      id = -1;
    } else {
      *port = (int)p;
    }
  }
  hn_release(c);
  return id;
}

#ifdef _WIN32
// The shell takes no descriptor on Windows (a SOCKET is not a Unix fd it can adopt): host_sock_listen_local instead.
int64_t host_sock_listen_fd(int fd) {
  (void)fd;
  return -1;
}
#else
// A listening socket handed to the shell (a duplicate of `fd`, which stays the caller's); its handle or -1. Once the
// call is made the duplicate is the shell's, closed by it whatever comes of the call, never here.
int64_t host_sock_listen_fd(int fd) {
  int mine = fcntl(fd, F_DUPFD_CLOEXEC, 3);
  if (mine < 0) return -1;
  char j[40];
  int n = snprintf(j, sizeof j, "{\"fd\":%d}", mine);
  hn_call *c = hn_start("tcp.listen", j, (size_t)n, NULL, 0, 0);
  if (!c) { close(mine); return -1; }
  if (hn_wait(&c, 1, -1, hn_now_ms() + 10000) != 0) { hn_abandon(c); return -1; }
  return id_answer(c);
}
#endif
int64_t host_sock_accept(int64_t listener, int wake, int ms) {
  char j[40];
  int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)listener);
  hn_call *c = hn_start("tcp.accept", j, (size_t)n, NULL, 0, 0);
  if (!c) return -1;
  int rc = hn_wait(&c, 1, wake, ms > 0 ? hn_now_ms() + ms : 0);
  if (rc != 0) {
    // (an accept is ended only by its listener's close)
    tell_id("listen.close", listener);
    hn_abandon(c);
    return -1;
  }
  return id_answer(c);
}

void host_sock_listen_close(int64_t listener) { tell_id("listen.close", listener); }

// A TCP connection to `host`:`port` (no proxy), its handle or -1.
int64_t host_sock_dial(const char *host, int port, int wake, int ms) {
  hn_buf j = { 0 };
  hn_puts(&j, "{\"host\":");
  hn_put_str(&j, host, strlen(host));
  hn_puts(&j, ",\"port\":");
  hn_put_int(&j, port);
  if (ms > 0) { hn_puts(&j, ",\"timeoutMs\":"); hn_put_int(&j, ms); }
  hn_puts(&j, "}");
  return run_id(&j, NULL, 0, 0, "tcp.dial", wake, ms);
}

// A TLS connection to `host`:`port` checked for `name` against Mozilla's roots and `ca_pem` ("": none).
int64_t host_sock_tls_dial(const char *host, int port, const char *name, const char *ca_pem, int wake, int ms) {
  hn_buf j = { 0 };
  hn_puts(&j, "{\"host\":");
  hn_put_str(&j, host, strlen(host));
  hn_puts(&j, ",\"port\":");
  hn_put_int(&j, port);
  hn_puts(&j, ",\"sni\":");
  hn_put_str(&j, name, strlen(name));
  if (ca_pem && *ca_pem) { hn_puts(&j, ",\"caPem\":"); hn_put_str(&j, ca_pem, strlen(ca_pem)); }
  if (ms > 0) { hn_puts(&j, ",\"timeoutMs\":"); hn_put_int(&j, ms); }
  hn_puts(&j, "}");
  return run_id(&j, NULL, 0, 0, "tls.connect", wake, ms);
}

// The server side of TLS on accepted connection `conn` (taken: its handle is gone either way), `pre` the bytes of the
// ClientHello already read; HTTP/1.1 offered by ALPN. The new handle or -1.
int64_t host_sock_tls_accept(int64_t conn, const char *cert, const char *key, const void *pre, int pre_len, int wake,
                             int ms) {
  hn_buf j = { 0 };
  hn_puts(&j, "{\"id\":");
  hn_put_int(&j, conn);
  hn_puts(&j, ",\"certPem\":");
  hn_put_str(&j, cert, strlen(cert));
  hn_puts(&j, ",\"keyPem\":");
  hn_put_str(&j, key, strlen(key));
  hn_puts(&j, ",\"alpn\":[\"http/1.1\"]");
  if (ms > 0) { hn_puts(&j, ",\"timeoutMs\":"); hn_put_int(&j, ms); }
  hn_puts(&j, "}");
  int64_t id = run_id(&j, pre, pre_len > 0 ? (size_t)pre_len : 0, pre_len > 0, "tls.upgrade_server", wake, ms);
  if (id < 0) tell_id("tcp.close", conn);
  return id;
}

// What came next (malloc'd, `*len` bytes; 0 at the end), or NULL with *len -1 when it failed, was given up or timed out.
void *host_sock_read(int64_t h, int wake, int ms, int *len) {
  *len = -1;
  char j[40];
  int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)h);
  hn_call *c = hn_start("tcp.read", j, (size_t)n, NULL, 0, 0);
  if (!c) return NULL;
  int rc = hn_wait(&c, 1, wake, ms > 0 ? hn_now_ms() + ms : 0);
  if (rc != 0) {
    tell_id("tcp.close", h);
    hn_abandon(c);
    return NULL;
  }
  void *out = NULL;
  if (!hn_error(c)) {
    size_t bl;
    const uint8_t *b = hn_bytes(c, &bl);
    out = malloc(b ? bl + 1 : 1);
    if (out) {
      if (b && bl) memcpy(out, b, bl);
      *len = b ? (int)bl : 0;
    }
  }
  hn_release(c);
  return out;
}

// 1 when all of `data` was written.
int host_sock_write(int64_t h, const void *data, int len, int wake, int ms) {
  if (len <= 0) return len == 0;
  char j[40];
  int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)h);
  int status;
  hn_call *c = hn_run("tcp.write", j, (size_t)n, data, (size_t)len, 1, wake, ms, &status);
  if (!c) { tell_id("tcp.close", h); return 0; }
  int ok = !hn_error(c);
  hn_release(c);
  return ok;
}

// Its writing side ended (a TLS socket's close_notify sent), waited for up to two seconds.
void host_sock_end(int64_t h) {
  char j[40];
  int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)h);
  int status;
  hn_release(hn_run("tcp.end", j, (size_t)n, NULL, 0, 0, -1, 2000, &status));
}
void host_sock_close(int64_t h) { tell_id("tcp.close", h); }

// Carries `a` and `b` into each other, each one's end told to the other, until both ended; 1 when both ended well
// before `wake` or `ms`. Neither is closed here.
int host_sock_pipe(int64_t a, int64_t b, int wake, int ms) {
  int64_t ids[2] = { a, b };
  hn_call *reads[2] = { NULL, NULL };
  int open[2] = { 1, 1 }, ok = 1;
  int64_t deadline = ms > 0 ? hn_now_ms() + ms : 0;
  char j[40];
  while (ok && (open[0] || open[1])) {
    for (int i = 0; i < 2; ++i) {
      if (open[i] && !reads[i]) {
        int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)ids[i]);
        reads[i] = hn_start("tcp.read", j, (size_t)n, NULL, 0, 0);
        if (!reads[i]) { ok = 0; break; }
      }
    }
    if (!ok) break;
    hn_call *waiting[2];
    int which[2], k = 0;
    for (int i = 0; i < 2; ++i) if (reads[i]) { waiting[k] = reads[i]; which[k++] = i; }
    int rc = hn_wait(waiting, k, wake, deadline);
    if (rc < 0) { ok = 0; break; }
    int i = which[rc];
    hn_call *c = reads[i];
    reads[i] = NULL;
    size_t bl;
    const uint8_t *bytes = hn_error(c) ? NULL : hn_bytes(c, &bl);
    if (hn_error(c)) {
      ok = 0;
    } else if (!bytes) {
      open[i] = 0;
      host_sock_end(ids[1 - i]);
    } else {
      int64_t left = deadline ? deadline - hn_now_ms() : 0;
      if (deadline && left <= 0) ok = 0;
      else ok = host_sock_write(ids[1 - i], bytes, (int)bl, wake, (int)left);
    }
    hn_release(c);
  }
  for (int i = 0; i < 2; ++i) {
    if (reads[i]) {
      host_sock_close(ids[i]);
      hn_abandon(reads[i]);
    }
  }
  return ok;
}

// Every address `host` resolves to (getaddrinfo, the system's resolver as Node's dns.lookup with `all`), numeric and
// each once, a line each in `out`; how many, 0 when none, -1 when they do not fit. A name is resolved here once so that
// what is dialed is what was checked (a link preview's fetch dials these, never the name again).
int host_lookup_all(const char *host, char *out, int cap) {
  if (!host || !*host || !out || cap < 2) return -1;
  out[0] = '\0';
#ifdef _WIN32
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return 0;
#endif
  struct addrinfo hints;
  memset(&hints, 0, sizeof hints);
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo *res = NULL;
  int count = 0, used = 0;
  if (getaddrinfo(host, NULL, &hints, &res) == 0) {
    for (const struct addrinfo *a = res; a; a = a->ai_next) {
      char ip[INET6_ADDRSTRLEN];
      const void *addr;
      if (a->ai_family == AF_INET) addr = &((const struct sockaddr_in *)a->ai_addr)->sin_addr;
      else if (a->ai_family == AF_INET6) addr = &((const struct sockaddr_in6 *)a->ai_addr)->sin6_addr;
      else continue;
      if (!inet_ntop(a->ai_family, addr, ip, sizeof ip)) continue;
      size_t l = strlen(ip);
      // (each once: a name's answer lists an address again for each socket type)
      int seen = 0;
      for (const char *p = out; *p && !seen;) {
        const char *e = strchr(p, '\n');
        if ((size_t)(e - p) == l && !memcmp(p, ip, l)) seen = 1;
        p = e + 1;
      }
      if (seen) continue;
      if (used + (int)l + 2 > cap) { count = -1; break; }
      memcpy(out + used, ip, l);
      used += (int)l;
      out[used++] = '\n';
      out[used] = '\0';
      ++count;
    }
    freeaddrinfo(res);
  }
#ifdef _WIN32
  WSACleanup();
#endif
  return count;
}

// Bounded-timeout DNS lookup: runs `host_lookup_all` on a detached helper thread (capped at HOST_DNS_MAX_INFLIGHT
// concurrent workers) and returns -2 on timeout or -3 when all DNS worker slots are occupied.
#define HOST_DNS_MAX_INFLIGHT 32
#ifdef _WIN32
static volatile LONG g_dns_inflight = 0;
static int dns_slot_acquire(void) {
  if (InterlockedIncrement(&g_dns_inflight) > HOST_DNS_MAX_INFLIGHT) {
    InterlockedDecrement(&g_dns_inflight);
    return 0;
  }
  return 1;
}
static void dns_slot_release(void) { InterlockedDecrement(&g_dns_inflight); }
#else
static _Atomic int g_dns_inflight = 0;
static int dns_slot_acquire(void) {
  if (atomic_fetch_add_explicit(&g_dns_inflight, 1, memory_order_acq_rel) >= HOST_DNS_MAX_INFLIGHT) {
    atomic_fetch_sub_explicit(&g_dns_inflight, 1, memory_order_acq_rel);
    return 0;
  }
  return 1;
}
static void dns_slot_release(void) { atomic_fetch_sub_explicit(&g_dns_inflight, 1, memory_order_acq_rel); }
#endif

struct lookup_job {
  char *host;
  char *buf;
  int cap;
  int result;
  int done;
  int abandoned;
#ifdef _WIN32
  CRITICAL_SECTION mu;
  HANDLE ev;
#else
  pthread_mutex_t mu;
  pthread_cond_t cv;
#endif
};

static void lookup_job_free(struct lookup_job *j) {
#ifdef _WIN32
  CloseHandle(j->ev);
  DeleteCriticalSection(&j->mu);
#else
  pthread_cond_destroy(&j->cv);
  pthread_mutex_destroy(&j->mu);
#endif
  free(j->host);
  free(j->buf);
  free(j);
}

#ifdef _WIN32
static DWORD WINAPI lookup_worker(LPVOID arg) {
  struct lookup_job *j = (struct lookup_job *)arg;
  int rc = host_lookup_all(j->host, j->buf, j->cap);
  int should_free = 0;
  EnterCriticalSection(&j->mu);
  j->result = rc;
  j->done = 1;
  should_free = j->abandoned;
  SetEvent(j->ev);
  LeaveCriticalSection(&j->mu);
  if (should_free) lookup_job_free(j);
  dns_slot_release();
  return 0;
}
#else
static void *lookup_worker(void *arg) {
  struct lookup_job *j = (struct lookup_job *)arg;
  int rc = host_lookup_all(j->host, j->buf, j->cap);
  int should_free = 0;
  pthread_mutex_lock(&j->mu);
  j->result = rc;
  j->done = 1;
  should_free = j->abandoned;
  pthread_cond_signal(&j->cv);
  pthread_mutex_unlock(&j->mu);
  if (should_free) lookup_job_free(j);
  dns_slot_release();
  return NULL;
}
#endif

int host_lookup_all_timeout(const char *host, char *out, int cap, int ms) {
  if (!host || !*host || !out || cap < 2) return -1;
  if (ms <= 0) return -2;
  out[0] = '\0';
  if (!dns_slot_acquire()) return -3;
  struct lookup_job *j = (struct lookup_job *)calloc(1, sizeof *j);
  if (!j) { dns_slot_release(); return -1; }
  size_t hlen = strlen(host);
  j->host = (char *)malloc(hlen + 1);
  j->buf = (char *)malloc((size_t)cap);
  if (!j->host || !j->buf) { free(j->host); free(j->buf); free(j); dns_slot_release(); return -1; }
  memcpy(j->host, host, hlen + 1);
  j->buf[0] = '\0';
  j->cap = cap;
#ifdef _WIN32
  InitializeCriticalSection(&j->mu);
  j->ev = CreateEventA(NULL, TRUE, FALSE, NULL);
  if (!j->ev) { DeleteCriticalSection(&j->mu); free(j->host); free(j->buf); free(j); dns_slot_release(); return -1; }
  HANDLE th = CreateThread(NULL, 0, lookup_worker, j, 0, NULL);
  if (!th) { lookup_job_free(j); dns_slot_release(); return -1; }
  CloseHandle(th);
  DWORD w = WaitForSingleObject(j->ev, (DWORD)ms);
  int rc = -2;
  int should_free = 0;
  EnterCriticalSection(&j->mu);
  if (j->done) {
    rc = j->result;
    if (rc > 0) memcpy(out, j->buf, (size_t)cap);
    should_free = 1;
  } else {
    j->abandoned = 1;
    rc = (w == WAIT_TIMEOUT) ? -2 : -1;
  }
  LeaveCriticalSection(&j->mu);
  if (should_free) lookup_job_free(j);
  return rc;
#else
  pthread_mutex_init(&j->mu, NULL);
  pthread_cond_init(&j->cv, NULL);
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_t th;
  int created = pthread_create(&th, &attr, lookup_worker, j);
  pthread_attr_destroy(&attr);
  if (created != 0) { lookup_job_free(j); dns_slot_release(); return -1; }
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  ts.tv_sec += ms / 1000;
  ts.tv_nsec += (long)(ms % 1000) * 1000000L;
  if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }
  int rc = -2;
  int should_free = 0;
  pthread_mutex_lock(&j->mu);
  while (!j->done) {
    if (pthread_cond_timedwait(&j->cv, &j->mu, &ts) == ETIMEDOUT) break;
  }
  if (j->done) {
    rc = j->result;
    if (rc > 0) memcpy(out, j->buf, (size_t)cap);
    should_free = 1;
  } else {
    j->abandoned = 1;
    rc = -2;
  }
  pthread_mutex_unlock(&j->mu);
  if (should_free) lookup_job_free(j);
  return rc;
#endif
}

// One shell operation run to its end within `ms` (0: none) unless `wake` is readable first: its answer's JSON (malloc'd,
// `*json_len` long) and bytes (`*bytes`, malloc'd, NULL when none), or NULL with `*err` (malloc'd) saying why.
char *host_shell_run(const char *op, const char *json, const void *bytes, int bytes_len, int has_bytes, int wake, int ms,
                     int *json_len, char **bytes_out, int *bytes_out_len, char **err) {
  *json_len = 0;
  *bytes_out = NULL;
  *bytes_out_len = 0;
  *err = NULL;
  int status = 0;
  hn_call *c = hn_run(op, json, strlen(json), bytes, has_bytes ? (size_t)bytes_len : 0, has_bytes, wake, ms, &status);
  if (!c) {
    *err = strdup(status == HN_WOKEN ? "cancelled" : status == HN_TIMEOUT ? "timed out" : "the network shell did not start");
    return NULL;
  }
  if (hn_error(c)) {
    *err = strdup(hn_error(c));
    hn_release(c);
    return NULL;
  }
  size_t n = 0, bn = 0;
  const char *a = hn_json(c, &n);
  const uint8_t *b = hn_bytes(c, &bn);
  char *j = malloc(n + 1);
  if (j) { if (n) memcpy(j, a, n); j[n] = '\0'; }
  if (j && b) {
    *bytes_out = malloc(bn ? bn : 1);
    if (*bytes_out) { if (bn) memcpy(*bytes_out, b, bn); *bytes_out_len = (int)bn; }
    else { free(j); j = NULL; }
  }
  hn_release(c);
  if (!j) { *err = strdup("out of memory"); return NULL; }
  *json_len = (int)n;
  return j;
}
