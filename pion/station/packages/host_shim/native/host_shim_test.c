// Standalone C11 unit & adversarial concurrency test for station_host.c.
// Deterministic synchronization only (zero sleeps).
// Verified under plain -Wall -Wextra -Werror, -fsanitize=address,undefined, and -fsanitize=thread.

#if !defined(_WIN32) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L
#endif

#include "station_host.h"
#include "job_memory_fence.h"

#include <assert.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef void (*sf_complete)(
    void *ctx,
    uint64_t id,
    const uint8_t *json,
    size_t json_len,
    const uint8_t *error,
    size_t error_len,
    const uint8_t *bytes,
    size_t bytes_len,
    uint8_t has_bytes);

typedef struct stub_shell {
    sf_complete complete;
    void *ctx;
} stub_shell_t;

typedef struct async_req {
    sf_complete complete;
    void *ctx;
    uint64_t id;
    int is_fail;
    uint8_t *json;
    size_t json_len;
    uint8_t *bytes;
    size_t bytes_len;
    uint8_t has_bytes;
} async_req_t;

static pthread_mutex_t g_stub_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_stub_done = PTHREAD_COND_INITIALIZER;
static int g_stub_inflight = 0;
static sf_complete g_last_complete = NULL;
static void *g_last_ctx = NULL;
static atomic_int g_stop_count = 0;
static uint64_t held_ids[3];
static int held_count;

static void stub_wait_all_workers_done(void) {
    pthread_mutex_lock(&g_stub_mu);
    while (g_stub_inflight > 0) {
        pthread_cond_wait(&g_stub_done, &g_stub_mu);
    }
    pthread_mutex_unlock(&g_stub_mu);
}

static void *async_complete_worker(void *arg) {
    async_req_t *r = (async_req_t *)arg;
    if (r->is_fail) {
        static const char msg[] = "boom";
        r->complete(r->ctx, r->id, NULL, 0, (const uint8_t *)msg, sizeof(msg) - 1, NULL, 0, 0);
    } else {
        r->complete(r->ctx, r->id, r->json, r->json_len, NULL, 0, r->bytes, r->bytes_len, r->has_bytes);
    }
    free(r->json);
    free(r->bytes);
    free(r);

    pthread_mutex_lock(&g_stub_mu);
    g_stub_inflight -= 1;
    if (g_stub_inflight == 0) {
        pthread_cond_broadcast(&g_stub_done);
    }
    pthread_mutex_unlock(&g_stub_mu);
    return NULL;
}

void *sf_shell_start(const char *data_dir, sf_complete complete, void *ctx) {
    if (data_dir == NULL || strcmp(data_dir, "FAIL") == 0) {
        return NULL;
    }
    stub_shell_t *sh = (stub_shell_t *)malloc(sizeof(*sh));
    assert(sh != NULL);
    sh->complete = complete;
    sh->ctx = ctx;
    pthread_mutex_lock(&g_stub_mu);
    g_last_complete = complete;
    g_last_ctx = ctx;
    pthread_mutex_unlock(&g_stub_mu);
    return sh;
}

void sf_shell_stop(void *shell) {
    atomic_fetch_add(&g_stop_count, 1);
    free(shell);
}

void sf_shell_call(
    const void *shell,
    uint64_t id,
    const char *op,
    const uint8_t *json,
    size_t json_len,
    const uint8_t *bytes,
    size_t bytes_len,
    uint8_t has_bytes) {
    const stub_shell_t *sh = (const stub_shell_t *)shell;
    if (strcmp(op, "hold") == 0) {
        pthread_mutex_lock(&g_stub_mu);
        assert(held_count < 3);
        held_ids[held_count++] = id;
        pthread_cond_broadcast(&g_stub_done);
        pthread_mutex_unlock(&g_stub_mu);
        return;
    }
    async_req_t *r = (async_req_t *)calloc(1, sizeof(*r));
    assert(r != NULL);
    r->complete = sh->complete;
    r->ctx = sh->ctx;
    r->id = id;
    r->is_fail = (strcmp(op, "fail") == 0);
    r->json_len = json_len;
    if (json_len > 0 && json != NULL) {
        r->json = (uint8_t *)malloc(json_len);
        assert(r->json != NULL);
        memcpy(r->json, json, json_len);
    }
    r->bytes_len = bytes_len;
    r->has_bytes = has_bytes;
    if (has_bytes && bytes_len > 0 && bytes != NULL) {
        r->bytes = (uint8_t *)malloc(bytes_len);
        assert(r->bytes != NULL);
        memcpy(r->bytes, bytes, bytes_len);
    }

    pthread_mutex_lock(&g_stub_mu);
    g_stub_inflight += 1;
    pthread_mutex_unlock(&g_stub_mu);

    // Deliver completion on a real foreign thread to exercise TSan concurrency with sth_stop().
    pthread_t t;
    assert(pthread_create(&t, NULL, async_complete_worker, r) == 0);
    pthread_detach(t);
}

