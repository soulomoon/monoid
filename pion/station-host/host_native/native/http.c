// hn_http (net.h): a request through the shell's `stream.open`/`stream.read`, its body handed on as it comes.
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
#define strncasecmp _strnicmp
#else
#include <errno.h>
#include <poll.h>
#include <strings.h>
#include <sys/socket.h>
#endif

#define HN_REDIRECTS 5

// An absolute http(s) URL's parts: scheme, host (brackets kept for IPv6) and port (the scheme's own when none).
typedef struct { char scheme[8]; char host[512]; int port; size_t path_at; } url_parts;

static int parse_url(const char *url, url_parts *u) {
  const char *sep = strstr(url, "://");
  if (!sep || sep - url >= (long)sizeof u->scheme) return 0;
  size_t sl = (size_t)(sep - url);
  for (size_t i = 0; i < sl; ++i) u->scheme[i] = (char)(url[i] | 0x20);
  u->scheme[sl] = '\0';
  int https = strcmp(u->scheme, "https") == 0;
  if (!https && strcmp(u->scheme, "http") != 0) return 0;
  const char *a = sep + 3, *end = a + strcspn(a, "/?#");
  const char *at = memchr(a, '@', (size_t)(end - a));
  if (at) a = at + 1;
  const char *colon = NULL;
  if (*a == '[') {
    const char *close = memchr(a, ']', (size_t)(end - a));
    if (!close) return 0;
    if (close + 1 < end && close[1] == ':') colon = close + 1;
  } else {
    colon = memchr(a, ':', (size_t)(end - a));
  }
  const char *hend = colon ? colon : end;
  if (hend == a || (size_t)(hend - a) >= sizeof u->host) return 0;
  memcpy(u->host, a, (size_t)(hend - a));
  u->host[hend - a] = '\0';
  for (char *p = u->host; *p; ++p) if (*p >= 'A' && *p <= 'Z') *p = (char)(*p | 0x20);
  u->port = https ? 443 : 80;
  if (colon && colon + 1 < end) u->port = atoi(colon + 1);
  if (u->port <= 0 || u->port > 65535) return 0;
  u->path_at = (size_t)(end - url);
  return 1;
}

// Where a redirect from `base` to `location` goes (RFC 3986 references as curl takes them), or NULL.
static char *resolve(const char *base, const char *loc) {
  url_parts u;
  hn_buf b = { 0 };
  if (strstr(loc, "://")) {
    hn_puts(&b, loc);
  } else if (loc[0] == '/' && loc[1] == '/') {
    if (!parse_url(base, &u)) return NULL;
    hn_puts(&b, u.scheme);
    hn_puts(&b, ":");
    hn_puts(&b, loc);
  } else {
    if (!parse_url(base, &u)) return NULL;
    hn_put(&b, base, u.path_at);
    if (loc[0] == '/') {
      hn_puts(&b, loc);
    } else if (loc[0] == '?') {
      const char *q = base + u.path_at + strcspn(base + u.path_at, "?#");
      hn_put(&b, base + u.path_at, (size_t)(q - (base + u.path_at)));
      hn_puts(&b, loc);
    } else {
      const char *path = base + u.path_at;
      size_t plen = strcspn(path, "?#"), dir = 0;
      for (size_t i = 0; i < plen; ++i) if (path[i] == '/') dir = i + 1;
      if (!dir) hn_puts(&b, "/");
      hn_put(&b, path, dir);
      hn_puts(&b, loc);
    }
  }
  if (b.oom) { hn_buf_free(&b); return NULL; }
  return b.p;
}

static int same_host(const char *a, const char *b) {
  url_parts x, y;
  return parse_url(a, &x) && parse_url(b, &y) && strcmp(x.scheme, y.scheme) == 0 && strcmp(x.host, y.host) == 0 &&
         x.port == y.port;
}

// The entry `connect_to` maps `url` to ("host:port:entry-host:entry-port"), as curl's CONNECT_TO takes it.
static int entry_for(const char *connect_to, const char *url, char *host, size_t cap, int *port) {
  url_parts u;
  if (!connect_to || !*connect_to || !parse_url(url, &u) || strcmp(u.scheme, "https") != 0) return 0;
  const char *c1 = strchr(connect_to, ':');
  if (!c1) return 0;
  const char *c2 = strchr(c1 + 1, ':');
  const char *last = strrchr(connect_to, ':');
  if (!c2 || last <= c2) return 0;
  if ((size_t)(c1 - connect_to) != strlen(u.host) || strncasecmp(connect_to, u.host, strlen(u.host)) != 0 ||
      atoi(c1 + 1) != u.port)
    return 0;
  const char *h = c2 + 1, *hend = last;
  if (*h == '[' && hend[-1] == ']') { ++h; --hend; }
  if (hend <= h || (size_t)(hend - h) >= cap) return 0;
  memcpy(host, h, (size_t)(hend - h));
  host[hend - h] = '\0';
  *port = atoi(last + 1);
  return *port > 0 && *port <= 65535;
}

