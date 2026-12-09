// Pure-Pion native bridge for `pion/app/packages/core` (zero MoonBit, zero Hermes).
//
// Connects transpiled `apps/mbui/src/core` (`native.pion`) directly to any registered
// `pion_mbc_engine` (in production: `pion/client-core/packages/core_runtime` exporting
// `apps/mbui/src/host/core_api.h` + `invar/packages/host` `mb_post`/`mb_post_drop`).
// Because Pion strings are UTF-8 slices `(ptr, len)`, no UTF-16 transcoding is needed.
// Nothing here aborts when memory runs out: a start says the core's `{"fatal": "out of memory"}` (the app starts it
// again), a browser session's end is said with a fixed-size answer, and the scheme falls back to the app's own.

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#elif !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <inttypes.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "pion_core_bridge.h"

static const pion_mbc_engine *g_engine = NULL;

void pion_mbc_use(const pion_mbc_engine *e) {
    g_engine = e;
}

/* (malloc'd; NULL when it cannot be) */
static char *dup_slice(const void *p, int64_t len) {
    if (len < 0 || p == NULL) {
        len = 0;
    }
    size_t n = (size_t)len;
    if (n == SIZE_MAX) {
        return NULL;
    }
    char *out = (char *)malloc(n + 1);
    if (!out) {
        return NULL;
    }
    if (n > 0) {
        memcpy(out, p, n);
    }
    out[n] = '\0';
    return out;
}

static void push_with(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
    if (g_engine && g_engine->post) {
        g_engine->post("core", json, len, bytes, blen);
    }
}

static void push_json(const char *json, size_t len) {
    push_with(json, len, NULL, 0);
}

static void on_core_message(
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen,
    void *ctx) {
    (void)ctx;
    push_with(json, len, bytes, blen);
}

static void say_fatal(const char *reason) {
    char buf[256];
    int n = snprintf(buf, sizeof(buf), "{\"fatal\":\"%s\"}", reason);
    if (n > 0) {
        size_t len = (size_t)n < sizeof(buf) ? (size_t)n : sizeof(buf) - 1;
        push_json(buf, len);
    }
}

int64_t pion_mbc_start(
    const void *data_dir,
    int64_t data_dir_len,
    const void *cloud,
    int64_t cloud_len,
    int64_t beta) {
    if (!g_engine || !g_engine->start) {
        return 0;
    }
    char *dir = dup_slice(data_dir, data_dir_len);
    char *origin = dup_slice(cloud, cloud_len);
    if (!dir || !origin) {
        free(dir);
        free(origin);
        /* (said as a core's failure: `core_failed`, and the app's restart, take it from there) */
        say_fatal("out of memory");
        return 1;
    }
    const char *where = (*dir != '\0')
        ? dir
        : (g_engine->data_dir ? g_engine->data_dir() : NULL);
    if (where && *where) {
        g_engine->start(where, origin, (int)beta, on_core_message, NULL);
    } else {
        say_fatal("no place for the core's files");
    }
    free(dir);
    free(origin);
    return 1;
}

void pion_mbc_send(const void *json, int64_t json_len) {
    if (!g_engine || !g_engine->send) {
        return;
    }
    if (json_len < 0 || json == NULL) {
        json_len = 0;
    }
    g_engine->send(json ? (const char *)json : "", (size_t)json_len, NULL, 0);
}

void pion_mbc_send_bytes(
    const void *json,
    int64_t json_len,
    const void *bytes,
    int64_t bytes_len) {
    if (!g_engine || !g_engine->send) {
        return;
    }
    if (json_len < 0 || json == NULL) {
        json_len = 0;
    }
    if (bytes_len < 0 || bytes == NULL) {
        bytes_len = 0;
    }
    /* Bytes beside the message, none of them (an empty file shared or attached) included: never NULL, which every core
     * reads as no bytes at all (apple_core.mm's `has`, sf_engine_receive, core_pion.c), so the file would go without
     * its blob. A Pion `Bytes` of none has no data pointer. */
    static const uint8_t no_bytes = 0;
    g_engine->send(
        json ? (const char *)json : "",
        (size_t)json_len,
        bytes_len > 0 ? (const uint8_t *)bytes : &no_bytes,
        (size_t)bytes_len);
}

void pion_mbc_stop(void) {
    if (!g_engine) {
        return;
    }
    if (g_engine->stop) {
        g_engine->stop();
    }
    if (g_engine->post_drop) {
        g_engine->post_drop("core");
    }
}

