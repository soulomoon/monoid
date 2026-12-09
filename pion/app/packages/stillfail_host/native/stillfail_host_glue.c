/* Native host glue for the pure-Pion still.fail UI (`stillfail_host`, and `stillfail_host_ts` with `-DSTILLFAIL_CORE_TS`).
 *
 * Bridges:
 *   - `pion_enter_mt()` on the main thread BEFORE `mb_core_start()` spawns the
 *     Pion core's worker thread (only when `!defined(STILLFAIL_CORE_TS)`: under
 *     `STILLFAIL_CORE_TS` the core runs in Hermes/C++ and only calls pure-C
 *     `mb_post`, so only the UI thread executes Pion code; leaving `pion_mt_flag`
 *     at 0 keeps inline RC and inline slab alloc/free fast paths enabled).
 *   - `pion/app/packages/core` (`pion_core_engine.h`) -> the core `apps/mbui/src/host/core_api.h` names:
 *       - default (`STILLFAIL_CORE=pion`, zero Hermes): `pion/client-core`
 *         (`core_runtime` + `core_pion.c` + `shell_pion.c` + Rust `libstillfail_shell`), `pion_mbc_attach_pion_core`;
 *       - `STILLFAIL_CORE_TS` (`STILLFAIL_CORE=ts`): whatever core the app links against `core_api.h` alone
 *         (`client/core-ts` in Hermes: `apps/mbui/src/host/{apple_core.mm,linux_core.c,win_core.c,android_core.c}`),
 *         `pion_mbc_attach_core_api`, bound as `apps/mbui/src/sfcore/{apple,linux,win,android}_engine.c` bind it
 *         (that core's own data directory, and its screen calls except on Linux, whose core has none).
 *       - `STILLFAIL_CORE_DUAL` (`STILLFAIL_CORE=dual`, Android alone): both, the one this process runs chosen once
 *         (`stillfail_host_android.c`, `pion/app/native/core_mode_switch.h`) and every call bound to its dispatch;
 *         Pion's MT mode only where it runs the Pion core.
 *   - `invar/packages/host` (`mb_post`, `mb_post_drop`, and routed media/auth hooks).
 *   - `host_tell` reports: `stillfail_reports_{apple.m,win.c,android.c}` (Linux has none, as `apps/mbui`).
 */
#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <sys/stat.h>
#include <unistd.h>
#endif

#ifdef __APPLE__
#include <TargetConditionals.h>
#endif

#include "pion_core_engine.h"

#if !defined(STILLFAIL_CORE_TS)
/* Exported by `libpionrt.a` (`runtime/pion_rt.h`). */
extern void pion_enter_mt(void);
#endif

/* Exported by `pion/app/packages/stillfail/native/pion_stillfail_stub.c`. */
typedef int64_t (*pion_stillfail_tell_fn)(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
typedef char *(*pion_stillfail_detail_fn)(
    const void *what,
    int64_t what_len);
extern void pion_stillfail_set_core_linked(int64_t linked);
extern void pion_stillfail_set_tell_fn(pion_stillfail_tell_fn fn);
extern void pion_stillfail_set_detail_fn(pion_stillfail_detail_fn fn);

#if defined(__linux__) && !defined(__ANDROID__)
extern void mb_host_update_mark_ready(void);
static int64_t pion_sf_linux_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m) {
    (void)a; (void)a_len; (void)b; (void)b_len; (void)n; (void)m;
    if (what && what_len == 10 && memcmp(what, "boot_ready", 10) == 0) {
        mb_host_update_mark_ready();
        return 1;
    }
    return 0;
}
#endif

/* Exported by `invar/packages/host` (`native/post_api.h`). */
extern void mb_post(
    const char *channel,
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen);
extern void mb_post_drop(const char *channel);

#if defined(__APPLE__) || defined(_WIN32) || defined(__ANDROID__)
extern int mb_stream_route_take(
    uint64_t route,
    int kind,
    int key,
    uint64_t seq,
    uint64_t ts,
    const uint8_t *bytes,
    size_t len);
extern void mb_stream_route_acks(int (*ack)(double route, double ts));
extern void mb_stream_route_acks_wait(int (*ack)(double route, double ts, uint32_t wait_us));
#endif
/* `stillfail_station_win.c` / `stillfail_station_linux.c` (pure-UTF-8 `local_station` / `local_station_act`). */
#if defined(_WIN32)
extern void stillfail_host_station_win_init(void);
#endif
#if defined(__linux__) && !defined(__ANDROID__)
extern void stillfail_host_station_linux_init(void);
#endif