uint8_t *sf_shell_call_sync(
    const void *shell,
    const char *op,
    const uint8_t *json,
    size_t json_len,
    size_t *out_len) {
    (void)shell;
    (void)json;
    (void)json_len;
    char buf[128];
    int n = snprintf(buf, sizeof(buf), "{\"value\":{\"op\":\"%s\"}}", op);
    uint8_t *out = (uint8_t *)malloc((size_t)n);
    assert(out != NULL);
    memcpy(out, buf, (size_t)n);
    *out_len = (size_t)n;
    return out;
}

void sf_free(uint8_t *ptr, size_t len) {
    (void)len;
    free(ptr);
}

static uint64_t read_u64_le(const uint8_t *p) {
    uint64_t v = 0;
    for (int i = 0; i < 8; i++) {
        v |= ((uint64_t)p[i]) << (8 * i);
    }
    return v;
}

static int contains_bytes(const uint8_t *hay, size_t hay_len, const char *needle) {
    size_t nlen = strlen(needle);
    if (nlen == 0 || hay == NULL || hay_len < nlen) {
        return 0;
    }
    for (size_t i = 0; i + nlen <= hay_len; i++) {
        if (memcmp(hay + i, needle, nlen) == 0) {
            return 1;
        }
    }
    return 0;
}

typedef struct bp_args {
    atomic_int pushed_chunks;
    atomic_int finished;
    size_t chunk_size;
    int chunks;
} bp_args_t;

static void *stdin_producer(void *arg) {
    bp_args_t *a = (bp_args_t *)arg;
    uint8_t *buf = (uint8_t *)malloc(a->chunk_size);
    assert(buf != NULL);
    memset(buf, 0x41, a->chunk_size);
    for (int i = 0; i < a->chunks; i++) {
        sth_push_stdin_chunk(buf, a->chunk_size);
        atomic_fetch_add(&a->pushed_chunks, 1);
    }
    sth_push_stdin_eof();
    atomic_store(&a->finished, 1);
    free(buf);
    return NULL;
}

static void test_stdin_backpressure_strict_cap(void) {
    // Use an oversized chunk (12 KiB) against an 8 KiB cap to prove slicing keeps peak <= cap
    // and producer deterministically blocks in cond_wait until consumer drains.
    const size_t limit = 8192;
    sth_set_stdin_limit_for_test(limit);

    bp_args_t args;
    atomic_init(&args.pushed_chunks, 0);
    atomic_init(&args.finished, 0);
    args.chunk_size = 12288; // larger than limit
    args.chunks = 4;

    pthread_t prod;
    assert(pthread_create(&prod, NULL, stdin_producer, &args) == 0);

    // Deterministic condvar wait with bounded timeout: guarantees producer is blocked on backpressure.
    assert(sth_wait_for_stdin_blocked_for_test(5000) == 1);
    assert(atomic_load(&args.finished) == 0);
    assert(atomic_load(&args.pushed_chunks) < args.chunks);
    assert(sth_stdin_queued_peak_for_test() <= limit);

    size_t total = 0;
    int saw_eof = 0;
    while (!saw_eof) {
        int64_t n = 0;
        uint8_t *ev = (uint8_t *)sth_wait(2000, &n);
        assert(ev != NULL && n >= 9);
        if (ev[0] == STH_EV_STDIN_DATA) {
            total += (size_t)(n - 9);
        } else if (ev[0] == STH_EV_STDIN_EOF) {
            saw_eof = 1;
        }
        sth_free(ev);
    }
    pthread_join(prod, NULL);
    assert(atomic_load(&args.finished) == 1);
    assert(total == args.chunk_size * (size_t)args.chunks);
    assert(sth_stdin_queued_peak_for_test() <= limit);
    sth_set_stdin_limit_for_test(STH_STDIN_MOST);
}

