/* Native link hooks for `pion/app/packages/stillfail`.
 * Defaults `core_linked()` to 0 and `host_tell()` to no-op `0` for headless tests;
 * `stillfail_host` registers real native implementations via `pion_stillfail_set_core_linked(1)`
 * and `pion_stillfail_set_tell_fn(...)` before `run_app()`.
 */
#include <stddef.h>
#include <stdint.h>
#ifndef _MSC_VER
#include <stdatomic.h>
#endif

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

#ifndef _MSC_VER
static _Atomic int64_t g_core_linked = 0;
static _Atomic uintptr_t g_tell_fn = 0;
static _Atomic uintptr_t g_detail_fn = 0;
#else
static volatile int64_t g_core_linked = 0;
static volatile uintptr_t g_tell_fn = 0;
static volatile uintptr_t g_detail_fn = 0;
#endif

void pion_stillfail_set_core_linked(int64_t linked) {
#ifndef _MSC_VER
    atomic_store_explicit(&g_core_linked, linked != 0 ? 1 : 0, memory_order_release);
#else
    g_core_linked = linked != 0 ? 1 : 0;
#endif
}

void pion_stillfail_set_tell_fn(pion_stillfail_tell_fn fn) {
#ifndef _MSC_VER
    atomic_store_explicit(&g_tell_fn, (uintptr_t)fn, memory_order_release);
#else
    g_tell_fn = (uintptr_t)fn;
#endif
}

void pion_stillfail_set_detail_fn(pion_stillfail_detail_fn fn) {
#ifndef _MSC_VER
    atomic_store_explicit(&g_detail_fn, (uintptr_t)fn, memory_order_release);
#else
    g_detail_fn = (uintptr_t)fn;
#endif
}

int64_t pion_stillfail_core_linked(void) {
#ifndef _MSC_VER
    return atomic_load_explicit(&g_core_linked, memory_order_acquire);
#else
    return g_core_linked;
#endif
}

int64_t pion_stillfail_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m) {
#ifndef _MSC_VER
    pion_stillfail_tell_fn fn = (pion_stillfail_tell_fn)atomic_load_explicit(&g_tell_fn, memory_order_acquire);
#else
    pion_stillfail_tell_fn fn = (pion_stillfail_tell_fn)g_tell_fn;
#endif
    if (fn != NULL) {
        return fn(what, what_len, a, a_len, b, b_len, n, m);
    }
    return 0;
}

char *pion_stillfail_detail(const void *what, int64_t what_len) {
#ifndef _MSC_VER
    pion_stillfail_detail_fn fn = (pion_stillfail_detail_fn)atomic_load_explicit(&g_detail_fn, memory_order_acquire);
#else
    pion_stillfail_detail_fn fn = (pion_stillfail_detail_fn)g_detail_fn;
#endif
    if (fn != NULL) {
        return fn(what, what_len);
    }
    return NULL;
}