// The proxy the environment names for `url` as curl takes it (`https_proxy`/`HTTPS_PROXY`, `http_proxy`, then
// `all_proxy`/`ALL_PROXY`; none for a host `no_proxy`/`NO_PROXY` names), or NULL. The shell's own lookup is off once a
// request names a CA, so it is made here.
static const char *env_proxy(const char *url) {
  url_parts u;
  if (!parse_url(url, &u)) return NULL;
  const char *names_https[] = { "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY" };
  const char *names_http[] = { "http_proxy", "all_proxy", "ALL_PROXY" };
  int https = strcmp(u.scheme, "https") == 0;
  const char *const *names = https ? names_https : names_http;
  int count = https ? 4 : 3;
  const char *proxy = NULL;
  for (int i = 0; i < count && !proxy; ++i) {
    const char *v = getenv(names[i]);
    if (v && *v) proxy = v;
  }
  if (!proxy) return NULL;
  const char *no = getenv("no_proxy");
  if (!no || !*no) no = getenv("NO_PROXY");
  char host[sizeof u.host];
  const char *h = u.host[0] == '[' ? u.host + 1 : u.host;
  size_t hl = strlen(h);
  memcpy(host, h, hl + 1);
  if (hl && host[hl - 1] == ']') host[--hl] = '\0';
  for (const char *p = no; p && *p;) {
    while (*p == ' ' || *p == ',') ++p;
    const char *e = p + strcspn(p, ", ");
    const char *q = p;
    size_t n = (size_t)(e - p);
    if (n && q[0] == '[') {
      // ([v6] with or without a port)
      const char *close = memchr(q, ']', n);
      ++q;
      n = close ? (size_t)(close - q) : n - 1;
    } else {
      const char *colon = memchr(q, ':', n);
      // (one colon: host:port; more: a bare IPv6 literal)
      if (colon && !memchr(colon + 1, ':', (size_t)(q + n - colon - 1))) n = (size_t)(colon - q);
    }
    if (n && q[0] == '.') { ++q; --n; }
    if (n == 1 && q[0] == '*') return NULL;
    if (n && hl >= n && !strncasecmp(host + hl - n, q, n) && (hl == n || host[hl - n - 1] == '.')) return NULL;
    p = e;
  }
  return proxy;
}

static void put_headers(hn_buf *b, const char *lines, int drop_auth) {
  int accept = 0;
  hn_puts(b, ",\"headers\":[");
  int first = 1;
  for (const char *p = lines; p && *p;) {
    const char *nl = strchr(p, '\n');
    size_t l = nl ? (size_t)(nl - p) : strlen(p);
    while (l && p[l - 1] == '\r') --l;
    const char *colon = memchr(p, ':', l);
    if (colon && colon > p) {
      size_t kl = (size_t)(colon - p);
      const char *v = colon + 1, *vend = p + l;
      while (v < vend && (*v == ' ' || *v == '\t')) ++v;
      int auth = (kl == 13 && !strncasecmp(p, "authorization", 13)) || (kl == 6 && !strncasecmp(p, "cookie", 6));
      if (kl == 6 && !strncasecmp(p, "accept", 6)) accept = 1;
      if (!(drop_auth && auth)) {
        hn_puts(b, first ? "[" : ",[");
        hn_put_str(b, p, kl);
        hn_puts(b, ",");
        hn_put_str(b, v, (size_t)(vend - v));
        hn_puts(b, "]");
        first = 0;
      }
    }
    if (!nl) break;
    p = nl + 1;
  }
  // (curl's own Accept, which a server may look for)
  if (!accept) hn_puts(b, first ? "[\"accept\",\"*/*\"]" : ",[\"accept\",\"*/*\"]");
  hn_puts(b, "]");
}

static void fail(hn_response *rs, const char *why) {
  if (!rs->error) rs->error = strdup(why);
}

static int sink_keep(void *ctx, const uint8_t *p, size_t n) {
  hn_buf *b = ctx;
  hn_put(b, (const char *)p, n);
  return !b->oom;
}