static void test_sth_stop_preserves_stdin_and_eof(void) {
    assert(sth_start("/tmp/fake-shell-preserve", 0) == 1);
    const char line[] = "{\"id\":7,\"op\":\"echo\"}\n";
    sth_push_stdin_chunk((const uint8_t *)line, sizeof(line) - 1);
    sth_push_stdin_eof();

    // Stopping shell MUST NOT drop queued stdin data or EOF.
    sth_stop();
    assert(sth_shell_active() == 0);

    int64_t n1 = 0;
    uint8_t *ev1 = (uint8_t *)sth_wait(1000, &n1);
    assert(ev1 != NULL && n1 == (int64_t)(9 + sizeof(line) - 1));
    assert(ev1[0] == STH_EV_STDIN_DATA);
    assert(memcmp(ev1 + 9, line, sizeof(line) - 1) == 0);
    sth_free(ev1);

    int64_t n2 = 0;
    uint8_t *ev2 = (uint8_t *)sth_wait(1000, &n2);
    assert(ev2 != NULL && n2 == 9);
    assert(ev2[0] == STH_EV_STDIN_EOF);
    sth_free(ev2);
}

typedef struct wake_waiter {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int done;
    void *ev;
    int64_t len;
} wake_waiter_t;

static void *indefinite_waiter_thread(void *arg) {
    wake_waiter_t *w = (wake_waiter_t *)arg;
    int64_t len = -1;
    void *ev = sth_wait(-1, &len);
    pthread_mutex_lock(&w->mu);
    w->ev = ev;
    w->len = len;
    w->done = 1;
    pthread_cond_signal(&w->cv);
    pthread_mutex_unlock(&w->mu);
    return NULL;
}

static void test_sth_stop_wakes_indefinite_wait_on_empty_queue(void) {
    assert(sth_start("/tmp/fake-shell-wake", 0) == 1);
    wake_waiter_t w;
    memset(&w, 0, sizeof(w));
    w.len = -1;
    assert(pthread_mutex_init(&w.mu, NULL) == 0);
    assert(pthread_cond_init(&w.cv, NULL) == 0);

    pthread_t waiter;
    assert(pthread_create(&waiter, NULL, indefinite_waiter_thread, &w) == 0);

    // Wait deterministically until waiter is inside sth_wait(-1), then stop shell.
    assert(sth_wait_for_queue_waiter_for_test(5000) == 1);
    sth_stop();

    // Bounded 5000ms wait: a regression that drops stop-wake fails by assertion instead of hanging.
    pthread_mutex_lock(&w.mu);
    struct timespec dl;
    clock_gettime(CLOCK_REALTIME, &dl);
    dl.tv_sec += 5;
    while (!w.done) {
        if (pthread_cond_timedwait(&w.cv, &w.mu, &dl) != 0) {
            break;
        }
    }
    int finished = w.done;
    void *ev = w.ev;
    int64_t len = w.len;
    pthread_mutex_unlock(&w.mu);

    assert(finished == 1);
    pthread_join(waiter, NULL);
    pthread_cond_destroy(&w.cv);
    pthread_mutex_destroy(&w.mu);
    assert(ev == NULL && len == 0);
}