#if defined(STILLFAIL_CORE_TS) && !defined(__APPLE__)
/* The `core_api.h` core's own place for its files (`linux_core.c` / `win_core.c` / `android_core.c`: the
 * `engine->data_dir` of `apps/mbui/src/core/core_client.h`), so a person's data is where `apps/mbui` kept it. */
extern const char *mb_core_data_dir(void);
#endif

#if defined(_WIN32)
/* `stillfail_reports_win.c` (pure-UTF-8 `host_tell`). */
extern int64_t pion_sf_win_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
/* (its latest pending crash's and hang's details for Cloud Trace: `host_detail`) */
extern char *pion_sf_win_detail(const void *what, int64_t what_len);
#elif defined(__ANDROID__)
/* `stillfail_reports_android.c` (pure-UTF-8 `host_tell`). */
extern int64_t pion_sf_android_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
#endif

#if defined(__APPLE__)
extern const char *stillfail_host_apple_data_dir(void);
extern void stillfail_host_apple_init_env(void);
#if !TARGET_OS_IPHONE
/* `stillfail_station_apple.m` (pure-UTF-8 `local_station` / `local_station_act`). */
extern void stillfail_host_station_apple_init(void);
/* `stillfail_move_applications_mac.m`: prompt to move into /Applications before starting core/window. */
extern void stillfail_host_mac_maybe_move_to_applications(void);
#endif
/* `stillfail_reports_apple.m` (pure-UTF-8 `host_tell`). */
extern int64_t pion_sf_apple_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
extern char *pion_sf_apple_detail(const void *what, int64_t what_len);
#if TARGET_OS_IPHONE && !defined(STILLFAIL_CORE_TS)
/* `stillfail_host_pushed_apple.m`: the app's `mb_core_start` / `mb_core_stop`, taking the core a silent push started
 * (`mb_core_pushed`), as `client/hermes-host/apple_core.mm` takes it. */
extern void stillfail_host_ios_core_start(
    const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx);
extern void stillfail_host_ios_core_stop(void);
#endif
#if TARGET_OS_IPHONE
extern void stillfail_host_apple_web_auth(
    const char *url,
    const char *scheme,
    pion_mbc_auth_done_fn done,
    void *ctx);
#endif
#elif defined(__ANDROID__)
extern void mb_host_web_auth(
    const char *url,
    const char *scheme,
    pion_mbc_auth_done_fn done,
    void *ctx);
extern const char *mb_host_app_scheme(void);
extern char *mb_host_web_auth_take_pending(void);
#if defined(STILLFAIL_CORE_DUAL)
/* `stillfail_host_android.c`: the core this process runs (chosen once), and every `core_api.h` call to it. */
extern void stillfail_host_android_init(void);
extern int stillfail_host_android_runs_pion(void);
extern const char *stillfail_host_android_core_data_dir(void);
extern void stillfail_host_android_core_start(
    const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx);
extern void stillfail_host_android_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen);
extern void stillfail_host_android_core_stop(void);
extern int stillfail_host_android_screen_ack(double call, double ts);
extern int stillfail_host_android_screen_ack_wait(double call, double ts, uint32_t wait_us);
extern int stillfail_host_android_screen_input(double call, const uint8_t *json, size_t len);
extern void stillfail_host_android_route_media(mb_core_media_fn take);
extern int64_t stillfail_host_android_dual_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
extern char *stillfail_host_android_dual_detail(const void *what, int64_t what_len);
#elif !defined(STILLFAIL_CORE_TS)
/* `stillfail_host_android.c`: binds CoreHost for Keystore + shell DNS and resolves CoreHost.dataDir(). */
extern void stillfail_host_android_init(void);
extern const char *stillfail_host_android_data_dir(void);
/* `stillfail_host_android.c`: the app's `mb_core_start` / `mb_core_stop`, taking the core a push or the app's start
 * (`CoreHost.startAlone`) started ahead, as `client/hermes-host/android_core.c` takes it. */
extern void stillfail_host_android_core_start(
    const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx);
extern void stillfail_host_android_core_stop(void);
#endif
#endif

#if !defined(__APPLE__) && !defined(_WIN32) && !defined(__ANDROID__) && !defined(STILLFAIL_CORE_TS)
#include "../../../../client-core/packages/core_runtime/native/core_data_dir.h"

