// Connects' HTTPS and WSS through the shell (host_native's net.h: rustls with Mozilla's roots plus the CA the
// environment names, the environment's proxy for HTTP). Requests never follow a redirect (no SSRF, no token sent on).
#define _GNU_SOURCE
#include "../../host_native/native/net.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <io.h>
#define strncasecmp _strnicmp
HANDLE hc_win_open_path(const char *path, DWORD access, DWORD disposition, DWORD flags, DWORD share);
int hc_win_kind(HANDLE h, int64_t *size, int64_t *mtime);
#else
#include <strings.h>
#include <unistd.h>
#endif
#include <sys/stat.h>
#include <fcntl.h>

static char *answer(hn_response *rs, int ok, int32_t *out_status, int32_t *out_len) {
  if (!ok) { hn_response_free(rs); return NULL; }
  char *body = rs->body;
  if (out_status) *out_status = (int32_t)rs->status;
  if (out_len) *out_len = (int32_t)rs->body_len;
  rs->body = NULL;
  hn_response_free(rs);
  return body;
}

// A request with an explicit proxy mode (0: process env default, 1: explicit proxy URL, 2: explicit direct bypass);
// malloc'd body (caller frees), or NULL on transport error, cancellation or a body over max_bytes.
char *hc_http_request_hdr_proxy(const char *method, const char *url, const char *headers_nl, const char *body,
                                int32_t body_len, int32_t timeout_ms, int32_t cancel_fd, int32_t max_bytes,
                                const char *want_hdr, int32_t proxy_mode, const char *proxy, int32_t *out_status,
                                int32_t *out_len, char *out_hdr, int32_t out_hdr_cap) {
  if (out_status) *out_status = 0;
  if (out_len) *out_len = 0;
  if (out_hdr && out_hdr_cap > 0) out_hdr[0] = '\0';
  if (!url || !url[0]) return NULL;
  hn_request rq = {
    .method = method && method[0] ? method : "GET", .url = url, .headers = headers_nl, .body = body,
    .body_len = body && body_len > 0 ? (size_t)body_len : 0, .timeout_ms = timeout_ms > 0 ? timeout_ms : 30000,
    .wake = cancel_fd, .most = max_bytes > 0 ? (int64_t)max_bytes : 16 * 1024 * 1024,
    .direct = (proxy_mode == 2) ? 1 : 0,
    .proxy = (proxy_mode == 1 && proxy && proxy[0]) ? proxy : NULL,
  };
  hn_response rs;
  int ok = hn_http(&rq, &rs);
  size_t wlen = (want_hdr && want_hdr[0]) ? strlen(want_hdr) : 0;
  if (ok && wlen > 0 && out_hdr && out_hdr_cap > 1) {
    for (const char *p = rs.head; p && *p;) {
      const char *e = strchr(p, '\n');
      size_t l = e ? (size_t)(e - p) : strlen(p);
      if (l > wlen + 1 && strncasecmp(p, want_hdr, wlen) == 0 && p[wlen] == ':') {
        const char *v = p + wlen + 1, *end = p + l;
        while (v < end && (*v == ' ' || *v == '\t')) ++v;
        while (end > v && (end[-1] == ' ' || end[-1] == '\t' || end[-1] == '\r')) --end;
        size_t n = (size_t)(end - v) < (size_t)out_hdr_cap - 1 ? (size_t)(end - v) : (size_t)out_hdr_cap - 1;
        memcpy(out_hdr, v, n);
        out_hdr[n] = '\0';
      }
      if (!e) break;
      p = e + 1;
    }
  }
  return answer(&rs, ok, out_status, out_len);
}

// A request; malloc'd body (caller frees), or NULL on a transport error, cancellation or a body over max_bytes.
// `want_hdr` (if non-empty) names a response header (case-insensitive, without ':') copied into `out_hdr`.
char *hc_http_request_hdr(const char *method, const char *url, const char *headers_nl, const char *body,
                          int32_t body_len, int32_t timeout_ms, int32_t cancel_fd, int32_t max_bytes,
                          const char *want_hdr, int32_t *out_status, int32_t *out_len, char *out_hdr,
                          int32_t out_hdr_cap) {
  return hc_http_request_hdr_proxy(method, url, headers_nl, body, body_len, timeout_ms, cancel_fd, max_bytes,
                                   want_hdr, 0, NULL, out_status, out_len, out_hdr, out_hdr_cap);
}