static void test_shell_lifecycle_and_foreign_thread_race(void) {
    assert(sth_start("FAIL", 0) == 0);
    assert(sth_shell_active() == 0);

    assert(sth_start("/tmp/fake-shell", 0) == 1);
    assert(sth_shell_active() == 1);
    pthread_mutex_lock(&g_stub_mu);
    sf_complete old_complete = g_last_complete;
    void *old_ctx = g_last_ctx;
    pthread_mutex_unlock(&g_stub_mu);

    // Sync call (length-bounded check, never calling strstr on non-NUL-terminated buffer).
    int64_t slen = 0;
    uint8_t *sres = (uint8_t *)sth_shell_sync("ping", (const uint8_t *)"{}", 2, &slen);
    assert(sres != NULL && slen > 0);
    assert(contains_bytes(sres, (size_t)slen, "\"ping\""));
    sth_free(sres);

    // Async call completed by a real foreign thread.
    const uint8_t payload[4] = { 1, 2, 3, 4 };
    sth_shell_call(42, "echo", (const uint8_t *)"{\"ok\":true}", 11, payload, 4, 1);
    int64_t elen = 0;
    uint8_t *ev = (uint8_t *)sth_wait(2000, &elen);
    assert(ev != NULL && elen > 9);
    assert(ev[0] == STH_EV_SHELL_DONE);
    assert(read_u64_le(ev + 1) == 42);
    uint64_t err_len = read_u64_le(ev + 9);
    uint64_t json_len = read_u64_le(ev + 9 + 8 + err_len);
    assert(err_len == 0);
    assert(json_len == 11);
    assert(ev[9 + 8 + err_len + 8 + json_len] == 1);
    assert(memcmp(ev + 9 + 8 + err_len + 8 + json_len + 1, payload, 4) == 0);
    sth_free(ev);

    // Stop and restart; late completion from old generation must be dropped.
    sth_stop();
    assert(sth_shell_active() == 0);
    assert(atomic_load(&g_stop_count) >= 1);

    assert(sth_start("/tmp/fake-shell-2", 0) == 1);
    old_complete(old_ctx, 99, (const uint8_t *)"{}", 2, NULL, 0, NULL, 0, 0);
    int64_t stale_len = 0;
    void *stale = sth_wait(0, &stale_len);
    assert(stale == NULL && stale_len == 0);

    // Stress concurrent foreign-thread completions racing with sth_stop() under TSan.
    for (int round = 0; round < 16; round++) {
        for (int k = 0; k < 4; k++) {
            sth_shell_call((int64_t)(round * 10 + k), "echo", (const uint8_t *)"{}", 2, NULL, 0, 0);
        }
        sth_stop();
        assert(sth_start("/tmp/fake-shell-race", 0) == 1);
    }
    sth_stop();
    // Deterministically wait for every foreign completion worker to exit (zero sleeps).
    stub_wait_all_workers_done();
}

typedef struct reply {
    uint8_t *frame;
    int64_t len;
} reply_t;

static void *direct_worker(void *arg) {
    reply_t *r = arg;
    r->len = -1;
    r->frame = sth_shell_call_wait("hold", NULL, 0, NULL, 0, 0, &r->len);
    return NULL;
}

