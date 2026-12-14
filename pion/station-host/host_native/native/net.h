// Blocking network calls for the host's actor threads over a private libstillfail_shell instance (its `fetch`,
// `stream.*`, `ws.*`, `tcp.*` and `tls.*` operations: rustls with Mozilla's roots, no system TLS or HTTP library).
// The sessions actor owns the station shell's completion queue; this one answers each call on the caller's thread.
#ifndef HOST_NET_H
#define HOST_NET_H

#include <stddef.h>
#include <stdint.h>

typedef struct hn_call hn_call;

// What hn_wait comes back with besides the index of a call that is done.
#define HN_TIMEOUT (-1)
#define HN_WOKEN (-2)
#define HN_FAILED (-3)

// One operation started; NULL when out of memory or the shell could not start. Released with hn_release.
hn_call *hn_start(const char *op, const char *json, size_t json_len, const void *bytes, size_t bytes_len, int has_bytes);
// Waits for one of `calls` to be done (its index), `wake` to be readable (-1: none) or `deadline_ms` (hn_now_ms; 0:
// none) to pass.
int hn_wait(hn_call *const *calls, int n, int wake, int64_t deadline_ms);
// Gives up a call the shell can cancel (a fetch, a stream's head or piece, a dial, a handshake); its answer still comes.
void hn_cancel(hn_call *c);
// Lets go of a call whose answer was taken (or that failed).
void hn_release(hn_call *c);
// Gives up a call whose answer is not taken (timed out, cancelled, left): a socket, listener, stream or WebSocket its
// answer makes, now or later, is closed, as nobody is left to close it.
void hn_abandon(hn_call *c);
// A call's answer once done: its error (NULL when it went well), its JSON and its bytes (NULL when it gave none).
const char *hn_error(const hn_call *c);
const char *hn_json(const hn_call *c, size_t *len);
const uint8_t *hn_bytes(const hn_call *c, size_t *len);
// Runs `op` to its end within `timeout_ms` (0: none) unless `wake` is readable first; a cancellable call is given up
// then. The call (done, else NULL) is the caller's to release; `*status` 0 when done, HN_TIMEOUT or HN_WOKEN.
hn_call *hn_run(const char *op, const char *json, size_t json_len, const void *bytes, size_t bytes_len, int has_bytes,
                int wake, int64_t timeout_ms, int *status);
// Starts `op` and lets its answer go (closing a handle).
void hn_tell(const char *op, const char *json);
int64_t hn_now_ms(void);
// `n` bytes from the system's CSPRNG (getrandom, arc4random_buf on Apple); 1 when done.
int hn_random(void *out, size_t n);

// A growing buffer for JSON a call is given.
typedef struct { char *p; size_t len, cap; int oom; } hn_buf;
void hn_put(hn_buf *b, const char *s, size_t n);
void hn_puts(hn_buf *b, const char *s);
void hn_put_str(hn_buf *b, const char *s, size_t n);  // a JSON string
void hn_put_int(hn_buf *b, int64_t v);
void hn_buf_free(hn_buf *b);

// The raw value of top-level `key` in a JSON object (NULL: none), and readers of such values.
const char *hn_find(const char *json, size_t len, const char *key, size_t *vlen);
int64_t hn_int(const char *json, size_t len, const char *key, int64_t none);
int hn_true(const char *json, size_t len, const char *key);
// A JSON string value unescaped into a new NUL-terminated buffer (NULL: not a string).
char *hn_string(const char *v, size_t vlen, size_t *out_len);
// Each [name, value] pair of an array of pairs as "name: value\n" lines (a response's headers).
char *hn_pairs_lines(const char *v, size_t vlen, size_t *out_len);

// The CA certificates the environment names (SSL_CERT_FILE, else NODE_EXTRA_CA_CERTS), read whole into `*out` (NULL:
// none named). 0 when one is named but cannot be read or is empty: a request then fails rather than trust less.
int hn_env_ca(char **out);

// One HTTP request through the shell. Redirects are followed here (at most 5, http and https alone, Authorization and
// Cookie dropped for another host) so a cloud entry's race also holds for the URL a redirect names.
typedef struct {
  const char *method, *url;
  const char *headers;      // "name: value" lines
  const void *body;
  size_t body_len;
  int64_t timeout_ms;       // the whole request's (0: none)
  int follow;
  int direct;               // non-zero: force direct connection, never fall back to process env_proxy
  const char *proxy;        // "" or NULL: the environment's (unless direct != 0)
  const char *ca_pem;       // "" or NULL: hn_env_ca's
  const char *connect_to;   // curl's CONNECT_TO "host:port:entry-host:entry-port" ("" or NULL: none)
  int wake;                 // -1: none
  int64_t most;             // the most bytes of body taken (more fails the request)
  int (*sink)(void *ctx, const uint8_t *p, size_t n);  // NULL: the body kept in the response; 0 stops it
  void *sink_ctx;
} hn_request;

typedef struct {
  int status;
  char *head;    // the last response's header lines, "name: value\n"
  size_t head_len;
  char *body;    // without a sink: the body, NUL-terminated
  size_t body_len;
  char *error;
} hn_response;

// 1 when a response came whole (whatever its status), else 0 with `error` set where it is known.
int hn_http(const hn_request *rq, hn_response *rs);
void hn_response_free(hn_response *rs);
// A request whose proxy its caller says (an agent environment's, host_connects' HttpProxyMode): `proxy_mode` 0 the
// environment's, 1 `proxy`, 2 none, never the environment's. The Pion host's bytes, whole answer and stream (http.c).
void *hn_http_bytes_via(const char *method, const char *url, const char *headers, const void *body, int32_t body_len,
                        int wake, int32_t timeout_ms, int32_t most, int32_t proxy_mode, const char *proxy,
                        int32_t *status, int32_t *body_out_len);
void *hn_http_full_via(const char *method, const char *url, const char *headers, const void *body, int32_t body_len,
                       int wake, int32_t timeout_ms, int32_t most, int32_t proxy_mode, const char *proxy,
                       int32_t *status, int32_t *head_out_len, int32_t *body_out_len);
int64_t hn_http_stream_open_via(const char *method, const char *url, const char *headers, int wake, int32_t timeout_ms,
                                int32_t proxy_mode, const char *proxy, int32_t *out_status, char *out_err,
                                int32_t out_err_cap);

#endif
