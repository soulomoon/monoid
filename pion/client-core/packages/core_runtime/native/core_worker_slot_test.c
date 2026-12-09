// Standalone C unit test for `core_worker_slot.h` across sequential OS threads
// (simulating UI-thread `pion_enter_mt()` -> worker 1 lifecycle -> worker 2 restart).
// Build & run under `-Wall -Wextra -Werror`, `-fsanitize=address,undefined`, and `-fsanitize=thread`.

#include <assert.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Minimal mock `PionHeader` + RC runtime matching `pion_rt.h` (24-byte header).
typedef struct MockHeader {
    uint32_t owner_tid;
    uint32_t local_rc;
    _Atomic uint32_t shared_rc;
    uint16_t type_tag;
    uint16_t flags;
    void *drop_fn;
} MockHeader;

_Static_assert(sizeof(MockHeader) == 24, "MockHeader must match 24-byte PionHeader");

static _Atomic uint32_t g_next_tid = 2u;
static _Thread_local uint32_t t_tid = 0u;
static _Atomic int g_live_objs = 0;

uint64_t pion_cur_tid(void) {
    if (t_tid == 0u) {
        t_tid = atomic_fetch_add(&g_next_tid, 1u);
    }
    return (uint64_t)t_tid;
}

static void *mock_alloc(uint16_t flags) {
    MockHeader *h = (MockHeader *)calloc(1, sizeof(MockHeader) + 32);
    assert(h != NULL);
    h->owner_tid = (flags & 2u) ? 0u : (uint32_t)pion_cur_tid();
    h->local_rc = (flags & 2u) ? 0u : 1u;
    atomic_init(&h->shared_rc, 0u);
    h->flags = flags;
    if (!(flags & 2u)) {
        atomic_fetch_add(&g_live_objs, 1);
    }
    return (void *)(h + 1);
}

void pion_rc_inc(void *obj) {
    if (!obj) return;
    MockHeader *h = ((MockHeader *)obj) - 1;
    if (h->flags & 2u) return;
    uint32_t cur = (uint32_t)pion_cur_tid();
    assert(h->owner_tid == cur && "cross-thread RC inc on non-immortal worker root!");
    h->local_rc++;
}

void pion_rc_dec(void *obj) {
    if (!obj) return;
    MockHeader *h = ((MockHeader *)obj) - 1;
    if (h->flags & 2u) return;
    uint32_t cur = (uint32_t)pion_cur_tid();
    assert(h->owner_tid == cur && "cross-thread RC dec on non-immortal worker root!");
    assert(h->local_rc > 0u);
    if (--h->local_rc == 0u) {
        atomic_fetch_sub(&g_live_objs, 1);
        free(h);
    }
}

#include "core_worker_slot.h"

typedef struct WorkerArgs {
    void *sentinel;
    int64_t observed_tid;
} WorkerArgs;

static void *worker_thread_fn(void *arg) {
    WorkerArgs *wa = (WorkerArgs *)arg;
    assert(pion_core_worker_root_has() == 0);

    int64_t cur = pion_core_cur_tid();
    assert(cur >= 2);
    wa->observed_tid = cur;

    void *root = mock_alloc(0);
    void *set_slot = root;
    pion_core_worker_root_set_from(&set_slot);
    assert(pion_core_worker_root_has() == 1);
    assert(pion_core_slot_owner_tid(&set_slot) == cur);
    assert(pion_core_slot_is_frozen(&set_slot) == 0);

    // Release local creation ref; C slot holds the sole strong ref now.
    pion_rc_dec(root);

    // Read back into a 1-slot local transfer array seeded with the immortal sentinel.
    void *read_slot = wa->sentinel;
    assert(pion_core_worker_root_read_into(&read_slot) == 1);
    assert(read_slot == root);
    assert(pion_core_slot_owner_tid(&read_slot) == cur);
    assert(pion_core_slot_is_frozen(&read_slot) == 0);
    pion_rc_dec(read_slot);

    // Idempotent replace & teardown on the same worker thread.
    void *again_slot = root;
    pion_core_worker_root_set_from(&again_slot);
    pion_core_worker_root_clear();
    assert(pion_core_worker_root_has() == 0);

    // Reading after clear must return 0 and leave the sentinel untouched.
    void *after_slot = wa->sentinel;
    assert(pion_core_worker_root_read_into(&after_slot) == 0);
    assert(after_slot == wa->sentinel);
    return NULL;
}

int main(void) {
    // Thread A (main/UI thread) creates the immortal sentinel.
    void *sentinel = mock_alloc(3u /* FROZEN | IMMORTAL */);
    assert(pion_core_worker_root_has() == 0);

    WorkerArgs w1 = { .sentinel = sentinel, .observed_tid = 0 };
    WorkerArgs w2 = { .sentinel = sentinel, .observed_tid = 0 };
    pthread_t t1, t2;

    assert(pthread_create(&t1, NULL, worker_thread_fn, &w1) == 0);
    assert(pthread_join(t1, NULL) == 0);
    assert(atomic_load(&g_live_objs) == 0);

    // Restart on a second distinct OS pthread: must get a new tid and stay unfrozen with 0 cross-thread RC.
    assert(pthread_create(&t2, NULL, worker_thread_fn, &w2) == 0);
    assert(pthread_join(t2, NULL) == 0);
    assert(w2.observed_tid != w1.observed_tid);
    assert(atomic_load(&g_live_objs) == 0);

    free(((MockHeader *)sentinel) - 1);
    printf("core_worker_slot_test: OK (w1_tid=%lld, w2_tid=%lld)\n",
           (long long)w1.observed_tid, (long long)w2.observed_tid);
    return 0;
}
