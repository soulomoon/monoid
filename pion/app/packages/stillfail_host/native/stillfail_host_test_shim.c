/* Test-only (`[link.test]`) probe of the pure-UTF-8 app calls `station_calls_utf8.h` hands to `invar/packages/host`:
 * asks the host's own router (`invar_host_app_said_utf8`, `native/app_calls.h`) with a borrowed `(name, name_len)`
 * that is NOT NUL-terminated, the way the host passes it, and records what the app's `said` replied. */
#include <stddef.h>
#include <stdint.h>

typedef void (*sf_test_sink_fn)(void *ctx, const char *utf8, size_t len);
int invar_host_app_said_utf8(const char *name, size_t name_len, sf_test_sink_fn reply, void *reply_ctx);

typedef struct {
  int replies;
  size_t len;
  int head;
} sf_test_said;

static int sf_test_last_head = -1;

static void sf_test_take(void *ctx, const char *utf8, size_t len) {
  sf_test_said *got = (sf_test_said *)ctx;
  got->replies++;
  got->len = len;
  got->head = (utf8 && len) ? (unsigned char)utf8[0] : -1;
}

/* What the app's `said` answers the first `name_len` bytes of `name` with: -2 when no app registered UTF-8 calls,
 * -1 when it gave no reply (the host's ""), else the reply's length in bytes (its first byte: `..._head`). */
int64_t pion_sf_test_app_said_len(const char *name, int64_t name_len) {
  sf_test_said got = {0, 0, -1};
  if (!invar_host_app_said_utf8(name, name_len < 0 ? 0 : (size_t)name_len, sf_test_take, &got)) return -2;
  sf_test_last_head = got.head;
  return got.replies ? (int64_t)got.len : -1;
}

#if (defined(__GNUC__) || defined(__clang__)) && !defined(_WIN32)
extern __attribute__((visibility("hidden"))) uint32_t pion_mt_flag;
#else
extern uint32_t pion_mt_flag;
#endif

int64_t pion_sf_test_app_said_head(void) { return sf_test_last_head; }

int64_t pion_sf_test_mt_flag(void) { return (int64_t)pion_mt_flag; }
