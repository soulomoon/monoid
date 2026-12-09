#include "pion_rt.h"

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#if defined(__APPLE__)
#include <mach/mach.h>
#else
#include <unistd.h>
#endif

enum { workers = 256, slots = 256, mib = 1024 * 1024 };
static void *batches[workers][slots];
static unsigned batch;

static int64_t rss_bytes(void) {
#if defined(__APPLE__)
    mach_task_basic_info_data_t info;
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) != KERN_SUCCESS)
        return -1;
    return (int64_t)info.resident_size;
#else
    FILE *f = fopen("/proc/self/statm", "r");
    if (!f) return -1;
    long size, resident;
    int read = fscanf(f, "%ld %ld", &size, &resident);
    fclose(f);
    return read == 2 ? (int64_t)resident * sysconf(_SC_PAGESIZE) : -1;
#endif
}

static void allocate_batch(void *env) {
    (void)env;
    for (unsigned i = 0; i < slots; ++i) {
        // Each slot occupies 1 KiB. pion_alloc writes the payload so its pages become resident.
        void *p = pion_alloc(1024 - sizeof(PionHeader), PION_TAG_STRUCT, NULL);
        pion_rc_freeze(p);
        batches[batch][i] = p;
    }
}

static void release_batches(void *env) {
    (void)env;
    // The consumer also allocates from a slab, as a Station worker does.
    void *token = pion_alloc(8, PION_TAG_STRUCT, NULL);
    for (unsigned r = 0; r < workers; ++r)
        for (unsigned i = 0; i < slots; ++i)
            pion_rc_dec(batches[r][i]);
    pion_rc_dec(token);
}

static void on_thread(void (*work)(void *)) {
    void *scope = pion_scope_begin();
    pion_scope_spawn(scope, work, NULL);
    pion_scope_end(scope);
}

int main(void) {
    int64_t before = rss_bytes();
    // Keep the output of each joined worker alive until all workers have exited.
    // Otherwise the old allocator can reuse the preceding worker's freed slots.
    for (batch = 0; batch < workers; ++batch)
        on_thread(allocate_batch);
    int64_t live = rss_bytes();
    // The last worker frees those objects. Its exit hands their slabs to the shared pool without unmapping
    // them (a thread's exit stays O(1)); pion_rt_trim() at this quiet point gives the free pages back.
    on_thread(release_batches);
    pion_rt_trim();
    int64_t after = rss_bytes();
    if (before <= 0 || live <= 0 || after <= 0) {
        fputs("could not measure process RSS\n", stderr);
        return EXIT_FAILURE;
    }
    printf("workers=%d rss_before=%" PRId64 " rss_live=%" PRId64
           " rss_after=%" PRId64 " rss_growth=%" PRId64 " bytes\n",
           workers, before, live, after, after - before);
    if (after - before >= 8 * mib) {
        fputs("RSS grew by 8 MiB or more after all slab objects were freed\n", stderr);
        return EXIT_FAILURE;
    }
    return EXIT_SUCCESS;
}
