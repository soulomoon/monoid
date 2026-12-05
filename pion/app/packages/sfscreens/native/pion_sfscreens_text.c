/* Pure-Pion native reader for `pion/app/screens/text-mac.textrec`
 * (`apps/mbui/src/sfscreens/text.mbt` parity without committing a 5.3 MB generated blob). */

#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#include <direct.h>
#define pion_sfscr_getcwd _getcwd
#else
#include <unistd.h>
#define pion_sfscr_getcwd getcwd
#endif

static char *pion_sfscr_strdup_empty(void) {
  char *p = (char *)malloc(1);
  if (p) p[0] = '\0';
  return p;
}

static char *pion_sfscr_slurp(const char *path) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  if (fseek(f, 0, SEEK_END) != 0) {
    fclose(f);
    return NULL;
  }
  long n = ftell(f);
  if (n < 0 || fseek(f, 0, SEEK_SET) != 0) {
    fclose(f);
    return NULL;
  }
  char *buf = (char *)malloc((size_t)n + 1);
  if (!buf) {
    fclose(f);
    return NULL;
  }
  size_t got = n > 0 ? fread(buf, 1, (size_t)n, f) : 0;
  fclose(f);
  if ((long)got != n) {
    free(buf);
    return NULL;
  }
  buf[got] = '\0';
  return buf;
}

static char *pion_sfscr_under(const char *dir) {
  static const char *const suffixes[] = {
      "/screens/text-mac.textrec",
      "/pion/app/screens/text-mac.textrec",
  };
  for (size_t i = 0; i < 2; i++) {
    size_t k = strlen(dir) + strlen(suffixes[i]) + 2;
    char *p = (char *)malloc(k);
    if (!p) continue;
    snprintf(p, k, "%s%s", dir, suffixes[i]);
    char *b = pion_sfscr_slurp(p);
    free(p);
    if (b) return b;
  }
  return NULL;
}

static char *pion_sfscr_last_sep(char *s) {
  char *a = strrchr(s, '/');
  char *b = strrchr(s, '\\');
  if (!a) return b;
  if (!b) return a;
  return b > a ? b : a;
}

void *pion_sfscreens_read_text_mac(void) {
  const char *mod = getenv("MBUI_APP_MOD");
  if (mod && *mod) {
    char *b = pion_sfscr_under(mod);
    if (b) return b;
  }
  char cwd[4096];
  if (pion_sfscr_getcwd(cwd, sizeof(cwd))) {
    for (int depth = 0; depth < 12; depth++) {
      char *b = pion_sfscr_under(cwd);
      if (b) return b;
      char *sep = pion_sfscr_last_sep(cwd);
      if (!sep || sep == cwd) break;
      *sep = '\0';
    }
  }
  return pion_sfscr_strdup_empty();
}
