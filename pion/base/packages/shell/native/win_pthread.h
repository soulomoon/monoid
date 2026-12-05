// The subset of POSIX threads and clocks that `shell_pion.c`, `core_pion.c`, `core_runtime_bridge.c` and `core_secure.h`
// use, over Win32 SRW locks, condition variables and one-time init, for MSVC-ABI builds
// (`clang --target=x86_64-pc-windows-msvc`, `cl`), whose C runtime has neither `<pthread.h>` nor
// `clock_gettime`. MinGW ships both and never includes this header.
//
// Semantics kept: default (non-recursive) mutexes, statically initializable mutexes, condition
// variables and once flags, and `pthread_cond_timedwait` on an absolute `CLOCK_MONOTONIC` deadline (the
// clock every caller sets with `pthread_condattr_setclock` outside Apple).
#ifndef WIN_PTHREAD_H
#define WIN_PTHREAD_H

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <errno.h>
#include <process.h>
#include <stdint.h>
#include <stdlib.h>
#include <time.h>

#ifndef ETIMEDOUT
#define ETIMEDOUT 138
#endif

#ifndef CLOCK_REALTIME
#define CLOCK_REALTIME 0
#endif
#ifndef CLOCK_MONOTONIC
#define CLOCK_MONOTONIC 1
#endif

#define clock_gettime win_clock_gettime // MinGW's <time.h> declares its own; keep this one private

static inline int win_clock_gettime(int clock_id, struct timespec *ts) {
    if (clock_id == CLOCK_MONOTONIC) {
        LARGE_INTEGER freq, now;
        QueryPerformanceFrequency(&freq); // fixed at boot, read from shared user data
        QueryPerformanceCounter(&now);
        ts->tv_sec = (time_t)(now.QuadPart / freq.QuadPart);
        ts->tv_nsec = (long)((now.QuadPart % freq.QuadPart) * 1000000000LL / freq.QuadPart);
        return 0;
    }
    return timespec_get(ts, TIME_UTC) == TIME_UTC ? 0 : -1;
}

typedef SRWLOCK pthread_mutex_t;
typedef CONDITION_VARIABLE pthread_cond_t;
typedef INIT_ONCE pthread_once_t;
typedef int pthread_condattr_t;
typedef struct {
    HANDLE handle; // NULL for `pthread_self()`
    DWORD id;
} pthread_t;

#define PTHREAD_MUTEX_INITIALIZER SRWLOCK_INIT
#define PTHREAD_COND_INITIALIZER CONDITION_VARIABLE_INIT
#define PTHREAD_ONCE_INIT INIT_ONCE_STATIC_INIT

static inline int pthread_mutex_lock(pthread_mutex_t *m) {
    AcquireSRWLockExclusive(m);
    return 0;
}

static inline int pthread_mutex_unlock(pthread_mutex_t *m) {
    ReleaseSRWLockExclusive(m);
    return 0;
}

static inline int pthread_condattr_init(pthread_condattr_t *a) {
    *a = 0;
    return 0;
}

static inline int pthread_condattr_setclock(pthread_condattr_t *a, int clock_id) {
    *a = clock_id;
    return clock_id == CLOCK_MONOTONIC ? 0 : EINVAL;
}

static inline int pthread_condattr_destroy(pthread_condattr_t *a) {
    (void)a;
    return 0;
}

static inline int pthread_cond_init(pthread_cond_t *c, const pthread_condattr_t *a) {
    (void)a;
    InitializeConditionVariable(c);
    return 0;
}

static inline int pthread_cond_wait(pthread_cond_t *c, pthread_mutex_t *m) {
    return SleepConditionVariableSRW(c, m, INFINITE, 0) ? 0 : EINVAL;
}

// `until` is an absolute `CLOCK_MONOTONIC` time.
// The kernel counts the wait in timer ticks, not on QPC, so SleepConditionVariableSRW can time out up
// to a tick before the deadline: wait again for what is left, and say ETIMEDOUT only once QPC is past it.
static inline int pthread_cond_timedwait(pthread_cond_t *c, pthread_mutex_t *m, const struct timespec *until) {
    for (;;) {
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        int64_t left_ns = ((int64_t)until->tv_sec - (int64_t)now.tv_sec) * 1000000000LL + (until->tv_nsec - now.tv_nsec);
        if (left_ns <= 0) {
            return ETIMEDOUT;
        }
        int64_t ms = (left_ns + 999999) / 1000000; // round up to whole milliseconds
        DWORD wait = ms >= (int64_t)INFINITE ? INFINITE - 1 : (DWORD)ms;
        if (SleepConditionVariableSRW(c, m, wait, 0)) {
            return 0;
        }
        if (GetLastError() != ERROR_TIMEOUT) {
            return EINVAL;
        }
    }
}

static inline int pthread_cond_signal(pthread_cond_t *c) {
    WakeConditionVariable(c);
    return 0;
}

static inline int pthread_cond_broadcast(pthread_cond_t *c) {
    WakeAllConditionVariable(c);
    return 0;
}

static BOOL CALLBACK win_pthread_once_run(PINIT_ONCE once, PVOID fn, PVOID *ctx) {
    (void)once;
    (void)ctx;
    ((void (*)(void))fn)();
    return TRUE;
}

static inline int pthread_once(pthread_once_t *once, void (*fn)(void)) {
    return InitOnceExecuteOnce(once, win_pthread_once_run, (PVOID)fn, NULL) ? 0 : EINVAL;
}

typedef struct {
    void *(*fn)(void *);
    void *arg;
} win_pthread_start_t;

static unsigned __stdcall win_pthread_trampoline(void *p) {
    win_pthread_start_t start = *(win_pthread_start_t *)p;
    free(p);
    (void)start.fn(start.arg);
    return 0;
}

static inline int pthread_create(pthread_t *t, const void *attr, void *(*fn)(void *), void *arg) {
    (void)attr;
    win_pthread_start_t *start = (win_pthread_start_t *)malloc(sizeof *start);
    if (start == NULL) {
        return EAGAIN;
    }
    start->fn = fn;
    start->arg = arg;
    unsigned id = 0;
    uintptr_t h = _beginthreadex(NULL, 0, win_pthread_trampoline, start, 0, &id);
    if (h == 0) {
        free(start);
        return EAGAIN;
    }
    t->handle = (HANDLE)h;
    t->id = (DWORD)id;
    return 0;
}

static inline int pthread_join(pthread_t t, void **ret) {
    if (ret != NULL) {
        *ret = NULL;
    }
    if (t.handle == NULL || WaitForSingleObject(t.handle, INFINITE) != WAIT_OBJECT_0) {
        return EINVAL;
    }
    CloseHandle(t.handle);
    return 0;
}

// The thread runs on; only its handle is let go (it is never joined).
static inline int pthread_detach(pthread_t t) {
    if (t.handle == NULL || !CloseHandle(t.handle)) {
        return EINVAL;
    }
    return 0;
}

static inline pthread_t pthread_self(void) {
    pthread_t t = {NULL, GetCurrentThreadId()};
    return t;
}

static inline int pthread_equal(pthread_t a, pthread_t b) {
    return a.id == b.id;
}

#endif