static char *find_header(const char *head, size_t len, const char *name) {
  size_t nl = strlen(name);
  for (const char *p = head; p < head + len;) {
    const char *e = memchr(p, '\n', (size_t)(head + len - p));
    if (!e) e = head + len;
    if ((size_t)(e - p) > nl + 1 && !strncasecmp(p, name, nl) && p[nl] == ':') {
      const char *v = p + nl + 1;
      while (v < e && *v == ' ') ++v;
      char *out = malloc((size_t)(e - v) + 1);
      if (out) { memcpy(out, v, (size_t)(e - v)); out[e - v] = '\0'; }
      return out;
    }
    p = e + 1;
  }
  return NULL;
}

// One exchange (no redirect followed): 1 with `rs` filled, else 0.
static int exchange(const hn_request *rq, const char *method, const char *url, int with_body, int drop_auth,
                    const char *ca, int64_t deadline, hn_response *rs, hn_buf *kept) {
  hn_buf j = { 0 };
  hn_puts(&j, "{\"method\":");
  hn_put_str(&j, method, strlen(method));
  hn_puts(&j, ",\"url\":");
  hn_put_str(&j, url, strlen(url));
  hn_puts(&j, ",\"redirect\":\"manual\"");
  put_headers(&j, rq->headers, drop_auth);
  const char *proxy = rq->direct ? NULL : (rq->proxy && *rq->proxy ? rq->proxy : env_proxy(url));
  int proxied = proxy != NULL;
  if (proxied) { hn_puts(&j, ",\"proxy\":"); hn_put_str(&j, proxy, strlen(proxy)); }
  if (ca && *ca) { hn_puts(&j, ",\"caPem\":"); hn_put_str(&j, ca, strlen(ca)); }
  char eh[512];
  int ep = 0;
  if (!proxied && entry_for(rq->connect_to, url, eh, sizeof eh, &ep)) {
    hn_puts(&j, ",\"entry\":{\"host\":");
    hn_put_str(&j, eh, strlen(eh));
    hn_puts(&j, ",\"port\":");
    hn_put_int(&j, ep);
    hn_puts(&j, "},\"race\":true,\"hedgeMs\":1000");
  }
  if (deadline) { hn_puts(&j, ",\"timeoutMs\":"); hn_put_int(&j, deadline - hn_now_ms() > 0 ? deadline - hn_now_ms() : 1); }
  hn_puts(&j, "}");
  if (j.oom) { hn_buf_free(&j); fail(rs, "out of memory"); return 0; }
  hn_call *c = hn_start("stream.open", j.p, j.len, rq->body, with_body ? rq->body_len : 0, with_body);
  hn_buf_free(&j);
  if (!c) { fail(rs, "the network shell did not start"); return 0; }
  int rc = hn_wait(&c, 1, rq->wake, deadline);
  if (rc != 0) {
    hn_cancel(c);
    hn_abandon(c);
    fail(rs, rc == HN_WOKEN ? "cancelled" : "timed out");
    return 0;
  }
  if (hn_error(c)) { fail(rs, hn_error(c)); hn_release(c); return 0; }
  size_t n, hl;
  const char *a = hn_json(c, &n);
  int64_t id = hn_int(a, n, "id", -1);
  rs->status = (int)hn_int(a, n, "status", 0);
  free(rs->head);
  const char *hv = hn_find(a, n, "headers", &hl);
  rs->head = hv ? hn_pairs_lines(hv, hl, &rs->head_len) : strdup("");
  if (!hv) rs->head_len = 0;
  hn_release(c);
  if (id < 0) { fail(rs, "no stream"); return 0; }
  char idj[40];
  snprintf(idj, sizeof idj, "{\"id\":%lld}", (long long)id);
  int redirect = rq->follow && rs->status >= 300 && rs->status < 400 && rs->status != 304;
  int ok = 1;
  int64_t got = 0;
  kept->len = 0;
  while (!redirect && ok) {
    hn_buf r = { 0 };
    hn_puts(&r, "{\"id\":");
    hn_put_int(&r, id);
    if (deadline) { hn_puts(&r, ",\"timeoutMs\":"); hn_put_int(&r, deadline - hn_now_ms() > 0 ? deadline - hn_now_ms() : 1); }
    hn_puts(&r, "}");
    c = r.oom ? NULL : hn_start("stream.read", r.p, r.len, NULL, 0, 0);
    hn_buf_free(&r);
    if (!c) { fail(rs, "out of memory"); ok = 0; break; }
    rc = hn_wait(&c, 1, rq->wake, deadline);
    if (rc != 0) {
      hn_cancel(c);
      hn_abandon(c);
      fail(rs, rc == HN_WOKEN ? "cancelled" : "timed out");
      ok = 0;
      break;
    }
    if (hn_error(c)) { fail(rs, hn_error(c)); hn_release(c); ok = 0; break; }
    size_t bl;
    const uint8_t *piece = hn_bytes(c, &bl);
    if (!piece) { hn_release(c); break; }
    got += (int64_t)bl;
    if (rq->most > 0 && got > rq->most) { fail(rs, "the answer is too large"); ok = 0; }
    else if (!(rq->sink ? rq->sink(rq->sink_ctx, piece, bl) : sink_keep(kept, piece, bl))) { fail(rs, "the answer could not be kept"); ok = 0; }
    hn_release(c);
  }
  hn_tell("stream.close", idj);
  return ok;
}

