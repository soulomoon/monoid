// The station's shell is not in this test: its reads are of the station's database alone, and a reader that asks the
// shell anything (a file, the config) is answered that there is none. Never linked into anything shipped.
#define _POSIX_C_SOURCE 200809L
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

int64_t fs_mono_us(void) {
  struct timespec t;
  if (clock_gettime(CLOCK_MONOTONIC, &t) != 0) abort();
  return (int64_t)t.tv_sec * 1000000 + t.tv_nsec / 1000;
}

static int no_shell_token;

void *sf_shell_start(const char *data_dir, void *complete, void *ctx) {
  (void)data_dir; (void)complete; (void)ctx;
  return &no_shell_token;
}
void sf_shell_stop(void *shell) { (void)shell; }
void sf_shell_call(const void *shell, uint64_t id, const char *op, const uint8_t *json, size_t json_len,
                   const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes) {
  (void)shell; (void)id; (void)op; (void)json; (void)json_len; (void)bytes; (void)bytes_len; (void)has_bytes;
}
uint8_t *sf_shell_call_sync(const void *shell, const char *op, const uint8_t *json, size_t json_len, size_t *out_len) {
  (void)shell;
  char buf[512];
  (void)json; (void)json_len;
  // (a file asked for is none: as the shell answers `fs.read` of a path with nothing there)
  int n = op && strcmp(op, "fs.read") == 0 ? snprintf(buf, sizeof buf, "{\"value\":null}")
                                           : snprintf(buf, sizeof buf, "{\"error\":\"no shell here: %s\"}", op ? op : "");
  uint8_t *out = (uint8_t *)malloc((size_t)n);
  memcpy(out, buf, (size_t)n);
  if (out_len) *out_len = (size_t)n;
  return out;
}
void sf_free(uint8_t *ptr, size_t len) { (void)len; free(ptr); }
