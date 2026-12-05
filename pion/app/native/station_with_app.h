// Pure-C decision helpers for Windows desktop uninstaller (`pion/app/windows/setup.c`):
// 1. Exact path boundary check when matching `UninstallString` against an install directory (fixes prefix collision
//    where `...\monoid` matched `...\monoid-beta\...`).
// 2. Detecting whether a station's `mesh/cloud.json` origin already points at monoid (`monoid.build` / `monoid.zone`).
// 3. Deciding whether uninstalling a desktop app may also uninstall its local station:
//    - Uninstalling still.fail / youdid.wtf preserves `.stillfail` if another still.fail OR monoid desktop app is
//      installed, or if `.stillfail/mesh/cloud.json` already points at monoid.
//    - Uninstalling monoid / monoid.zone only targets `.monoid` (never `.stillfail`) and preserves `.monoid` if the
//      other monoid channel is still installed.
//    - Preview (`fail.still.mbui`) never uninstalls a station.
// Plain C11 with no Windows headers, tested by station_with_app_test.c on every system.
#ifndef MB_STATION_WITH_APP_H
#define MB_STATION_WITH_APP_H
#include <ctype.h>
#include <stddef.h>
#include <string.h>

static inline int station_ascii_eq_ci(const char *a, const char *b, size_t n) {
  for (size_t i = 0; i < n; i++) {
    if (tolower((unsigned char)a[i]) != tolower((unsigned char)b[i])) return 0;
  }
  return 1;
}

// Length of `dir` without trailing '/' or '\' (keeps root like "C:\" as "C:" for consistent comparison).
static inline size_t station_trimmed_dir_len(const char *dir) {
  if (!dir) return 0;
  size_t n = strlen(dir);
  while (n > 0 && (dir[n - 1] == '\\' || dir[n - 1] == '/')) n--;
  return n;
}

// Whether two Windows directory paths name the same directory (case-insensitive, '/' == '\', trailing slashes ignored).
static inline int station_dirs_equal(const char *a, const char *b) {
  size_t an = station_trimmed_dir_len(a);
  size_t bn = station_trimmed_dir_len(b);
  if (an == 0 || an != bn) return 0;
  for (size_t i = 0; i < an; i++) {
    char ca = (a[i] == '/') ? '\\' : (char)tolower((unsigned char)a[i]);
    char cb = (b[i] == '/') ? '\\' : (char)tolower((unsigned char)b[i]);
    if (ca != cb) return 0;
  }
  return 1;
}

// Whether `uninstall_cmd` (e.g. `"C:\...\stillfail-beta\Uninstall youdid.wtf.exe" --uninstall`) invokes a program
// inside `dir` (never matching a sibling directory that merely shares `dir` as a string prefix).
static inline int station_uninstall_cmd_in_dir(const char *dir, const char *uninstall_cmd) {
  if (!dir || !uninstall_cmd) return 0;
  size_t dn = station_trimmed_dir_len(dir);
  if (dn == 0) return 0;
  const char *p = uninstall_cmd;
  if (*p == '"') p++;
  for (size_t i = 0; i < dn; i++) {
    if (!p[i]) return 0;
    char ca = (dir[i] == '/') ? '\\' : (char)tolower((unsigned char)dir[i]);
    char cb = (p[i] == '/') ? '\\' : (char)tolower((unsigned char)p[i]);
    if (ca != cb) return 0;
  }
  char next = p[dn];
  return next == '\\' || next == '/' || next == '"' || next == '\0';
}

static inline int station_host_matches_zone(const char *host, size_t hlen, const char *zone) {
  size_t zlen = strlen(zone);
  if (hlen == zlen) return station_ascii_eq_ci(host, zone, zlen);
  if (hlen > zlen && host[hlen - zlen - 1] == '.') {
    return station_ascii_eq_ci(host + (hlen - zlen), zone, zlen);
  }
  return 0;
}

// Whether `origin` (URL or bare host) belongs to monoid (`monoid.build` or `monoid.zone`).
static inline int station_origin_is_monoid(const char *origin) {
  if (!origin || !*origin) return 0;
  const char *p = origin;
  if (station_ascii_eq_ci(p, "https://", 8)) p += 8;
  else if (station_ascii_eq_ci(p, "http://", 7)) p += 7;
  const char *end = p;
  while (*end && *end != '/' && *end != ':' && *end != '?' && *end != '#') end++;
  size_t hlen = (size_t)(end - p);
  if (hlen == 0) return 0;
  return station_host_matches_zone(p, hlen, "monoid.build") ||
         station_host_matches_zone(p, hlen, "monoid.zone");
}