int hn_http(const hn_request *rq, hn_response *rs) {
  memset(rs, 0, sizeof *rs);
  char *env_ca = NULL;
  if (!(rq->ca_pem && *rq->ca_pem) && !hn_env_ca(&env_ca)) {
    fail(rs, "the CA file SSL_CERT_FILE or NODE_EXTRA_CA_CERTS names cannot be read");
    return 0;
  }
  const char *ca = rq->ca_pem && *rq->ca_pem ? rq->ca_pem : env_ca;
  int64_t deadline = rq->timeout_ms > 0 ? hn_now_ms() + rq->timeout_ms : 0;
  char *url = strdup(rq->url ? rq->url : "");
  const char *method = rq->method && *rq->method ? rq->method : "GET";
  char method_now[16];
  snprintf(method_now, sizeof method_now, "%s", method);
  // (curl's: a POST, PUT or PATCH sends its body, an empty one too)
  int with_body = rq->body_len > 0 || !strcmp(method, "POST") || !strcmp(method, "PUT") || !strcmp(method, "PATCH");
  int drop_auth = 0, ok = 0;
  hn_buf kept = { 0 };
  url_parts u;
  if (!url || !parse_url(url, &u)) { fail(rs, "unsupported URL"); goto out; }
  for (int hop = 0;; ++hop) {
    if (!exchange(rq, method_now, url, with_body, drop_auth, ca, deadline, rs, &kept)) goto out;
    int st = rs->status;
    if (!rq->follow || st < 300 || st >= 400 || st == 304) break;
    char *loc = find_header(rs->head, rs->head_len, "location");
    if (!loc) break;
    if (hop == HN_REDIRECTS) { free(loc); fail(rs, "too many redirects"); goto out; }
    char *next = resolve(url, loc);
    free(loc);
    if (!next || !parse_url(next, &u)) { free(next); fail(rs, "unsupported redirect"); goto out; }
    if (!same_host(url, next)) drop_auth = 1;
    // (curl's: a POST answered 301, 302 or 303 is asked again as GET, without its body)
    if (st == 303 || ((st == 301 || st == 302) && strcmp(method_now, "POST") == 0)) {
      if (strcmp(method_now, "HEAD") != 0) snprintf(method_now, sizeof method_now, "GET");
      with_body = 0;
    }
    free(url);
    url = next;
  }
  ok = 1;
  if (!rq->sink) {
    hn_put(&kept, "", 0);
    if (kept.oom) { fail(rs, "out of memory"); ok = 0; goto out; }
    rs->body = kept.p;
    rs->body_len = kept.len;
    kept = (hn_buf){ 0 };
  }
out:
  hn_buf_free(&kept);
  free(url);
  free(env_ca);
  return ok;
}

void hn_response_free(hn_response *rs) {
  free(rs->head);
  free(rs->body);
  free(rs->error);
  memset(rs, 0, sizeof *rs);
}

// A bounded binary response for the Pion host. The caller owns the returned body.
void *hn_http_bytes(const char *method, const char *url, const char *headers, const void *body,
                    int32_t body_len, int wake, int32_t timeout_ms, int32_t most,
                    int32_t *status, int32_t *body_out_len) {
  return hn_http_bytes_via(method, url, headers, body, body_len, wake, timeout_ms, most, 0, NULL, status, body_out_len);
}

