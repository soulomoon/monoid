// Set the same two callbacks as the native host for report_crash_pending() in the whitebox test.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void pion_stillfail_set_tell_fn(int64_t (*)(const void *, int64_t, const void *, int64_t,
                                           const void *, int64_t, int64_t, int64_t));
void pion_stillfail_set_detail_fn(char *(*)(const void *, int64_t));

static int mask, allowed, reads;

static int64_t tell(const void *what, int64_t len, const void *a, int64_t alen,
                    const void *b, int64_t blen, int64_t n, int64_t m) {
  (void)a; (void)alen; (void)b; (void)blen; (void)n; (void)m;
  if (len == 9 && !memcmp(what, "reporting", 9)) return allowed;
  if (len == 13 && !memcmp(what, "crash_pending", 13)) {
    reads++;
    return mask;
  }
  return 0;
}

static char *detail(const void *what, int64_t len) {
  if (len != 12 || memcmp(what, "native_crash", 12)) return NULL;
  char *s = malloc(sizeof "host detail");
  if (s) memcpy(s, "host detail", sizeof "host detail");
  return s;
}

void sf_test_crash_begin(int pending, int reporting, int with_detail) {
  mask = pending;
  allowed = reporting;
  reads = 0;
  pion_stillfail_set_tell_fn(tell);
  pion_stillfail_set_detail_fn(with_detail ? detail : NULL);
}

int sf_test_crash_end(void) {
  pion_stillfail_set_tell_fn(NULL);
  pion_stillfail_set_detail_fn(NULL);
  return reads;
}
