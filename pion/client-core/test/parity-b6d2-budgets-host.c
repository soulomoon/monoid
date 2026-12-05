// Drive the production startup entry point with the Pion shell ABI. Node owns the
// three SQLite files. The virtual clock stays fixed until the first page arrives.
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../../base/packages/shell/native/shell_pion.c"

extern void pion_pkg_0L13_core_uruntime_init_consts(void);
extern void pion_rt_test_accounts_set(const char *, int64_t);
extern const char *pion_rt_test_emitted_data(void);
extern int32_t pion_core_runtime_start(const char *, int64_t, const char *, int64_t, int32_t);
extern void pion_core_runtime_send(const char *, int64_t, const uint8_t *, int64_t);
extern int64_t pion_core_runtime_on_wake(void);

static sf_complete complete;
static void *context;
static const char *storage_dir;

void *sf_shell_start(const char *dir, sf_complete cb, void *ctx) {
    (void)dir;
    complete = cb;
    context = ctx;
    return &complete;
}

void sf_shell_stop(void *shell) { (void)shell; }
void sf_shell_set_say(const void *sh, sf_say say, void *ctx) { (void)sh; (void)say; (void)ctx; }
void sf_shell_set_media(const void *sh, sf_media media, void *ctx) { (void)sh; (void)media; (void)ctx; }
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
    complete(context, id, (const uint8_t *)reply, strlen(reply), NULL, 0, payload, length, payload != NULL);
    free(payload);
}

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    storage_dir = argv[1];
    pion_pkg_0L13_core_uruntime_init_consts();
    pion_rt_test_accounts_set(argv[2], (int64_t)strlen(argv[2]));
    if (!pion_core_runtime_start(argv[1], (int64_t)strlen(argv[1]), "", 0, 0)) return 3;
    puts("{\"started\":true}");
    fflush(stdout);
    for (int i = 3; i < argc; ++i) {
        printf("{\"requestIndex\":%d}\n", i - 3);
        fflush(stdout);
        if (strcmp(argv[i], "--wake") == 0) (void)pion_core_runtime_on_wake();
        else pion_core_runtime_send(argv[i], (int64_t)strlen(argv[i]), NULL, 0);
    }
    for (int i = 0; i < 100 && pion_core_runtime_on_wake() == 0; ++i) {}
    fputs(pion_rt_test_emitted_data(), stdout);
    return 0;
}
