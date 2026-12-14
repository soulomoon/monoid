// core_app_calls.h's listeners over a stand-in host (no socket): a listener that ends before its mb_listen_open returns
// (`in_open`: its end said, the open still writing its id and freeing it, never the end) answered with its id, a
// listen.next of it `{"end":true}`; one refused as it ends freed once; pion_core_listen_close_all asking each listener
// once however many there are, one whose end comes later not asked again.
// cc -Wall -Wextra -Werror -I<pion/client-core/packages/core_abi/native> core_app_calls_open_test.c -lpthread [-ldl]
// (add -fsanitize=address,undefined or -fsanitize=thread)
#define PION_CORE_IN_PION_APP 1
#include "core_secure_posix.c"

#include <stdio.h>

static int bad;
void mb_core_wake(void) {}

#define CHECK(c, ...)                                      \
  do {                                                     \
    if (!(c)) {                                            \
      fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
      fprintf(stderr, __VA_ARGS__);                        \
      fputc('\n', stderr);                                 \
      bad++;                                               \
    }                                                      \
  } while (0)

// ── the stand-in host ──

enum { MOST = 200 };
static mb_listen_fn said[MOST];
static void *ctxs[MOST];
static int next_lid = 1, closes[MOST], end_at_once, refuse;

int mb_listen_open(const char *host, int port, mb_listen_fn fn, void *ctx, int *bound, char *why, size_t why_len) {
  (void)host;
  // (it ends before its open returns: its thread saw the socket go)
  if (end_at_once) fn(ctx, NULL, 0, NULL, 0);
  if (refuse) {
    snprintf(why, why_len, "Address already in use");
    return 0;
  }
  int lid = next_lid++;
  said[lid] = fn;
  ctxs[lid] = ctx;
  *bound = port ? port : 40000 + lid;
  return lid;
}
void mb_listen_respond(int id, long request, int status, const char *const *headers, int n, const uint8_t *body, size_t blen) {
  (void)id, (void)request, (void)status, (void)headers, (void)n, (void)body, (void)blen;
}
// (its end said later, as a real listener's thread says it: `end_now` below)
void mb_listen_close(int id) { closes[id]++; }
static void end_now(int lid) {
  if (said[lid]) said[lid](ctxs[lid], NULL, 0, NULL, 0);
  said[lid] = NULL;
}

typedef struct {
  int64_t id;
  int kind;
  char text[256];
} answer_t;

static int take(answer_t *a) {
  int64_t n = 0;
  uint8_t *f = (uint8_t *)pion_core_secure_take(&n);
  if (!f) return 0;
  memset(a, 0, sizeof *a);
  for (int i = 0; i < 8; i++) a->id |= (int64_t)f[i] << (8 * i);
  a->kind = f[8];
  uint32_t tn = 0;
  for (int i = 0; i < 4; i++) tn |= (uint32_t)f[9 + i] << (8 * i);
  memcpy(a->text, f + 13, tn < sizeof a->text - 1 ? tn : sizeof a->text - 1);
  pion_core_secure_free(f, n);
  return 1;
}

int main(void) {
  char dir[] = "/tmp/core_app_calls_open.XXXXXX";
  CHECK(mkdtemp(dir) != NULL, "a directory");
  CHECK(pion_core_secure_open(dir, (int64_t)strlen(dir)) == 1, "open");
  answer_t a;

  // ended before its open returned: answered with its id (nothing freed under the open), its next `{end}`
  end_at_once = 1;
  pion_core_listen_open(1, "127.0.0.1", 9, 8085);
  CHECK(take(&a) && a.id == 1 && a.kind == 0 && strstr(a.text, "\"id\":1"), "answered with its id: %s", a.text);
  pion_core_listen_next(2, 1);
  CHECK(take(&a) && a.id == 2 && !strcmp(a.text, "{\"end\":true}"), "its next: %s", a.text);
  CHECK(ca_listens == NULL, "nothing left listed");
  // refused as it ended: refused, freed once
  refuse = 1;
  pion_core_listen_open(3, "127.0.0.1", 9, 8085);
  CHECK(take(&a) && a.id == 3 && a.kind == 2 && strstr(a.text, "already in use"), "refused: %s", a.text);
  refuse = 0;
  end_at_once = 0;
  CHECK(ca_listens == NULL, "nothing left listed");

  // close_all past 64: each asked once, a later end not asked again
  int first = next_lid, many = 150;
  for (int i = 0; i < many; i++) {
    pion_core_listen_open(10 + i, "::1", 3, 0);
    CHECK(take(&a) && a.kind == 0, "open %d", i);
  }
  pion_core_listen_close_all();
  int asked = 0, twice = 0;
  for (int lid = first; lid < first + many; lid++) asked += closes[lid] == 1, twice += closes[lid] > 1;
  CHECK(asked == many && twice == 0, "every one asked once: %d of %d, %d twice", asked, many, twice);
  pion_core_listen_close_all();
  for (int lid = first; lid < first + many; lid++) twice += closes[lid] > 1;
  CHECK(twice == 0, "not asked again while its end has not come");
  for (int lid = first; lid < first + many; lid++) end_now(lid);
  CHECK(ca_listens == NULL, "each freed as it ended");
  pion_core_secure_close();
  rmdir(dir);
  if (bad) {
    fprintf(stderr, "core_app_calls_open_test: %d failed\n", bad);
    return 1;
  }
  printf("core_app_calls_open_test: ok\n");
  return 0;
}