// As hn_http_bytes, its proxy said by the caller (host_connects' HttpProxyMode): 0 the environment's, 1 `proxy`, 2
// none (never the environment's).
void *hn_http_bytes_via(const char *method, const char *url, const char *headers, const void *body,
                        int32_t body_len, int wake, int32_t timeout_ms, int32_t most, int32_t proxy_mode,
                        const char *proxy, int32_t *status, int32_t *body_out_len) {
  hn_request rq = {
    .method = method, .url = url, .headers = headers, .body = body, .body_len = (size_t)body_len,
    .wake = wake, .timeout_ms = timeout_ms, .most = most,
    .direct = proxy_mode == 2, .proxy = proxy_mode == 1 ? proxy : NULL
  };
  hn_response rs;
  if (!hn_http(&rq, &rs)) {
    hn_response_free(&rs);
    return NULL;
  }
  void *out = rs.body;
  *status = rs.status;
  *body_out_len = (int32_t)rs.body_len;
  rs.body = NULL;
  hn_response_free(&rs);
  return out;
}

int32_t hn_write_all_fd(int fd, const void *buf, size_t len, int wake) {
  const uint8_t *p = (const uint8_t *)buf;
#if !defined(_WIN32) && !defined(MSG_NOSIGNAL) && defined(SO_NOSIGPIPE)
  int yes = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#endif
  while (len > 0) {
#ifdef _WIN32
    int chunk = (int)(len > 65536 ? 65536 : len);
    int n = send((SOCKET)fd, (const char *)p, chunk, 0);
    if (n > 0) {
      p += n;
      len -= (size_t)n;
      continue;
    }
    if (n == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK) {
      fd_set wfds, rfds;
      FD_ZERO(&wfds);
      FD_SET((SOCKET)fd, &wfds);
      FD_ZERO(&rfds);
      if (wake >= 0) FD_SET((SOCKET)wake, &rfds);
      struct timeval tv = { 30, 0 };
      int sr = select(0, wake >= 0 ? &rfds : NULL, &wfds, NULL, &tv);
      if (sr <= 0) return 0;
      if (wake >= 0 && FD_ISSET((SOCKET)wake, &rfds)) return 0;
      continue;
    }
    return 0;
#else
#ifdef MSG_NOSIGNAL
    ssize_t n = send(fd, p, len, MSG_NOSIGNAL | MSG_DONTWAIT);
#else
    ssize_t n = send(fd, p, len, MSG_DONTWAIT);
#endif
    if (n > 0) {
      p += n;
      len -= (size_t)n;
      continue;
    }
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      struct pollfd pfs[2];
      pfs[0].fd = fd;
      pfs[0].events = POLLOUT;
      int nfds = 1;
      if (wake >= 0) {
        pfs[1].fd = wake;
        pfs[1].events = POLLIN;
        nfds = 2;
      }
      int pr = poll(pfs, (nfds_t)nfds, 30000);
      if (pr < 0) {
        if (errno == EINTR) continue;
        return 0;
      }
      if (pr == 0) return 0;
      if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) return 0;
      if (pfs[0].revents & (POLLERR | POLLHUP | POLLNVAL)) return 0;
      continue;
    }
    return 0;
#endif
  }
  return 1;
}

static int hn_skip_resp_header(const char *name, size_t nlen) {
  if (nlen == 10 && strncasecmp(name, "connection", 10) == 0) return 1;
  if (nlen == 17 && strncasecmp(name, "transfer-encoding", 17) == 0) return 1;
  if (nlen == 10 && strncasecmp(name, "keep-alive", 10) == 0) return 1;
  if (nlen == 7 && strncasecmp(name, "upgrade", 7) == 0) return 1;
  if (nlen == 10 && strncasecmp(name, "set-cookie", 10) == 0) return 1;
  if (nlen == 14 && strncasecmp(name, "content-length", 14) == 0) return 1;
  return 0;
}

