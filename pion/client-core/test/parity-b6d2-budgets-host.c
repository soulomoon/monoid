// Drive the production startup entry point with the Pion shell ABI. Node owns the
// three SQLite files. The virtual clock stays fixed until the first page arrives.
#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define bsh_now budget_real_now
#define bsh_wait budget_real_wait
#include "../../base/packages/shell/native/shell_pion.c"
#undef bsh_now
#undef bsh_wait

extern void budget_runtime_init(void);
extern void pion_rt_test_accounts_set(const char *, int64_t);
extern const char *pion_rt_test_emitted_data(void);
extern void pion_rt_test_emitted_clear(void);
extern int32_t pion_core_runtime_start(const char *, int64_t, const char *, int64_t, int32_t);
extern void pion_core_runtime_send(const char *, int64_t, const uint8_t *, int64_t);
extern int64_t pion_core_runtime_on_wake(void);
extern int32_t budget_station_event(const char *, int64_t);

static sf_complete complete;
static void *context;
static const char *storage_dir;

static int64_t device_read_ms;
static int64_t virtual_ms;
enum { MAX_DELAYED_READS = 32 };
static struct {
    uint64_t id;
    int64_t due;
    const char *json;
    uint8_t *bytes;
    size_t len;
} delayed_reads[MAX_DELAYED_READS];

int64_t bsh_now(void) {
    return device_read_ms ? virtual_ms : budget_real_now();
}

void *bsh_wait(int64_t ms, int64_t *out_len) {
    if (!device_read_ms || ms == 0) return budget_real_wait(ms, out_len);
    void *ready = budget_real_wait(0, out_len);
    if (ready) return ready;

    int64_t until = ms < 0 ? INT64_MAX : virtual_ms + ms;
    int64_t next = until;
    for (size_t i = 0; i < MAX_DELAYED_READS; ++i) {
        if (delayed_reads[i].id && delayed_reads[i].due < next) next = delayed_reads[i].due;
    }
    if (next == INT64_MAX) return budget_real_wait(ms, out_len);
    virtual_ms = next;
    for (size_t i = 0; i < MAX_DELAYED_READS; ++i) {
        if (!delayed_reads[i].id || delayed_reads[i].due > virtual_ms) continue;
        const char *json = delayed_reads[i].json;
        uint8_t *bytes = delayed_reads[i].bytes;
        complete(context, delayed_reads[i].id, (const uint8_t *)json, strlen(json), NULL, 0,
                 bytes, delayed_reads[i].len, bytes != NULL);
        free(bytes);
        delayed_reads[i].id = 0;
    }
    return budget_real_wait(0, out_len);
}

void *sf_shell_start(const char *dir, sf_complete cb, void *ctx) {
    (void)dir;
    complete = cb;
    context = ctx;
    return &complete;
}

void sf_shell_stop(void *shell) { (void)shell; }
void sf_shell_set_say(const void *sh, sf_say say, void *ctx) { (void)sh; (void)say; (void)ctx; }
void sf_shell_set_media(const void *sh, sf_media media, void *ctx) { (void)sh; (void)media; (void)ctx; }
void sf_shell_set_waiting(const void *sh, const int64_t *word) { (void)sh; (void)word; }
uint8_t sf_shell_screen_ack(const void *s, uint64_t c, double t) { (void)s; (void)c; (void)t; return 0; }
uint8_t sf_shell_screen_ack_wait(const void *s, uint64_t c, double t, uint32_t w) { (void)w; return sf_shell_screen_ack(s,c,t); }
uint8_t sf_shell_screen_input(const void *s, uint64_t c, const uint8_t *j, size_t n) { (void)s; (void)c; (void)j; (void)n; return 0; }
void sf_free(uint8_t *p, size_t n) { (void)n; free(p); }

uint8_t *sf_shell_call_sync(const void *s, const char *op, const uint8_t *j, size_t n, size_t *len) {
    (void)s;
    printf("{\"op\":\"%s\",\"args\":%.*s}\n", op, (int)n, j);
    fflush(stdout);
    char *line = NULL;
    size_t cap = 0;
    ssize_t read = getline(&line, &cap, stdin);
    if (read < 0) exit(2);
    *len = (size_t)read;
    return (uint8_t *)line;
}