static void test_private_replies(void) {
    pthread_t workers[3];
    reply_t replies[3];
    assert(sth_start("/tmp/fake-shell", 0) == 1);
    sf_complete complete = g_last_complete;
    void *ctx = g_last_ctx;
    for (int i = 0; i < 3; ++i) {
        assert(pthread_create(&workers[i], NULL, direct_worker, &replies[i]) == 0);
        pthread_mutex_lock(&g_stub_mu);
        while (held_count <= i) pthread_cond_wait(&g_stub_done, &g_stub_mu);
        pthread_mutex_unlock(&g_stub_mu);
    }

    // The actor and the workers all have calls out. Answer the workers
    // out of order. Neither a system wake nor the actor's reply may move.
    sth_push_sys(1, NULL, 0);
    sth_shell_call(1, "echo", (const uint8_t *)"{}", 2, NULL, 0, 0);
    complete(ctx, held_ids[1], NULL, 0, (const uint8_t *)"error", 5, NULL, 0, 0);
    complete(ctx, held_ids[0], (const uint8_t *)"{}", 2, NULL, 0, NULL, 0, 1);
    for (int i = 0; i < 2; ++i) {
        pthread_join(workers[i], NULL);
        uint8_t *ev = replies[i].frame;
        assert(ev && replies[i].len == (i ? 31 : 28));
        assert(ev[0] == STH_EV_SHELL_DONE && read_u64_le(ev + 1) == held_ids[i]);
        if (i) {
            assert(read_u64_le(ev + 9) == 5 && memcmp(ev + 17, "error", 5) == 0);
        } else {
            assert(read_u64_le(ev + 9) == 0 && read_u64_le(ev + 17) == 2 && ev[27] == 1);
        }
        sth_free(ev);
    }
    int64_t len = 0;
    uint8_t *ev = sth_wait(0, &len);
    assert(ev && ev[0] == STH_EV_SYS && read_u64_le(ev + 1) == 1);
    sth_free(ev);
    stub_wait_all_workers_done();
    ev = sth_wait(0, &len);
    assert(ev && ev[0] == STH_EV_SHELL_DONE && read_u64_le(ev + 1) == 1);
    sth_free(ev);
    // A duplicate from the same generation has no owner. The actor never sees it.
    complete(ctx, held_ids[1], NULL, 0, NULL, 0, NULL, 0, 0);
    assert(sth_wait(0, &len) == NULL);

    // The third call has no reply. Stop must wake it and discard its late callback.
    sth_stop();
    pthread_join(workers[2], NULL);
    assert(!replies[2].frame && replies[2].len == 0);
    assert(sth_shell_call_wait("hold", NULL, 0, NULL, 0, 0, &len) == NULL && len == 0);
    assert(sth_start("/tmp/fake-shell", 0) == 1);
    complete(ctx, held_ids[2], NULL, 0, NULL, 0, NULL, 0, 0);
    assert(sth_wait(0, &len) == NULL);
    sth_stop();
}

static void *sys_worker(void *arg) {
    uint64_t base = (uint64_t)(uintptr_t)arg;
    for (uint64_t i = 0; i < 64; i++) {
        uint8_t b[16];
        memset(b, (int)(i & 0xff), sizeof(b));
        if (i % 2 == 0) {
            sth_push_sys(base + i, b, sizeof(b));
        } else {
            sth_push_sys_bounded(base + i, b, sizeof(b));
        }
    }
    return NULL;
}

static void test_mt_sys_queue(void) {
    pthread_t th[4];
    for (int i = 0; i < 4; i++) {
        assert(pthread_create(&th[i], NULL, sys_worker, (void *)(uintptr_t)((i + 1) * 1000)) == 0);
    }
    int received = 0;
    while (received < 4 * 64) {
        int64_t n = 0;
        uint8_t *ev = (uint8_t *)sth_wait(2000, &n);
        assert(ev != NULL && n == 9 + 16);
        assert(ev[0] == STH_EV_SYS);
        sth_free(ev);
        received += 1;
    }
    for (int i = 0; i < 4; i++) {
        pthread_join(th[i], NULL);
    }
}

static int64_t g_test_clock = 0;
static int64_t test_clock(void) { return g_test_clock; }

// Each event says when the host had it (`sth_last_event_at_ms`, its enqueue), never when it was taken.
static void test_event_enqueue_time(void) {
    uint8_t b[4] = {1, 2, 3, 4};
    sth_set_event_clock_for_test(test_clock);
    g_test_clock = 1000;
    sth_push_sys(7001, b, sizeof(b));
    g_test_clock = 1200;
    sth_push_sys(7002, b, sizeof(b));
    g_test_clock = 5000;
    int64_t n = 0;
    uint8_t *ev = (uint8_t *)sth_wait(1000, &n);
    assert(ev != NULL && ev[0] == STH_EV_SYS);
    assert(sth_last_event_at_ms() == 1000);
    sth_free(ev);
    ev = (uint8_t *)sth_wait(1000, &n);
    assert(ev != NULL && ev[0] == STH_EV_SYS);
    assert(sth_last_event_at_ms() == 1200 && sth_last_event_at_ms() < g_test_clock);
    sth_free(ev);
    sth_set_event_clock_for_test(NULL);
}

