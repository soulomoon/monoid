// Checks `win_pthread.h` on an MSVC-ABI build (`clang --target=x86_64-pc-windows-msvc`):
//   clang -O2 -Wall -Wextra -Werror win_pthread_test.c -o win_pthread_test.exe && win_pthread_test.exe
// Mutual exclusion under contention, signal/broadcast hand-offs, a timed wait that never ends before its deadline
// and ends on a signal before it, one-time init run once across threads, thread identity, and a detached thread.
#include "win_pthread.h"

#include <stdio.h>

#define THREADS 8
#define ROUNDS 100000

#define CHECK(cond)                                                    \
    do {                                                               \
        if (!(cond)) {                                                 \
            fprintf(stderr, "win_pthread_test: %s:%d: %s\n", __FILE__, __LINE__, #cond); \
            exit(1);                                                   \
        }                                                              \
    } while (0)

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cond = PTHREAD_COND_INITIALIZER;
static pthread_once_t g_once = PTHREAD_ONCE_INIT;
static long g_count = 0;
static long g_once_runs = 0;
static int g_go = 0;
static int g_ready = 0;

static int64_t mono_ns(void) {
    struct timespec t;
    CHECK(clock_gettime(CLOCK_MONOTONIC, &t) == 0);
    return (int64_t)t.tv_sec * 1000000000LL + t.tv_nsec;
}

static void once_body(void) {
    g_once_runs += 1; // unsynchronized on purpose: a second run would be a lost or extra count
}

static void *worker(void *arg) {
    (void)arg;
    CHECK(pthread_once(&g_once, once_body) == 0);
    pthread_mutex_lock(&g_lock);
    g_ready += 1;
    pthread_cond_broadcast(&g_cond);
    while (!g_go) {
        pthread_cond_wait(&g_cond, &g_lock);
    }
    pthread_mutex_unlock(&g_lock);
    for (int i = 0; i < ROUNDS; i++) {
        pthread_mutex_lock(&g_lock);
        g_count += 1;
        pthread_mutex_unlock(&g_lock);
    }
    return NULL;
}

static void *detached(void *arg) {
    (void)arg;
    pthread_mutex_lock(&g_lock);
    g_go = 3;
    pthread_cond_broadcast(&g_cond);
    pthread_mutex_unlock(&g_lock);
    return NULL;
}

static pthread_t g_main;
static pthread_t g_signaller_self;

static void *signaller(void *arg) {
    (void)arg;
    g_signaller_self = pthread_self();
    pthread_mutex_lock(&g_lock);
    g_go = 2;
    pthread_cond_signal(&g_cond);
    pthread_mutex_unlock(&g_lock);
    return NULL;
}

int main(void) {
    g_main = pthread_self();
    CHECK(pthread_equal(g_main, pthread_self()));

    // Every worker parks on the condition until one broadcast lets all of them go, then they contend for the lock.
    pthread_t t[THREADS];
    for (int i = 0; i < THREADS; i++) {
        CHECK(pthread_create(&t[i], NULL, worker, NULL) == 0);
    }
    pthread_mutex_lock(&g_lock);
    while (g_ready < THREADS) {
        pthread_cond_wait(&g_cond, &g_lock);
    }
    g_go = 1;
    pthread_cond_broadcast(&g_cond);
    pthread_mutex_unlock(&g_lock);
    for (int i = 0; i < THREADS; i++) {
        CHECK(!pthread_equal(t[i], g_main));
        CHECK(pthread_join(t[i], NULL) == 0);
    }
    CHECK(g_count == (long)THREADS * ROUNDS);
    CHECK(g_once_runs == 1);

    // A timed wait nobody signals ends at its deadline, never before it.
    pthread_cond_t quiet;
    pthread_condattr_t attr;
    CHECK(pthread_condattr_init(&attr) == 0);
    CHECK(pthread_condattr_setclock(&attr, CLOCK_MONOTONIC) == 0);
    CHECK(pthread_cond_init(&quiet, &attr) == 0);
    CHECK(pthread_condattr_destroy(&attr) == 0);
    int64_t start = mono_ns();
    int64_t until_ns = start + 30 * 1000000LL;
    struct timespec until = {(time_t)(until_ns / 1000000000LL), (long)(until_ns % 1000000000LL)};
    pthread_mutex_lock(&g_lock);
    int rc = 0;
    while (rc != ETIMEDOUT) {
        rc = pthread_cond_timedwait(&quiet, &g_lock, &until);
        CHECK(rc == 0 || rc == ETIMEDOUT);
    }
    pthread_mutex_unlock(&g_lock);
    CHECK(mono_ns() >= until_ns);
    // A deadline already past returns at once.
    pthread_mutex_lock(&g_lock);
    CHECK(pthread_cond_timedwait(&quiet, &g_lock, &until) == ETIMEDOUT);
    pthread_mutex_unlock(&g_lock);

    // A timed wait with a far deadline ends on the signal that changes what it waits for.
    int64_t later_ns = mono_ns() + 3600LL * 1000000000LL;
    struct timespec later = {(time_t)(later_ns / 1000000000LL), (long)(later_ns % 1000000000LL)};
    pthread_t s;
    pthread_mutex_lock(&g_lock);
    CHECK(pthread_create(&s, NULL, signaller, NULL) == 0);
    while (g_go != 2) {
        CHECK(pthread_cond_timedwait(&g_cond, &g_lock, &later) == 0);
    }
    pthread_mutex_unlock(&g_lock);
    CHECK(pthread_join(s, NULL) == 0);
    CHECK(pthread_equal(g_signaller_self, s));
    CHECK(mono_ns() < later_ns);

    // A detached thread runs on and is never joined.
    pthread_t d;
    pthread_mutex_lock(&g_lock);
    CHECK(pthread_create(&d, NULL, detached, NULL) == 0);
    CHECK(pthread_detach(d) == 0);
    while (g_go != 3) {
        pthread_cond_wait(&g_cond, &g_lock);
    }
    pthread_mutex_unlock(&g_lock);

    // The realtime clock reads the calendar (after 2020-01-01).
    struct timespec wall;
    CHECK(clock_gettime(CLOCK_REALTIME, &wall) == 0);
    CHECK(wall.tv_sec > 1577836800);

    printf("win_pthread_test: OK (%d threads x %d locked increments, timed waits, once)\n", THREADS, ROUNDS);
    return 0;
}
