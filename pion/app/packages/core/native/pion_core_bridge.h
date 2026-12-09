// Public C ABI for registering a native core engine (`pion/client-core` / `core_api.h`)
// with `pion/app/packages/core` (`native/pion_core_bridge.c`). Zero MoonBit, zero Hermes.
#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*pion_mbc_message_fn)(
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen,
    void *ctx);

typedef void (*pion_mbc_auth_done_fn)(
    const char *callback_url,
    const char *error,
    void *ctx);

typedef struct {
    void (*start)(
        const char *data_dir,
        const char *cloud_origin,
        int beta,
        pion_mbc_message_fn on_message,
        void *ctx);
    void (*send)(
        const char *json,
        size_t len,
        const uint8_t *bytes,
        size_t blen);
    void (*stop)(void);
    const char *(*data_dir)(void);
    void (*web_auth)(
        const char *url,
        const char *scheme,
        pion_mbc_auth_done_fn done,
        void *ctx);
    void (*post)(
        const char *channel,
        const char *json,
        size_t len,
        const uint8_t *bytes,
        size_t blen);
    void (*post_drop)(const char *channel);
    int (*screen_ack)(double call, double ts);
    const char *(*auth_scheme)(void);
    int (*screen_input)(double call, const uint8_t *json, size_t len);
    char *(*web_auth_take_pending)(void);
} pion_mbc_engine;

void pion_mbc_use(const pion_mbc_engine *engine);

#ifdef __cplusplus
}
#endif
