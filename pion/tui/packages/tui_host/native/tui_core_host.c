#define _POSIX_C_SOURCE 200809L
#include "tui_core_host.h"
#include "../../../../app/packages/core/native/pion_core_engine.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef STILLFAIL_CORE_TS
extern void pion_enter_mt(void);

#if defined(__GNUC__) || defined(__clang__)
/* Enter MT mode before `main()` runs `core_runtime`'s `init_consts()`, so mutable `!Send` package
 * globals read by the core worker thread are immortalized (Pion SPEC §4.2 contract (5)). */
__attribute__((constructor)) static void tui_core_host_pre_init(void) {
    pion_enter_mt();
}
#endif
#endif

struct TuiCoreMessage {
    TuiCoreMessage *next;
    size_t len;
    size_t blen;
    int has_bytes;
    char data[];
};

static pthread_mutex_t queue_lock = PTHREAD_MUTEX_INITIALIZER;
static TuiCoreMessage *head;
static TuiCoreMessage *tail;
static int wake_pipe[2] = {-1, -1};
static char *directory;

int tui_fd_prepare(int fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) return -1;
    return fcntl(fd, F_SETFD, FD_CLOEXEC);
}

/* Keep one byte in the pipe while the queue is nonempty. The lock covers
 * both so a producer cannot enqueue between the last pop and the read. */
static void post(const char *channel, const char *json, size_t len,
                 const uint8_t *bytes, size_t blen) {
    if (strcmp(channel, "core") != 0) return;
    if (len > INT_MAX || blen > INT_MAX || (!bytes && blen != 0) ||
        len > SIZE_MAX - sizeof(TuiCoreMessage) - blen) abort();
    TuiCoreMessage *message = malloc(sizeof(*message) + len + blen);
    if (!message) abort();
    message->next = NULL;
    message->len = len;
    message->blen = blen;
    message->has_bytes = bytes != NULL;
    if (len) memcpy(message->data, json, len);
    if (blen) memcpy(message->data + len, bytes, blen);

    pthread_mutex_lock(&queue_lock);
    if (tail) {
        tail->next = message;
    } else {
        head = message;
        ssize_t n;
        do {
            n = write(wake_pipe[1], "x", 1);
        } while (n < 0 && errno == EINTR);
        if (n != 1) abort();
    }
    tail = message;
    pthread_mutex_unlock(&queue_lock);
}

static void clear_wake(void) {
    char byte;
    ssize_t n;
    do {
        n = read(wake_pipe[0], &byte, 1);
    } while (n < 0 && errno == EINTR);
    if (n != 1) abort();
}

TuiCoreMessage *tui_core_host_drain(void) {
    pthread_mutex_lock(&queue_lock);
    TuiCoreMessage *message = head;
    if (message) {
        head = message->next;
        if (!head) {
            tail = NULL;
            clear_wake();
        }
    }
    pthread_mutex_unlock(&queue_lock);
    return message;
}

const char *tui_core_message_json(const TuiCoreMessage *message) {
    return message->data;
}

int64_t tui_core_message_json_len(const TuiCoreMessage *message) {
    return (int64_t)message->len;
}

const void *tui_core_message_bytes(const TuiCoreMessage *message) {
    return message->has_bytes ? message->data + message->len : NULL;
}

int64_t tui_core_message_bytes_len(const TuiCoreMessage *message) {
    return (int64_t)message->blen;
}

void tui_core_message_free(TuiCoreMessage *message) {
    free(message);
}

static void drop(const char *channel) {
    if (strcmp(channel, "core") != 0) return;
    TuiCoreMessage *message;
    while ((message = tui_core_host_drain()) != NULL) free(message);
}

static char *path_join(const char *base, const char *suffix) {
    size_t len = strlen(base);
    if (len > 0 && base[len - 1] == '/') len--;
    size_t suffix_len = strlen(suffix);
    if (len > SIZE_MAX - suffix_len - 1) return NULL;
    char *out = malloc(len + suffix_len + 1);
    if (!out) return NULL;
    memcpy(out, base, len);
    memcpy(out + len, suffix, suffix_len + 1);
    return out;
}

static char *data_path(const char *explicit_dir, int64_t len) {
    if (len < 0 || (len > 0 && (!explicit_dir || memchr(explicit_dir, 0, (size_t)len)))) return NULL;
    if (len > 0) return strndup(explicit_dir, (size_t)len);
    const char *env = getenv("MONOID_TUI_DATA");
    if (env && *env) return strdup(env);
    const char *xdg = getenv("XDG_DATA_HOME");
    if (xdg && xdg[0] == '/') return path_join(xdg, "/fail.still.tui/core");
    const char *home = getenv("HOME");
    if (home && home[0] == '/') return path_join(home, "/.local/share/fail.still.tui/core");
    return NULL;
}

const char *tui_core_host_data_dir(void) {
    return directory;
}

int64_t tui_core_host_wake_fd(void) {
    return wake_pipe[0];
}

int64_t tui_core_host_init(const char *data_dir, int64_t len) {
    if (directory) return 0;
    directory = data_path(data_dir, len);
    if (!directory) return 0;

    if (pipe(wake_pipe) < 0 || tui_fd_prepare(wake_pipe[0]) < 0 || tui_fd_prepare(wake_pipe[1]) < 0) {
        if (wake_pipe[0] >= 0) close(wake_pipe[0]);
        if (wake_pipe[1] >= 0) close(wake_pipe[1]);
        wake_pipe[0] = wake_pipe[1] = -1;
        free(directory);
        directory = NULL;
        return 0;
    }
#ifdef STILLFAIL_CORE_TS
    pion_mbc_attach_core_api(tui_core_host_data_dir, post, drop, NULL, NULL, NULL, NULL);
#else
    pion_enter_mt();
    pion_mbc_attach_pion_core(tui_core_host_data_dir, post, drop, NULL, NULL);
#endif
    return 1;
}

void tui_core_host_shutdown(void) {
    if (!directory) return;
    mb_core_stop();
    drop("core");
    pion_mbc_use(NULL);
    close(wake_pipe[0]);
    close(wake_pipe[1]);
    wake_pipe[0] = wake_pipe[1] = -1;
    free(directory);
    directory = NULL;
}
