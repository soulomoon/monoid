/* Test-only (`[link.test]`) stand-in for the core an app links against `apps/mbui/src/host/core_api.h` under
 * `STILLFAIL_CORE=ts` (`client/core-ts` in Hermes: `apple_core.mm` / `linux_core.c` / `win_core.c` / `android_core.c`):
 * it defines exactly that header's names (and `mb_core_data_dir`, which the Linux, Windows and Android cores give), so
 * the test executable links only when `stillfail_host_ts` asks nothing else of its core, and records what it is asked.
 * What the UI sends comes straight back on its `on_message` as `{"echo":<sent>}` with the bytes "ABC" beside it, as a
 * core answers through `pion_core_bridge.c` into `invar/packages/host`'s `mb_post("core", ...)`. */
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "../../../../../client/hermes-host/core_api.h"

static struct {
  int64_t starts, sends, stops, beta, acks, inputs, ack_waits;
  char dir[512], cloud[256], sent[512];
  mb_core_message_fn on_message;
  void *ctx;
  mb_core_media_fn media;
  double ack_call, ack_ts;
} S;

static void copy_c(char *dst, size_t cap, const char *src) {
  size_t n = src ? strlen(src) : 0;
  if (n >= cap) n = cap - 1;
  if (n) memcpy(dst, src, n);
  dst[n] = '\0';
}

const char *mb_core_data_dir(void) { return "/stub/core-ts/core"; }

void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
  S.starts++;
  copy_c(S.dir, sizeof S.dir, data_dir);
  copy_c(S.cloud, sizeof S.cloud, cloud_origin);
  S.beta = beta;
  S.on_message = on_message;
  S.ctx = ctx;
}

void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)bytes;
  (void)blen;
  S.sends++;
  size_t n = len < sizeof S.sent - 1 ? len : sizeof S.sent - 1;
  memcpy(S.sent, json, n);
  S.sent[n] = '\0';
  if (!S.on_message) return;
  char reply[600];
  size_t r = 0;
  memcpy(reply, "{\"echo\":", 8);
  r = 8;
  memcpy(reply + r, json, n);
  r += n;
  reply[r++] = '}';
  static const uint8_t abc[3] = {'A', 'B', 'C'};
  S.on_message(reply, r, abc, sizeof abc, S.ctx);
}

void mb_core_stop(void) {
  S.stops++;
  S.on_message = NULL;
}

int mb_core_screen_ack(double call, double ts) {
  S.acks++;
  S.ack_call = call;
  S.ack_ts = ts;
  return 1;
}

int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  (void)wait_us;
  S.ack_waits++;
  return mb_core_screen_ack(call, ts);
}

int mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  (void)call;
  S.inputs++;
  return json && len ? 1 : 0;
}

void mb_core_route_media(mb_core_media_fn take) { S.media = take; }

#if (defined(__GNUC__) || defined(__clang__)) && !defined(_WIN32)
extern __attribute__((visibility("hidden"))) uint32_t pion_mt_flag;
#else
extern uint32_t pion_mt_flag;
#endif

/* What the test reads. */
int64_t pion_sf_ts_test_mt_flag(void) { return (int64_t)pion_mt_flag; }
int64_t pion_sf_ts_test_starts(void) { return S.starts; }
int64_t pion_sf_ts_test_sends(void) { return S.sends; }
int64_t pion_sf_ts_test_stops(void) { return S.stops; }
int64_t pion_sf_ts_test_beta(void) { return S.beta; }
int64_t pion_sf_ts_test_acks(void) { return S.acks; }
int64_t pion_sf_ts_test_inputs(void) { return S.inputs; }
int64_t pion_sf_ts_test_media_routed(void) { return S.media ? 1 : 0; }
double pion_sf_ts_test_ack_call(void) { return S.ack_call; }
double pion_sf_ts_test_ack_ts(void) { return S.ack_ts; }

static char *dup_c(const char *s) {
  size_t n = strlen(s);
  char *o = (char *)malloc(n + 1);
  if (!o) abort();
  memcpy(o, s, n + 1);
  return o;
}
char *pion_sf_ts_test_dir(void) { return dup_c(S.dir); }
char *pion_sf_ts_test_cloud(void) { return dup_c(S.cloud); }
char *pion_sf_ts_test_sent(void) { return dup_c(S.sent); }