void sf_shell_call(const void *s, uint64_t id, const char *op, const uint8_t *j, size_t n,
                   const uint8_t *bytes, size_t size, uint8_t has) {
    (void)s;
    int get = strcmp(op, "storage.get") == 0;
    if (!get && strcmp(op, "storage.set") != 0) return;
    // Both operations pass the same JSON {key}. Encode it as one filename so keys
    // containing slashes remain distinct without creating directories.
    char path[4096];
    int prefix = snprintf(path, sizeof(path), "%s/key-", storage_dir);
    if (prefix < 0 || n > 120 || (size_t)prefix + 2*n + 1 > sizeof(path)) exit(4);
    for (size_t i = 0; i < n; ++i) snprintf(path + prefix + 2*i, 3, "%02x", j[i]);
    FILE *file = fopen(path, get ? "rb" : "wb");
    const char *reply = "{}";
    uint8_t *payload = NULL;
    size_t length = 0;
    if (!file) {
        if (!get || errno != ENOENT) exit(4);
        reply = "{\"none\":true}";
    } else if (get) {
        if (fseek(file, 0, SEEK_END)) exit(4);
        long end = ftell(file);
        if (end < 0 || fseek(file, 0, SEEK_SET)) exit(4);
        length = (size_t)end;
        payload = malloc(length + 1);
        if (!payload || fread(payload, 1, length, file) != length) exit(4);
    } else if (!has || fwrite(bytes, 1, size, file) != size) exit(4);
    if (file && fclose(file)) exit(4);
    const char *device_prefix = "{\"key\":\"device/";
    const char *personal_prefix = "{\"key\":\"personal-";
    const char *notice_key = "{\"key\":\"notify\"}";
    int slow_read = (n >= strlen(device_prefix) && memcmp(j, device_prefix, strlen(device_prefix)) == 0) ||
        (n >= strlen(personal_prefix) && memcmp(j, personal_prefix, strlen(personal_prefix)) == 0) ||
        (n == strlen(notice_key) && memcmp(j, notice_key, n) == 0);
    if (get && device_read_ms && slow_read) {
        for (size_t i = 0; i < MAX_DELAYED_READS; ++i) {
            if (delayed_reads[i].id) continue;
            delayed_reads[i].id = id;
            delayed_reads[i].due = virtual_ms + device_read_ms;
            delayed_reads[i].json = reply;
            delayed_reads[i].bytes = payload;
            delayed_reads[i].len = length;
            return;
        }
        exit(5);
    }
    complete(context, id, (const uint8_t *)reply, strlen(reply), NULL, 0, payload, length, payload != NULL);
    free(payload);
}

/// A `--wake` as the host runs one (`core_pion.c`): again while it says work is left (`0`), as many times as it takes,
/// so what was left before it is done within its own window, never in the next one's. A message and a station event
/// are left alone: what they leave to the host's wake is what a `--wake` after them measures.
static void wake_till_done(void) {
    for (int i = 0; i < 100 && pion_core_runtime_on_wake() == 0; ++i) {}
}

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    storage_dir = argv[1];
    if (getenv("BUDGET_SLOW_DEVICE")) device_read_ms = 200;
    budget_runtime_init();
    pion_rt_test_accounts_set(argv[2], (int64_t)strlen(argv[2]));
    if (!pion_core_runtime_start(argv[1], (int64_t)strlen(argv[1]), "", 0, 0)) return 3;
    printf("{\"started\":true,\"startupMs\":%lld}\n", (long long)virtual_ms);
    fflush(stdout);
    for (int i = 3; i < argc; ++i) {
        printf("{\"requestIndex\":%d}\n", i - 3);
        fflush(stdout);
        if (strcmp(argv[i], "--wake") == 0) wake_till_done();
        else if (strncmp(argv[i], "--station-event=", 16) == 0) {
            const char *data = argv[i] + 16;
            int made = budget_station_event(data, (int64_t)strlen(data));
            printf("{\"messagesMade\":%d}\n", made);
            fflush(stdout);
        } else pion_core_runtime_send(argv[i], (int64_t)strlen(argv[i]), NULL, 0);
        fputs(pion_rt_test_emitted_data(), stdout);
        pion_rt_test_emitted_clear();
        printf("{\"requestDoneMs\":%lld}\n", (long long)virtual_ms);
    }
    wake_till_done();
    fputs(pion_rt_test_emitted_data(), stdout);
    return 0;
}