static void test_process_utils(void) {
    assert(sth_pid() > 0);
    int64_t t0 = sth_now_ms();
    int64_t t1 = sth_now_ms();
    assert(t1 >= t0);
    assert(sth_wall_ms() > 1700000000000LL);
    assert(sth_rss_bytes() > 0);
    assert(sth_open_fd_count() >= 3);
    assert(sth_open_thread_count() >= 1);

    int64_t alen = 0;
    void *args = sth_args(&alen);
    assert(args != NULL && alen > 0);
    sth_free(args);

    int64_t blen = 0;
    uint8_t *info = (uint8_t *)sth_build_info(&blen);
    assert(info != NULL && blen > 0);
    assert(contains_bytes(info, (size_t)blen, "stillfail-pion "));
    sth_free(info);
}

static void test_read_file_slice(void) {
    char path[256];
    snprintf(path, sizeof(path), "/tmp/sth_slice_test_%d.bin", (int)sth_pid());
    FILE *f = fopen(path, "wb");
    assert(f != NULL);
    const char payload[] = "0123456789abcdef";
    assert(fwrite(payload, 1, 16, f) == 16);
    fclose(f);

    // Whole file (length < 0).
    int64_t n = -99;
    uint8_t *b = (uint8_t *)sth_read_file_slice(path, 0, -1, &n);
    assert(b != NULL && n == 16 && memcmp(b, payload, 16) == 0);
    sth_free(b);

    // Sub-slice in middle.
    b = (uint8_t *)sth_read_file_slice(path, 4, 6, &n);
    assert(b != NULL && n == 6 && memcmp(b, "456789", 6) == 0);
    sth_free(b);

    // Slice clamping past EOF.
    b = (uint8_t *)sth_read_file_slice(path, 12, 100, &n);
    assert(b != NULL && n == 4 && memcmp(b, "cdef", 4) == 0);
    sth_free(b);

    // Offset at/past EOF returns non-NULL empty slice.
    b = (uint8_t *)sth_read_file_slice(path, 16, 10, &n);
    assert(b != NULL && n == 0);
    sth_free(b);
    b = (uint8_t *)sth_read_file_slice(path, 999, -1, &n);
    assert(b != NULL && n == 0);
    sth_free(b);

    // Zero length returns non-NULL empty slice.
    b = (uint8_t *)sth_read_file_slice(path, 2, 0, &n);
    assert(b != NULL && n == 0);
    sth_free(b);

    // Negative offset -> fallback (-2).
    b = (uint8_t *)sth_read_file_slice(path, -1, 4, &n);
    assert(b == NULL && n == -2);

    // Directory -> fallback (-2) on POSIX.
    b = (uint8_t *)sth_read_file_slice("/tmp", 0, 16, &n);
    assert(b == NULL && n == -2);

    unlink(path);

    // Missing file -> -1.
    b = (uint8_t *)sth_read_file_slice(path, 0, 16, &n);
    assert(b == NULL && n == -1);
}