static void host_mkdir_p(const char *path) {
    if (!path || !*path) {
        return;
    }
    size_t len = strlen(path);
    char *buf = (char *)malloc(len + 1);
    if (!buf) {
        return;
    }
    memcpy(buf, path, len + 1);
    for (char *p = buf + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            (void)mkdir(buf, 0700);
            *p = '/';
        }
    }
    (void)mkdir(buf, 0700);
    free(buf);
}

/* Linux and other POSIX desktops: where `apps/mbui/src/host/linux_core.c` keeps the TypeScript core's files
 * (`$MBUI_CORE_DATA`, else `<user data dir>/fail.still.mbui/core`: `core_data_dir.h`), so this core opens the accounts,
 * databases and keyring items the app kept. */
static const char *host_posix_data_dir(void) {
    static char *cached = NULL;
    if (cached != NULL) {
        return cached;
    }
    char buf[4096];
    if (pion_core_posix_data_dir(buf, sizeof(buf)) != 0 && buf[0] == '\0') {
        return NULL;
    }
    host_mkdir_p(buf);
    size_t n = strlen(buf);
    cached = (char *)malloc(n + 1);
    if (cached != NULL) {
        memcpy(cached, buf, n + 1);
    }
    return cached;
}

#endif

#if !defined(__APPLE__) && !defined(_WIN32) && !defined(__ANDROID__)
static void host_posix_init_env(void) {
    const char *l = getenv("LC_ALL");
    if (!l || !*l) {
        l = getenv("LC_MESSAGES");
    }
    if (!l || !*l) {
        l = getenv("LANG");
    }
    if (l && *l && strcmp(l, "C") != 0 && strcmp(l, "POSIX") != 0) {
        char tag[32];
        size_t n = 0;
        for (; l[n] && l[n] != '.' && l[n] != '@' && n + 1 < sizeof(tag); n++) {
            tag[n] = (l[n] == '_') ? '-' : l[n];
        }
        tag[n] = '\0';
        if (n > 0) {
            (void)setenv("MBUI_LOCALE", tag, 0);
        }
    }
    char host[256];
    if (gethostname(host, sizeof(host)) == 0) {
        host[sizeof(host) - 1] = '\0';
        if (host[0] != '\0') {
            (void)setenv("MBUI_DEVICE_NAME", host, 0);
        }
    }
}
#endif

#if defined(_WIN32) && !defined(STILLFAIL_CORE_TS)
#include <shlobj.h>
#include "stillfail_host_win_dir.h"

/* invar's Windows host (`win_life.h`): the app's identity and its own environment (its resources' RCDATA MBUI_ENV
 * over the process's), as `client/hermes-host/win_core.c` reads them. */
extern const wchar_t *mb_win_app_id(void);
extern const wchar_t *mb_win_app_name(void);
extern const wchar_t *mb_win_env(const wchar_t *name);

/* UTF-8 of a wide string, malloc'd (NULL for NULL or one that does not convert). */
static char *host_win_utf8(const wchar_t *w) {
    if (!w) {
        return NULL;
    }
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (n <= 0) {
        return NULL;
    }
    char *s = (char *)malloc((size_t)n);
    if (s && WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL) != n) {
        free(s);
        s = NULL;
    }
    return s;
}

/* FOLDERID_RoamingAppData and FOLDERID_LocalAppData (knownfolders.h), said here so the link needs no uuid.lib. */
static const KNOWNFOLDERID host_win_roaming = {0x3eb685db, 0x65f9, 0x4cf6, {0xa0, 0x3a, 0xe3, 0xef, 0x65, 0x72, 0x9f, 0x3d}};
static const KNOWNFOLDERID host_win_local = {0xf1b32785, 0x6fba, 0x4fcf, {0x9d, 0x55, 0x7b, 0x8e, 0x7f, 0x15, 0x70, 0x91}};

static char *host_win_known_folder(const KNOWNFOLDERID *id) {
    PWSTR path = NULL;
    if (SHGetKnownFolderPath(id, 0, NULL, &path) != S_OK) {
        if (path) {
            CoTaskMemFree(path);
        }
        return NULL;
    }
    char *s = host_win_utf8(path);
    CoTaskMemFree(path);
    return s;
}

/* `client/hermes-host/win_core.c` `mb_core_data_dir`'s place (`stillfail_host_win_dir.h`), made with its parents,
 * kept once asked. */
