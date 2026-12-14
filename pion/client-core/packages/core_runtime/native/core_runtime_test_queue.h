// The unit workspace has no app headers. Supply core_api.h's two callback types and keep the
// test host's frame recorder. Queue, wake scheduling, dequeue and mb_core_queued are core_pion's.
#include <stdint.h>
#include <stddef.h>
typedef void (*mb_core_message_fn)(const char *, size_t, const uint8_t *, size_t, void *);
typedef int (*mb_core_media_fn)(uint64_t, int, int, uint64_t, uint64_t, const uint8_t *, size_t);
#define PION_CORE_TEST_HOST
#define mb_core_emit queue_driver_emit
#include "../../core_abi/native/core_pion.c"
#undef mb_core_emit
#undef PION_CORE_TEST_HOST

extern int64_t pion_core_runtime_on_wake(void);
extern void pion_core_runtime_send(const char *, int64_t, const uint8_t *, int64_t);

static int64_t sample_us[3];
static int sample_wakes;
static char sample_ok[64];
static size_t sample_len;
static const char *after_take;
static size_t after_take_len;

static void measure_reply(const char *json, int64_t len) {
    // The app posts chat.send only when composer.take succeeds.
    static const char taken[] = "{\"id\":4002,\"ok\":";
    if (after_take_len && len >= (int64_t)sizeof(taken) - 1 && !memcmp(json, taken, sizeof(taken) - 1)) {
        mb_core_send(after_take, after_take_len, NULL, 0);
        after_take_len = 0;
    }
    if (sample_len && len >= (int64_t)sample_len && !memcmp(json, sample_ok, sample_len)) {
        sample_us[2] = mono_now_ns() / 1000;
        sample_len = 0;
    }
}

void pion_rt_test_enqueue(const char *json, int64_t len) {
    mb_core_send(json, (size_t)len, NULL, 0);
    pthread_mutex_lock(&g_lock);
    if (!sample_us[0] && g_tail) sample_us[0] = g_tail->queued_ns / 1000;
    pthread_mutex_unlock(&g_lock);
}

static void sample_send(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
    (void)ctx;
    if (!sample_us[1]) sample_us[1] = mono_now_ns() / 1000;
    pion_core_runtime_send(json, (int64_t)len, bytes, (int64_t)blen);
    if (!mb_core_queued()) g_stopping = 1;
}

static int64_t sample_wake(void *ctx) {
    (void)ctx;
    int64_t due = pion_core_runtime_on_wake();
    // Never let a missing walk hang a test in the driver's condition wait.
    if (++sample_wakes > 32 || (due != 0 && !g_head)) g_stopping = 1;
    return due;
}

// Run the actual worker loop on the thread that owns the test's Pion session. A read trace
// posts the first request in a search turn. Measure from its enqueue to the last reply.
void pion_rt_test_run_queue(int32_t id, const char *send, int64_t len) {
    after_take = send;
    after_take_len = (send != NULL && len > 0) ? (size_t)len : 0;
    ensure_cond_init();
    memset(sample_us, 0, sizeof(sample_us));
    sample_len = (size_t)snprintf(sample_ok, sizeof(sample_ok), "{\"id\":%d,\"ok\":", id);
    sample_wakes = 0;
    g_worker = pthread_self();
    g_data_dir = "test";
    g_cloud_origin = "";
    g_driver.on_send = sample_send;
    g_wake_fn = sample_wake;
    g_started = 1;
    core_worker_main(NULL);
    pthread_mutex_lock(&g_lock);
    drain_queue_locked();
    pthread_mutex_unlock(&g_lock);
    after_take = NULL;
    after_take_len = 0;
    g_data_dir = g_cloud_origin = NULL;
    g_driver.on_send = NULL;
    g_wake_fn = NULL;
    g_started = g_ready = g_stopping = 0;
    g_has_deadline = g_sent_wake_pending = g_wake_pending = 0;
    sample_len = 0;
}

int64_t pion_rt_test_sample_us(int32_t i) {
    if (i < 0 || i >= 3) return 0;
    return sample_us[i];
}