static void test_sha256_hex(void) {
    char hex[65];
    sth_sha256_hex((const uint8_t *)"abc", 3, hex);
    if (strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") != 0) { fprintf(stderr, "sha256(abc) = %s\n", hex); abort(); }
    static const struct { int64_t n; const char *want; } cases[] = {
        {0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"},
        {1, "084fed08b978af4d7d196a7446a86b58009e636b611db16211b65a9aadff29c5"},
        {55, "e7313d333c272e639f790978283f9eb392e843d0f29b7016828bb1daa4aac70b"},
        {56, "4324d65f3c103567f5589c710bc08f8523f929a9272e3af36fc968e52abc6c27"},
        {63, "81c80242132f230c3bd41b3e63bbcff16107339549214a99614ff26664625055"},
        {64, "39e3d7b6b5d075d37d053ad89b24b41bef4f3c29760c84447cab3f3be1882241"},
        {65, "aacca6ff74fdbb296d165a45cecfa04e5127bc008770fbbdd48006f2d2fae95e"},
        {119, "9ce7368e4daf32341631b492e80359dc9f594b48453cd0dd5bf0b19279cc177e"},
        {120, "7836b787757e95e58b3ca5aec90b1b004e8deba1e50e9675af9cabf1a13a04b5"},
        {128, "d2742f1f4ac6bb7ca2b239ee18402ba8b3f9f8e652d2a72973c2b9ba11c08cf6"},
        {1000000, "1dc6622e2b0d38fe9e646130ff9014746cfa84d65e17c919e2834277d318c78a"},
    };
    uint8_t *buf = (uint8_t *)malloc(1000000);
    if (buf == NULL) { abort(); }
    for (int64_t i = 0; i < 1000000; i++) { buf[i] = (uint8_t)((i * 7 + 3) & 0xff); }
    for (size_t c = 0; c < sizeof(cases) / sizeof(cases[0]); c++) {
        sth_sha256_hex(buf, cases[c].n, hex);
        if (strcmp(hex, cases[c].want) != 0) { fprintf(stderr, "sha256 of %lld bytes = %s\n", (long long)cases[c].n, hex); abort(); }
    }
    free(buf);
}

// Shell completions in the side lane's range wait there alone: one waiting on the main queue never sees them, and
// one waiting on the side never sees another's; closing the lane hands what it held to the main queue in order.
static void test_side_lane(void) {
    assert(sth_start("/tmp/fake-shell-side", 0) == 1);
    sth_set_side_range(-1000, -1);
    sth_shell_call(-5, "echo", (const uint8_t *)"{}", 2, NULL, 0, 0);
    sth_shell_call(7, "echo", (const uint8_t *)"{}", 2, NULL, 0, 0);
    int64_t len = 0;
    uint8_t *side = (uint8_t *)sth_wait_side(2000, &len);
    assert(side != NULL && side[0] == STH_EV_SHELL_DONE);
    assert((int64_t)read_u64_le(side + 1) == -5);
    sth_free(side);
    uint8_t *main_ev = (uint8_t *)sth_wait(2000, &len);
    assert(main_ev != NULL && read_u64_le(main_ev + 1) == 7);
    sth_free(main_ev);
    assert(sth_wait(0, &len) == NULL);
    assert(sth_wait_side(0, &len) == NULL);
    // (held in the side lane as it closes: moved to the main queue)
    sth_shell_call(-6, "echo", (const uint8_t *)"{}", 2, NULL, 0, 0);
    stub_wait_all_workers_done();
    sth_set_side_range(1, 0);
    uint8_t *moved = (uint8_t *)sth_wait(2000, &len);
    assert(moved != NULL && (int64_t)read_u64_le(moved + 1) == -6);
    sth_free(moved);
    assert(sth_wait_side(0, &len) == NULL);
    sth_stop();
    stub_wait_all_workers_done();
}

// The same cases as the Node station's runner (station/native/runner/src/job_memory.rs tests): both engines fence a
// job alike.
static void test_job_memory_limit(void) {
    const uint64_t MIB = (uint64_t)1 << 20, GIB = (uint64_t)1 << 30;
    char buf[32];
    assert(sf_job_memory_limit(64 * GIB, NULL) == 48 * GIB);
    assert(sf_job_memory_limit(32 * GIB, NULL) == 24 * GIB);
    assert(sf_job_memory_limit(16 * GIB, NULL) == 12 * GIB);
    assert(sf_job_memory_limit(8 * GIB, NULL) == 4 * GIB);
    assert(sf_job_memory_limit(6 * GIB, NULL) == 2 * GIB);
    assert(sf_job_memory_limit(4 * GIB, NULL) == GIB);
    assert(sf_job_memory_limit(3 * GIB, NULL) == GIB);
    assert(sf_job_memory_limit(2 * GIB, NULL) == GIB);
    assert(sf_job_memory_limit(1536 * MIB, NULL) == 768 * MIB);
    assert(sf_job_memory_limit(512 * MIB, NULL) == 512 * MIB);
    assert(sf_job_memory_limit(0, NULL) == 0);
    assert(sf_job_memory_limit(0, "123") == 0);
    assert(sf_job_memory_limit(16 * GIB, "0") == 0);
    assert(sf_job_memory_limit(16 * GIB, " 0 ") == 0);
    assert(sf_job_memory_limit(16 * GIB, "1073741824") == GIB);
    assert(sf_job_memory_limit(16 * GIB, "+1073741824") == GIB);
    snprintf(buf, sizeof(buf), "%llu", (unsigned long long)(14 * GIB));
    assert(sf_job_memory_limit(16 * GIB, buf) == 14 * GIB);
    snprintf(buf, sizeof(buf), "%llu", (unsigned long long)(64 * GIB));
    assert(sf_job_memory_limit(16 * GIB, buf) == 15 * GIB);
    assert(sf_job_memory_limit(16 * GIB, "18446744073709551615") == 15 * GIB);
    snprintf(buf, sizeof(buf), "%llu", (unsigned long long)(4 * GIB));
    assert(sf_job_memory_limit(GIB, buf) == 512 * MIB);
    const char *not_numbers[] = { "", "  ", "-1", "1.5", "12GiB", "18446744073709551616", "0x10", "+", "?" };
    for (size_t i = 0; i < sizeof(not_numbers) / sizeof(*not_numbers); i++)
        assert(sf_job_memory_limit(16 * GIB, not_numbers[i]) == 12 * GIB);
    // Never less for more asked: a small machine's default stands above its memory less 1 GiB.
    snprintf(buf, sizeof(buf), "%llu", (unsigned long long)(2 * GIB));
    assert(sf_job_memory_limit(1536 * MIB, buf) == 768 * MIB);
    snprintf(buf, sizeof(buf), "%llu", (unsigned long long)(600 * MIB));
    assert(sf_job_memory_limit(1536 * MIB, buf) == 600 * MIB);
    snprintf(buf, sizeof(buf), "%llu", (unsigned long long)(4 * GIB));
    assert(sf_job_memory_limit(2 * GIB, buf) == GIB);

    // The variable as a child's environment block has it (station_sys.c's `sts_proc_spawn` with an explicit env).
    char out[SF_JOB_MEMORY_ENV_CAP];
    assert(sf_job_memory_env_in(L"PATH=C:\\bin\0" L"STILLFAIL_JOB_MEMORY_LIMIT_BYTES=0\0", out) != NULL);
    assert(strcmp(out, "0") == 0);
    assert(sf_job_memory_limit(16 * GIB, sf_job_memory_env_in(L"STILLFAIL_JOB_MEMORY_LIMIT_BYTES=0\0", out)) == 0);
    assert(sf_job_memory_limit(16 * GIB, sf_job_memory_env_in(L"=C:=C:\\\0Stillfail_Job_Memory_Limit_Bytes=1073741824\0", out)) == GIB);
    // Not there, or only a longer or shorter name: the default.
    assert(sf_job_memory_env_in(L"PATH=x\0", out) == NULL);
    assert(sf_job_memory_env_in(L"STILLFAIL_JOB_MEMORY_LIMIT_BYTES_X=0\0STILLFAIL_JOB_MEMORY_LIMIT=0\0", out) == NULL);
    assert(sf_job_memory_env_in(L"\0", out) == NULL);
    assert(sf_job_memory_env_in(NULL, out) == NULL);
    assert(sf_job_memory_limit(16 * GIB, sf_job_memory_env_in(L"PATH=x\0", out)) == 12 * GIB);
    // What is not ASCII, or too long, is no number.
    assert(sf_job_memory_limit(16 * GIB, sf_job_memory_env_in(L"STILLFAIL_JOB_MEMORY_LIMIT_BYTES=\x4e00\0", out)) == 12 * GIB);
    assert(sf_job_memory_limit(16 * GIB, sf_job_memory_env_in(
        L"STILLFAIL_JOB_MEMORY_LIMIT_BYTES=0000000000000000000000000000000000000000000000000000000000000001\0", out)) == 12 * GIB);
}

int main(void) {
    test_job_memory_limit();
    test_stdin_backpressure_strict_cap();
    test_sth_stop_preserves_stdin_and_eof();
    test_sth_stop_wakes_indefinite_wait_on_empty_queue();
    test_shell_lifecycle_and_foreign_thread_race();
    test_private_replies();
    test_side_lane();
    test_mt_sys_queue();
    test_event_enqueue_time();
    test_process_utils();
    sth_disable_thp();
    sth_malloc_trim();
    test_read_file_slice();
    test_sha256_hex();
    printf("host_shim_test: ALL PASSED\n");
    return 0;
}