static const char *host_win_data_dir(void) {
    static char *cached = NULL;
    if (cached != NULL) {
        return cached;
    }
    char *core_data = host_win_utf8(_wgetenv(L"MBUI_CORE_DATA"));
    char *own = host_win_utf8(mb_win_env(L"MBUI_OWN"));
    char *name = host_win_utf8(mb_win_app_name());
    char *id = host_win_utf8(mb_win_app_id());
    char *roaming = host_win_known_folder(&host_win_roaming);
    char *local = host_win_known_folder(&host_win_local);
    sf_win_dir_parts parts = {core_data, own, name, id, roaming, local};
    char buf[4096];
    int ok = sf_win_core_dir(&parts, buf, sizeof(buf)) == 0;
    free(core_data);
    free(own);
    free(name);
    free(id);
    free(roaming);
    free(local);
    if (!ok) {
        return NULL;
    }
    int wn = MultiByteToWideChar(CP_UTF8, 0, buf, -1, NULL, 0);
    if (wn > 0) {
        wchar_t *w = (wchar_t *)malloc((size_t)wn * sizeof(wchar_t));
        if (w && MultiByteToWideChar(CP_UTF8, 0, buf, -1, w, wn) == wn) {
            (void)SHCreateDirectoryExW(NULL, w, NULL);
        }
        free(w);
    }
    size_t n = strlen(buf);
    cached = (char *)malloc(n + 1);
    if (cached != NULL) {
        memcpy(cached, buf, n + 1);
    }
    return cached;
}
#endif

#if defined(_WIN32)
static void host_win_init_env(void) {
    WCHAR name[256];
    DWORD n = 256;
    if (!_wgetenv(L"MBUI_DEVICE_NAME") &&
        GetComputerNameExW(ComputerNamePhysicalDnsHostname, name, &n) && n > 0) {
        (void)_wputenv_s(L"MBUI_DEVICE_NAME", name);
    }
}
#endif

static const char *stillfail_host_data_dir(void) {
#if defined(STILLFAIL_CORE_DUAL)
    return stillfail_host_android_core_data_dir();
#elif defined(__APPLE__)
    return stillfail_host_apple_data_dir();
#elif defined(STILLFAIL_CORE_TS)
    return mb_core_data_dir();
#elif defined(__ANDROID__)
    return stillfail_host_android_data_dir();
#elif defined(_WIN32)
    return host_win_data_dir();
#else
    return host_posix_data_dir();
#endif
}

#if defined(__GNUC__) || defined(__clang__)
/* Run before `main()` (single-threaded, before any `pion_pkg_*_init_consts()` or `host::install()`):
 * populate default `MBUI_LOCALE` / `MBUI_DEVICE_NAME` / `MBUI_DEVICE_MODEL` with zero `setenv` race.
 * Startup `MBUI_READONLY` / `MBUI_CALL_LOG` / `MBUI_CORE_DUMP` reads are handled natively by
 * `invar/packages/hostapi` (`startup_default_host()` -> `halt::get_env`). */
__attribute__((constructor)) static void stillfail_host_pre_init(void) {
#if defined(__APPLE__)
    stillfail_host_apple_init_env();
#elif defined(_WIN32)
    host_win_init_env();
#elif !defined(__ANDROID__)
    host_posix_init_env();
#endif
}
#endif

