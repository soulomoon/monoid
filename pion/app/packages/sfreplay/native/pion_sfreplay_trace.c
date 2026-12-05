/* Pure-Pion native trace/emit file I/O for `pion/app/packages/sfreplay`
 * (the trace reader of the MoonBit app it was ported from, zero MoonBit headers). */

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
#define pion_sfr_getcwd _getcwd
#else
#include <unistd.h>
#define pion_sfr_getcwd getcwd
#endif

static int64_t g_sfr_found = 0;

static char *pion_sfr_strdup_empty(void) {
  char *p = (char *)malloc(1);
  if (p) p[0] = '\0';
  return p;
}

static char *pion_sfr_slurp(const char *path, int64_t *ok_out) {
  *ok_out = 0;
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
  *ok_out = 1;
  return buf;
}

/* Try `<dir>/e2e/traces/<name>.trace` and `<dir>/pion/app/e2e/traces/<name>.trace`. */
static char *pion_sfr_under(const char *dir, const char *name, int64_t *ok_out) {
  static const char *const suffixes[] = {
      "/e2e/traces/",
      "/pion/app/e2e/traces/",
  };
  for (size_t i = 0; i < 2; i++) {
    size_t k = strlen(dir) + strlen(suffixes[i]) + strlen(name) + 8;
    char *p = (char *)malloc(k);
    if (!p) continue;
    snprintf(p, k, "%s%s%s.trace", dir, suffixes[i], name);
    char *b = pion_sfr_slurp(p, ok_out);
    free(p);
    if (*ok_out) return b;
  }
  return NULL;
}

static char *pion_sfr_last_sep(char *s) {
  char *a = strrchr(s, '/');
  char *b = strrchr(s, '\\');
  if (!a) return b;
  if (!b) return a;
  return b > a ? b : a;
}

void *pion_sfr_trace_read(const void *name_p, int64_t name_len) {
  g_sfr_found = 0;
  if (name_len < 0 || (name_len > 0 && !name_p)) {
    return pion_sfr_strdup_empty();
  }
  size_t n = (size_t)name_len;
  char *name = (char *)malloc(n + 1);
  if (!name) return pion_sfr_strdup_empty();
  if (n > 0) memcpy(name, name_p, n);
  name[n] = '\0';

  int64_t ok = 0;
  char *out = NULL;
  const char *mod = getenv("MBUI_APP_MOD");
  if (mod && *mod) {
    out = pion_sfr_under(mod, name, &ok);
  }
  if (!ok) {
    /* `__FILE__`: `<repo>/pion/app/packages/sfreplay/native/pion_sfreplay_trace.c` */
    char dir[4096];
    snprintf(dir, sizeof dir, "%s", __FILE__);
    for (int up = 0; up < 6; up++) {
      char *s = pion_sfr_last_sep(dir);
      if (!s) {
        dir[0] = '\0';
        break;
      }
      *s = '\0';
    }
    if (dir[0]) {
      out = pion_sfr_under(dir, name, &ok);
    }
  }
  if (!ok) {
    char dir[4096];
    if (pion_sfr_getcwd(dir, sizeof dir)) {
      for (;;) {
        out = pion_sfr_under(dir, name, &ok);
        if (ok) break;
        char *s = pion_sfr_last_sep(dir);
        if (!s || s == dir) break;
        *s = '\0';
      }
    }
  }
  free(name);
  g_sfr_found = ok;
  return ok && out ? out : pion_sfr_strdup_empty();
}

int64_t pion_sfr_trace_found(void) {
  return g_sfr_found;
}

void *pion_sfr_emit_path(void) {
  const char *p = getenv("FLOW_EMIT");
  if (!p) return pion_sfr_strdup_empty();
  size_t n = strlen(p);
  char *out = (char *)malloc(n + 1);
  if (!out) return pion_sfr_strdup_empty();
  memcpy(out, p, n + 1);
  return out;
}

int64_t pion_sfr_write_file(const void *path_p, int64_t path_len, const void *text_p, int64_t text_len) {
  if (path_len <= 0 || !path_p || text_len < 0 || (text_len > 0 && !text_p)) {
    return 0;
  }
  size_t pn = (size_t)path_len;
  char *path = (char *)malloc(pn + 1);
  if (!path) return 0;
  memcpy(path, path_p, pn);
  path[pn] = '\0';
  FILE *f = fopen(path, "wb");
  free(path);
  if (!f) return 0;
  size_t tn = (size_t)text_len;
  size_t put = tn > 0 ? fwrite(text_p, 1, tn, f) : 0;
  int close_rc = fclose(f);
  return (put == tn && close_rc == 0) ? 1 : 0;
}
