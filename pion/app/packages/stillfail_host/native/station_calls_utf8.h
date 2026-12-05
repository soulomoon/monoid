// The app's own native calls handed to `invar/packages/host` as pure UTF-8 (`invar_host_app_calls_utf8`): this
// machine's station on the desktops, `local_station` (what it is, as JSON; "" none) and `local_station_act`
// (something done to it), read by `packages/stillfail`'s local station through `hostapi::app_said` / `app_tell`.
// Included by each desktop's station file (`stillfail_station_apple.m`, `stillfail_station_linux.c`,
// `stillfail_station_win.c`), which defines `sf_station_said_utf8(reply, reply_ctx)` and
// `sf_station_act_utf8(arg, arg_len)` declared here. Replaces `apps/mbui/src/host/station_calls.h`'s UTF-16 bridge.
//
// Contract (`invar/packages/host/native/app_calls_api.h`): `name` and `arg` are borrowed and NOT NUL-terminated, so
// they are only ever read by length; `reply` is called synchronously on this thread before `said` returns, and copies.
#ifndef SF_STATION_CALLS_UTF8_H
#define SF_STATION_CALLS_UTF8_H
#include <stddef.h>
#include <string.h>

#ifndef INVAR_APP_CALLS_API_H
// The ABI of `invar/packages/host/native/app_calls_api.h` at the pinned invar rev (the header is not on this package's
// include path: pionc gives a C source no path into a git dependency's checkout). Keep identical on pin upgrades.
#define INVAR_APP_CALLS_API_H
#ifdef __cplusplus
extern "C" {
#endif
typedef void (*invar_utf8_sink_fn)(void *ctx, const char *utf8, size_t len);
typedef void (*invar_app_said_utf8_fn)(
    const char *name,
    size_t name_len,
    invar_utf8_sink_fn reply,
    void *reply_ctx);
typedef void (*invar_app_tell_utf8_fn)(
    const char *name,
    size_t name_len,
    const char *arg,
    size_t arg_len);
void invar_host_app_calls_utf8(invar_app_said_utf8_fn said, invar_app_tell_utf8_fn tell);
#ifdef __cplusplus
}
#endif
#endif

// this machine's station as JSON, answered through `reply` before returning ("" none: no reply)
static void sf_station_said_utf8(invar_utf8_sink_fn reply, void *reply_ctx);
// something done to it: `install {…}`, `update {…}`, `start`, `stop`, `restart`, `log`, `folder`, `move`, `uninstall`
static void sf_station_act_utf8(const char *arg, size_t arg_len);

// whether the borrowed `(s, n)` is exactly the ASCII `name` (no prefix or longer slice matches)
static int sf_call_is_utf8(const char *s, size_t n, const char *name) {
  size_t k = strlen(name);
  return s != NULL && n == k && memcmp(s, name, k) == 0;
}

static void sf_app_said_utf8(
    const char *name,
    size_t name_len,
    invar_utf8_sink_fn reply,
    void *reply_ctx) {
  if (sf_call_is_utf8(name, name_len, "local_station")) sf_station_said_utf8(reply, reply_ctx);
  // anything else: no reply, which the host reads as ""
}

static void sf_app_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (sf_call_is_utf8(name, name_len, "local_station_act")) sf_station_act_utf8(arg, arg_len);
}

// handed over: by a constructor where the C has them, by `pion_stillfail_host_attach` too (MSVC's has none)
static void sf_app_calls_use(void) { invar_host_app_calls_utf8(sf_app_said_utf8, sf_app_tell_utf8); }
#ifndef _MSC_VER
__attribute__((constructor)) static void sf_app_calls_at_start(void) { sf_app_calls_use(); }
#endif

#endif
