#ifndef PION_CORE_WORKER_SLOT_H
#define PION_CORE_WORKER_SLOT_H

#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

extern void pion_rc_inc(void *obj);
extern void pion_rc_dec(void *obj);
extern uint64_t pion_cur_tid(void);

// Single active Core worker thread slot holding the worker-owned `WorkerRoot`
// directly in C instead of an immortal (`owner_tid == 0`) top-level Pion Array/Map,
// so `pion_adopt` never deep-freezes the live `RuntimeSession` / `ClientCore` heap
// in MT mode. Strictly created, accessed, and cleared on the active Core worker thread
// (with acquire/release ordering across worker stop -> next worker start handoffs).
static void * _Atomic g_pion_worker_root = NULL;

int32_t pion_core_worker_root_has(void) {
    return atomic_load_explicit(&g_pion_worker_root, memory_order_acquire) != NULL ? 1 : 0;
}

static void pion_core_worker_root_set_raw(void *root) {
    void *old = atomic_load_explicit(&g_pion_worker_root, memory_order_acquire);
    if (root == old) {
        return;
    }
    if (root != NULL) {
        pion_rc_inc(root);
    }
    atomic_store_explicit(&g_pion_worker_root, root, memory_order_release);
    if (old != NULL) {
        pion_rc_dec(old);
    }
}

void pion_core_worker_root_set_from(const void *slot_ptr) {
    if (slot_ptr == NULL) {
        pion_core_worker_root_set_raw(NULL);
        return;
    }
    void *root = NULL;
    memcpy(&root, slot_ptr, sizeof(root));
    pion_core_worker_root_set_raw(root);
}

int32_t pion_core_worker_root_read_into(void *slot_ptr) {
    if (slot_ptr == NULL) {
        return 0;
    }
    void *cur = atomic_load_explicit(&g_pion_worker_root, memory_order_acquire);
    if (cur == NULL) {
        return 0;
    }
    void *old = NULL;
    memcpy(&old, slot_ptr, sizeof(old));
    if (cur == old) {
        return 1;
    }
    pion_rc_inc(cur);
    memcpy(slot_ptr, &cur, sizeof(cur));
    if (old != NULL) {
        pion_rc_dec(old);
    }
    return 1;
}

void pion_core_worker_root_clear(void) {
    pion_core_worker_root_set_raw(NULL);
}

// Read-only `PionHeader` inspection helpers for deterministic ownership / non-poisoning tests.
// `PionHeader` layout (24 bytes preceding payload): offset 0 = `uint32_t owner_tid`, offset 14 = `uint16_t flags`.
int64_t pion_core_slot_owner_tid(const void *slot_ptr) {
    if (slot_ptr == NULL) {
        return -1;
    }
    void *obj = NULL;
    memcpy(&obj, slot_ptr, sizeof(obj));
    if (obj == NULL) {
        return -1;
    }
    uint32_t tid = 0;
    memcpy(&tid, (const uint8_t *)obj - 24, sizeof(tid));
    return (int64_t)tid;
}

int32_t pion_core_slot_is_frozen(const void *slot_ptr) {
    if (slot_ptr == NULL) {
        return 0;
    }
    void *obj = NULL;
    memcpy(&obj, slot_ptr, sizeof(obj));
    if (obj == NULL) {
        return 0;
    }
    uint16_t flags = 0;
    memcpy(&flags, (const uint8_t *)obj - 10, sizeof(flags));
    return (flags & 1u) != 0u ? 1 : 0;
}

int64_t pion_core_cur_tid(void) {
    return (int64_t)pion_cur_tid();
}

#endif
