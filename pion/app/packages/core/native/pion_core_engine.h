// Native engine adapter binding `pion/app/packages/core` (`pion_core_bridge.h`) to whatever core the program links that
// speaks `apps/mbui/src/host/core_api.h` (`mb_core_start` / `mb_core_send` / `mb_core_stop`, plus the remote screen's
// `mb_core_screen_ack` / `mb_core_screen_input` where that core has them). Zero MoonBit, zero Hermes of its own.
//
// Platform hosts call one of these once at startup, before `core::start(...)`, passing their platform `data_dir`,
// `post` (`invar/packages/host` `mb_post`), `post_drop` (`mb_post_drop`), and optional `web_auth` / `auth_scheme` hooks:
//   - `pion_mbc_attach_core_api(...)`: any `core_api.h` core alone (`STILLFAIL_CORE=ts`: `client/core-ts` in Hermes on
//     the Rust shell, `apps/mbui/src/host/{apple_core.mm,linux_core.c,win_core.c,android_core.c}`). It references only
//     `mb_core_start` / `mb_core_send` / `mb_core_stop` and the `screen_ack` / `screen_input` it is handed (NULL where
//     that core has none: Linux's), never `pion/client-core`.
//   - `pion_mbc_attach_pion_core(...)`: `pion/client-core/packages/core_runtime` (`STILLFAIL_CORE=pion`, the default),
//     which is `pion_mbc_attach_core_api` after `mb_core_attach_pion_runtime()`, with both screen calls.
#pragma once

#include "core_api.h"
#include "pion_core_bridge.h"

#ifdef __cplusplus
extern "C" {
#endif

static pion_mbc_engine g_pion_core_api_engine;

static inline void pion_mbc_attach_core_api(
    const char *(*data_dir_fn)(void),
    void (*post_fn)(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen),
    void (*post_drop_fn)(const char *channel),
    void (*web_auth_fn)(const char *url, const char *scheme, pion_mbc_auth_done_fn done, void *ctx),
    const char *(*auth_scheme_fn)(void),
    int (*screen_ack_fn)(double call, double ts),
    int (*screen_input_fn)(double call, const uint8_t *json, size_t len)) {
    g_pion_core_api_engine.start = mb_core_start;
    g_pion_core_api_engine.send = mb_core_send;
    g_pion_core_api_engine.stop = mb_core_stop;
    g_pion_core_api_engine.data_dir = data_dir_fn;
    g_pion_core_api_engine.web_auth = web_auth_fn;
    g_pion_core_api_engine.post = post_fn;
    g_pion_core_api_engine.post_drop = post_drop_fn;
    g_pion_core_api_engine.screen_ack = screen_ack_fn;
    g_pion_core_api_engine.auth_scheme = auth_scheme_fn;
    g_pion_core_api_engine.screen_input = screen_input_fn;
    g_pion_core_api_engine.web_auth_take_pending = NULL;
    pion_mbc_use(&g_pion_core_api_engine);
}

#ifndef STILLFAIL_CORE_TS
extern void mb_core_attach_pion_runtime(void);

static inline void pion_mbc_attach_pion_core(
    const char *(*data_dir_fn)(void),
    void (*post_fn)(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen),
    void (*post_drop_fn)(const char *channel),
    void (*web_auth_fn)(const char *url, const char *scheme, pion_mbc_auth_done_fn done, void *ctx),
    const char *(*auth_scheme_fn)(void)) {
    mb_core_attach_pion_runtime();
    pion_mbc_attach_core_api(
        data_dir_fn,
        post_fn,
        post_drop_fn,
        web_auth_fn,
        auth_scheme_fn,
        mb_core_screen_ack,
        mb_core_screen_input);
}
#endif

#ifdef __cplusplus
}
#endif