void pion_stillfail_host_attach(void) {
#if defined(__APPLE__) && !TARGET_OS_IPHONE
    /* Prompt to move into /Applications before entering MT mode, starting the core, or opening the window. */
    stillfail_host_mac_maybe_move_to_applications();
#endif
#if defined(STILLFAIL_CORE_DUAL)
    /* (the core chosen as the app started: invar_main. Over Hermes, Pion stays single-threaded, as `ts` keeps it) */
    stillfail_host_android_init();
    if (stillfail_host_android_runs_pion()) {
        pion_enter_mt();
    }
#elif !defined(STILLFAIL_CORE_TS)
    /* Must run on main thread before `mb_core_start()` spawns the Pion core's worker thread.
     * Under `STILLFAIL_CORE_TS` the Hermes core never executes Pion code (its worker only calls
     * pure-C `mb_post`, and any future Pion `spawn` calls `pion_enter_mt()` automatically), so
     * staying single-threaded preserves inline RC and slab fast paths. */
    pion_enter_mt();
#endif

#if !defined(__GNUC__) && !defined(__clang__)
    /* Plain MSVC lacks `__attribute__((constructor))`: fallback init before starting the core thread. */
#if defined(_WIN32)
    host_win_init_env();
#endif
#endif

#if defined(__APPLE__) && TARGET_OS_IPHONE
#define SF_HOST_WEB_AUTH stillfail_host_apple_web_auth
#define SF_HOST_AUTH_SCHEME NULL
#elif defined(__ANDROID__)
#define SF_HOST_WEB_AUTH mb_host_web_auth
#define SF_HOST_AUTH_SCHEME mb_host_app_scheme
#else
#define SF_HOST_WEB_AUTH NULL
#define SF_HOST_AUTH_SCHEME NULL
#endif
#if defined(STILLFAIL_CORE_DUAL)
    /* (the Pion core's driver bound as it was chosen: stillfail_host_android.c's host_android_pion_core_ready) */
    pion_mbc_attach_core_api(
        stillfail_host_data_dir,
        mb_post,
        mb_post_drop,
        SF_HOST_WEB_AUTH,
        SF_HOST_AUTH_SCHEME,
        stillfail_host_android_screen_ack,
        stillfail_host_android_screen_input);
    g_pion_core_api_engine.start = stillfail_host_android_core_start;
    g_pion_core_api_engine.send = stillfail_host_android_core_send;
    g_pion_core_api_engine.stop = stillfail_host_android_core_stop;
#elif !defined(STILLFAIL_CORE_TS)
#if defined(__ANDROID__)
    /* Bind `dev.mbui.CoreHost` on the UI/GL thread before `mb_core_start()` spawns the core worker:
     * runs `CoreHost.<clinit>`, registers Keystore access (`pion_core_secure_android_use`), and
     * initializes `libstillfail_shell.so`'s Android DNS resolver with the Application Context. */
    stillfail_host_android_init();
#endif
    pion_mbc_attach_pion_core(stillfail_host_data_dir, mb_post, mb_post_drop, SF_HOST_WEB_AUTH, SF_HOST_AUTH_SCHEME);
#if defined(__ANDROID__)
    g_pion_core_api_engine.start = stillfail_host_android_core_start;
    g_pion_core_api_engine.stop = stillfail_host_android_core_stop;
#elif defined(__APPLE__) && TARGET_OS_IPHONE
    g_pion_core_api_engine.start = stillfail_host_ios_core_start;
    g_pion_core_api_engine.stop = stillfail_host_ios_core_stop;
#endif
#elif defined(__APPLE__) || defined(_WIN32) || defined(__ANDROID__)
    pion_mbc_attach_core_api(
        stillfail_host_data_dir,
        mb_post,
        mb_post_drop,
        SF_HOST_WEB_AUTH,
        SF_HOST_AUTH_SCHEME,
        mb_core_screen_ack,
        mb_core_screen_input);
#else
    /* Linux's `core_api.h` core (`linux_core.c`) has no screen calls: the app asks the core (`linux_engine.c`). */
    pion_mbc_attach_core_api(stillfail_host_data_dir, mb_post, mb_post_drop, NULL, NULL, NULL, NULL);
#endif
#undef SF_HOST_WEB_AUTH
#undef SF_HOST_AUTH_SCHEME
#if defined(__ANDROID__)
    g_pion_core_api_engine.web_auth_take_pending = mb_host_web_auth_take_pending;
#endif

    pion_stillfail_set_core_linked(1);

#if defined(__APPLE__)
    pion_stillfail_set_tell_fn(pion_sf_apple_tell);
    pion_stillfail_set_detail_fn(pion_sf_apple_detail);
#if !TARGET_OS_IPHONE
    stillfail_host_station_apple_init();
#endif
#elif defined(__linux__) && !defined(__ANDROID__)
    pion_stillfail_set_tell_fn(pion_sf_linux_tell);
    stillfail_host_station_linux_init();
#elif defined(_WIN32)
    pion_stillfail_set_tell_fn(pion_sf_win_tell);
    pion_stillfail_set_detail_fn(pion_sf_win_detail);
    stillfail_host_station_win_init();
#elif defined(STILLFAIL_CORE_DUAL)
    pion_stillfail_set_tell_fn(stillfail_host_android_dual_tell);
    pion_stillfail_set_detail_fn(stillfail_host_android_dual_detail);
#elif defined(__ANDROID__)
    pion_stillfail_set_tell_fn(pion_sf_android_tell);
#endif

#if defined(STILLFAIL_CORE_DUAL)
    stillfail_host_android_route_media(mb_stream_route_take);
    mb_stream_route_acks(stillfail_host_android_screen_ack);
    mb_stream_route_acks_wait(stillfail_host_android_screen_ack_wait);
#elif defined(__APPLE__) || defined(_WIN32) || defined(__ANDROID__)
    mb_core_route_media(mb_stream_route_take);
    mb_stream_route_acks(mb_core_screen_ack);
    mb_stream_route_acks_wait(mb_core_screen_ack_wait);
#endif
}
