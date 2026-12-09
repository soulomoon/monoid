// Test-only loopback engine for `pion/app/packages/core/native/pion_core_bridge.c`.
// Kept strictly inside test-only `packages/sf_smoke` so production `packages/core`
// exports zero test symbols.

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "../../core/native/pion_core_bridge.h"

static int64_t g_loop_starts = 0;
static int64_t g_loop_stops = 0;
static int64_t g_loop_sends = 0;
static int64_t g_loop_drops = 0;
static int64_t g_loop_last_beta = -1;
static int64_t g_loop_last_blen = -1;
/* whether the last send had bytes beside it (a pointer), none of them too */
static int64_t g_loop_last_had_bytes = -1;
static char *g_loop_last_sent = NULL;
static char *g_loop_last_posted = NULL;
static pion_mbc_message_fn g_loop_on_msg = NULL;
static void *g_loop_ctx = NULL;

static char *loop_dup(const void *p, int64_t len) {
    if (len < 0 || p == NULL) {
        len = 0;
    }
    size_t n = (size_t)len;
    char *out = (char *)malloc(n + 1);
    if (!out) {
        abort();
    }
    if (n > 0) {
        memcpy(out, p, n);
    }
    out[n] = '\0';
    return out;
}

static void loop_start(
    const char *data_dir,
    const char *cloud_origin,
    int beta,
    pion_mbc_message_fn on_message,
    void *ctx) {
    (void)data_dir;
    (void)cloud_origin;
    g_loop_starts += 1;
    g_loop_last_beta = (int64_t)beta;
    g_loop_on_msg = on_message;
    g_loop_ctx = ctx;
}

static void loop_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
    g_loop_sends += 1;
    g_loop_last_blen = (int64_t)blen;
    g_loop_last_had_bytes = bytes != NULL;
    free(g_loop_last_sent);
    g_loop_last_sent = loop_dup(json, (int64_t)len);
    if (g_loop_on_msg) {
        g_loop_on_msg(json, len, bytes, blen, g_loop_ctx);
    }
}

static void loop_stop(void) {
    g_loop_stops += 1;
    g_loop_on_msg = NULL;
    g_loop_ctx = NULL;
}

static void loop_post(
    const char *channel,
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen) {
    (void)channel;
    (void)bytes;
    (void)blen;
    free(g_loop_last_posted);
    g_loop_last_posted = loop_dup(json, (int64_t)len);
}

static void loop_post_drop(const char *channel) {
    (void)channel;
    g_loop_drops += 1;
}

static int loop_screen_ack(double call, double ts) {
    return (call > 0.0 && ts >= 0.0) ? 1 : 0;
}

static int loop_screen_input(double call, const uint8_t *json, size_t len) {
    return (call > 0.0 && json != NULL && len > 0) ? 1 : 0;
}

static const char *loop_auth_scheme(void) {
    return "stillfail-test";
}

static void loop_web_auth(
    const char *url,
    const char *scheme,
    pion_mbc_auth_done_fn done,
    void *ctx) {
    (void)scheme;
    if (!done) {
        return;
    }
    if (url && strncmp(url, "err:", 4) == 0) {
        done(NULL, url + 4, ctx);
    } else {
        done(url, NULL, ctx);
    }
}

static const pion_mbc_engine g_loopback_engine = {
    loop_start,
    loop_send,
    loop_stop,
    NULL,
    loop_web_auth,
    loop_post,
    loop_post_drop,
    loop_screen_ack,
    loop_auth_scheme,
    loop_screen_input,
    NULL,
};

void pion_mbc_test_install_loopback(void) {
    g_loop_starts = 0;
    g_loop_stops = 0;
    g_loop_sends = 0;
    g_loop_drops = 0;
    g_loop_last_beta = -1;
    g_loop_last_blen = -1;
    g_loop_last_had_bytes = -1;
    free(g_loop_last_sent);
    g_loop_last_sent = NULL;
    free(g_loop_last_posted);
    g_loop_last_posted = NULL;
    g_loop_on_msg = NULL;
    g_loop_ctx = NULL;
    pion_mbc_use(&g_loopback_engine);
}

void pion_mbc_test_uninstall(void) {
    pion_mbc_use(NULL);
    free(g_loop_last_sent);
    g_loop_last_sent = NULL;
    free(g_loop_last_posted);
    g_loop_last_posted = NULL;
    g_loop_on_msg = NULL;
    g_loop_ctx = NULL;
}

int64_t pion_mbc_test_starts(void) { return g_loop_starts; }
int64_t pion_mbc_test_stops(void) { return g_loop_stops; }
int64_t pion_mbc_test_sends(void) { return g_loop_sends; }
int64_t pion_mbc_test_drops(void) { return g_loop_drops; }
int64_t pion_mbc_test_last_blen(void) { return g_loop_last_blen; }
int64_t pion_mbc_test_last_had_bytes(void) { return g_loop_last_had_bytes; }

void *pion_mbc_test_last_posted(void) {
    const char *s = g_loop_last_posted ? g_loop_last_posted : "";
    return loop_dup(s, (int64_t)strlen(s));
}