/* The browser session's end where its answer cannot be allocated: said as its error, from the stack. */
static void on_auth_failed(void *ctx) {
    char buf[96];
    int n = snprintf(
        buf,
        sizeof buf,
        "{\"mbui_auth\":%" PRId64 ",\"error\":\"out of memory\"}",
        (int64_t)(intptr_t)ctx);
    if (n > 0 && (size_t)n < sizeof buf) {
        push_json(buf, (size_t)n);
    }
}

static void on_auth_done(const char *url, const char *error, void *ctx) {
    const char *text = url ? url : (error ? error : "the browser session ended");
    size_t n = strlen(text);
    if (n > (SIZE_MAX - 96) / 6) {
        on_auth_failed(ctx);
        return;
    }
    char *buf = (char *)malloc(n * 6 + 96);
    if (!buf) {
        on_auth_failed(ctx);
        return;
    }
    int hdr = snprintf(
        buf,
        64,
        "{\"mbui_auth\":%" PRId64 ",\"%s\":\"",
        (int64_t)(intptr_t)ctx,
        url ? "url" : "error");
    if (hdr < 0 || (size_t)hdr >= 64) {
        free(buf);
        on_auth_failed(ctx);
        return;
    }
    size_t o = (size_t)hdr;
    for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
        if (*p == '"' || *p == '\\') {
            buf[o++] = '\\';
            buf[o++] = (char)*p;
        } else if (*p < 0x20) {
            o += (size_t)snprintf(buf + o, 7, "\\u%04x", *p);
        } else {
            buf[o++] = (char)*p;
        }
    }
    buf[o++] = '"';
    buf[o++] = '}';
    push_json(buf, o);
    free(buf);
}

int64_t pion_mbc_has_web_auth(void) {
    return (g_engine && g_engine->web_auth) ? 1 : 0;
}

int64_t pion_mbc_web_auth(
    int64_t token,
    const void *url,
    int64_t url_len,
    const void *scheme,
    int64_t scheme_len) {
    if (!g_engine || !g_engine->web_auth) {
        return 0;
    }
    char *u = dup_slice(url, url_len);
    char *s = dup_slice(scheme, scheme_len);
    if (!u || !s) {
        /* (none opened: `browser_session` says false, as where this build has none) */
        free(u);
        free(s);
        return 0;
    }
    g_engine->web_auth(u, s, on_auth_done, (void *)(intptr_t)token);
    free(u);
    free(s);
    return 1;
}

int64_t pion_mbc_screen_ack(double call, double ts) {
    return (g_engine && g_engine->screen_ack) ? (int64_t)g_engine->screen_ack(call, ts) : 0;
}

int64_t pion_mbc_screen_input(double call, const void *json, int64_t json_len) {
    if (!g_engine || !g_engine->screen_input) {
        return 0;
    }
    if (json_len < 0 || json == NULL) {
        json_len = 0;
    }
    return g_engine->screen_input(call, json ? (const uint8_t *)json : NULL, (size_t)json_len) ? 1 : 0;
}

/* (malloc'd, the caller's to free; NULL when it cannot be allocated: `native.pion`'s `ffi_auth_scheme` takes the
 * app's own, stillfail) */
void *pion_mbc_auth_scheme(void) {
    const char *s = (g_engine && g_engine->auth_scheme) ? g_engine->auth_scheme() : NULL;
    if (!s || !*s) {
        s = "stillfail";
    }
    size_t n = strlen(s);
    char *out = (char *)malloc(n + 1);
    if (!out) {
        return NULL;
    }
    memcpy(out, s, n + 1);
    return out;
}

/* Consumes any cold-start OAuth callback URL buffered by the host (malloc'd UTF-8 C string, caller frees; NULL if none). */
void *pion_mbc_web_auth_take_pending(void) {
    if (!g_engine || !g_engine->web_auth_take_pending) {
        return NULL;
    }
    return g_engine->web_auth_take_pending();
}

#ifdef _WIN32
double pion_mbc_wall_ms(void) {
    FILETIME ft;
    GetSystemTimePreciseAsFileTime(&ft);
    uint64_t t = ((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
    return (double)(t - 116444736000000000ULL) / 10000.0;
}

double pion_mbc_now_ms(void) {
    static LARGE_INTEGER freq;
    LARGE_INTEGER t;
    if (!freq.QuadPart) {
        QueryPerformanceFrequency(&freq);
    }
    QueryPerformanceCounter(&t);
    return (double)t.QuadPart * 1000.0 / (double)freq.QuadPart;
}
#else
double pion_mbc_wall_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_REALTIME, &t);
    return (double)t.tv_sec * 1000.0 + (double)t.tv_nsec / 1e6;
}

double pion_mbc_now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec * 1000.0 + (double)t.tv_nsec / 1e6;
}
#endif
