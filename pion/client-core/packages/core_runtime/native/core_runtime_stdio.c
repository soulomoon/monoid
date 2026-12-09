// Minimal stdio JSONL host driver for `apps/mbui/src/host/core_api.h` linking
// real Pion `packages/core_runtime` + real Rust `libstillfail_shell`.
// Used by `pion/client-core/test/sfreplay-core-traces.test.mjs` to replay real
// `apps/mbui/e2e/traces/*.trace` flows through the compiled native engine.
//
//   core_runtime_stdio [--mt | --st] <data_dir> <cloud_origin>
//
// `--mt` (or `PION_CORE_MT=1`) puts the Pion runtime in its multi-threaded mode before anything of the core is made,
// as the Android app's host does (`pion/app/packages/stillfail_host/native/stillfail_host_android.c`): atomic
// reference counts and the shared slab, what the shipped core runs on. `--st` (or `PION_CORE_MT=0`, or neither) keeps
// it single-threaded; a flag says over the environment, the last flag over the ones before. The mode the runtime is
// in once started is said on stderr (`core_runtime_stdio: runtime MT|ST`, read from the runtime's own flag), so a
// caller can check it got the one it asked for.

#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "core_api.h"

extern void mb_core_attach_pion_runtime(void);
extern void pion_enter_mt(void);
extern uint32_t pion_mt_flag;

static pthread_mutex_t g_out_mu = PTHREAD_MUTEX_INITIALIZER;

static void on_host_message(
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen,
    void *ctx) {
    (void)bytes;
    (void)blen;
    (void)ctx;
    pthread_mutex_lock(&g_out_mu);
    fwrite(json, 1, len, stdout);
    fputc('\n', stdout);
    fflush(stdout);
    pthread_mutex_unlock(&g_out_mu);
}

int main(int argc, char **argv) {
    const char *pos[2] = {NULL, NULL};
    int npos = 0;
    const char *mt_env = getenv("PION_CORE_MT");
    int mt = mt_env != NULL && strcmp(mt_env, "1") == 0;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--mt") == 0) {
            mt = 1;
        } else if (strcmp(argv[i], "--st") == 0) {
            mt = 0;
        } else if (npos < 2) {
            pos[npos++] = argv[i];
        } else {
            npos = 3;
        }
    }
    if (npos != 2) {
        fprintf(stderr, "usage: %s [--mt | --st] <data_dir> <cloud_origin>\n", argv[0]);
        return 2;
    }
    if (mt) {
        /* (before any object is made, as the Android host enters it) */
        pion_enter_mt();
    }
    fprintf(stderr, "core_runtime_stdio: runtime %s\n", pion_mt_flag ? "MT" : "ST");
    mb_core_attach_pion_runtime();
    int beta = 1;
    const char *beta_env = getenv("STILLFAIL_E2E_BETA");
    if (beta_env != NULL && beta_env[0] != '\0') {
        beta = (beta_env[0] == '1') ? 1 : 0;
    }
    mb_core_start(pos[0], pos[1], beta, on_host_message, NULL);

    char *line = NULL;
    size_t cap = 0;
    ssize_t nread;
    while ((nread = getline(&line, &cap, stdin)) >= 0) {
        while (nread > 0 && (line[nread - 1] == '\n' || line[nread - 1] == '\r')) {
            nread--;
        }
        if (nread == 0) {
            continue;
        }
        line[nread] = '\0';
        mb_core_send(line, (size_t)nread, NULL, 0);
    }

    free(line);
    mb_core_stop();
    return 0;
}