// Streams an upstream HTTP(S) response directly to client socket `fd` with chunked transfer encoding
// and forwarded response headers (no full-body buffering, no redirect following).
// Returns: 0 streamed to fd; 401 when upstream returned 401 and `stop_on_401 != 0` (nothing written to fd);
// 502 when upstream returned 3xx (nothing written to fd); -1 when upstream connection/open failed before headers.
int32_t hn_http_stream_to_fd(const char *method, const char *url, const char *headers,
                             const void *body, int32_t body_len, int wake, int32_t fd,
                             int32_t stop_on_401) {
  char *env_ca = NULL;
  if (!hn_env_ca(&env_ca)) return -1;
  url_parts u;
  if (!url || !parse_url(url, &u)) { free(env_ca); return -1; }
  const char *m = method && *method ? method : "GET";
  int with_body = body_len > 0 || !strcmp(m, "POST") || !strcmp(m, "PUT") || !strcmp(m, "PATCH");
  hn_buf j = { 0 };
  hn_puts(&j, "{\"method\":");
  hn_put_str(&j, m, strlen(m));
  hn_puts(&j, ",\"url\":");
  hn_put_str(&j, url, strlen(url));
  hn_puts(&j, ",\"redirect\":\"manual\"");
  put_headers(&j, headers, 0);
  const char *proxy = env_proxy(url);
  if (proxy) { hn_puts(&j, ",\"proxy\":"); hn_put_str(&j, proxy, strlen(proxy)); }
  if (env_ca && *env_ca) { hn_puts(&j, ",\"caPem\":"); hn_put_str(&j, env_ca, strlen(env_ca)); }
  hn_puts(&j, "}");
  free(env_ca);
  if (j.oom) { hn_buf_free(&j); return -1; }
  hn_call *c = hn_start("stream.open", j.p, j.len, body, with_body ? (size_t)body_len : 0, with_body);
  hn_buf_free(&j);
  if (!c) return -1;
  int rc = hn_wait(&c, 1, wake, 0);
  if (rc != 0) { hn_cancel(c); hn_abandon(c); return -1; }
  if (hn_error(c)) { hn_release(c); return -1; }
  size_t n = 0, hl = 0;
  const char *a = hn_json(c, &n);
  int64_t id = hn_int(a, n, "id", -1);
  int status = (int)hn_int(a, n, "status", 0);
  const char *hv = hn_find(a, n, "headers", &hl);
  size_t head_len = 0;
  char *head = hv ? hn_pairs_lines(hv, hl, &head_len) : strdup("");
  hn_release(c);
  if (id < 0 || status <= 0) { free(head); return -1; }
  char idj[40];
  snprintf(idj, sizeof idj, "{\"id\":%lld}", (long long)id);
  if (status == 401 && stop_on_401) {
    hn_tell("stream.close", idj);
    free(head);
    return 401;
  }
  if (status >= 300 && status < 400) {
    hn_tell("stream.close", idj);
    free(head);
    return 502;
  }
  hn_buf out = { 0 };
  char sl[64];
  snprintf(sl, sizeof sl, "HTTP/1.1 %d OK\r\n", status);
  hn_puts(&out, sl);
  if (head) {
    const char *p = head, *end = head + head_len;
    while (p < end) {
      const char *nl = memchr(p, '\n', (size_t)(end - p));
      const char *le = nl ? nl : end;
      const char *col = memchr(p, ':', (size_t)(le - p));
      if (col && col > p && !hn_skip_resp_header(p, (size_t)(col - p))) {
        hn_put(&out, p, (size_t)(le - p));
        hn_puts(&out, "\r\n");
      }
      p = nl ? nl + 1 : end;
    }
    free(head);
  }
  hn_puts(&out, "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
  int ok = !out.oom && hn_write_all_fd(fd, out.p, out.len, wake);
  hn_buf_free(&out);
  while (ok) {
    c = hn_start("stream.read", idj, strlen(idj), NULL, 0, 0);
    if (!c) { ok = 0; break; }
    rc = hn_wait(&c, 1, wake, 0);
    if (rc != 0) { hn_cancel(c); hn_abandon(c); ok = 0; break; }
    if (hn_error(c)) { hn_release(c); ok = 0; break; }
    size_t bl = 0;
    const uint8_t *piece = hn_bytes(c, &bl);
    if (!piece) { hn_release(c); break; }
    if (bl > 0) {
      char chdr[32];
      int cn = snprintf(chdr, sizeof chdr, "%zx\r\n", bl);
      if (!hn_write_all_fd(fd, chdr, (size_t)cn, wake) ||
          !hn_write_all_fd(fd, piece, bl, wake) ||
          !hn_write_all_fd(fd, "\r\n", 2, wake)) {
        hn_release(c);
        ok = 0;
        break;
      }
    }
    hn_release(c);
  }
  if (ok) (void)hn_write_all_fd(fd, "0\r\n\r\n", 5, wake);
  hn_tell("stream.close", idj);
  return 0;
}

// As hn_http_bytes, with the response's header lines ("name: value\n") before its body in what is returned:
// `*head_out_len` bytes of them, then `*body_out_len` of the body. The caller owns the returned buffer.
void *hn_http_full(const char *method, const char *url, const char *headers, const void *body,
                   int32_t body_len, int wake, int32_t timeout_ms, int32_t most,
                   int32_t *status, int32_t *head_out_len, int32_t *body_out_len) {
  return hn_http_full_via(method, url, headers, body, body_len, wake, timeout_ms, most, 0, NULL, status, head_out_len,
                          body_out_len);
}

// As hn_http_full, its proxy said as hn_http_bytes_via's.
void *hn_http_full_via(const char *method, const char *url, const char *headers, const void *body,
                       int32_t body_len, int wake, int32_t timeout_ms, int32_t most, int32_t proxy_mode,
                       const char *proxy, int32_t *status, int32_t *head_out_len, int32_t *body_out_len) {
  hn_request rq = {
    .method = method, .url = url, .headers = headers, .body = body, .body_len = (size_t)body_len,
    .wake = wake, .timeout_ms = timeout_ms, .most = most,
    .direct = proxy_mode == 2, .proxy = proxy_mode == 1 ? proxy : NULL
  };
  hn_response rs;
  if (!hn_http(&rq, &rs)) {
    hn_response_free(&rs);
    return NULL;
  }
  size_t head_len = rs.head ? rs.head_len : 0;
  char *out = malloc(head_len + rs.body_len + 1);
  if (!out) {
    hn_response_free(&rs);
    return NULL;
  }
  if (head_len) memcpy(out, rs.head, head_len);
  if (rs.body_len) memcpy(out + head_len, rs.body, rs.body_len);
  out[head_len + rs.body_len] = 0;
  *status = rs.status;
  *head_out_len = (int32_t)head_len;
  *body_out_len = (int32_t)rs.body_len;
  hn_response_free(&rs);
  return out;
}

static void hn_copy_err(char *dst, int32_t cap, const char *msg) {
  if (!dst || cap <= 0) return;
  if (!msg) { dst[0] = '\0'; return; }
  snprintf(dst, (size_t)cap, "%s", msg);
}

// Opens a long-lived HTTP(S) response stream (e.g. legacy HTTP+SSE MCP) via the shell's `stream.open`.
// Returns a non-negative stream id on HTTP 2xx, or -1 on error / non-2xx / timeout / cancel (closing any
// opened non-2xx stream and filling `out_status` / `out_err`).
int64_t hn_http_stream_open(const char *method, const char *url, const char *headers,
                            int wake, int32_t timeout_ms, int32_t *out_status,
                            char *out_err, int32_t out_err_cap) {
  return hn_http_stream_open_via(method, url, headers, wake, timeout_ms, 0, NULL, out_status, out_err, out_err_cap);
}

// As hn_http_stream_open, its proxy said as hn_http_bytes_via's.
int64_t hn_http_stream_open_via(const char *method, const char *url, const char *headers,
                                int wake, int32_t timeout_ms, int32_t proxy_mode, const char *via,
                                int32_t *out_status, char *out_err, int32_t out_err_cap) {
  if (out_status) *out_status = 0;
  hn_copy_err(out_err, out_err_cap, "");
  char *env_ca = NULL;
  if (!hn_env_ca(&env_ca)) {
    hn_copy_err(out_err, out_err_cap, "the CA file SSL_CERT_FILE or NODE_EXTRA_CA_CERTS names cannot be read");
    return -1;
  }
  url_parts u;
  if (!url || !parse_url(url, &u)) {
    free(env_ca);
    hn_copy_err(out_err, out_err_cap, "unsupported URL");
    return -1;
  }
  const char *m = method && *method ? method : "GET";
  int64_t deadline = timeout_ms > 0 ? hn_now_ms() + timeout_ms : 0;
  hn_buf j = { 0 };
  hn_puts(&j, "{\"method\":");
  hn_put_str(&j, m, strlen(m));
  hn_puts(&j, ",\"url\":");
  hn_put_str(&j, url, strlen(url));
  hn_puts(&j, ",\"redirect\":\"manual\"");
  put_headers(&j, headers, 0);
  const char *proxy = proxy_mode == 2 ? NULL : (proxy_mode == 1 && via && *via ? via : env_proxy(url));
  if (proxy) { hn_puts(&j, ",\"proxy\":"); hn_put_str(&j, proxy, strlen(proxy)); }
  if (env_ca && *env_ca) { hn_puts(&j, ",\"caPem\":"); hn_put_str(&j, env_ca, strlen(env_ca)); }
  if (deadline) {
    int64_t left = deadline - hn_now_ms();
    hn_puts(&j, ",\"timeoutMs\":");
    hn_put_int(&j, left > 0 ? left : 1);
  }
  hn_puts(&j, "}");
  free(env_ca);
  if (j.oom) {
    hn_buf_free(&j);
    hn_copy_err(out_err, out_err_cap, "out of memory");
    return -1;
  }
  hn_call *c = hn_start("stream.open", j.p, j.len, NULL, 0, 0);
  hn_buf_free(&j);
  if (!c) {
    hn_copy_err(out_err, out_err_cap, "the network shell did not start");
    return -1;
  }
  int rc = hn_wait(&c, 1, wake, deadline);
  if (rc != 0) {
    hn_cancel(c);
    hn_abandon(c);
    hn_copy_err(out_err, out_err_cap, rc == HN_WOKEN ? "cancelled" : "timed out");
    return -1;
  }
  if (hn_error(c)) {
    hn_copy_err(out_err, out_err_cap, hn_error(c));
    hn_release(c);
    return -1;
  }
  size_t n = 0;
  const char *a = hn_json(c, &n);
  int64_t id = hn_int(a, n, "id", -1);
  int status = (int)hn_int(a, n, "status", 0);
  hn_release(c);
  if (out_status) *out_status = (int32_t)status;
  if (id < 0) {
    hn_copy_err(out_err, out_err_cap, "no stream");
    return -1;
  }
  if (status < 200 || status >= 300) {
    char idj[40];
    snprintf(idj, sizeof idj, "{\"id\":%lld}", (long long)id);
    hn_tell("stream.close", idj);
    char msg[64];
    snprintf(msg, sizeof msg, "SSE connect failed: HTTP %d", status);
    hn_copy_err(out_err, out_err_cap, msg);
    return -1;
  }
  return id;
}

// Reads the next chunk from an opened stream. Sets `*out_kind`:
//  1: data received (returns malloc'd buffer of `*out_len` bytes, or NULL if `*out_len == 0`)
//  0: clean EOF
// -2: cancelled via `wake`
// -3: timed out
// -1: error (`out_err` filled)
void *hn_http_stream_read(int64_t stream_id, int wake, int32_t timeout_ms,
                          int32_t *out_kind, int32_t *out_len,
                          char *out_err, int32_t out_err_cap) {
  if (out_kind) *out_kind = -1;
  if (out_len) *out_len = 0;
  hn_copy_err(out_err, out_err_cap, "");
  if (stream_id < 0) {
    hn_copy_err(out_err, out_err_cap, "invalid stream");
    return NULL;
  }
  int64_t deadline = timeout_ms > 0 ? hn_now_ms() + timeout_ms : 0;
  hn_buf r = { 0 };
  hn_puts(&r, "{\"id\":");
  hn_put_int(&r, stream_id);
  if (deadline) {
    int64_t left = deadline - hn_now_ms();
    hn_puts(&r, ",\"timeoutMs\":");
    hn_put_int(&r, left > 0 ? left : 1);
  }
  hn_puts(&r, "}");
  if (r.oom) {
    hn_buf_free(&r);
    hn_copy_err(out_err, out_err_cap, "out of memory");
    return NULL;
  }
  hn_call *c = hn_start("stream.read", r.p, r.len, NULL, 0, 0);
  hn_buf_free(&r);
  if (!c) {
    hn_copy_err(out_err, out_err_cap, "the network shell did not start");
    return NULL;
  }
  int rc = hn_wait(&c, 1, wake, deadline);
  if (rc != 0) {
    hn_cancel(c);
    hn_abandon(c);
    if (out_kind) *out_kind = rc == HN_WOKEN ? -2 : -3;
    hn_copy_err(out_err, out_err_cap, rc == HN_WOKEN ? "cancelled" : "timed out");
    return NULL;
  }
  if (hn_error(c)) {
    hn_copy_err(out_err, out_err_cap, hn_error(c));
    hn_release(c);
    return NULL;
  }
  size_t bl = 0;
  const uint8_t *piece = hn_bytes(c, &bl);
  if (!piece) {
    hn_release(c);
    if (out_kind) *out_kind = 0;
    return NULL;
  }
  if (bl == 0) {
    hn_release(c);
    if (out_kind) *out_kind = 1;
    return NULL;
  }
  void *out = malloc(bl);
  if (!out) {
    hn_release(c);
    hn_copy_err(out_err, out_err_cap, "out of memory");
    return NULL;
  }
  memcpy(out, piece, bl);
  hn_release(c);
  if (out_kind) *out_kind = 1;
  if (out_len) *out_len = (int32_t)bl;
  return out;
}

void hn_http_stream_close(int64_t stream_id) {
  if (stream_id < 0) return;
  char idj[40];
  snprintf(idj, sizeof idj, "{\"id\":%lld}", (long long)stream_id);
  hn_tell("stream.close", idj);
}