// A request; malloc'd body (caller frees), or NULL on a transport error, cancellation or a body over max_bytes.
char *hc_http_request_most(const char *method, const char *url, const char *headers_nl, const char *body,
                           int32_t body_len, int32_t timeout_ms, int32_t cancel_fd, int32_t max_bytes,
                           int32_t *out_status, int32_t *out_len, char *out_etag, int32_t out_etag_cap) {
  return hc_http_request_hdr(method, url, headers_nl, body, body_len, timeout_ms, cancel_fd, max_bytes,
                             "etag", out_status, out_len, out_etag, out_etag_cap);
}

// A request; malloc'd body (caller frees), or NULL on a transport error, cancellation or a body over 16 MiB.
char *hc_http_request(const char *method, const char *url, const char *headers_nl, const char *body, int32_t body_len,
                      int32_t timeout_ms, int32_t cancel_fd, int32_t *out_status, int32_t *out_len, char *out_etag,
                      int32_t out_etag_cap) {
  return hc_http_request_most(method, url, headers_nl, body, body_len, timeout_ms, cancel_fd, 16 * 1024 * 1024,
                              out_status, out_len, out_etag, out_etag_cap);
}

// A request as hc_http_request makes it, its response's header lines ("name: value\n") kept in `out_head` (cut at
// `out_head_cap`): MCP servers say a session's id and their body's type there.
char *hc_http_request_head(const char *method, const char *url, const char *headers_nl, const char *body, int32_t body_len,
                           int32_t timeout_ms, int32_t cancel_fd, int32_t *out_status, int32_t *out_len, char *out_head,
                           int32_t out_head_cap) {
  if (out_status) *out_status = 0;
  if (out_len) *out_len = 0;
  if (out_head && out_head_cap > 0) out_head[0] = '\0';
  if (!url || !url[0]) return NULL;
  hn_request rq = {
    .method = method && method[0] ? method : "GET", .url = url, .headers = headers_nl, .body = body,
    .body_len = body && body_len > 0 ? (size_t)body_len : 0, .timeout_ms = timeout_ms > 0 ? timeout_ms : 30000,
    .wake = cancel_fd, .most = 16 * 1024 * 1024,
  };
  hn_response rs;
  int ok = hn_http(&rq, &rs);
  if (ok && out_head && out_head_cap > 1 && rs.head) {
    size_t n = rs.head_len < (size_t)out_head_cap - 1 ? rs.head_len : (size_t)out_head_cap - 1;
    memcpy(out_head, rs.head, n);
    out_head[n] = '\0';
  }
  return answer(&rs, ok, out_status, out_len);
}

typedef struct {
  hn_response *rs;
  hn_buf body;
  hn_buf line;
  hn_buf ev;
  int64_t want_id;
  int checked;
  int is_sse;
  int found;
} hc_mcp_sse_ctx;

static int hc_head_is_sse(const char *head) {
  for (const char *p = head; p && *p;) {
    const char *e = strchr(p, '\n');
    size_t l = e ? (size_t)(e - p) : strlen(p);
    if (l > 13 && strncasecmp(p, "content-type:", 13) == 0) {
      for (const char *q = p + 13; q + 17 <= p + l; ++q) {
        if (strncasecmp(q, "text/event-stream", 17) == 0) return 1;
      }
    }
    if (!e) break;
    p = e + 1;
  }
  return 0;
}

static void hc_mcp_sse_line(hc_mcp_sse_ctx *ctx, const char *s, size_t n) {
  if (n > 0 && s[n - 1] == '\r') --n;
  if (n == 0) {
    if (ctx->ev.len > 0) {
      if (hn_int(ctx->ev.p, ctx->ev.len, "id", INT64_MIN) == ctx->want_id) ctx->found = 1;
      ctx->ev.len = 0;
    }
    return;
  }
  if (n >= 5 && memcmp(s, "data:", 5) == 0) {
    const char *d = s + 5;
    size_t dl = n - 5;
    if (dl > 0 && d[0] == ' ') { ++d; --dl; }
    if (ctx->ev.len > 0) hn_put(&ctx->ev, "\n", 1);
    hn_put(&ctx->ev, d, dl);
  }
}