// Extracts a top-level string value for `key` from a JSON object into `out` (returns 1 if found).
static inline int station_json_top_string(const char *json, const char *key, char *out, size_t cap) {
  if (!json || !key || !out || cap == 0) return 0;
  out[0] = 0;
  const char *p = json;
  while (*p && isspace((unsigned char)*p)) p++;
  if (*p != '{') return 0;
  p++;
  int depth = 1;
  size_t klen = strlen(key);
  while (*p && depth > 0) {
    while (*p && isspace((unsigned char)*p)) p++;
    if (!*p) break;
    if (*p == '{' || *p == '[') {
      depth++;
      p++;
      continue;
    }
    if (*p == '}' || *p == ']') {
      depth--;
      p++;
      continue;
    }
    if (*p != '"') {
      p++;
      continue;
    }
    const char *ks = ++p;
    while (*p && *p != '"') {
      if (*p == '\\' && p[1]) p += 2;
      else p++;
    }
    if (*p != '"') return 0;
    size_t slen = (size_t)(p - ks);
    p++;
    if (depth == 1) {
      const char *q = p;
      while (*q && isspace((unsigned char)*q)) q++;
      if (*q == ':') {
        q++;
        while (*q && isspace((unsigned char)*q)) q++;
        if (slen == klen && memcmp(ks, key, klen) == 0 && *q == '"') {
          q++;
          size_t o = 0;
          while (*q && *q != '"') {
            char c = *q++;
            if (c == '\\' && *q) {
              char esc = *q++;
              c = (esc == '/' || esc == '"' || esc == '\\') ? esc : esc;
            }
            if (o + 1 < cap) out[o++] = c;
          }
          if (*q != '"') return 0;
          out[o] = 0;
          return 1;
        }
      }
    }
  }
  return 0;
}

// Whether `cloud.json` content has top-level `"origin"` pointing at monoid (`monoid.build` / `monoid.zone`).
static inline int station_cloud_json_is_monoid(const char *json) {
  char origin[512];
  if (!station_json_top_string(json, "origin", origin, sizeof origin)) return 0;
  return station_origin_is_monoid(origin);
}

static inline int station_ascii_ieq_str(const char *a, const char *b) {
  if (!a || !b) return 0;
  size_t n = strlen(a);
  return n == strlen(b) && station_ascii_eq_ci(a, b, n);
}

// Classifies an installed desktop app's `APP_ID`:
// 1 = still.fail / youdid.wtf release app, 2 = monoid / monoid.zone release app, 0 = other / preview.
static inline int station_app_brand(const char *app_id) {
  if (!app_id) return 0;
  if (strcmp(app_id, "fail.still.desktop") == 0 || strcmp(app_id, "fail.still.desktop.beta") == 0) return 1;
  if (strcmp(app_id, "build.monoid.desktop") == 0 || strcmp(app_id, "build.monoid.desktop.beta") == 0) return 2;
  return 0;
}

// Classifies a legacy Windows Electron/NSIS Uninstall entry (whose registry key is a GUID and whose folder has no
// setup.env) from its DisplayName or UninstallString executable basename.
static inline int station_legacy_product_brand(const char *display_name, const char *uninstall_cmd) {
  if (display_name && *display_name) {
    if (station_ascii_ieq_str(display_name, "still.fail") || station_ascii_ieq_str(display_name, "youdid.wtf")) return 1;
    if (station_ascii_ieq_str(display_name, "monoid") || station_ascii_ieq_str(display_name, "monoid.zone")) return 2;
  }
  if (uninstall_cmd && *uninstall_cmd) {
    const char *p = uninstall_cmd;
    while (*p == ' ' || *p == '\t') p++;
    const char *start = p;
    const char *end = p;
    if (*p == '"') {
      start = ++p;
      while (*p && *p != '"') p++;
      end = p;
    } else {
      while (*p && *p != ' ' && *p != '\t') p++;
      end = p;
    }
    const char *base = start;
    for (const char *q = start; q < end; q++) {
      if (*q == '\\' || *q == '/') base = q + 1;
    }
    size_t blen = (size_t)(end - base);
    if (blen > 0 && blen < 128) {
      char buf[128];
      memcpy(buf, base, blen);
      buf[blen] = 0;
      if (station_ascii_ieq_str(buf, "Uninstall still.fail.exe") || station_ascii_ieq_str(buf, "Uninstall youdid.wtf.exe")) return 1;
      if (station_ascii_ieq_str(buf, "Uninstall monoid.exe") || station_ascii_ieq_str(buf, "Uninstall monoid.zone.exe")) return 2;
    }
  }
  return 0;
}

// Returns 1 if uninstalling `uninstalling_app_id` should also uninstall its own product's local station, else 0.
static inline int station_with_app_should_uninstall(
    const char *uninstalling_app_id,
    int other_stillfail_app_installed,
    int other_monoid_app_installed,
    int cloud_origin_is_monoid) {
  int brand = station_app_brand(uninstalling_app_id);
  if (brand == 1) {
    if (other_stillfail_app_installed || other_monoid_app_installed || cloud_origin_is_monoid) return 0;
    return 1;
  }
  if (brand == 2) {
    if (other_monoid_app_installed) return 0;
    return 1;
  }
  return 0;
}

#endif