static int hc_mcp_sse_sink(void *vctx, const uint8_t *p, size_t n) {
  hc_mcp_sse_ctx *ctx = (hc_mcp_sse_ctx *)vctx;
  if (!ctx->checked) {
    ctx->checked = 1;
    ctx->is_sse = (ctx->rs->status >= 200 && ctx->rs->status < 300) && hc_head_is_sse(ctx->rs->head);
  }
  hn_put(&ctx->body, (const char *)p, n);
  if (ctx->body.oom) return 0;
  if (!ctx->is_sse) return 1;
  for (size_t i = 0; i < n && !ctx->found; ++i) {
    if (p[i] == '\n') {
      hc_mcp_sse_line(ctx, ctx->line.p ? ctx->line.p : "", ctx->line.len);
      ctx->line.len = 0;
    } else {
      char c = (char)p[i];
      hn_put(&ctx->line, &c, 1);
      if (ctx->line.oom) return 0;
    }
  }
  return ctx->found ? 0 : 1;
}

// Streamable HTTP request for MCP: buffers JSON responses normally, and for `text/event-stream` parses SSE events
// incrementally so receiving the JSON-RPC reply matching `want_id` closes the stream and returns immediately instead
// of waiting for a keep-alive EOF or timeout.
char *hc_http_request_mcp_sse(const char *method, const char *url, const char *headers_nl, const char *body,
                              int32_t body_len, int32_t timeout_ms, int32_t cancel_fd, int64_t want_id,
                              int32_t *out_status, int32_t *out_len, char *out_head, int32_t out_head_cap) {
  if (out_status) *out_status = 0;
  if (out_len) *out_len = 0;
  if (out_head && out_head_cap > 0) out_head[0] = '\0';
  if (!url || !url[0]) return NULL;
  hn_response rs;
  memset(&rs, 0, sizeof rs);
  hc_mcp_sse_ctx ctx;
  memset(&ctx, 0, sizeof ctx);
  ctx.rs = &rs;
  ctx.want_id = want_id;
  hn_request rq = {
    .method = method && method[0] ? method : "POST", .url = url, .headers = headers_nl, .body = body,
    .body_len = body && body_len > 0 ? (size_t)body_len : 0, .timeout_ms = timeout_ms > 0 ? timeout_ms : 30000,
    .wake = cancel_fd, .most = 16 * 1024 * 1024, .sink = hc_mcp_sse_sink, .sink_ctx = &ctx,
  };
  int ok = hn_http(&rq, &rs);
  if (ctx.found) ok = 1;
  hn_buf_free(&ctx.line);
  hn_buf_free(&ctx.ev);
  if (!ok || ctx.body.oom) {
    hn_buf_free(&ctx.body);
    hn_response_free(&rs);
    return NULL;
  }
  hn_put(&ctx.body, "", 0);
  if (ctx.body.oom) {
    hn_buf_free(&ctx.body);
    hn_response_free(&rs);
    return NULL;
  }
  if (out_head && out_head_cap > 1 && rs.head) {
    size_t n = rs.head_len < (size_t)out_head_cap - 1 ? rs.head_len : (size_t)out_head_cap - 1;
    memcpy(out_head, rs.head, n);
    out_head[n] = '\0';
  }
  if (out_status) *out_status = (int32_t)rs.status;
  if (out_len) *out_len = (int32_t)ctx.body.len;
  hn_response_free(&rs);
  return ctx.body.p;
}

static void part_name(hn_buf *b, const char *name, const char *filename) {
  hn_puts(b, "Content-Disposition: form-data; name=\"");
  hn_puts(b, name);
  hn_puts(b, "\"");
  if (filename) {
    hn_puts(b, "; filename=\"");
    for (const char *p = filename; *p; ++p) {
      if (*p == '"') hn_puts(b, "%22");
      else if (*p == '\r') hn_puts(b, "%0D");
      else if (*p == '\n') hn_puts(b, "%0A");
      else hn_put(b, p, 1);
    }
    hn_puts(b, "\"");
  }
  hn_puts(b, "\r\n");
}

// The most a file sent this way may hold (chat_post's attachments).
#define HC_UPLOAD_MOST ((size_t)50 << 20)

// Multipart file upload (Feishu /open-apis/im/v1/files): file_type, file_name and the file's bytes.
char *hc_http_multipart_upload(const char *url, const char *auth_header, const char *file_type, const char *file_name,
                               const char *file_path, int32_t timeout_ms, int32_t *out_status, int32_t *out_len) {
  if (out_status) *out_status = 0;
  if (out_len) *out_len = 0;
  if (!url || !file_path) return NULL;
#ifdef _WIN32
  HANDLE file = hc_win_open_path(file_path, GENERIC_READ, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN,
                                 FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
  if (file == INVALID_HANDLE_VALUE) return NULL;
  int64_t size;
  if (hc_win_kind(file, &size, NULL) != 1 || (uint64_t)size > HC_UPLOAD_MOST) {
    CloseHandle(file);
    return NULL;
  }
  int fd = _open_osfhandle((intptr_t)file, _O_RDONLY | _O_BINARY | _O_NOINHERIT);
  if (fd < 0) { CloseHandle(file); return NULL; }
  FILE *f = _fdopen(fd, "rb");
  if (!f) { _close(fd); return NULL; }
#else
  // (O_NONBLOCK: a FIFO with no writer never holds the open; fstat then refuses it)
  int fd = open(file_path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || (uint64_t)st.st_size > HC_UPLOAD_MOST) { close(fd); return NULL; }
  FILE *f = fdopen(fd, "rb");
  if (!f) { close(fd); return NULL; }
#endif
  unsigned char r[12];
  char boundary[48];
  if (!hn_random(r, sizeof r)) { fclose(f); return NULL; }
  snprintf(boundary, sizeof boundary, "------------------------%02x%02x%02x%02x%02x%02x%02x%02x", r[0], r[1], r[2], r[3],
           r[4], r[5], r[6], r[7]);
  hn_buf body = { 0 }, head = { 0 };
  int is_image = file_type && strcmp(file_type, "__image__") == 0;
  if (is_image) {
    hn_puts(&body, "--");
    hn_puts(&body, boundary);
    hn_puts(&body, "\r\n");
    part_name(&body, "image_type", NULL);
    hn_puts(&body, "\r\nmessage\r\n");
  } else {
    const char *names[2] = { "file_type", "file_name" };
    const char *values[2] = { file_type ? file_type : "stream", file_name ? file_name : "file" };
    for (int i = 0; i < 2; ++i) {
      hn_puts(&body, "--");
      hn_puts(&body, boundary);
      hn_puts(&body, "\r\n");
      part_name(&body, names[i], NULL);
      hn_puts(&body, "\r\n");
      hn_puts(&body, values[i]);
      hn_puts(&body, "\r\n");
    }
  }
  hn_puts(&body, "--");
  hn_puts(&body, boundary);
  hn_puts(&body, "\r\n");
  part_name(&body, is_image ? "image" : "file", file_name && file_name[0] ? file_name : "file");
  hn_puts(&body, "Content-Type: application/octet-stream\r\n\r\n");
  char chunk[65536];
  size_t got;
  size_t taken = 0;
  int read_ok = 1;
  while ((got = fread(chunk, 1, sizeof chunk, f)) > 0) {
    taken += got;
    if (taken > HC_UPLOAD_MOST) { read_ok = 0; break; }
    hn_put(&body, chunk, got);
    if (body.oom) { read_ok = 0; break; }
  }
  if (ferror(f)) read_ok = 0;
  fclose(f);
  hn_puts(&body, "\r\n--");
  hn_puts(&body, boundary);
  hn_puts(&body, "--\r\n");
  if (auth_header && auth_header[0]) { hn_puts(&head, auth_header); hn_puts(&head, "\n"); }
  hn_puts(&head, "Content-Type: multipart/form-data; boundary=");
  hn_puts(&head, boundary);
  char *out = NULL;
  if (read_ok && !body.oom && !head.oom) {
    hn_request rq = {
      .method = "POST", .url = url, .headers = head.p, .body = body.p, .body_len = body.len,
      .timeout_ms = timeout_ms > 0 ? timeout_ms : 30000, .wake = -1, .most = 4 * 1024 * 1024,
    };
    hn_response rs;
    int ok = hn_http(&rq, &rs);
    out = answer(&rs, ok, out_status, out_len);
  }
  hn_buf_free(&body);
  hn_buf_free(&head);
  return out;
}

// ── WebSocket (ws:// to loopback, wss://) over the shell's `ws.*`: its pings answered there, messages whole ──

typedef struct {
  int64_t id;
  hn_call *next;  // a `ws.next` still to answer, kept across a read that timed out
} hc_ws_t;

// Whether a ws:// URL's authority is exactly a loopback host with at most a numeric port: no userinfo (`ws://127.0.0.1:80@evil.com/`
// names evil.com), nothing after the host.
static int is_loopback_ws(const char *url) {
  const char *a = url + 5;
  size_t n = strcspn(a, "/?#");
  if (memchr(a, '@', n)) return 0;
  static const char *const hosts[] = { "127.0.0.1", "localhost", "[::1]" };
  for (size_t i = 0; i < sizeof hosts / sizeof *hosts; ++i) {
    size_t h = strlen(hosts[i]);
    if (n < h || strncasecmp(a, hosts[i], h) != 0) continue;
    if (n == h) return 1;
    if (a[h] != ':' || n == h + 1) return 0;
    for (size_t k = h + 1; k < n; ++k) if (a[k] < '0' || a[k] > '9') return 0;
    return 1;
  }
  return 0;
}

int64_t hc_ws_connect_ex(const char *url, const char *headers_nl, int32_t timeout_ms, int32_t *out_status,
                         char *out_err, int32_t out_err_cap) {
  if (out_status) *out_status = 0;
  if (out_err && out_err_cap > 0) out_err[0] = '\0';
  if (!url) return 0;
  // Plaintext ws:// only to explicit loopback test addresses.
  if (strncmp(url, "wss://", 6) != 0 && !(strncmp(url, "ws://", 5) == 0 && is_loopback_ws(url))) return 0;
  hn_buf j = { 0 };
  hn_puts(&j, "{\"url\":");
  hn_put_str(&j, url, strlen(url));
  hn_puts(&j, ",\"binary\":true,\"control\":true,\"timeoutMs\":");
  hn_put_int(&j, timeout_ms > 0 ? timeout_ms : 15000);
  char *ca = NULL;
  if (!hn_env_ca(&ca)) { hn_buf_free(&j); return 0; }
  if (ca) { hn_puts(&j, ",\"caPem\":"); hn_put_str(&j, ca, strlen(ca)); free(ca); }
  hn_puts(&j, ",\"headers\":[");
  int first = 1;
  for (const char *p = headers_nl; p && *p;) {
    const char *nl = strchr(p, '\n');
    size_t l = nl ? (size_t)(nl - p) : strlen(p);
    const char *colon = memchr(p, ':', l);
    if (memchr(p, '\r', l)) { hn_buf_free(&j); return 0; }
    if (colon && colon > p) {
      const char *v = colon + 1;
      while (v < p + l && *v == ' ') ++v;
      hn_puts(&j, first ? "[" : ",[");
      hn_put_str(&j, p, (size_t)(colon - p));
      hn_puts(&j, ",");
      hn_put_str(&j, v, (size_t)(p + l - v));
      hn_puts(&j, "]");
      first = 0;
    }
    if (!nl) break;
    p = nl + 1;
  }
  hn_puts(&j, "]}");
  if (j.oom) { hn_buf_free(&j); return 0; }
  int status;
  hn_call *c = hn_run("ws.open", j.p, j.len, NULL, 0, 0, -1, (timeout_ms > 0 ? timeout_ms : 15000) + 1000, &status);
  hn_buf_free(&j);
  if (!c) return 0;
  const char *err = hn_error(c);
  if (err) {
    // "websocket refused (STATUS): why" (the shell's ws_error): the platform's status and its words.
    const char *pre = "websocket refused (";
    if (strncmp(err, pre, strlen(pre)) == 0) {
      const char *s = err + strlen(pre);
      if (out_status) *out_status = atoi(s);
      const char *why = strstr(s, "): ");
      if (why && out_err && out_err_cap > 1) snprintf(out_err, (size_t)out_err_cap, "%s", why + 3);
    }
    hn_release(c);
    return 0;
  }
  size_t n;
  const char *a = hn_json(c, &n);
  int64_t id = hn_int(a, n, "id", -1);
  hn_release(c);
  if (id < 0) return 0;
  hc_ws_t *ws = calloc(1, sizeof *ws);
  if (!ws) {
    char close[40];
    snprintf(close, sizeof close, "{\"id\":%lld}", (long long)id);
    hn_tell("ws.close", close);
    return 0;
  }
  ws->id = id;
  return (int64_t)(uintptr_t)ws;
}

int64_t hc_ws_connect(const char *url, int32_t timeout_ms) {
  return hc_ws_connect_ex(url, NULL, timeout_ms, NULL, NULL, 0);
}

// opcode 1 sends text, 2 binary, 9 a ping; 0 when the frame is on its way.
int32_t hc_ws_write_frame(int64_t handle, int32_t opcode, const char *data, int32_t len) {
  hc_ws_t *ws = (hc_ws_t *)(uintptr_t)handle;
  if (!ws || len < 0) return -1;
  hn_buf j = { 0 };
  hn_puts(&j, "{\"id\":");
  hn_put_int(&j, ws->id);
  if (opcode == 1) { hn_puts(&j, ",\"text\":"); hn_put_str(&j, data, (size_t)len); }
  hn_puts(&j, "}");
  if (j.oom || (opcode != 1 && opcode != 2 && opcode != 9)) { hn_buf_free(&j); return -1; }
  int status;
  hn_call *c = hn_run(opcode == 9 ? "ws.ping" : "ws.send", j.p, j.len, data, (size_t)len, opcode == 2, -1, 30000, &status);
  hn_buf_free(&j);
  int rc = c && !hn_error(c) ? 0 : -1;
  hn_release(c);
  return rc;
}

// Reads one whole message. out_opcode: 1 text, 2 binary, 8 closed by the peer, -1 timed out, -2 failed or cancelled.
char *hc_ws_read_frame(int64_t handle, int32_t cancel_fd, int32_t timeout_ms, int32_t *out_opcode, int32_t *out_len) {
  if (out_opcode) *out_opcode = -2;
  if (out_len) *out_len = 0;
  hc_ws_t *ws = (hc_ws_t *)(uintptr_t)handle;
  if (!ws) return NULL;
  int64_t deadline = timeout_ms > 0 ? hn_now_ms() + timeout_ms : 0;
  for (;;) {
    if (!ws->next) {
      char j[40];
      int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)ws->id);
      ws->next = hn_start("ws.next", j, (size_t)n, NULL, 0, 0);
      if (!ws->next) return NULL;
    }
    int rc = hn_wait(&ws->next, 1, cancel_fd, deadline);
    if (rc == HN_TIMEOUT) { if (out_opcode) *out_opcode = -1; return NULL; }
    if (rc != 0) return NULL;
    hn_call *c = ws->next;
    ws->next = NULL;
    if (hn_error(c)) { hn_release(c); return NULL; }
    size_t n, bl, vl;
    const char *a = hn_json(c, &n);
    const uint8_t *bytes = hn_bytes(c, &bl);
    char *out = NULL;
    int op = 0;
    const char *text = hn_find(a, n, "text", &vl);
    if (text) {
      size_t tl = 0;
      out = hn_string(text, vl, &tl);
      bl = tl;
      op = 1;
    } else if (hn_true(a, n, "binary")) {
      out = malloc(bl + 1);
      if (out) { if (bl) memcpy(out, bytes, bl); out[bl] = '\0'; }
      op = 2;
    } else if (hn_true(a, n, "pong")) {
      op = 10;
    } else if (hn_true(a, n, "ping")) {
      op = 9;
    } else if (hn_true(a, n, "end")) {
      op = hn_find(a, n, "code", &vl) ? 8 : -2;
    }
    hn_release(c);
    if (op == 0) continue;
    if (op < 0 || op == 8 || op == 9 || op == 10) {
      if (out_opcode) *out_opcode = op;
      if (out_len) *out_len = 0;
      return NULL;
    }
    if (!out) return NULL;
    if (out_opcode) *out_opcode = op;
    if (out_len) *out_len = (int32_t)bl;
    return out;
  }
}

void hc_ws_close(int64_t handle) {
  hc_ws_t *ws = (hc_ws_t *)(uintptr_t)handle;
  if (!ws) return;
  char j[40];
  snprintf(j, sizeof j, "{\"id\":%lld}", (long long)ws->id);
  hn_tell("ws.close", j);
  hn_abandon(ws->next);
  free(ws);
}
