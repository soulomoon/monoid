// Windows crash, hang and handled-error reporting for pure-Pion `stillfail_host` (`packages/stillfail`'s `host_tell`,
// set by `pion_stillfail_set_tell_fn`). A 1:1 port of `apps/mbui/src/host/win_reports.c` (same reports, `reports.json`,
// crash files, watchdog and PostHog batches) whose entry, `pion_sf_win_tell`, takes the Pion strings as borrowed UTF-8
// `(ptr, len)` (not NUL-terminated) instead of round-tripping them through UTF-16. Change both together until
// `apps/mbui` is deleted.
//
// A build without PostHog's key (RCDATA "MBUI_ENV" `STILLFAIL_POSTHOG_KEY`, read through `invar/packages/host`'s
// `mb_win_env`) sends nothing to PostHog and answers `hello` 0 and `reporting` -1; it still writes crash and hang
// records (unless `reports.json` says reports are off), which the next launch's `crash_pending` and `host_detail`
// (`pion_sf_win_detail`) tell Cloud Trace and then deletes, as PostHog's flush deletes those it sent. When the person
// turns 「发送使用统计和错误报告」 off (persisted in `<app_data_dir>/reports.json` beside `core/`), events are dropped.
// Past structured exceptions, abort() (std::terminate's end), a pure virtual call, a C runtime's invalid parameter and
// a stack overflow are recorded too (`sf_win_install_monitoring`), with no heap allocated as the process ends.
//
// Pure C (-Wall -Wextra -Werror) with Windows system libraries only (winhttp, advapi32, bcrypt, shell32, ole32, user32).
// Define SF_REPORTS_PURE to compile only the pure JSON/UUID/timestamp/UTF-8 logic for unit tests
// (`stillfail_reports_win_test.c`, on any OS).

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if !defined(SF_REPORTS_PURE) && defined(_WIN32)
// `boot_ready` (`packages/stillfail`'s `run_app`, once the core answered `accounts` with no fatal) marks the app
// ready for invar's Windows updater (`mb_host_update_mark_ready` in `invar/packages/host/native/win_update.h`).
extern void mb_host_update_mark_ready(void);
#define MB_SF_ON_BOOT_READY() mb_host_update_mark_ready()
#endif

// ── compact dynamic string buffer & RFC 8259 JSON encoding (pure C) ──

typedef struct {
  char *data;
  size_t len;
  size_t cap;
  int oom;
} sf_buf;

static void sf_buf_init(sf_buf *b, size_t initial_cap) {
  b->len = 0;
  b->cap = initial_cap > 0 ? initial_cap : 64;
  b->oom = 0;
  b->data = (char *)malloc(b->cap);
  if (!b->data) {
    b->cap = 0;
    b->oom = 1;
  } else {
    b->data[0] = '\0';
  }
}

static int sf_buf_reserve(sf_buf *b, size_t extra) {
  if (b->oom) return 0;
  if (extra > SIZE_MAX - b->len - 1) {
    b->oom = 1;
    return 0;
  }
  size_t need = b->len + extra + 1;
  if (need <= b->cap) return 1;
  size_t ncap = b->cap ? b->cap : 64;
  while (ncap < need) {
    if (ncap > SIZE_MAX / 2) {
      ncap = need;
      break;
    }
    ncap *= 2;
  }
  char *p = (char *)realloc(b->data, ncap);
  if (!p) {
    b->oom = 1;
    return 0;
  }
  b->data = p;
  b->cap = ncap;
  return 1;
}

static void sf_buf_put_bytes(sf_buf *b, const char *s, size_t n) {
  if (n == 0 || !sf_buf_reserve(b, n)) return;
  memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = '\0';
}

static void sf_buf_put_str(sf_buf *b, const char *s) {
  if (s) sf_buf_put_bytes(b, s, strlen(s));
}

static void sf_buf_put_char(sf_buf *b, char c) {
  if (!sf_buf_reserve(b, 1)) return;
  b->data[b->len++] = c;
  b->data[b->len] = '\0';
}

static void sf_buf_put_json_str_n(sf_buf *b, const char *s, size_t n) {
  sf_buf_put_char(b, '"');
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    switch (c) {
      case '"': sf_buf_put_bytes(b, "\\\"", 2); break;
      case '\\': sf_buf_put_bytes(b, "\\\\", 2); break;
      case '\b': sf_buf_put_bytes(b, "\\b", 2); break;
      case '\f': sf_buf_put_bytes(b, "\\f", 2); break;
      case '\n': sf_buf_put_bytes(b, "\\n", 2); break;
      case '\r': sf_buf_put_bytes(b, "\\r", 2); break;
      case '\t': sf_buf_put_bytes(b, "\\t", 2); break;
      default:
        if (c < 0x20u) {
          char esc[7];
          snprintf(esc, sizeof esc, "\\u00%02x", (unsigned)c);
          sf_buf_put_bytes(b, esc, 6);
        } else {
          sf_buf_put_char(b, (char)c);
        }
        break;
    }
  }
  sf_buf_put_char(b, '"');
}

static void sf_buf_put_json_str(sf_buf *b, const char *s) {
  if (!s) s = "";
  sf_buf_put_json_str_n(b, s, strlen(s));
}

static char *sf_buf_take(sf_buf *b) {
  if (b->oom) {
    free(b->data);
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
    return NULL;
  }
  char *out = b->data;
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
  return out;
}

// ── borrowed UTF-8 `(ptr, len)` from Pion (not NUL-terminated) ──

// A NUL-terminated copy of the first `len` bytes at `p` ("" for none or a negative length; NULL only when out of
// memory). Never reads past `len`.
static char *sf_utf8_dup(const void *p, int64_t len) {
  // (the length checked as it came, 64-bit, before it is made a size_t: on a 32-bit size_t a length past SIZE_MAX
  // would wrap to a small one and copy only part of the slice)
  if (p && len > 0 && (uint64_t)len > (uint64_t)(SIZE_MAX - 1)) return NULL;
  size_t n = (p && len > 0) ? (size_t)len : 0;
  char *out = (char *)malloc(n + 1);
  if (!out) return NULL;
  if (n) memcpy(out, p, n);
  out[n] = '\0';
  return out;
}

// Whether the slice `(p, len)` is exactly the word `w`: not a prefix of it, not longer, no NUL inside.
static int sf_utf8_is(const void *p, int64_t len, const char *w) {
  size_t n = strlen(w);
  return p && len >= 0 && (uint64_t)len == (uint64_t)n && memcmp(p, w, n) == 0;
}

// ── pure helpers: UTF-8 truncation, UUID v4, ISO-8601 UTC, JSON object slicing ──

static size_t sf_utf8_trunc_len(const char *s, size_t max_bytes) {
  if (!s) return 0;
  size_t n = strlen(s);
  if (n <= max_bytes) return n;
  size_t end = max_bytes;
  // Back up over UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte sequence.
  while (end > 0 && (((unsigned char)s[end] & 0xC0u) == 0x80u)) end--;
  return end;
}

static int sf_is_ws(char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

// Extracts the trimmed inner content of a JSON object `{ ... }`. Returns 1 if `json` is `{...}`, else 0.
static int sf_json_object_inner(const char *json, const char **inner_start, size_t *inner_len) {
  if (!json) return 0;
  const char *p = json;
  while (*p && sf_is_ws(*p)) p++;
  if (*p != '{') return 0;
  const char *end = p + strlen(p);
  while (end > p && sf_is_ws(end[-1])) end--;
  if (end - p < 2 || end[-1] != '}') return 0;
  const char *s = p + 1;
  const char *e = end - 1;
  while (s < e && sf_is_ws(*s)) s++;
  while (e > s && sf_is_ws(e[-1])) e--;
  *inner_start = s;
  *inner_len = (size_t)(e - s);
  return 1;
}

static void sf_win_format_uuid(const uint8_t bytes16[16], char out37[37]) {
  uint8_t b[16];
  memcpy(b, bytes16, 16);
  b[6] = (uint8_t)((b[6] & 0x0Fu) | 0x40u);
  b[8] = (uint8_t)((b[8] & 0x3Fu) | 0x80u);
  snprintf(out37, 37,
           "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
           (unsigned)b[0], (unsigned)b[1], (unsigned)b[2], (unsigned)b[3],
           (unsigned)b[4], (unsigned)b[5], (unsigned)b[6], (unsigned)b[7],
           (unsigned)b[8], (unsigned)b[9], (unsigned)b[10], (unsigned)b[11],
           (unsigned)b[12], (unsigned)b[13], (unsigned)b[14], (unsigned)b[15]);
}

static void sf_win_format_iso_utc(int year, int month, int day, int hour, int min, int sec, int ms, char out25[25]) {
  snprintf(out25, 25, "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", year, month, day, hour, min, sec, ms);
}

// ── PostHog /batch/ payload builders (pure C) ──

static char *sf_win_build_batch_exception(
    const char *api_key,
    const char *distinct_id,
    const char *uuid,
    const char *timestamp_iso,
    const char *type,
    const char *value,
    const char *reason,
    const char *here_json) {
  if (!api_key || !*api_key || !distinct_id || !uuid || !timestamp_iso || !type || !reason) return NULL;
  const char *h_inner = NULL;
  size_t h_len = 0;
  if (here_json && !sf_json_object_inner(here_json, &h_inner, &h_len)) return NULL;

  sf_buf b;
  sf_buf_init(&b, 512);
  sf_buf_put_str(&b, "{\"api_key\":");
  sf_buf_put_json_str(&b, api_key);
  sf_buf_put_str(&b, ",\"batch\":[{\"event\":\"$exception\",\"distinct_id\":");
  sf_buf_put_json_str(&b, distinct_id);
  sf_buf_put_str(&b, ",\"uuid\":");
  sf_buf_put_json_str(&b, uuid);
  sf_buf_put_str(&b, ",\"timestamp\":");
  sf_buf_put_json_str(&b, timestamp_iso);
  sf_buf_put_str(&b, ",\"properties\":{");
  if (h_len > 0) {
    sf_buf_put_bytes(&b, h_inner, h_len);
    sf_buf_put_char(&b, ',');
  }
  sf_buf_put_str(&b, "\"reason\":");
  sf_buf_put_json_str(&b, reason);
  sf_buf_put_str(&b, ",\"$exception_level\":\"error\",\"$exception_list\":[{\"type\":");
  sf_buf_put_json_str(&b, type);
  sf_buf_put_str(&b, ",\"value\":");
  const char *v = value ? value : "";
  sf_buf_put_json_str_n(&b, v, sf_utf8_trunc_len(v, 1000));
  sf_buf_put_str(&b, ",\"mechanism\":{\"handled\":true,\"synthetic\":true,\"type\":\"stillfail\"}}]}}]}");
  return sf_buf_take(&b);
}

static char *sf_win_build_batch_hang(
    const char *api_key,
    const char *distinct_id,
    const char *uuid,
    const char *timestamp_iso,
    const char *event_name,
    const char *payload_json,
    const char *here_json) {
  if (!api_key || !*api_key || !distinct_id || !uuid || !timestamp_iso || !event_name || !payload_json) return NULL;
  const char *p_inner = NULL;
  size_t p_len = 0;
  if (!sf_json_object_inner(payload_json, &p_inner, &p_len)) return NULL;
  const char *h_inner = NULL;
  size_t h_len = 0;
  if (here_json && !sf_json_object_inner(here_json, &h_inner, &h_len)) return NULL;

  sf_buf b;
  sf_buf_init(&b, 512 + p_len);
  sf_buf_put_str(&b, "{\"api_key\":");
  sf_buf_put_json_str(&b, api_key);
  sf_buf_put_str(&b, ",\"batch\":[{\"event\":");
  sf_buf_put_json_str(&b, event_name);
  sf_buf_put_str(&b, ",\"distinct_id\":");
  sf_buf_put_json_str(&b, distinct_id);
  sf_buf_put_str(&b, ",\"uuid\":");
  sf_buf_put_json_str(&b, uuid);
  sf_buf_put_str(&b, ",\"timestamp\":");
  sf_buf_put_json_str(&b, timestamp_iso);
  sf_buf_put_str(&b, ",\"properties\":{");
  if (h_len > 0) sf_buf_put_bytes(&b, h_inner, h_len);
  if (h_len > 0 && p_len > 0) sf_buf_put_char(&b, ',');
  if (p_len > 0) sf_buf_put_bytes(&b, p_inner, p_len);
  sf_buf_put_str(&b, "}}]}");
  return sf_buf_take(&b);
}

// ── reports.json parsing and formatting (pure C) ──

static const char *sf_rjson_ws(const char *p) {
  while (*p && sf_is_ws(*p)) p++;
  return p;
}

static const char *sf_rjson_skip_str(const char *p) {
  if (*p != '"') return NULL;
  for (p++; *p; p++) {
    if (*p == '\\' && p[1]) p++;
    else if (*p == '"') return p + 1;
  }
  return NULL;
}

static const char *sf_rjson_skip_val(const char *p) {
  p = sf_rjson_ws(p);
  if (*p == '"') return sf_rjson_skip_str(p);
  if (*p == '{' || *p == '[') {
    char close = *p == '{' ? '}' : ']';
    int is_obj = *p == '{';
    p = sf_rjson_ws(p + 1);
    if (*p == close) return p + 1;
    while (*p) {
      if (is_obj) {
        p = sf_rjson_skip_str(p);
        if (!p) return NULL;
        p = sf_rjson_ws(p);
        if (*p != ':') return NULL;
        p++;
      }
      p = sf_rjson_skip_val(p);
      if (!p) return NULL;
      p = sf_rjson_ws(p);
      if (*p == ',') p = sf_rjson_ws(p + 1);
      else if (*p == close) return p + 1;
      else return NULL;
    }
    return NULL;
  }
  const char *s = p;
  while (*p && *p != ',' && *p != '}' && *p != ']' && !sf_is_ws(*p)) p++;
  return p == s ? NULL : p;
}

static int sf_hex_digit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static int sf_parse_hex4(const char *p, unsigned *out) {
  unsigned v = 0;
  for (int i = 0; i < 4; i++) {
    int d = sf_hex_digit(p[i]);
    if (d < 0) return 0;
    v = (v << 4) | (unsigned)d;
  }
  *out = v;
  return 1;
}

static void sf_append_utf8(char *out, size_t cap, size_t *o, unsigned cp) {
  if (cap == 0) return;
  char tmp[4];
  size_t n = 0;
  if (cp < 0x80u) {
    tmp[0] = (char)cp;
    n = 1;
  } else if (cp < 0x800u) {
    tmp[0] = (char)(0xC0u | (cp >> 6));
    tmp[1] = (char)(0x80u | (cp & 0x3Fu));
    n = 2;
  } else if (cp < 0x10000u) {
    tmp[0] = (char)(0xE0u | (cp >> 12));
    tmp[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
    tmp[2] = (char)(0x80u | (cp & 0x3Fu));
    n = 3;
  } else {
    tmp[0] = (char)(0xF0u | (cp >> 18));
    tmp[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
    tmp[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
    tmp[3] = (char)(0x80u | (cp & 0x3Fu));
    n = 4;
  }
  if (*o + n < cap) {
    memcpy(out + *o, tmp, n);
    *o += n;
  }
}

static const char *sf_rjson_read_str(const char *p, char *out, size_t cap) {
  const char *end = sf_rjson_skip_str(p);
  if (!end) return NULL;
  if (!out || cap == 0) return end;
  size_t o = 0;
  for (const char *c = p + 1; c < end - 1; c++) {
    if (*c != '\\') {
      if (o + 1 < cap) out[o++] = *c;
      continue;
    }
    c++;
    if (c >= end - 1) break;
    switch (*c) {
      case 'n': if (o + 1 < cap) out[o++] = '\n'; break;
      case 'r': if (o + 1 < cap) out[o++] = '\r'; break;
      case 't': if (o + 1 < cap) out[o++] = '\t'; break;
      case 'b': if (o + 1 < cap) out[o++] = '\b'; break;
      case 'f': if (o + 1 < cap) out[o++] = '\f'; break;
      case 'u': {
        unsigned cp = 0xFFFDu;
        if (c + 4 < end - 1 && sf_parse_hex4(c + 1, &cp)) {
          c += 4;
          unsigned lo = 0;
          if (cp >= 0xD800u && cp < 0xDC00u && c + 6 < end - 1 && c[1] == '\\' && c[2] == 'u' && sf_parse_hex4(c + 3, &lo) &&
              lo >= 0xDC00u && lo < 0xE000u) {
            cp = 0x10000u + ((cp - 0xD800u) << 10) + (lo - 0xDC00u);
            c += 6;
          }
        }
        sf_append_utf8(out, cap, &o, cp);
        break;
      }
      default:
        if (o + 1 < cap) out[o++] = *c;
        break;
    }
  }
  out[o] = '\0';
  return end;
}

static void sf_win_parse_reports_json(const char *text, int *reporting, char *account_buf, size_t account_cap) {
  if (reporting) *reporting = 1;
  if (account_buf && account_cap > 0) account_buf[0] = '\0';
  if (!text) return;
  const char *p = sf_rjson_ws(text);
  if (*p != '{') return;
  p = sf_rjson_ws(p + 1);
  while (*p == '"') {
    char key[64];
    key[0] = '\0';
    p = sf_rjson_read_str(p, key, sizeof key);
    if (!p) return;
    p = sf_rjson_ws(p);
    if (*p != ':') return;
    p = sf_rjson_ws(p + 1);
    if (strcmp(key, "reporting") == 0) {
      if (strncmp(p, "true", 4) == 0 && (p[4] == '\0' || p[4] == ',' || p[4] == '}' || sf_is_ws(p[4]))) {
        if (reporting) *reporting = 1;
      } else if (strncmp(p, "false", 5) == 0 && (p[5] == '\0' || p[5] == ',' || p[5] == '}' || sf_is_ws(p[5]))) {
        if (reporting) *reporting = 0;
      }
      p = sf_rjson_skip_val(p);
    } else if (strcmp(key, "account") == 0 && *p == '"') {
      p = sf_rjson_read_str(p, account_buf, account_cap);
    } else {
      p = sf_rjson_skip_val(p);
    }
    if (!p) return;
    p = sf_rjson_ws(p);
    if (*p == ',') p = sf_rjson_ws(p + 1);
    else break;
  }
}

static char *sf_win_format_reports_json(int reporting, const char *account) {
  sf_buf b;
  sf_buf_init(&b, 128);
  sf_buf_put_str(&b, "{\"reporting\":");
  sf_buf_put_str(&b, reporting ? "true" : "false");
  if (account && *account) {
    sf_buf_put_str(&b, ",\"account\":");
    sf_buf_put_json_str(&b, account);
  }
  sf_buf_put_char(&b, '}');
  return sf_buf_take(&b);
}

// ── crash & watchdog records: pure C serialization, parsing, fingerprinting & rate-limit ──

#define SF_WIN_MAX_FRAMES 32
#define SF_WIN_MAX_KEPT 20
#define SF_WIN_WD_THRESHOLD_MS 2500ULL
#define SF_WIN_WD_WINDOW_MS (10ULL * 60ULL * 1000ULL)
#define SF_WIN_WD_MAX_PER_WINDOW 5

typedef struct {
  char module[64];
  uint64_t offset;
  uint64_t func_offset;
} sf_win_frame;

typedef struct {
  char kind[24];
  char uuid[37];
  char at[25];
  uint32_t exc_code;  // (upstream's `exception_code`: <excpt.h>, which <windows.h> brings after this, defines that name)
  char exception_name[64];
  char fault_module[64];
  uint64_t fault_offset;
  uint64_t hang_ms;
  size_t frame_count;
  sf_win_frame frames[SF_WIN_MAX_FRAMES];
} sf_win_crash_rec;

typedef struct {
  int reported_this_stall;
  uint64_t report_times_ms[SF_WIN_WD_MAX_PER_WINDOW];
  int report_count;
} sf_win_wd_state;

// What ends a process past structured exceptions, recorded as crashes of these codes (customer-defined: bit 29). The
// first and last are also what the core's engine raises for its own C runtime's abort() and std::terminate()
// (client/hermes-host/engine/engine.cpp `kAbortCode`, `kTerminateCode`: keep them the same).
#define SF_WIN_CODE_SIGABRT 0xE05F0001u
#define SF_WIN_CODE_PURECALL 0xE05F0002u
#define SF_WIN_CODE_INVALID_PARAM 0xE05F0003u
#define SF_WIN_CODE_TERMINATE 0xE05F0004u

static const char *sf_win_exception_name(uint32_t code) {
  switch (code) {
    case 0xC0000005u: return "EXCEPTION_ACCESS_VIOLATION";
    case 0xC000001Du: return "EXCEPTION_ILLEGAL_INSTRUCTION";
    case 0xC00000FDu: return "EXCEPTION_STACK_OVERFLOW";
    case 0xC0000094u: return "EXCEPTION_INT_DIVIDE_BY_ZERO";
    case 0xC000008Cu: return "EXCEPTION_ARRAY_BOUNDS_EXCEEDED";
    case 0xC000008Du: return "EXCEPTION_FLT_DENORMAL_OPERAND";
    case 0xC000008Eu: return "EXCEPTION_FLT_DIVIDE_BY_ZERO";
    case 0xC0000090u: return "EXCEPTION_FLT_INVALID_OPERATION";
    case 0xC0000091u: return "EXCEPTION_FLT_OVERFLOW";
    case 0xC0000093u: return "EXCEPTION_FLT_UNDERFLOW";
    case 0xC0000096u: return "EXCEPTION_PRIV_INSTRUCTION";
    case 0xC0000006u: return "EXCEPTION_IN_PAGE_ERROR";
    case 0x80000002u: return "EXCEPTION_DATATYPE_MISALIGNMENT";
    case 0x80000003u: return "EXCEPTION_BREAKPOINT";
    case 0xC0000409u: return "STATUS_STACK_BUFFER_OVERRUN";
    case 0xC0000374u: return "STATUS_HEAP_CORRUPTION";
    case 0xC0000417u: return "STATUS_INVALID_CRUNTIME_PARAMETER";
    case SF_WIN_CODE_SIGABRT: return "SIGABRT";
    case SF_WIN_CODE_PURECALL: return "PURECALL";
    case SF_WIN_CODE_INVALID_PARAM: return "INVALID_PARAM";
    case SF_WIN_CODE_TERMINATE: return "TERMINATE";
    default: return NULL;
  }
}

static void sf_win_format_exception_name(uint32_t code, char *buf, size_t cap) {
  if (!buf || cap == 0) return;
  const char *known = sf_win_exception_name(code);
  if (known) snprintf(buf, cap, "%s", known);
  else snprintf(buf, cap, "EXCEPTION_0x%08X", (unsigned)code);
}

// Fixed-buffer JSON writer (zero heap allocation, safe inside SetUnhandledExceptionFilter).
typedef struct {
  char *buf;
  size_t cap;
  size_t len;
  int overflow;
} sf_fbuf;

static void sf_fbuf_put_char(sf_fbuf *b, char c) {
  if (b->overflow || b->len + 1 >= b->cap) {
    b->overflow = 1;
    return;
  }
  b->buf[b->len++] = c;
  b->buf[b->len] = '\0';
}

static void sf_fbuf_put_str(sf_fbuf *b, const char *s) {
  if (!s) return;
  while (*s) sf_fbuf_put_char(b, *s++);
}

static void sf_fbuf_put_u64(sf_fbuf *b, uint64_t v) {
  char tmp[32];
  snprintf(tmp, sizeof tmp, "%llu", (unsigned long long)v);
  sf_fbuf_put_str(b, tmp);
}

static void sf_fbuf_put_json_str(sf_fbuf *b, const char *s) {
  if (!s) s = "";
  sf_fbuf_put_char(b, '"');
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    switch (c) {
      case '"': sf_fbuf_put_str(b, "\\\""); break;
      case '\\': sf_fbuf_put_str(b, "\\\\"); break;
      case '\b': sf_fbuf_put_str(b, "\\b"); break;
      case '\f': sf_fbuf_put_str(b, "\\f"); break;
      case '\n': sf_fbuf_put_str(b, "\\n"); break;
      case '\r': sf_fbuf_put_str(b, "\\r"); break;
      case '\t': sf_fbuf_put_str(b, "\\t"); break;
      default:
        if (c < 0x20u) {
          char esc[7];
          snprintf(esc, sizeof esc, "\\u00%02x", (unsigned)c);
          sf_fbuf_put_str(b, esc);
        } else {
          sf_fbuf_put_char(b, (char)c);
        }
        break;
    }
  }
  sf_fbuf_put_char(b, '"');
}

static size_t sf_win_write_crash_json_buf(const sf_win_crash_rec *rec, char *buf, size_t cap) {
  if (!rec || !buf || cap < 2) return 0;
  sf_fbuf b;
  b.buf = buf;
  b.cap = cap;
  b.len = 0;
  b.overflow = 0;
  buf[0] = '\0';
  sf_fbuf_put_str(&b, "{\"kind\":");
  sf_fbuf_put_json_str(&b, rec->kind);
  sf_fbuf_put_str(&b, ",\"uuid\":");
  sf_fbuf_put_json_str(&b, rec->uuid);
  sf_fbuf_put_str(&b, ",\"at\":");
  sf_fbuf_put_json_str(&b, rec->at);
  if (strcmp(rec->kind, "watchdog_hang") == 0) {
    sf_fbuf_put_str(&b, ",\"hang_ms\":");
    sf_fbuf_put_u64(&b, rec->hang_ms);
    if (rec->frame_count > 0) {
      sf_fbuf_put_str(&b, ",\"frames\":[");
      size_t n = rec->frame_count > SF_WIN_MAX_FRAMES ? SF_WIN_MAX_FRAMES : rec->frame_count;
      for (size_t i = 0; i < n; i++) {
        if (i > 0) sf_fbuf_put_char(&b, ',');
        sf_fbuf_put_str(&b, "{\"module\":");
        sf_fbuf_put_json_str(&b, rec->frames[i].module);
        sf_fbuf_put_str(&b, ",\"offset\":");
        sf_fbuf_put_u64(&b, rec->frames[i].offset);
        if (rec->frames[i].func_offset > 0) {
          sf_fbuf_put_str(&b, ",\"func_offset\":");
          sf_fbuf_put_u64(&b, rec->frames[i].func_offset);
        }
        sf_fbuf_put_char(&b, '}');
      }
      sf_fbuf_put_char(&b, ']');
    }
  } else {
    sf_fbuf_put_str(&b, ",\"exception_code\":");
    sf_fbuf_put_u64(&b, (uint64_t)rec->exc_code);
    sf_fbuf_put_str(&b, ",\"exception_name\":");
    sf_fbuf_put_json_str(&b, rec->exception_name);
    if (rec->fault_module[0]) {
      sf_fbuf_put_str(&b, ",\"fault_module\":");
      sf_fbuf_put_json_str(&b, rec->fault_module);
      sf_fbuf_put_str(&b, ",\"fault_offset\":");
      sf_fbuf_put_u64(&b, rec->fault_offset);
    }
    sf_fbuf_put_str(&b, ",\"frames\":[");
    size_t n = rec->frame_count > SF_WIN_MAX_FRAMES ? SF_WIN_MAX_FRAMES : rec->frame_count;
    for (size_t i = 0; i < n; i++) {
      if (i > 0) sf_fbuf_put_char(&b, ',');
      sf_fbuf_put_str(&b, "{\"module\":");
      sf_fbuf_put_json_str(&b, rec->frames[i].module);
      sf_fbuf_put_str(&b, ",\"offset\":");
      sf_fbuf_put_u64(&b, rec->frames[i].offset);
      sf_fbuf_put_char(&b, '}');
    }
    sf_fbuf_put_char(&b, ']');
  }
  sf_fbuf_put_char(&b, '}');
  return b.overflow ? 0 : b.len;
}

static const char *sf_rjson_read_u64(const char *p, uint64_t *out) {
  p = sf_rjson_ws(p);
  if (*p < '0' || *p > '9') return NULL;
  uint64_t v = 0;
  while (*p >= '0' && *p <= '9') {
    uint64_t d = (uint64_t)(*p - '0');
    if (v <= (UINT64_MAX - d) / 10ULL) v = v * 10ULL + d;
    p++;
  }
  if (out) *out = v;
  return p;
}

static int sf_win_parse_crash_json(const char *text, sf_win_crash_rec *out) {
  if (!out) return 0;
  memset(out, 0, sizeof *out);
  if (!text) return 0;
  const char *p = sf_rjson_ws(text);
  if (*p != '{') return 0;
  p = sf_rjson_ws(p + 1);
  while (*p == '"') {
    char key[64];
    key[0] = '\0';
    p = sf_rjson_read_str(p, key, sizeof key);
    if (!p) return 0;
    p = sf_rjson_ws(p);
    if (*p != ':') return 0;
    p = sf_rjson_ws(p + 1);
    if (strcmp(key, "kind") == 0 && *p == '"') {
      p = sf_rjson_read_str(p, out->kind, sizeof out->kind);
    } else if (strcmp(key, "uuid") == 0 && *p == '"') {
      p = sf_rjson_read_str(p, out->uuid, sizeof out->uuid);
    } else if (strcmp(key, "at") == 0 && *p == '"') {
      p = sf_rjson_read_str(p, out->at, sizeof out->at);
    } else if (strcmp(key, "exception_name") == 0 && *p == '"') {
      p = sf_rjson_read_str(p, out->exception_name, sizeof out->exception_name);
    } else if (strcmp(key, "fault_module") == 0 && *p == '"') {
      p = sf_rjson_read_str(p, out->fault_module, sizeof out->fault_module);
    } else if (strcmp(key, "exception_code") == 0) {
      uint64_t v = 0;
      p = sf_rjson_read_u64(p, &v);
      out->exc_code = (uint32_t)v;
    } else if (strcmp(key, "fault_offset") == 0) {
      p = sf_rjson_read_u64(p, &out->fault_offset);
    } else if (strcmp(key, "hang_ms") == 0) {
      p = sf_rjson_read_u64(p, &out->hang_ms);
    } else if (strcmp(key, "frames") == 0 && *p == '[') {
      p = sf_rjson_ws(p + 1);
      while (*p && *p != ']') {
        if (*p != '{') return 0;
        p = sf_rjson_ws(p + 1);
        sf_win_frame fr;
        memset(&fr, 0, sizeof fr);
        while (*p == '"') {
          char fk[32];
          fk[0] = '\0';
          p = sf_rjson_read_str(p, fk, sizeof fk);
          if (!p) return 0;
          p = sf_rjson_ws(p);
          if (*p != ':') return 0;
          p = sf_rjson_ws(p + 1);
          if (strcmp(fk, "module") == 0 && *p == '"') {
            p = sf_rjson_read_str(p, fr.module, sizeof fr.module);
          } else if (strcmp(fk, "offset") == 0) {
            p = sf_rjson_read_u64(p, &fr.offset);
          } else if (strcmp(fk, "func_offset") == 0) {
            p = sf_rjson_read_u64(p, &fr.func_offset);
          } else {
            p = sf_rjson_skip_val(p);
          }
          if (!p) return 0;
          p = sf_rjson_ws(p);
          if (*p == ',') p = sf_rjson_ws(p + 1);
          else break;
        }
        if (*p != '}') return 0;
        p = sf_rjson_ws(p + 1);
        if (out->frame_count < SF_WIN_MAX_FRAMES && fr.module[0]) {
          out->frames[out->frame_count++] = fr;
        }
        if (*p == ',') p = sf_rjson_ws(p + 1);
        else break;
      }
      if (*p != ']') return 0;
      p++;
    } else {
      p = sf_rjson_skip_val(p);
    }
    if (!p) return 0;
    p = sf_rjson_ws(p);
    if (*p == ',') p = sf_rjson_ws(p + 1);
    else break;
  }
  if (!out->uuid[0] || !out->at[0]) return 0;
  if (strcmp(out->kind, "crash") != 0 && strcmp(out->kind, "watchdog_hang") != 0) return 0;
  if (strcmp(out->kind, "watchdog_hang") == 0 && out->hang_ms == 0) return 0;
  return 1;
}

static void sf_win_build_crash_fingerprint(const sf_win_crash_rec *rec, char *out, size_t cap) {
  if (!out || cap == 0) return;
  out[0] = '\0';
  if (!rec) return;
  if (strcmp(rec->kind, "watchdog_hang") == 0) {
    if (rec->frame_count > 0) {
      sf_fbuf b;
      b.buf = out;
      b.cap = cap;
      b.len = 0;
      b.overflow = 0;
      sf_fbuf_put_str(&b, "windows:MainThreadHang:");
      // Use function-entry RVAs (from .pdata RUNTIME_FUNCTION::BeginAddress) over top 4 frames so CPU-bound
      // hangs inside a loop group into one issue instead of fragmenting by instruction offset.
      size_t lim = rec->frame_count < 4 ? rec->frame_count : 4;
      for (size_t i = 0; i < lim; i++) {
        if (i > 0) sf_fbuf_put_char(&b, '|');
        uint64_t fo = rec->frames[i].func_offset ? rec->frames[i].func_offset : rec->frames[i].offset;
        char seg[96];
        snprintf(seg, sizeof seg, "%s + 0x%llx", rec->frames[i].module, (unsigned long long)fo);
        sf_fbuf_put_str(&b, seg);
      }
      return;
    }
    snprintf(out, cap, "windows:MainThreadHang:watchdog");
    return;
  }
  const char *type = rec->exception_name[0] ? rec->exception_name : "Crash";
  sf_fbuf b;
  b.buf = out;
  b.cap = cap;
  b.len = 0;
  b.overflow = 0;
  if (rec->frame_count > 0) {
    sf_fbuf_put_str(&b, "windows:");
    sf_fbuf_put_str(&b, type);
    sf_fbuf_put_char(&b, ':');
    size_t lim = rec->frame_count < 6 ? rec->frame_count : 6;
    for (size_t i = 0; i < lim; i++) {
      if (i > 0) sf_fbuf_put_char(&b, '|');
      char seg[96];
      snprintf(seg, sizeof seg, "%s + 0x%llx", rec->frames[i].module, (unsigned long long)rec->frames[i].offset);
      sf_fbuf_put_str(&b, seg);
    }
  } else if (rec->fault_module[0]) {
    snprintf(out, cap, "windows:%s:%s + 0x%llx", type, rec->fault_module, (unsigned long long)rec->fault_offset);
  }
}

static char *sf_win_build_batch_crash(const char *api_key, const char *distinct_id, const sf_win_crash_rec *rec,
                                      const char *here_json) {
  if (!api_key || !*api_key || !distinct_id || !*distinct_id || !rec || !rec->uuid[0] || !rec->at[0]) return NULL;
  int is_wd = strcmp(rec->kind, "watchdog_hang") == 0;
  int is_crash = strcmp(rec->kind, "crash") == 0;
  if (!is_wd && !is_crash) return NULL;
  const char *h_inner = NULL;
  size_t h_len = 0;
  if (here_json && !sf_json_object_inner(here_json, &h_inner, &h_len)) return NULL;

  char fp[512];
  sf_win_build_crash_fingerprint(rec, fp, sizeof fp);

  sf_buf b;
  sf_buf_init(&b, 1024);
  sf_buf_put_str(&b, "{\"api_key\":");
  sf_buf_put_json_str(&b, api_key);
  sf_buf_put_str(&b, ",\"batch\":[{\"event\":\"$exception\",\"distinct_id\":");
  sf_buf_put_json_str(&b, distinct_id);
  sf_buf_put_str(&b, ",\"uuid\":");
  sf_buf_put_json_str(&b, rec->uuid);
  sf_buf_put_str(&b, ",\"timestamp\":");
  sf_buf_put_json_str(&b, rec->at);
  sf_buf_put_str(&b, ",\"properties\":{");
  if (h_len > 0) {
    sf_buf_put_bytes(&b, h_inner, h_len);
    sf_buf_put_char(&b, ',');
  }
  if (is_wd) {
    char num[32], val[96];
    snprintf(num, sizeof num, "%llu", (unsigned long long)rec->hang_ms);
    snprintf(val, sizeof val, "the main thread did not respond for %.1f s", (double)rec->hang_ms / 1000.0);
    sf_buf_put_str(&b, "\"reason\":\"watchdog_hang\",\"hang_ms\":");
    sf_buf_put_str(&b, num);
    if (rec->frame_count > 0) {
      sf_buf_put_str(&b, ",\"frames\":[");
      size_t n = rec->frame_count > SF_WIN_MAX_FRAMES ? SF_WIN_MAX_FRAMES : rec->frame_count;
      for (size_t i = 0; i < n; i++) {
        if (i > 0) sf_buf_put_char(&b, ',');
        char off_num[32];
        snprintf(off_num, sizeof off_num, "%llu", (unsigned long long)rec->frames[i].offset);
        sf_buf_put_str(&b, "{\"binary\":");
        sf_buf_put_json_str(&b, rec->frames[i].module);
        sf_buf_put_str(&b, ",\"offset\":");
        sf_buf_put_str(&b, off_num);
        sf_buf_put_char(&b, '}');
      }
      sf_buf_put_str(&b, "],\"trace\":");
      sf_buf trace;
      sf_buf_init(&trace, 256);
      sf_buf_put_str(&trace, val);
      sf_buf_put_str(&trace, "\nMain thread:\n");
      for (size_t i = 0; i < n; i++) {
        char line[128];
        snprintf(line, sizeof line, "%-3u %s + 0x%llx\n", (unsigned)i, rec->frames[i].module,
                 (unsigned long long)rec->frames[i].offset);
        sf_buf_put_str(&trace, line);
      }
      char *trace_str = sf_buf_take(&trace);
      sf_buf_put_json_str(&b, trace_str ? trace_str : "");
      free(trace_str);
    }
    sf_buf_put_str(&b, ",\"$exception_level\":\"error\",\"$exception_fingerprint\":");
    sf_buf_put_json_str(&b, fp);
    sf_buf_put_str(&b, ",\"$exception_list\":[{\"type\":\"MainThreadHang\",\"value\":");
    sf_buf_put_json_str(&b, val);
    sf_buf_put_str(&b, ",\"mechanism\":{\"handled\":false,\"synthetic\":false,\"type\":\"watchdog\"}}]}}]}");
  } else {
    const char *type = rec->exception_name[0] ? rec->exception_name : "Crash";
    char num[32], val[192];
    snprintf(num, sizeof num, "%u", (unsigned)rec->exc_code);
    if (rec->fault_module[0]) {
      snprintf(val, sizeof val, "%s (0x%08X) at %s + 0x%llx", type, (unsigned)rec->exc_code, rec->fault_module,
               (unsigned long long)rec->fault_offset);
    } else {
      snprintf(val, sizeof val, "%s (0x%08X)", type, (unsigned)rec->exc_code);
    }
    sf_buf_put_str(&b, "\"reason\":\"crash\",\"exception_code\":");
    sf_buf_put_str(&b, num);
    if (rec->fault_module[0]) {
      char off_num[32];
      snprintf(off_num, sizeof off_num, "%llu", (unsigned long long)rec->fault_offset);
      sf_buf_put_str(&b, ",\"fault_module\":");
      sf_buf_put_json_str(&b, rec->fault_module);
      sf_buf_put_str(&b, ",\"fault_offset\":");
      sf_buf_put_str(&b, off_num);
    }
    sf_buf_put_str(&b, ",\"frames\":[");
    size_t n = rec->frame_count > SF_WIN_MAX_FRAMES ? SF_WIN_MAX_FRAMES : rec->frame_count;
    for (size_t i = 0; i < n; i++) {
      if (i > 0) sf_buf_put_char(&b, ',');
      char off_num[32];
      snprintf(off_num, sizeof off_num, "%llu", (unsigned long long)rec->frames[i].offset);
      sf_buf_put_str(&b, "{\"binary\":");
      sf_buf_put_json_str(&b, rec->frames[i].module);
      sf_buf_put_str(&b, ",\"offset\":");
      sf_buf_put_str(&b, off_num);
      sf_buf_put_char(&b, '}');
    }
    sf_buf_put_str(&b, "],\"trace\":");
    sf_buf trace;
    sf_buf_init(&trace, 256);
    sf_buf_put_str(&trace, val);
    sf_buf_put_str(&trace, "\nCrashed thread:\n");
    for (size_t i = 0; i < n; i++) {
      char line[128];
      snprintf(line, sizeof line, "%-3u %s + 0x%llx\n", (unsigned)i, rec->frames[i].module,
               (unsigned long long)rec->frames[i].offset);
      sf_buf_put_str(&trace, line);
    }
    char *trace_str = sf_buf_take(&trace);
    sf_buf_put_json_str(&b, trace_str ? trace_str : "");
    free(trace_str);
    if (fp[0]) {
      sf_buf_put_str(&b, ",\"$exception_fingerprint\":");
      sf_buf_put_json_str(&b, fp);
    }
    sf_buf_put_str(&b, ",\"$exception_level\":\"fatal\",\"$exception_list\":[{\"type\":");
    sf_buf_put_json_str(&b, type);
    sf_buf_put_str(&b, ",\"value\":");
    sf_buf_put_json_str(&b, val);
    sf_buf_put_str(&b, ",\"mechanism\":{\"handled\":false,\"synthetic\":false,\"type\":\"seh\"}}]}}]}");
  }
  return sf_buf_take(&b);
}

static int sf_win_wd_on_probe(sf_win_wd_state *st, int active, int timed_out, uint64_t elapsed_ms,
                              uint64_t now_unbiased_ms, uint64_t *out_hang_ms) {
  if (out_hang_ms) *out_hang_ms = 0;
  if (!st) return 0;
  if (!active || !timed_out) {
    st->reported_this_stall = 0;
    return 0;
  }
  if (elapsed_ms < SF_WIN_WD_THRESHOLD_MS || st->reported_this_stall) return 0;
  int kept = 0;
  for (int i = 0; i < st->report_count; i++) {
    if (now_unbiased_ms >= st->report_times_ms[i] && (now_unbiased_ms - st->report_times_ms[i]) < SF_WIN_WD_WINDOW_MS) {
      st->report_times_ms[kept++] = st->report_times_ms[i];
    }
  }
  st->report_count = kept;
  st->reported_this_stall = 1;
  if (st->report_count < SF_WIN_WD_MAX_PER_WINDOW) {
    st->report_times_ms[st->report_count++] = now_unbiased_ms;
    if (out_hang_ms) *out_hang_ms = elapsed_ms;
    return 1;
  }
  return 0;
}

static int32_t sf_win_crash_mask_for_kind(const char *kind) {
  if (!kind) return 0;
  if (strcmp(kind, "crash") == 0) return 1;
  if (strcmp(kind, "watchdog_hang") == 0) return 2;
  if (strcmp(kind, "memory_runaway") == 0) return 4;
  if (strcmp(kind, "hang") == 0) return 8;
  return 0;
}

// ── a crash's or hang's detail for Cloud Trace (`packages/stillfail`'s `report_crash_pending`, `host_detail`) ──

#define SF_WIN_DETAIL_MAX 480
#define SF_WIN_DETAIL_FRAMES 6

// A module's name as the detail says it: its base name alone (what follows the last `\` or `/`), of letters, digits
// and `._+-` only (anything else `_`, so no path, user name or odd byte gets out), at most 48 bytes; "unknown" for none.
static void sf_win_safe_module(const char *in, char *out, size_t cap) {
  if (!out || cap == 0) return;
  out[0] = '\0';
  const char *base = in ? in : "";
  for (const char *p = base; *p; p++) {
    if (*p == '\\' || *p == '/') base = p + 1;
  }
  size_t lim = cap - 1 < 48 ? cap - 1 : 48, o = 0;
  for (const char *p = base; *p && o < lim; p++) {
    char c = *p;
    int ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '+' ||
             c == '-';
    out[o++] = ok ? c : '_';
  }
  out[o] = '\0';
  if (o == 0) snprintf(out, cap, "unknown");
}

// The exception's name without Windows' `EXCEPTION_` / `STATUS_` head (ACCESS_VIOLATION, STACK_BUFFER_OVERRUN,
// SIGABRT), from the record's name, else its code's, else "UNKNOWN"; of `[A-Z0-9_]` alone, at most 40 bytes.
static void sf_win_short_exception_name(const sf_win_crash_rec *rec, char *out, size_t cap) {
  if (!out || cap == 0) return;
  char full[64];
  if (rec->exception_name[0]) snprintf(full, sizeof full, "%s", rec->exception_name);
  else sf_win_format_exception_name(rec->exc_code, full, sizeof full);
  const char *name = full;
  if (strncmp(name, "EXCEPTION_", 10) == 0 && name[10]) name += 10;
  else if (strncmp(name, "STATUS_", 7) == 0 && name[7]) name += 7;
  size_t lim = cap - 1 < 40 ? cap - 1 : 40, o = 0;
  for (const char *p = name; *p && o < lim; p++) {
    char c = *p;
    int ok = (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
    if (c >= 'a' && c <= 'z') c = (char)(c - 'a' + 'A'), ok = 1;
    out[o++] = ok ? c : '_';
  }
  out[o] = '\0';
  if (o == 0) snprintf(out, cap, "UNKNOWN");
}

// One frame as `module+0xoffset`.
static void sf_win_detail_frame(const sf_win_frame *f, char *out, size_t cap) {
  char mod[49];
  sf_win_safe_module(f->module, mod, sizeof mod);
  snprintf(out, cap, "%s+0x%llx", mod, (unsigned long long)f->offset);
}

// What Cloud Trace is told of a crash or a main-thread hang, in `out` (`cap` bytes, NUL-ended), its length (0: none
// for this record): no path, user name or other personal data, only module base names and offsets, at most
// SF_WIN_DETAIL_MAX bytes, frames left out whole where they do not fit.
//   crash:          exc=ACCESS_VIOLATION(0xc0000005) at=stillfail.exe+0x12ab0 frames=stillfail.exe+0x12ab0,d3d11.dll+0x45f0
//   watchdog_hang:  hang_ms=5200 frames=stillfail.exe+0x12ab0,user32.dll+0x1f00
// A crash's frames begin at its faulting frame where the stack walked to it again (those above it are the
// reporter's own and the system's dispatching it), at most SF_WIN_DETAIL_FRAMES of them.
static size_t sf_win_format_trace_detail(const sf_win_crash_rec *rec, char *out, size_t cap) {
  if (!out || cap == 0) return 0;
  out[0] = '\0';
  if (!rec) return 0;
  int is_crash = strcmp(rec->kind, "crash") == 0;
  int is_wd = strcmp(rec->kind, "watchdog_hang") == 0;
  if (!is_crash && !is_wd) return 0;
  size_t lim = cap - 1 < SF_WIN_DETAIL_MAX ? cap - 1 : SF_WIN_DETAIL_MAX;
  char head[160];
  size_t first = 0;
  if (is_crash) {
    char name[41];
    sf_win_short_exception_name(rec, name, sizeof name);
    int n = snprintf(head, sizeof head, "exc=%s(0x%08x)", name, (unsigned)rec->exc_code);
    if (rec->fault_module[0] && n > 0 && (size_t)n < sizeof head) {
      char mod[49];
      sf_win_safe_module(rec->fault_module, mod, sizeof mod);
      snprintf(head + n, sizeof head - (size_t)n, " at=%s+0x%llx", mod, (unsigned long long)rec->fault_offset);
      size_t count = rec->frame_count > SF_WIN_MAX_FRAMES ? SF_WIN_MAX_FRAMES : rec->frame_count;
      for (size_t i = 1; i < count; i++) {
        if (rec->frames[i].offset == rec->fault_offset && strcmp(rec->frames[i].module, rec->fault_module) == 0) {
          first = i;
          break;
        }
      }
    }
  } else {
    snprintf(head, sizeof head, "hang_ms=%llu", (unsigned long long)rec->hang_ms);
  }
  size_t o = strlen(head);
  if (o > lim) o = lim;
  memcpy(out, head, o);
  out[o] = '\0';
  size_t count = rec->frame_count > SF_WIN_MAX_FRAMES ? SF_WIN_MAX_FRAMES : rec->frame_count;
  size_t put = 0;
  for (size_t i = first; i < count && put < SF_WIN_DETAIL_FRAMES; i++) {
    char frame[80];
    sf_win_detail_frame(&rec->frames[i], frame, sizeof frame);
    const char *sep = put == 0 ? " frames=" : ",";
    size_t need = strlen(sep) + strlen(frame);
    if (o + need > lim) break;
    memcpy(out + o, sep, strlen(sep));
    o += strlen(sep);
    memcpy(out + o, frame, strlen(frame));
    o += strlen(frame);
    out[o] = '\0';
    put++;
  }
  return o;
}

// Whether record `a` is later than `b` (their `at`: ISO 8601 UTC, ordered as text).
static int sf_win_rec_later(const sf_win_crash_rec *a, const char *b_at) {
  return !b_at || !b_at[0] || strcmp(a->at, b_at) > 0;
}

#if defined(_WIN32) && (!defined(SF_REPORTS_PURE) || defined(SF_WIN_CAPTURE_TEST))
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#ifdef _MSC_VER
#pragma warning(push)
#pragma warning(disable : 4091)
#endif
#include <dbghelp.h>
#ifdef _MSC_VER
#pragma warning(pop)
#endif

static void sf_win_addr_to_mod(void *addr, char *mod_out, size_t mod_cap, uint64_t *off_out) {
  if (mod_out && mod_cap > 0) mod_out[0] = '\0';
  if (off_out) *off_out = 0;
  if (!addr) return;
  HMODULE hmod = NULL;
  if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                          (LPCWSTR)addr, &hmod) ||
      !hmod) {
    if (mod_out && mod_cap > 0) snprintf(mod_out, mod_cap, "unknown");
    if (off_out) *off_out = (uint64_t)(uintptr_t)addr;
    return;
  }
  if (off_out) *off_out = (uint64_t)((uintptr_t)addr - (uintptr_t)hmod);
  WCHAR wpath[MAX_PATH];
  DWORD n = GetModuleFileNameW(hmod, wpath, MAX_PATH);
  if (n == 0 || n >= MAX_PATH) {
    if (mod_out && mod_cap > 0) snprintf(mod_out, mod_cap, "unknown");
    return;
  }
  wpath[n] = L'\0';
  const WCHAR *base = wpath;
  for (const WCHAR *p = wpath; *p; p++) {
    if (*p == L'\\' || *p == L'/') base = p + 1;
  }
  if (mod_out && mod_cap > 0) {
    int got = WideCharToMultiByte(CP_UTF8, 0, base, -1, mod_out, (int)mod_cap, NULL, NULL);
    if (got <= 0) snprintf(mod_out, mod_cap, "unknown");
    else mod_out[mod_cap - 1] = '\0';
  }
}

#define SF_WIN_WD_STACK_SNAP (128u * 1024u)

#ifndef SF_WIN_MACHINE_ARM64
#define SF_WIN_MACHINE_ARM64 0xAA64u
#endif
#ifndef SF_WIN_MACHINE_AMD64
#define SF_WIN_MACHINE_AMD64 0x8664u
#endif
#ifndef SF_WIN_TARGET_ATTRIBUTE_PACMASK
#define SF_WIN_TARGET_ATTRIBUTE_PACMASK 1u
#endif
#ifndef SF_WIN_TARGET_ATTRIBUTE_PACMASK_LIVETARGET
#define SF_WIN_TARGET_ATTRIBUTE_PACMASK_LIVETARGET 0xffffffffffffffffULL
#endif
#ifndef SF_WIN_STACK_FRAME_TYPE_INLINE
#define SF_WIN_STACK_FRAME_TYPE_INLINE 0x02u
#endif
#ifndef SF_WIN_INLINE_FRAME_CONTEXT_IGNORE
#define SF_WIN_INLINE_FRAME_CONTEXT_IGNORE 0xFFFFFFFFu
#endif

typedef struct {
  DWORD64 sp;
  size_t len;
  DWORD64 region_base;
  DWORD64 region_end;
  unsigned char data[SF_WIN_WD_STACK_SNAP];
} sf_win_wd_snap;

typedef BOOL(WINAPI *sf_win_stack_walk64_fn)(DWORD, HANDLE, HANDLE, LPSTACKFRAME64, PVOID,
                                             PREAD_PROCESS_MEMORY_ROUTINE64, PFUNCTION_TABLE_ACCESS_ROUTINE64,
                                             PGET_MODULE_BASE_ROUTINE64, PTRANSLATE_ADDRESS_ROUTINE64);
typedef BOOLEAN(NTAPI *sf_win_rtl_is_ec_code_fn)(DWORD64);
typedef BOOL(WINAPI *sf_win_is_wow64_process2_fn)(HANDLE, USHORT *, USHORT *);
#ifdef SYM_STKWALK_DEFAULT
typedef BOOL(CALLBACK *sf_win_get_target_attr_fn)(HANDLE, DWORD, DWORD64, DWORD64 *);
typedef BOOL(WINAPI *sf_win_stack_walk2_fn)(DWORD, HANDLE, HANDLE, LPSTACKFRAME_EX, PVOID,
                                            PREAD_PROCESS_MEMORY_ROUTINE64, PFUNCTION_TABLE_ACCESS_ROUTINE64,
                                            PGET_MODULE_BASE_ROUTINE64, PTRANSLATE_ADDRESS_ROUTINE64,
                                            sf_win_get_target_attr_fn, DWORD);
#endif

static SRWLOCK sf_wd_stack_lock = SRWLOCK_INIT;
static sf_win_wd_snap sf_wd_snap;
static int sf_wd_dbg_tried = 0;
static sf_win_stack_walk64_fn sf_wd_stack_walk64 = NULL;
#if defined(_M_X64) || defined(__x86_64__)
static sf_win_rtl_is_ec_code_fn sf_wd_is_ec_code = NULL;
#endif
#if defined(_M_X64) || defined(__x86_64__) || defined(SF_WIN_CAPTURE_TEST)
static USHORT sf_wd_native_machine = 0;
#endif
#ifdef SYM_STKWALK_DEFAULT
static sf_win_stack_walk2_fn sf_wd_stack_walk2 = NULL;
#endif
#ifdef SF_WIN_CAPTURE_TEST
static const char *sf_wd_last_path = "none";
static int sf_wd_last_pc0_ec = 0;
#endif

static USHORT sf_win_query_native_machine(void) {
  HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
  sf_win_is_wow64_process2_fn fn = k32 ? (sf_win_is_wow64_process2_fn)(void *)GetProcAddress(k32, "IsWow64Process2") : NULL;
  if (fn) {
    USHORT proc_m = 0, native_m = 0;
    if (fn(GetCurrentProcess(), &proc_m, &native_m) && native_m != 0) return native_m;
  }
#if defined(_M_ARM64) || defined(__aarch64__)
  return (USHORT)SF_WIN_MACHINE_ARM64;
#elif defined(_M_X64) || defined(__x86_64__)
  return (USHORT)SF_WIN_MACHINE_AMD64;
#else
  return 0;
#endif
}

static void sf_win_wd_load_dbghelp_locked(void) {
  if (sf_wd_dbg_tried) return;
  sf_wd_dbg_tried = 1;
#if defined(_M_X64) || defined(__x86_64__) || defined(SF_WIN_CAPTURE_TEST)
  sf_wd_native_machine = sf_win_query_native_machine();
#endif
#if defined(_M_X64) || defined(__x86_64__)
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll) {
    sf_wd_is_ec_code = (sf_win_rtl_is_ec_code_fn)(void *)GetProcAddress(ntdll, "RtlIsEcCode");
  }
#endif
  // Load strictly from System32 to avoid DLL search-order hijacking; preloaded on the main thread before spawning the
  // watchdog thread so a hang inside DllMain/LoadLibrary cannot deadlock the watchdog on the loader lock.
  HMODULE mod = LoadLibraryExW(L"dbghelp.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (mod) {
#ifdef SYM_STKWALK_DEFAULT
    sf_wd_stack_walk2 = (sf_win_stack_walk2_fn)(void *)GetProcAddress(mod, "StackWalk2");
#endif
    sf_wd_stack_walk64 = (sf_win_stack_walk64_fn)(void *)GetProcAddress(mod, "StackWalk64");
  }
}

static void sf_win_wd_preload(void) {
  AcquireSRWLockExclusive(&sf_wd_stack_lock);
  sf_win_wd_load_dbghelp_locked();
  ReleaseSRWLockExclusive(&sf_wd_stack_lock);
}

static DWORD64 sf_win_strip_ptr(DWORD64 p) {
  // Windows 64-bit user-mode virtual addresses stay within 47 bits (<= 0x00007FFFFFFFFFFF); ARM64/ARM64EC PAC
  // signatures occupy bits 63..47 (including bit 47, e.g. 0xc713ffffaecc41f4 -> 0x00007fffaecc41f4).
  return (p >> 47) != 0 ? (p & 0x00007FFFFFFFFFFFULL) : p;
}

#ifdef SYM_STKWALK_DEFAULT
static BOOL CALLBACK sf_win_wd_get_target_attr(HANDLE hproc, DWORD attr, DWORD64 attr_data, DWORD64 *out_val) {
  (void)hproc;
  (void)attr_data;
  if (!out_val) return FALSE;
  if (attr == SF_WIN_TARGET_ATTRIBUTE_PACMASK) {
    *out_val = SF_WIN_TARGET_ATTRIBUTE_PACMASK_LIVETARGET;
    return TRUE;
  }
  return FALSE;
}
#endif

static BOOL CALLBACK sf_win_wd_read_mem(HANDLE hproc, DWORD64 addr, PVOID buf, DWORD size, LPDWORD got) {
  (void)hproc;
  const sf_win_wd_snap *snap = &sf_wd_snap;
  if (got) *got = 0;
  if (size == 0) return TRUE;
  if (snap->len > 0 && addr >= snap->sp && addr <= snap->sp + snap->len &&
      (DWORD64)size <= (snap->sp + snap->len) - addr) {
    memcpy(buf, snap->data + (size_t)(addr - snap->sp), size);
    if (got) *got = size;
    return TRUE;
  }
  if (snap->region_end > snap->region_base && addr >= snap->region_base && addr < snap->region_end) {
    return FALSE;
  }
  // Only read immutable loaded-module pages (PE unwind tables / code) after target resume.
  HMODULE hmod = NULL;
  if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                          (LPCWSTR)(uintptr_t)addr, &hmod) ||
      !hmod) {
    return FALSE;
  }
  SIZE_T read = 0;
  if (!ReadProcessMemory(GetCurrentProcess(), (LPCVOID)(uintptr_t)addr, buf, size, &read)) return FALSE;
  if (got) *got = (DWORD)read;
  return read == size;
}

static PVOID CALLBACK sf_win_wd_ft_access(HANDLE hproc, DWORD64 addr) {
  (void)hproc;
  addr = sf_win_strip_ptr(addr);
#if defined(_M_X64) || defined(__x86_64__)
  DWORD64 base = 0;
  return (PVOID)RtlLookupFunctionEntry(addr, &base, NULL);
#elif defined(_M_ARM64) || defined(__aarch64__)
  ULONG_PTR base = 0;
  return (PVOID)RtlLookupFunctionEntry((ULONG_PTR)addr, &base, NULL);
#else
  (void)addr;
  return NULL;
#endif
}

static DWORD64 CALLBACK sf_win_wd_mod_base(HANDLE hproc, DWORD64 addr) {
  (void)hproc;
  addr = sf_win_strip_ptr(addr);
#if defined(_M_X64) || defined(__x86_64__)
  DWORD64 base = 0;
  if (RtlLookupFunctionEntry(addr, &base, NULL) != NULL && base != 0) return base;
#elif defined(_M_ARM64) || defined(__aarch64__)
  ULONG_PTR base = 0;
  if (RtlLookupFunctionEntry((ULONG_PTR)addr, &base, NULL) != NULL && base != 0) return (DWORD64)base;
#endif
  HMODULE hmod = NULL;
  if (GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                         (LPCWSTR)(uintptr_t)addr, &hmod) &&
      hmod) {
    return (DWORD64)(uintptr_t)hmod;
  }
  return 0;
}

#if defined(_M_X64) || defined(__x86_64__) || defined(_M_ARM64) || defined(__aarch64__)
static size_t sf_win_wd_run_walk_locked(DWORD machine, const CONTEXT *orig_ctx, DWORD64 pc0, DWORD64 sp0, DWORD64 fp0,
                                        DWORD64 *out_pcs, size_t max_frames, int *used_walk2) {
  if (used_walk2) *used_walk2 = 0;
  if (!orig_ctx || !out_pcs || max_frames == 0) return 0;
  HANDLE proc = GetCurrentProcess();
  size_t depth = 0;
  CONTEXT walk_ctx = *orig_ctx;
#ifdef SYM_STKWALK_DEFAULT
  if (sf_wd_stack_walk2) {
    if (used_walk2) *used_walk2 = 1;
    STACKFRAME_EX sf;
    memset(&sf, 0, sizeof sf);
    sf.StackFrameSize = sizeof sf;
    sf.AddrPC.Offset = pc0;
    sf.AddrPC.Mode = AddrModeFlat;
    sf.AddrStack.Offset = sp0;
    sf.AddrStack.Mode = AddrModeFlat;
    sf.AddrFrame.Offset = fp0;
    sf.AddrFrame.Mode = AddrModeFlat;
    DWORD64 prev_pc = 0, prev_sp = 0;
    while (depth < max_frames) {
      if (!sf_wd_stack_walk2(machine, proc, NULL, &sf, &walk_ctx, sf_win_wd_read_mem, sf_win_wd_ft_access,
                             sf_win_wd_mod_base, NULL, sf_win_wd_get_target_attr, SYM_STKWALK_DEFAULT)) {
        break;
      }
      // If win_stack.h already ran SymInitializeW(GetCurrentProcess(), ...), StackWalk2 can emit inline virtual frames
      // that share PC and SP with their physical parent; skip them instead of tripping the duplicate-frame guard.
      // INLINE_FRAME_CONTEXT layout is { BYTE FrameId; BYTE FrameType; WORD FrameSignature; }.
      if (sf.InlineFrameContext != 0 && sf.InlineFrameContext != SF_WIN_INLINE_FRAME_CONTEXT_IGNORE &&
          ((((sf.InlineFrameContext >> 8) & 0xFFu) & SF_WIN_STACK_FRAME_TYPE_INLINE) != 0)) {
        continue;
      }
      DWORD64 pc = sf_win_strip_ptr(sf.AddrPC.Offset);
      if (!pc) break;
      if (depth > 0 && pc == prev_pc && sf.AddrStack.Offset <= prev_sp) break;
      out_pcs[depth++] = pc;
      prev_pc = pc;
      prev_sp = sf.AddrStack.Offset;
    }
    return depth;
  }
#endif
  if (sf_wd_stack_walk64) {
    STACKFRAME64 sf;
    memset(&sf, 0, sizeof sf);
    sf.AddrPC.Offset = pc0;
    sf.AddrPC.Mode = AddrModeFlat;
    sf.AddrStack.Offset = sp0;
    sf.AddrStack.Mode = AddrModeFlat;
    sf.AddrFrame.Offset = fp0;
    sf.AddrFrame.Mode = AddrModeFlat;
    DWORD64 prev_pc = 0, prev_sp = 0;
    while (depth < max_frames) {
      if (!sf_wd_stack_walk64(machine, proc, NULL, &sf, &walk_ctx, sf_win_wd_read_mem, sf_win_wd_ft_access,
                              sf_win_wd_mod_base, NULL)) {
        break;
      }
      DWORD64 pc = sf_win_strip_ptr(sf.AddrPC.Offset);
      if (!pc) break;
      if (depth > 0 && pc == prev_pc && sf.AddrStack.Offset <= prev_sp) break;
      out_pcs[depth++] = pc;
      prev_pc = pc;
      prev_sp = sf.AddrStack.Offset;
    }
  }
  return depth;
}
#endif

#if defined(_M_X64) || defined(__x86_64__)
/// Returns 1 if `addr` lies inside a currently loaded module image.
static int sf_win_addr_in_module(DWORD64 addr) {
  if (!addr) return 0;
  HMODULE hmod = NULL;
  return (GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                             (LPCWSTR)(uintptr_t)addr, &hmod) &&
          hmod != NULL)
             ? 1
             : 0;
}

/// Validates an AMD64 StackWalk candidate from `(ret_pc, cand_rsp, cand_rbp)`: counts consecutive frames whose PCs
/// resolve to loaded modules (returning 0 unless at least 2 module-backed frames are recovered).
static size_t sf_win_wd_try_x64_handoff_locked(const CONTEXT *orig_ctx, DWORD64 ret_pc, DWORD64 cand_rsp,
                                               DWORD64 cand_rbp, DWORD64 *out_pcs, size_t max_frames, int *used_walk2) {
  CONTEXT seed_ctx = *orig_ctx;
  seed_ctx.Rip = ret_pc;
  seed_ctx.Rsp = cand_rsp;
  seed_ctx.Rbp = cand_rbp;
  size_t n = sf_win_wd_run_walk_locked(IMAGE_FILE_MACHINE_AMD64, &seed_ctx, ret_pc, cand_rsp, cand_rbp, out_pcs,
                                       max_frames, used_walk2);
  size_t valid = 0;
  while (valid < n && sf_win_addr_in_module(out_pcs[valid])) valid++;
  return valid >= 2 ? valid : 0;
}

/// Finds the x64 caller's `RSP` across an ARM64EC entry thunk frame `[fp + 16 .. bound]` and unwinds the x64 call
/// chain via `StackWalk2`/`StackWalk64(IMAGE_FILE_MACHINE_AMD64)`. Prefers an exact `[cand_rsp - 8] == ret_pc`
/// return-address slot match first, then probes 16-byte-aligned x64 `RSP` candidates within the single thunk frame
/// (choosing the deepest all-module-backed unwind).
static size_t sf_win_wd_handoff_ec_to_x64_locked(const CONTEXT *orig_ctx, DWORD64 ret_pc, DWORD64 fp, DWORD64 prev_fp,
                                                 DWORD64 *out_pcs, size_t max_frames, int *used_walk2) {
  if (!orig_ctx || !ret_pc || !out_pcs || max_frames < 2 || sf_wd_snap.len < 16) return 0;
  DWORD64 snap_end = sf_wd_snap.sp + sf_wd_snap.len;
  DWORD64 lo = fp + 16ULL;
  if (lo < sf_wd_snap.sp || lo >= snap_end) return 0;
  DWORD64 hi = fp + 1024ULL;
  if (prev_fp > lo && prev_fp < hi) hi = prev_fp;
  if (hi > snap_end) hi = snap_end;

  // Pass 1: exact match where x64 `CALL` left `ret_pc` intact at `[cand_rsp - 8]`.
  for (DWORD64 slot = lo; slot + 8ULL <= hi; slot += 8ULL) {
    DWORD64 q = 0;
    memcpy(&q, sf_wd_snap.data + (size_t)(slot - sf_wd_snap.sp), sizeof q);
    if (sf_win_strip_ptr(q) == ret_pc) {
      DWORD64 cand_rsp = slot + 8ULL;
      if (cand_rsp <= snap_end) {
        size_t n = sf_win_wd_try_x64_handoff_locked(orig_ctx, ret_pc, cand_rsp, prev_fp, out_pcs, max_frames, used_walk2);
        if (n >= 2) return n;
      }
    }
  }

  // Pass 2: Windows x64 ABI guarantees 16-byte `RSP` alignment at every call site after return. Probe 16-byte-aligned
  // slots inside the single ARM64EC entry-thunk frame and keep the longest valid module-backed unwind.
  DWORD64 best_pcs[SF_WIN_MAX_FRAMES];
  size_t best_n = 0;
  size_t cap = max_frames < SF_WIN_MAX_FRAMES ? max_frames : SF_WIN_MAX_FRAMES;
  DWORD64 start = (lo + 15ULL) & ~15ULL;
  for (DWORD64 cand_rsp = start; cand_rsp <= hi; cand_rsp += 16ULL) {
    DWORD64 tmp[SF_WIN_MAX_FRAMES];
    size_t n = sf_win_wd_try_x64_handoff_locked(orig_ctx, ret_pc, cand_rsp, prev_fp, tmp, cap, used_walk2);
    if (n > best_n) {
      memcpy(best_pcs, tmp, n * sizeof tmp[0]);
      best_n = n;
    }
  }
  if (best_n >= 2) {
    memcpy(out_pcs, best_pcs, best_n * sizeof best_pcs[0]);
    return best_n;
  }
  return 0;
}

/// Returns 1 if pure x64 `pc` lies in a zero-frame leaf/syscall stub (either no `.pdata` entry as permitted by the x64
/// leaf ABI, or `UNWIND_INFO` has 0 unwind codes, no chained info, and no frame register), meaning `[rsp]` holds the
/// caller return address. Caller must verify `!RtlIsEcCode(pc)` first.
static int sf_win_x64_is_zero_frame_leaf(DWORD64 pc) {
  DWORD64 img_base = 0;
  PRUNTIME_FUNCTION rf = RtlLookupFunctionEntry(pc, &img_base, NULL);
  if (!rf) return 1;
  if (!img_base || !rf->UnwindData) return 0;
  unsigned char hdr[4] = {0, 0, 0, 0};
  DWORD got = 0;
  if (!sf_win_wd_read_mem(NULL, img_base + (DWORD64)rf->UnwindData, hdr, (DWORD)sizeof hdr, &got) || got != 4) {
    return 0;
  }
  unsigned ver = hdr[0] & 0x07u;
  unsigned flags = (unsigned)(hdr[0] >> 3);
  unsigned count_of_codes = hdr[2];
  unsigned frame_reg = hdr[3] & 0x0fu;
  return (ver == 1u || ver == 2u) && (flags & 0x04u) == 0u && count_of_codes == 0u && frame_reg == 0u;
}
#endif

/// Captures up to `max_frames` frames of another thread without calling heap, loader, or DbgHelp locks while suspended.
/// Copies stack bytes while suspended, resumes immediately, then unwinds offline against the frozen snapshot via
/// StackWalk2/StackWalk64 + RtlLookupFunctionEntry. Never calls SymInitializeW itself (and skips inline virtual frames
/// if win_stack.h already initialized dbghelp on GetCurrentProcess()); dbghelp is not formally thread-safe, so this
/// relies on firing at 2.5 s while win_life.h's IsHungAppWindow sampler triggers at >= 5.0 s.
static size_t sf_win_capture_thread_frames(DWORD tid, sf_win_frame *out, size_t max_frames) {
#if defined(_M_X64) || defined(__x86_64__) || defined(_M_ARM64) || defined(__aarch64__)
  if (tid == 0 || tid == GetCurrentThreadId() || !out || max_frames == 0) return 0;
  if (max_frames > SF_WIN_MAX_FRAMES) max_frames = SF_WIN_MAX_FRAMES;
  HANDLE th = OpenThread(THREAD_SUSPEND_RESUME | THREAD_GET_CONTEXT | THREAD_QUERY_INFORMATION, FALSE, tid);
  if (!th) return 0;

  DWORD64 pcs[SF_WIN_MAX_FRAMES];
  size_t depth = 0;

  AcquireSRWLockExclusive(&sf_wd_stack_lock);
#ifdef SF_WIN_CAPTURE_TEST
  sf_wd_last_path = "none";
  sf_wd_last_pc0_ec = 0;
#endif
  CONTEXT ctx;
  memset(&ctx, 0, sizeof ctx);
  ctx.ContextFlags = CONTEXT_CONTROL | CONTEXT_INTEGER;
  sf_wd_snap.sp = 0;
  sf_wd_snap.len = 0;
  sf_wd_snap.region_base = 0;
  sf_wd_snap.region_end = 0;

  BOOL got_ctx = FALSE;
  if (SuspendThread(th) != (DWORD)-1) {
    got_ctx = GetThreadContext(th, &ctx);
    if (got_ctx) {
#if defined(_M_X64) || defined(__x86_64__)
      uintptr_t sp = (uintptr_t)ctx.Rsp;
#else
      uintptr_t sp = (uintptr_t)ctx.Sp;
#endif
      MEMORY_BASIC_INFORMATION mbi;
      if (sp && VirtualQuery((LPCVOID)sp, &mbi, sizeof mbi) == sizeof mbi && mbi.State == MEM_COMMIT &&
          !(mbi.Protect & (PAGE_NOACCESS | PAGE_GUARD))) {
        uintptr_t region_base = (uintptr_t)mbi.BaseAddress;
        uintptr_t region_end = region_base + mbi.RegionSize;
        size_t avail = region_end > sp ? region_end - sp : 0;
        size_t take = avail < sizeof sf_wd_snap.data ? avail : sizeof sf_wd_snap.data;
        if (take > 0) {
          memcpy(sf_wd_snap.data, (const void *)sp, take);
          sf_wd_snap.sp = (DWORD64)sp;
          sf_wd_snap.len = take;
          sf_wd_snap.region_base = (DWORD64)region_base;
          sf_wd_snap.region_end = (DWORD64)region_end;
        }
      }
    }
    ResumeThread(th);
  }
  CloseHandle(th);

  if (got_ctx) {
    sf_win_wd_load_dbghelp_locked();
    int used_walk2 = 0;
#if defined(_M_X64) || defined(__x86_64__)
    DWORD64 pc0 = sf_win_strip_ptr(ctx.Rip), sp0 = ctx.Rsp, fp0 = ctx.Rbp;
    int pc0_is_ec = (sf_wd_is_ec_code && pc0 && sf_wd_is_ec_code(pc0)) ? 1 : 0;
    int on_arm64_host = (sf_wd_native_machine == SF_WIN_MACHINE_ARM64) ? 1 : 0;
#ifdef SF_WIN_CAPTURE_TEST
    sf_wd_last_pc0_ec = pc0_is_ec;
#endif
    if (!pc0_is_ec) {
      depth = sf_win_wd_run_walk_locked(IMAGE_FILE_MACHINE_AMD64, &ctx, pc0, sp0, fp0, pcs, max_frames, &used_walk2);
#ifdef SF_WIN_CAPTURE_TEST
      if (depth >= 2) sf_wd_last_path = used_walk2 ? "stackwalk2" : "stackwalk64";
#endif
    }
    if (depth == 0 && pc0) {
      pcs[0] = pc0;
      depth = 1;
    }
    // x64 process on Windows 11 ARM64 (Prism): system DLLs (ntdll/KERNELBASE/user32) are ARM64X executing ARM64EC
    // code on the shared x64 CONTEXT/stack, where x29 maps to ctx.Rbp and return addresses carry 17-bit PAC signatures
    // (bits 63..47). StackWalk2(IMAGE_FILE_MACHINE_AMD64) cannot parse ARM64EC .pdata, and passing an x64 CONTEXT to
    // IMAGE_FILE_MACHINE_ARM64EC misreads x64 Rip (offset 0xF8) as ARM64 Lr. Walk the ARM64EC FP chain inside the
    // frozen snapshot until crossing back into non-EC x64 code, then hand off to AMD64 StackWalk.
    if (depth <= 1 && (pc0_is_ec || on_arm64_host) && sf_wd_snap.len >= 16) {
      DWORD64 ec_pcs[SF_WIN_MAX_FRAMES];
      size_t ec_depth = 0;
      if (pc0 && ec_depth < max_frames) ec_pcs[ec_depth++] = pc0;
      DWORD64 fp = fp0;
      while (fp && (fp & 7) == 0 && ec_depth < max_frames) {
        if (fp < sf_wd_snap.sp || fp > sf_wd_snap.sp + sf_wd_snap.len ||
            16ULL > (sf_wd_snap.sp + sf_wd_snap.len) - fp) {
          break;
        }
        DWORD64 rec[2];
        memcpy(rec, sf_wd_snap.data + (size_t)(fp - sf_wd_snap.sp), sizeof rec);
        DWORD64 ret_pc = sf_win_strip_ptr(rec[1]);
        HMODULE r_mod = NULL;
        if (!ret_pc ||
            !GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                (LPCWSTR)(uintptr_t)ret_pc, &r_mod) ||
            !r_mod) {
          break;
        }
        int ret_is_ec = (sf_wd_is_ec_code && sf_wd_is_ec_code(ret_pc)) ? 1 : 0;
        if (!ret_is_ec) {
          size_t rest = sf_win_wd_handoff_ec_to_x64_locked(&ctx, ret_pc, fp, rec[0], ec_pcs + ec_depth,
                                                           max_frames - ec_depth, &used_walk2);
          if (rest >= 2) {
            ec_depth += rest;
            // Continue walking the outer ARM64EC chain (e.g. KERNEL32!BaseThreadInitThunk -> ntdll) if `rec[0]` is valid.
            if (rec[0] > fp && (rec[0] - fp) <= (4ULL * 1024ULL * 1024ULL)) {
              fp = rec[0];
              continue;
            }
            break;
          }
          // If AMD64 walk did not step past a Prism transition stub, record this frame and keep following the FP chain.
          if (ec_depth < max_frames) ec_pcs[ec_depth++] = ret_pc;
          if (rec[0] <= fp || (rec[0] - fp) > (4ULL * 1024ULL * 1024ULL)) break;
          fp = rec[0];
          continue;
        }
        if (ec_depth == 0 || ec_pcs[ec_depth - 1] != ret_pc) {
          ec_pcs[ec_depth++] = ret_pc;
        }
        if (rec[0] <= fp || (rec[0] - fp) > (4ULL * 1024ULL * 1024ULL)) break;
        fp = rec[0];
      }
      if (ec_depth > depth) {
        memcpy(pcs, ec_pcs, ec_depth * sizeof pcs[0]);
        depth = ec_depth;
#ifdef SF_WIN_CAPTURE_TEST
        sf_wd_last_path = "ec_fp_handoff";
#endif
      }
    }
    // Fallback for pure x64 zero-frame leaf/syscall stubs if StackWalk2/StackWalk64 stopped at frame 0: pop the
    // ABI-guaranteed return address at [rsp] and re-seed the walk.
    if (depth <= 1 && max_frames > 1 && pc0 && !pc0_is_ec && sf_wd_snap.len >= 8 && sf_win_x64_is_zero_frame_leaf(pc0)) {
      DWORD64 ret_pc = 0;
      memcpy(&ret_pc, sf_wd_snap.data, sizeof ret_pc);
      ret_pc = sf_win_strip_ptr(ret_pc);
      HMODULE ret_mod = NULL;
      if (ret_pc && ret_pc != pc0 &&
          GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                             (LPCWSTR)(uintptr_t)ret_pc, &ret_mod) &&
          ret_mod) {
        CONTEXT seed_ctx = ctx;
        seed_ctx.Rip = ret_pc;
        seed_ctx.Rsp = sp0 + 8ULL;
        size_t rest = sf_win_wd_run_walk_locked(IMAGE_FILE_MACHINE_AMD64, &seed_ctx, ret_pc, sp0 + 8ULL, fp0, pcs + 1,
                                                max_frames - 1, &used_walk2);
        if (rest > 0) {
          depth = 1 + rest;
        } else {
          pcs[1] = ret_pc;
          depth = 2;
        }
#ifdef SF_WIN_CAPTURE_TEST
        sf_wd_last_path = "x64_leaf_reseed";
#endif
      }
    }
#else
    DWORD64 pc0 = sf_win_strip_ptr(ctx.Pc), sp0 = ctx.Sp, fp0 = ctx.Fp;
    depth = sf_win_wd_run_walk_locked(IMAGE_FILE_MACHINE_ARM64, &ctx, pc0, sp0, fp0, pcs, max_frames, &used_walk2);
#ifdef SF_WIN_CAPTURE_TEST
    if (depth >= 2) sf_wd_last_path = used_walk2 ? "stackwalk2" : "stackwalk64";
#endif
    if (depth == 0 && pc0) {
      pcs[0] = pc0;
      depth = 1;
    }
    // Fallback ARM64 frame-pointer walk inside the frozen stack snapshot if StackWalk2/StackWalk64 stopped at <= 1
    // frame; reads pristine `ctx.Lr` (unmutated by the walk) and strips PAC bits from every return address.
    if (depth <= 1 && sf_wd_snap.len >= 16) {
      depth = 0;
      if (pc0 && depth < max_frames) pcs[depth++] = pc0;
      DWORD64 lr0 = sf_win_strip_ptr(ctx.Lr);
      DWORD64 fp = fp0;
      DWORD64 first_rec[2] = {0, 0};
      int have_first = 0;
      if (fp && (fp & 7) == 0 && fp >= sf_wd_snap.sp && fp <= sf_wd_snap.sp + sf_wd_snap.len &&
          16ULL <= (sf_wd_snap.sp + sf_wd_snap.len) - fp) {
        memcpy(first_rec, sf_wd_snap.data + (size_t)(fp - sf_wd_snap.sp), sizeof first_rec);
        first_rec[1] = sf_win_strip_ptr(first_rec[1]);
        have_first = 1;
      }
      HMODULE lr_mod = NULL;
      if (lr0 && lr0 != pc0 && (!have_first || lr0 != first_rec[1]) &&
          GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                             (LPCWSTR)(uintptr_t)lr0, &lr_mod) &&
          lr_mod && depth < max_frames) {
        pcs[depth++] = lr0;
      }
      while (fp && (fp & 7) == 0 && depth < max_frames) {
        DWORD64 rec[2];
        if (have_first) {
          rec[0] = first_rec[0];
          rec[1] = first_rec[1];
          have_first = 0;
        } else {
          if (fp < sf_wd_snap.sp || fp > sf_wd_snap.sp + sf_wd_snap.len ||
              16ULL > (sf_wd_snap.sp + sf_wd_snap.len) - fp) {
            break;
          }
          memcpy(rec, sf_wd_snap.data + (size_t)(fp - sf_wd_snap.sp), sizeof rec);
          rec[1] = sf_win_strip_ptr(rec[1]);
        }
        HMODULE r_mod = NULL;
        if (!rec[1] ||
            !GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                (LPCWSTR)(uintptr_t)rec[1], &r_mod) ||
            !r_mod) {
          break;
        }
        pcs[depth++] = rec[1];
        if (rec[0] <= fp || (rec[0] - fp) > (4ULL * 1024ULL * 1024ULL)) break;
        fp = rec[0];
      }
#ifdef SF_WIN_CAPTURE_TEST
      if (depth >= 2) sf_wd_last_path = "arm64_fp";
#endif
    }
#endif
#ifdef SF_WIN_CAPTURE_TEST
    if (depth == 1 && strcmp(sf_wd_last_path, "none") == 0) sf_wd_last_path = "pc0_only";
#endif
    (void)used_walk2;
  }
  ReleaseSRWLockExclusive(&sf_wd_stack_lock);

  for (size_t i = 0; i < depth; i++) {
    sf_win_addr_to_mod((void *)(uintptr_t)pcs[i], out[i].module, sizeof out[i].module, &out[i].offset);
    DWORD64 lookup = (i > 0 && pcs[i] > 0) ? (pcs[i] - 1) : pcs[i];
    uint64_t fn_off = out[i].offset;
#if defined(_M_X64) || defined(__x86_64__)
    DWORD64 img_base = 0;
    PRUNTIME_FUNCTION rf = RtlLookupFunctionEntry(lookup, &img_base, NULL);
    if (rf && rf->BeginAddress) fn_off = (uint64_t)rf->BeginAddress;
#elif defined(_M_ARM64) || defined(__aarch64__)
    ULONG_PTR img_base = 0;
    PRUNTIME_FUNCTION rf = RtlLookupFunctionEntry((ULONG_PTR)lookup, &img_base, NULL);
    if (rf && rf->BeginAddress) fn_off = (uint64_t)rf->BeginAddress;
#endif
    out[i].func_offset = fn_off;
  }
  return depth;
#else
  (void)tid;
  (void)out;
  (void)max_frames;
  return 0;
#endif
}
#endif

// (Windows alone: the pure part above builds and is tested anywhere)
#if !defined(SF_REPORTS_PURE) && defined(_WIN32)

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <winhttp.h>
#include <bcrypt.h>
#include <shlobj.h>
#include <signal.h>
#include <knownfolders.h>

// `invar/packages/host` (`native/win_life.h`; `native/win.h` declares them beside MoonBit-ABI calls): NAME as the
// process's environment, else the program's own RCDATA "MBUI_ENV", has it (NULL: neither); the app's id ("": none)
// and its name.
const wchar_t *mb_win_env(const wchar_t *name);
const wchar_t *mb_win_app_id(void);
const wchar_t *mb_win_app_name(void);

#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "user32.lib")

#define SF_WIN_QUEUE_CAP 64

static INIT_ONCE sf_cfg_once = INIT_ONCE_STATIC_INIT;
static char sf_posthog_host[512];
static char sf_posthog_key[256];

static INIT_ONCE sf_here_once = INIT_ONCE_STATIC_INIT;
static char *sf_here_cached = NULL;

static SRWLOCK sf_state_lock = SRWLOCK_INIT;
static int sf_state_loaded = 0;
static volatile LONG sf_reporting_on = 1;
static char sf_persisted_account[256];
static char sf_signed_in[256];

static SRWLOCK sf_queue_lock = SRWLOCK_INIT;
static CONDITION_VARIABLE sf_queue_cv = CONDITION_VARIABLE_INIT;
static char *sf_queue[SF_WIN_QUEUE_CAP];
static size_t sf_queue_head = 0;
static size_t sf_queue_count = 0;
static int sf_sender_started = 0;
static volatile LONG sf_sender_stop = 0;
static volatile LONG sf_flush_crashes = 0;

static volatile LONG sf_monitor_installed = 0;
static volatile LONG sf_in_crash = 0;
static volatile LONG sf_crash_pending_read = 0;
static DWORD sf_main_tid = 0;
static WCHAR sf_crashes_dir[MAX_PATH];
static LPTOP_LEVEL_EXCEPTION_FILTER sf_prev_exception_filter = NULL;
static sf_win_crash_rec sf_crash_rec_static;
// the latest pending crash's and main-thread hang's details for Cloud Trace (`crash_pending` finds them, `host_detail`
// takes each once), and when they were, under sf_detail_lock
static SRWLOCK sf_detail_lock = SRWLOCK_INIT;
static char sf_detail_crash[SF_WIN_DETAIL_MAX + 1];
static char sf_detail_crash_at[25];
static char sf_detail_hang[SF_WIN_DETAIL_MAX + 1];
static char sf_detail_hang_at[25];
static char sf_crash_json_static[8192];
static char sf_wd_json_static[8192];

// still.fail's desktop app's own data (its userData, %APPDATA%\<the app's name>) when built as that app (MBUI_OWN=1),
// else NULL: `apps/mbui/src/host/win_core.c`'s `desktop_app_data`, where its core keeps `core/`.
static WCHAR *sf_win_desktop_app_data(void) {
  const wchar_t *own = mb_win_env(L"MBUI_OWN"), *name = mb_win_app_name();
  if (!own || wcscmp(own, L"1") != 0 || !name || !*name) return NULL;
  PWSTR roaming = NULL;
  if (SHGetKnownFolderPath(&FOLDERID_RoamingAppData, 0, NULL, &roaming) != S_OK) return NULL;
  size_t n = wcslen(roaming) + wcslen(name) + 2;
  WCHAR *dir = (WCHAR *)malloc(n * sizeof(WCHAR));
  if (dir) swprintf(dir, n, L"%ls\\%ls", roaming, name);
  CoTaskMemFree(roaming);
  return dir;
}

static void sf_win_env_copy_utf8(const wchar_t *name, char *dst, size_t cap) {
  if (cap == 0) return;
  dst[0] = '\0';
  const wchar_t *v = mb_win_env(name);
  if (!v || !*v) return;
  int n = WideCharToMultiByte(CP_UTF8, 0, v, -1, dst, (int)cap, NULL, NULL);
  if (n <= 0) dst[0] = '\0';
  else dst[cap - 1] = '\0';
}

static BOOL CALLBACK sf_win_cfg_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
  (void)once;
  (void)param;
  (void)ctx;
  sf_win_env_copy_utf8(L"STILLFAIL_POSTHOG_HOST", sf_posthog_host, sizeof sf_posthog_host);
  if (!sf_posthog_host[0]) {
    snprintf(sf_posthog_host, sizeof sf_posthog_host, "%s", "https://us.i.posthog.com");
  }
  size_t hlen = strlen(sf_posthog_host);
  while (hlen > 0 && sf_posthog_host[hlen - 1] == '/') {
    sf_posthog_host[--hlen] = '\0';
  }
  sf_win_env_copy_utf8(L"STILLFAIL_POSTHOG_KEY", sf_posthog_key, sizeof sf_posthog_key);
  return TRUE;
}

static void sf_win_cfg_ensure(void) {
  InitOnceExecuteOnce(&sf_cfg_once, sf_win_cfg_init_cb, NULL, NULL);
}

static int sf_win_has_key(void) {
  sf_win_cfg_ensure();
  return sf_posthog_key[0] != '\0';
}

// App data directory beside `core/`: `sf_win_desktop_app_data()` when MBUI_OWN=1, else `%LOCALAPPDATA%\<app_id>`.
static WCHAR *sf_win_reports_dir(void) {
  WCHAR *d = sf_win_desktop_app_data();
  if (d) return d;
  PWSTR local = NULL;
  if (SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, NULL, &local) != S_OK) return NULL;
  const wchar_t *id = mb_win_app_id();
  if (!id || !*id) id = L"fail.still.mbui";
  size_t n = wcslen(local) + wcslen(id) + 2;
  WCHAR *dir = (WCHAR *)malloc(n * sizeof(WCHAR));
  if (dir) swprintf(dir, n, L"%ls\\%ls", local, id);
  CoTaskMemFree(local);
  return dir;
}

static void sf_win_state_load_locked(void) {
  if (sf_state_loaded) return;
  sf_state_loaded = 1;
  sf_reporting_on = 1;
  sf_persisted_account[0] = '\0';
  WCHAR *dir = sf_win_reports_dir();
  if (!dir) return;
  size_t pn = wcslen(dir) + 16;
  WCHAR *path = (WCHAR *)malloc(pn * sizeof(WCHAR));
  if (!path) {
    free(dir);
    return;
  }
  swprintf(path, pn, L"%ls\\reports.json", dir);
  free(dir);
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  free(path);
  if (f == INVALID_HANDLE_VALUE) return;
  LARGE_INTEGER sz;
  if (GetFileSizeEx(f, &sz) && sz.QuadPart > 0 && sz.QuadPart < 1024 * 1024) {
    char *buf = (char *)malloc((size_t)sz.QuadPart + 1);
    if (buf) {
      DWORD got = 0;
      if (ReadFile(f, buf, (DWORD)sz.QuadPart, &got, NULL)) {
        buf[got] = '\0';
        int rep = 1;
        sf_win_parse_reports_json(buf, &rep, sf_persisted_account, sizeof sf_persisted_account);
        sf_reporting_on = rep ? 1 : 0;
      }
      free(buf);
    }
  }
  CloseHandle(f);
}

static void sf_win_state_save_locked(void) {
  WCHAR *dir = sf_win_reports_dir();
  if (!dir) return;
  SHCreateDirectoryExW(NULL, dir, NULL);
  char *json = sf_win_format_reports_json((int)sf_reporting_on, sf_persisted_account);
  if (!json) {
    free(dir);
    return;
  }
  size_t pn = wcslen(dir) + 24;
  WCHAR *dst = (WCHAR *)malloc(pn * sizeof(WCHAR));
  WCHAR *tmp = (WCHAR *)malloc(pn * sizeof(WCHAR));
  if (dst && tmp) {
    swprintf(dst, pn, L"%ls\\reports.json", dir);
    swprintf(tmp, pn, L"%ls\\reports.json.tmp", dir);
    HANDLE f = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (f != INVALID_HANDLE_VALUE) {
      DWORD want = (DWORD)strlen(json), put = 0;
      BOOL ok = WriteFile(f, json, want, &put, NULL) && put == want;
      CloseHandle(f);
      if (ok) MoveFileExW(tmp, dst, MOVEFILE_REPLACE_EXISTING);
      else DeleteFileW(tmp);
    }
  }
  free(dst);
  free(tmp);
  free(json);
  free(dir);
}

static int sf_win_reporting(void) {
  AcquireSRWLockExclusive(&sf_state_lock);
  sf_win_state_load_locked();
  int on = sf_reporting_on;
  ReleaseSRWLockExclusive(&sf_state_lock);
  return on;
}

static void sf_win_distinct_id(char *out, size_t cap) {
  AcquireSRWLockExclusive(&sf_state_lock);
  sf_win_state_load_locked();
  const char *src = sf_signed_in[0] ? sf_signed_in : sf_persisted_account[0] ? sf_persisted_account : "windows-anonymous";
  snprintf(out, cap, "%s", src);
  ReleaseSRWLockExclusive(&sf_state_lock);
}

static void sf_win_reg_bios_utf8(const wchar_t *value_name, char *out, size_t cap) {
  out[0] = '\0';
  WCHAR wbuf[256];
  DWORD bytes = (DWORD)sizeof wbuf;
  if (RegGetValueW(HKEY_LOCAL_MACHINE, L"HARDWARE\\DESCRIPTION\\System\\BIOS", value_name, RRF_RT_REG_SZ, NULL, wbuf, &bytes) != ERROR_SUCCESS) {
    return;
  }
  wbuf[(sizeof wbuf / sizeof wbuf[0]) - 1] = L'\0';
  int n = WideCharToMultiByte(CP_UTF8, 0, wbuf, -1, out, (int)cap, NULL, NULL);
  if (n <= 0) out[0] = '\0';
  else out[cap - 1] = '\0';
}

static BOOL CALLBACK sf_win_here_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
  (void)once;
  (void)param;
  (void)ctx;
  const wchar_t *id = mb_win_app_id();
  int own = id && (wcscmp(id, L"fail.still.desktop") == 0 || wcscmp(id, L"fail.still.desktop.beta") == 0 ||
                   wcscmp(id, L"build.monoid.desktop") == 0 || wcscmp(id, L"build.monoid.desktop.beta") == 0);
  const char *app = own ? "windows" : "windows-mbui";
  const char *lib = own ? "stillfail-windows" : "stillfail-mbui-windows";

  char os_ver[64];
  os_ver[0] = '\0';
  typedef LONG(WINAPI * sf_rtl_get_version_fn)(OSVERSIONINFOW *);
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  sf_rtl_get_version_fn rtl_get_ver = ntdll ? (sf_rtl_get_version_fn)GetProcAddress(ntdll, "RtlGetVersion") : NULL;
  if (rtl_get_ver) {
    OSVERSIONINFOW vi;
    memset(&vi, 0, sizeof vi);
    vi.dwOSVersionInfoSize = sizeof vi;
    if (rtl_get_ver(&vi) == 0) {
      snprintf(os_ver, sizeof os_ver, "%lu.%lu.%lu", (unsigned long)vi.dwMajorVersion, (unsigned long)vi.dwMinorVersion,
               (unsigned long)vi.dwBuildNumber);
    }
  }

  char mfr[256], model[256];
  sf_win_reg_bios_utf8(L"SystemManufacturer", mfr, sizeof mfr);
  sf_win_reg_bios_utf8(L"SystemProductName", model, sizeof model);

  char version[128], build[64], release[220];
  sf_win_env_copy_utf8(L"MBUI_VERSION", version, sizeof version);
  sf_win_env_copy_utf8(L"MBUI_BUILD", build, sizeof build);
  snprintf(release, sizeof release, "%s (%s)", version, build);

  sf_buf b;
  sf_buf_init(&b, 384);
  sf_buf_put_str(&b, "{\"release\":");
  sf_buf_put_json_str(&b, release);
  sf_buf_put_str(&b, ",\"app\":");
  sf_buf_put_json_str(&b, app);
  sf_buf_put_str(&b, ",\"$app_version\":");
  sf_buf_put_json_str(&b, version);
  sf_buf_put_str(&b, ",\"$app_build\":");
  sf_buf_put_json_str(&b, build);
  sf_buf_put_str(&b, ",\"$os\":\"Windows\",\"$os_version\":");
  sf_buf_put_json_str(&b, os_ver);
#if defined(_M_ARM64) || defined(__aarch64__)
  sf_buf_put_str(&b, ",\"arch\":\"arm64\"");
#elif defined(_M_X64) || defined(__x86_64__)
  sf_buf_put_str(&b, ",\"arch\":\"x64\"");
#endif
  {
    USHORT native_m = sf_win_query_native_machine();
    const char *host_arch = (native_m == SF_WIN_MACHINE_ARM64) ? "arm64" : (native_m == SF_WIN_MACHINE_AMD64) ? "x64" : NULL;
    if (host_arch) {
      sf_buf_put_str(&b, ",\"host_arch\":");
      sf_buf_put_json_str(&b, host_arch);
    }
  }
  if (mfr[0]) {
    sf_buf_put_str(&b, ",\"$device_manufacturer\":");
    sf_buf_put_json_str(&b, mfr);
  }
  if (model[0]) {
    sf_buf_put_str(&b, ",\"$device_model\":");
    sf_buf_put_json_str(&b, model);
  }
  sf_buf_put_str(&b, ",\"$lib\":");
  sf_buf_put_json_str(&b, lib);
  sf_buf_put_char(&b, '}');
  sf_here_cached = sf_buf_take(&b);
  return TRUE;
}

static const char *sf_win_here(void) {
  InitOnceExecuteOnce(&sf_here_once, sf_win_here_init_cb, NULL, NULL);
  return sf_here_cached ? sf_here_cached : "{}";
}

static void sf_win_make_uuid(char out37[37]) {
  uint8_t raw[16];
  memset(raw, 0, sizeof raw);
  BCryptGenRandom(NULL, raw, (ULONG)sizeof raw, BCRYPT_USE_SYSTEM_PREFERRED_RNG);
  sf_win_format_uuid(raw, out37);
}

static void sf_win_now_iso(char out25[25]) {
  SYSTEMTIME st;
  GetSystemTime(&st);
  sf_win_format_iso_utc((int)st.wYear, (int)st.wMonth, (int)st.wDay, (int)st.wHour, (int)st.wMinute, (int)st.wSecond,
                        (int)st.wMilliseconds, out25);
}

static int sf_win_post_batch(const char *body) {
  sf_win_cfg_ensure();
  if (!sf_posthog_host[0] || !body) return 0;
  char url_utf8[600];
  snprintf(url_utf8, sizeof url_utf8, "%s/batch/", sf_posthog_host);
  WCHAR wurl[600];
  if (MultiByteToWideChar(CP_UTF8, 0, url_utf8, -1, wurl, (int)(sizeof wurl / sizeof wurl[0])) <= 0) return 0;

  URL_COMPONENTS uc;
  memset(&uc, 0, sizeof uc);
  uc.dwStructSize = sizeof uc;
  WCHAR whost[256], wpath[512];
  uc.lpszHostName = whost;
  uc.dwHostNameLength = (DWORD)(sizeof whost / sizeof whost[0]);
  uc.lpszUrlPath = wpath;
  uc.dwUrlPathLength = (DWORD)(sizeof wpath / sizeof wpath[0]);
  if (!WinHttpCrackUrl(wurl, 0, 0, &uc)) return 0;

  HINTERNET s = WinHttpOpen(L"stillfail-reports/1", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME,
                            WINHTTP_NO_PROXY_BYPASS, 0);
  if (!s) return 0;
  WinHttpSetTimeouts(s, 15000, 15000, 15000, 15000);
  HINTERNET c = WinHttpConnect(s, whost, uc.nPort, 0);
  HINTERNET r = c ? WinHttpOpenRequest(c, L"POST", wpath, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                       uc.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0)
                  : NULL;
  int ok = 0;
  if (r) {
    DWORD blen = (DWORD)strlen(body);
    if (WinHttpSendRequest(r, L"Content-Type: application/json\r\n", (DWORD)-1, (LPVOID)body, blen, blen, 0) &&
        WinHttpReceiveResponse(r, NULL)) {
      DWORD status = 0;
      DWORD status_sz = sizeof status;
      if (WinHttpQueryHeaders(r, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX,
                              &status, &status_sz, WINHTTP_NO_HEADER_INDEX)) {
        ok = (status >= 200 && status <= 299) ? 1 : 0;
      }
    }
    WinHttpCloseHandle(r);
  }
  if (c) WinHttpCloseHandle(c);
  WinHttpCloseHandle(s);
  return ok;
}

// The pending crash/watchdog files' crash_pending bitmask (returned at most once per process), each kind's latest
// detail kept for `pion_sf_win_detail`. With PostHog's key the files stay for its flush; without, they were told
// (Cloud Trace alone) and are deleted.
static int32_t sf_win_pending_crash_mask(void) {
  if (!sf_win_reporting() || !sf_crashes_dir[0]) return 0;
  int keep = sf_win_has_key();
  if (InterlockedExchange(&sf_crash_pending_read, 1) != 0) return 0;
  WCHAR pattern[MAX_PATH];
  if (swprintf(pattern, MAX_PATH, L"%ls\\*.json", sf_crashes_dir) < 0) return 0;
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pattern, &fd);
  if (h == INVALID_HANDLE_VALUE) return 0;
  int32_t mask = 0;
  int scanned = 0;
  do {
    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
    if (scanned >= SF_WIN_MAX_KEPT && keep) break;
    WCHAR fpath[MAX_PATH];
    if (swprintf(fpath, MAX_PATH, L"%ls\\%ls", sf_crashes_dir, fd.cFileName) < 0) continue;
    // (past those kept, as the flush has it: let go of unread)
    if (scanned >= SF_WIN_MAX_KEPT) {
      DeleteFileW(fpath);
      continue;
    }
    HANDLE f = CreateFileW(fpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING,
                           FILE_ATTRIBUTE_NORMAL, NULL);
    if (f == INVALID_HANDLE_VALUE) continue;
    LARGE_INTEGER sz;
    char *raw = NULL;
    if (GetFileSizeEx(f, &sz) && sz.QuadPart > 0 && sz.QuadPart < 64 * 1024) {
      raw = (char *)malloc((size_t)sz.QuadPart + 1);
      if (raw) {
        DWORD got = 0;
        if (ReadFile(f, raw, (DWORD)sz.QuadPart, &got, NULL)) raw[got] = '\0';
        else {
          free(raw);
          raw = NULL;
        }
      }
    }
    CloseHandle(f);
    if (!raw) {
      if (!keep) DeleteFileW(fpath);
      continue;
    }
    sf_win_crash_rec rec;
    if (sf_win_parse_crash_json(raw, &rec)) {
      mask |= sf_win_crash_mask_for_kind(rec.kind);
      scanned++;
      int is_wd = strcmp(rec.kind, "watchdog_hang") == 0;
      char *detail = is_wd ? sf_detail_hang : sf_detail_crash;
      char *detail_at = is_wd ? sf_detail_hang_at : sf_detail_crash_at;
      // (the latest kept: formatted apart, it replaces the one kept only once there is one to say)
      char formatted[SF_WIN_DETAIL_MAX + 1];
      size_t flen = sf_win_format_trace_detail(&rec, formatted, sizeof formatted);
      AcquireSRWLockExclusive(&sf_detail_lock);
      if (flen > 0 && sf_win_rec_later(&rec, detail_at)) {
        memcpy(detail, formatted, flen + 1);
        snprintf(detail_at, 25, "%s", rec.at);
      }
      ReleaseSRWLockExclusive(&sf_detail_lock);
    }
    free(raw);
    if (!keep) DeleteFileW(fpath);
  } while (FindNextFileW(h, &fd));
  FindClose(h);
  return mask;
}

/// The latest pending native crash's (`native_crash`) or main-thread hang's (`watchdog_hang`) detail, as
/// `sf_win_format_trace_detail` says it, found by `crash_pending` (`packages/stillfail`'s `report_crash_pending`):
/// malloc'd UTF-8 the caller frees (as `pion_sf_apple_detail`), each once; NULL for none. `what` is a borrowed slice.
char *pion_sf_win_detail(const void *what_ptr, int64_t what_len) {
  char *which = NULL;
  if (sf_utf8_is(what_ptr, what_len, "native_crash")) which = sf_detail_crash;
  else if (sf_utf8_is(what_ptr, what_len, "watchdog_hang")) which = sf_detail_hang;
  if (!which) return NULL;
  char *out = NULL;
  AcquireSRWLockExclusive(&sf_detail_lock);
  size_t n = strlen(which);
  if (n > 0) {
    out = (char *)malloc(n + 1);
    if (out) {
      memcpy(out, which, n + 1);
      which[0] = '\0';
    }
  }
  ReleaseSRWLockExclusive(&sf_detail_lock);
  return out;
}

static void sf_win_flush_crashes(void) {
  if (!sf_win_has_key() || !sf_win_reporting() || !sf_crashes_dir[0]) return;
  WCHAR pattern[MAX_PATH];
  if (swprintf(pattern, MAX_PATH, L"%ls\\*.json", sf_crashes_dir) < 0) return;
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pattern, &fd);
  if (h == INVALID_HANDLE_VALUE) return;

  char distinct_id[256];
  sf_win_distinct_id(distinct_id, sizeof distinct_id);
  const char *here = sf_win_here();
  int handled = 0;
  do {
    if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
    WCHAR fpath[MAX_PATH];
    if (swprintf(fpath, MAX_PATH, L"%ls\\%ls", sf_crashes_dir, fd.cFileName) < 0) continue;
    if (handled >= SF_WIN_MAX_KEPT) {
      DeleteFileW(fpath);
      continue;
    }
    HANDLE f = CreateFileW(fpath, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (f == INVALID_HANDLE_VALUE) continue;
    LARGE_INTEGER sz;
    char *raw = NULL;
    if (GetFileSizeEx(f, &sz) && sz.QuadPart > 0 && sz.QuadPart < 64 * 1024) {
      raw = (char *)malloc((size_t)sz.QuadPart + 1);
      if (raw) {
        DWORD got = 0;
        if (ReadFile(f, raw, (DWORD)sz.QuadPart, &got, NULL)) raw[got] = '\0';
        else {
          free(raw);
          raw = NULL;
        }
      }
    }
    CloseHandle(f);
    if (!raw) {
      DeleteFileW(fpath);
      continue;
    }
    sf_win_crash_rec rec;
    if (!sf_win_parse_crash_json(raw, &rec)) {
      free(raw);
      DeleteFileW(fpath);
      continue;
    }
    free(raw);
    char *body = sf_win_build_batch_crash(sf_posthog_key, distinct_id, &rec, here);
    if (!body) continue;
    if (sf_win_post_batch(body)) {
      DeleteFileW(fpath);
      handled++;
    }
    free(body);
  } while (FindNextFileW(h, &fd));
  FindClose(h);
}

static DWORD WINAPI sf_win_sender_thread(LPVOID param) {
  (void)param;
  while (!InterlockedCompareExchange(&sf_sender_stop, 0, 0)) {
    char *body = NULL;
    int do_flush = 0;
    AcquireSRWLockExclusive(&sf_queue_lock);
    while (sf_queue_count == 0 && !InterlockedCompareExchange(&sf_flush_crashes, 0, 0) &&
           !InterlockedCompareExchange(&sf_sender_stop, 0, 0)) {
      SleepConditionVariableSRW(&sf_queue_cv, &sf_queue_lock, INFINITE, 0);
    }
    if (InterlockedExchange(&sf_flush_crashes, 0)) do_flush = 1;
    if (sf_queue_count > 0) {
      body = sf_queue[sf_queue_head];
      sf_queue[sf_queue_head] = NULL;
      sf_queue_head = (sf_queue_head + 1) % SF_WIN_QUEUE_CAP;
      sf_queue_count--;
    }
    ReleaseSRWLockExclusive(&sf_queue_lock);
    if (do_flush) sf_win_flush_crashes();
    if (body) {
      if (sf_win_reporting()) (void)sf_win_post_batch(body);
      free(body);
    }
  }
  return 0;
}

static int sf_win_ensure_sender_locked(void) {
  if (sf_sender_started) return 1;
  HANDLE th = CreateThread(NULL, 0, sf_win_sender_thread, NULL, 0, NULL);
  if (!th) return 0;
  CloseHandle(th);
  sf_sender_started = 1;
  return 1;
}

static void sf_win_trigger_flush_crashes(void) {
  InterlockedExchange(&sf_flush_crashes, 1);
  AcquireSRWLockExclusive(&sf_queue_lock);
  (void)sf_win_ensure_sender_locked();
  ReleaseSRWLockExclusive(&sf_queue_lock);
  WakeConditionVariable(&sf_queue_cv);
}

static void sf_win_enqueue(char *body) {
  if (!body) return;
  AcquireSRWLockExclusive(&sf_queue_lock);
  if (!sf_win_ensure_sender_locked()) {
    ReleaseSRWLockExclusive(&sf_queue_lock);
    free(body);
    return;
  }
  if (sf_queue_count == SF_WIN_QUEUE_CAP) {
    free(sf_queue[sf_queue_head]);
    sf_queue[sf_queue_head] = NULL;
    sf_queue_head = (sf_queue_head + 1) % SF_WIN_QUEUE_CAP;
    sf_queue_count--;
  }
  size_t tail = (sf_queue_head + sf_queue_count) % SF_WIN_QUEUE_CAP;
  sf_queue[tail] = body;
  sf_queue_count++;
  ReleaseSRWLockExclusive(&sf_queue_lock);
  WakeConditionVariable(&sf_queue_cv);
}

// Writes a crash/watchdog record atomically into `<sf_crashes_dir>\<uuid>.json` without heap allocations.
static int sf_win_persist_crash_buf(const sf_win_crash_rec *rec, char *json_buf, size_t json_cap) {
  if (!rec || !sf_crashes_dir[0] || !rec->uuid[0]) return 0;
  size_t len = sf_win_write_crash_json_buf(rec, json_buf, json_cap);
  if (len == 0) return 0;
  WCHAR wuuid[40];
  if (MultiByteToWideChar(CP_UTF8, 0, rec->uuid, -1, wuuid, (int)(sizeof wuuid / sizeof wuuid[0])) <= 0) return 0;
  WCHAR tmp[MAX_PATH], dst[MAX_PATH];
  if (swprintf(tmp, MAX_PATH, L"%ls\\%ls.json.tmp", sf_crashes_dir, wuuid) < 0) return 0;
  if (swprintf(dst, MAX_PATH, L"%ls\\%ls.json", sf_crashes_dir, wuuid) < 0) return 0;
  HANDLE f = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (f == INVALID_HANDLE_VALUE) return 0;
  DWORD put = 0;
  BOOL ok = WriteFile(f, json_buf, (DWORD)len, &put, NULL) && put == (DWORD)len;
  CloseHandle(f);
  if (ok) {
    if (MoveFileExW(tmp, dst, MOVEFILE_REPLACE_EXISTING)) return 1;
  }
  DeleteFileW(tmp);
  return 0;
}

// A crash recorded as the process ends: `<sf_crashes_dir>\<uuid>.json` of `exc_name` (NULL: the code's name),
// `exc_code`, the faulting address (NULL: none known) and this thread's stack, from static buffers alone (no heap: the
// heap may be what failed). The first to come records; any after, in this or another thread, nothing.
static void sf_win_record_fatal_now(const char *exc_name, uint32_t exc_code, void *fault_addr) {
  if (InterlockedExchange(&sf_in_crash, 1) != 0 || !sf_reporting_on || !sf_crashes_dir[0]) return;
  memset(&sf_crash_rec_static, 0, sizeof sf_crash_rec_static);
  snprintf(sf_crash_rec_static.kind, sizeof sf_crash_rec_static.kind, "crash");
  sf_win_make_uuid(sf_crash_rec_static.uuid);
  sf_win_now_iso(sf_crash_rec_static.at);
  sf_crash_rec_static.exc_code = exc_code;
  if (exc_name && *exc_name) {
    snprintf(sf_crash_rec_static.exception_name, sizeof sf_crash_rec_static.exception_name, "%s", exc_name);
  } else {
    sf_win_format_exception_name(exc_code, sf_crash_rec_static.exception_name, sizeof sf_crash_rec_static.exception_name);
  }
  if (fault_addr) {
    sf_win_addr_to_mod(fault_addr, sf_crash_rec_static.fault_module, sizeof sf_crash_rec_static.fault_module,
                       &sf_crash_rec_static.fault_offset);
  }
  void *raw_frames[SF_WIN_MAX_FRAMES];
  // (from its caller: this function is no part of what failed)
  USHORT captured = RtlCaptureStackBackTrace(1, SF_WIN_MAX_FRAMES, raw_frames, NULL);
  size_t out_i = 0;
  if (fault_addr && (captured == 0 || raw_frames[0] != fault_addr)) {
    snprintf(sf_crash_rec_static.frames[0].module, sizeof sf_crash_rec_static.frames[0].module, "%s",
             sf_crash_rec_static.fault_module);
    sf_crash_rec_static.frames[0].offset = sf_crash_rec_static.fault_offset;
    out_i = 1;
  }
  for (USHORT i = 0; i < captured && out_i < SF_WIN_MAX_FRAMES; i++) {
    sf_win_addr_to_mod(raw_frames[i], sf_crash_rec_static.frames[out_i].module,
                       sizeof sf_crash_rec_static.frames[out_i].module, &sf_crash_rec_static.frames[out_i].offset);
    out_i++;
  }
  sf_crash_rec_static.frame_count = out_i;
  (void)sf_win_persist_crash_buf(&sf_crash_rec_static, sf_crash_json_static, sizeof sf_crash_json_static);
}

static LONG WINAPI sf_win_unhandled_exception_filter(EXCEPTION_POINTERS *ep) {
  uint32_t code = (ep && ep->ExceptionRecord) ? (uint32_t)ep->ExceptionRecord->ExceptionCode : 0u;
  void *fault_addr = (ep && ep->ExceptionRecord) ? ep->ExceptionRecord->ExceptionAddress : NULL;
  sf_win_record_fatal_now(NULL, code, fault_addr);
  return sf_prev_exception_filter ? sf_prev_exception_filter(ep) : EXCEPTION_CONTINUE_SEARCH;
}

// abort() (std::terminate's end in this program's C runtime, an assert): recorded, then abort goes on to end the
// process (_exit(3): its __fastfail, which no filter sees, turned off as this was installed).
static void __cdecl sf_win_abort_handler(int sig) {
  (void)sig;
  sf_win_record_fatal_now(NULL, SF_WIN_CODE_SIGABRT, NULL);
}

static _purecall_handler sf_prev_purecall = NULL;
static _invalid_parameter_handler sf_prev_invalid_param = NULL;

// A pure virtual function called: recorded; the C runtime aborts after (a handler before this one asked first).
static void __cdecl sf_win_purecall_handler(void) {
  sf_win_record_fatal_now(NULL, SF_WIN_CODE_PURECALL, NULL);
  if (sf_prev_purecall) sf_prev_purecall();
}

// The C runtime given what it refuses (its default ends the process with no filter told): recorded, and the process
// ended as the default ends it. A handler set before this one decides instead, nothing recorded.
static void __cdecl sf_win_invalid_param_handler(const wchar_t *expr, const wchar_t *func, const wchar_t *file, unsigned line,
                                                 uintptr_t reserved) {
  if (sf_prev_invalid_param) {
    sf_prev_invalid_param(expr, func, file, line, reserved);
    return;
  }
  sf_win_record_fatal_now(NULL, SF_WIN_CODE_INVALID_PARAM, NULL);
  TerminateProcess(GetCurrentProcess(), 0xC0000417u);  // STATUS_INVALID_CRUNTIME_PARAMETER
}

static BOOL CALLBACK sf_win_find_hwnd_cb(HWND w, LPARAM lp) {
  if (IsWindowVisible(w)) {
    *(HWND *)lp = w;
    return FALSE;
  }
  return TRUE;
}

static DWORD WINAPI sf_win_watchdog_thread(LPVOID param) {
  (void)param;
  sf_win_wd_state wd;
  memset(&wd, 0, sizeof wd);
  while (!InterlockedCompareExchange(&sf_sender_stop, 0, 0)) {
    Sleep(1000);
    if (InterlockedCompareExchange(&sf_sender_stop, 0, 0)) break;
    DWORD tid = sf_main_tid;
    if (tid == 0) continue;
    HWND hwnd = NULL;
    EnumThreadWindows(tid, sf_win_find_hwnd_cb, (LPARAM)&hwnd);
    int active = (hwnd != NULL && !IsIconic(hwnd) && GetForegroundWindow() == hwnd) ? 1 : 0;
    uint64_t hang_ms = 0;
    if (!active) {
      ULONGLONG now_t = 0;
      (void)QueryUnbiasedInterruptTime(&now_t);
      (void)sf_win_wd_on_probe(&wd, 0, 0, 0, (uint64_t)(now_t / 10000ULL), &hang_ms);
      continue;
    }
    ULONGLONG t0 = 0, t1 = 0;
    (void)QueryUnbiasedInterruptTime(&t0);
    DWORD_PTR res = 0;
    LRESULT ok = SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG | SMTO_NORMAL, 2500, &res);
    DWORD err = (ok == 0) ? GetLastError() : 0;
    (void)QueryUnbiasedInterruptTime(&t1);
    uint64_t elapsed_ms = (t1 >= t0) ? (uint64_t)((t1 - t0) / 10000ULL) : 0;
    uint64_t now_ms = (uint64_t)(t1 / 10000ULL);
    int still_active = (!IsIconic(hwnd) && GetForegroundWindow() == hwnd) ? 1 : 0;
    int timed_out = (ok == 0 && (err == ERROR_TIMEOUT || err == 0)) ? 1 : 0;
    if (sf_win_wd_on_probe(&wd, still_active, timed_out, elapsed_ms, now_ms, &hang_ms) && sf_win_reporting()) {
      sf_win_crash_rec rec;
      memset(&rec, 0, sizeof rec);
      snprintf(rec.kind, sizeof rec.kind, "watchdog_hang");
      sf_win_make_uuid(rec.uuid);
      sf_win_now_iso(rec.at);
      rec.hang_ms = hang_ms;
      // Fail-open: persist the frameless record first so even if stack capture later blocks on a loader lock or fails,
      // the hang event is already safely on disk under the same deterministic UUID. A concurrent flush between the two
      // writes is benign (PostHog deduplicates by UUID; at worst the frameless copy is delivered).
      int saved = sf_win_persist_crash_buf(&rec, sf_wd_json_static, sizeof sf_wd_json_static);
      rec.frame_count = sf_win_capture_thread_frames(tid, rec.frames, SF_WIN_MAX_FRAMES);
      if (rec.frame_count > 0) {
        if (sf_win_persist_crash_buf(&rec, sf_wd_json_static, sizeof sf_wd_json_static)) saved = 1;
      }
      // (without PostHog's key it waits for the next launch's crash_pending)
      if (saved && sf_win_has_key()) {
        sf_win_trigger_flush_crashes();
      }
    }
  }
  return 0;
}

// Crashes and the main thread's hangs recorded from now on (`hello`, `signed_in`; without PostHog's key only while
// reports are on). On the app's main thread.
static void sf_win_install_monitoring(void) {
  if (InterlockedCompareExchange(&sf_monitor_installed, 1, 0) != 0) return;
  sf_main_tid = GetCurrentThreadId();
  (void)sf_win_reporting();
  WCHAR *dir = sf_win_reports_dir();
  if (dir) {
    if (swprintf(sf_crashes_dir, MAX_PATH, L"%ls\\crashes", dir) > 0) {
      SHCreateDirectoryExW(NULL, sf_crashes_dir, NULL);
    }
    free(dir);
  }
  // Preload dbghelp.dll on the main thread before starting the watchdog thread so a startup DllMain hang cannot
  // deadlock the watchdog on the loader lock.
  sf_win_wd_preload();
  // (and the system's random numbers a crash's record is named by, loaded now rather than inside a crash's handler)
  {
    uint8_t warm[16];
    (void)BCryptGenRandom(NULL, warm, (ULONG)sizeof warm, BCRYPT_USE_SYSTEM_PREFERRED_RNG);
  }
  sf_prev_exception_filter = SetUnhandledExceptionFilter(sf_win_unhandled_exception_filter);
  // What ends a process with no structured exception, in this program's C runtime (the core's engine raises its own
  // as exceptions this filter takes: client/hermes-host/engine/engine.cpp).
  signal(SIGABRT, sf_win_abort_handler);
  _set_abort_behavior(0, _WRITE_ABORT_MSG | _CALL_REPORTFAULT);
  sf_prev_purecall = _set_purecall_handler(sf_win_purecall_handler);
  sf_prev_invalid_param = _set_invalid_parameter_handler(sf_win_invalid_param_handler);
  // (room left on this thread's stack, once it overflows, for the filter to write its record)
  ULONG stack_guarantee = 32768;
  (void)SetThreadStackGuarantee(&stack_guarantee);
  HANDLE wd = CreateThread(NULL, 0, sf_win_watchdog_thread, NULL, 0, NULL);
  if (wd) CloseHandle(wd);
}

static void sf_win_handled(const char *type, const char *value, const char *reason) {
  if (!sf_win_has_key() || !sf_win_reporting()) return;
  char distinct_id[256], uuid[37], ts[25];
  sf_win_distinct_id(distinct_id, sizeof distinct_id);
  sf_win_make_uuid(uuid);
  sf_win_now_iso(ts);
  char *body = sf_win_build_batch_exception(sf_posthog_key, distinct_id, uuid, ts, type, value, reason, sf_win_here());
  sf_win_enqueue(body);
}

static void sf_win_hang(const char *payload_json, const char *event_name) {
  if (!sf_win_has_key() || !sf_win_reporting()) return;
  char distinct_id[256], uuid[37], ts[25];
  sf_win_distinct_id(distinct_id, sizeof distinct_id);
  sf_win_make_uuid(uuid);
  sf_win_now_iso(ts);
  char *body = sf_win_build_batch_hang(sf_posthog_key, distinct_id, uuid, ts, event_name, payload_json, sf_win_here());
  sf_win_enqueue(body);
}

/// What the app tells (`packages/stillfail`'s `host_tell`, as `stillfail_reports_apple.m`): what it answers. `what` and
/// `a` are borrowed UTF-8 slices read by their lengths; no call reads `b` or `m`, as upstream's.
int64_t pion_sf_win_tell(
    const void *what_ptr,
    int64_t what_len,
    const void *a_ptr,
    int64_t a_len,
    const void *b_ptr,
    int64_t b_len,
    int64_t n,
    int64_t m) {
  (void)b_ptr;
  (void)b_len;
  (void)m;
  char *what = sf_utf8_dup(what_ptr, what_len);
  if (!what) return 0;
  // (a NUL inside the slice names no call: its copy would read as a shorter word)
  if (!sf_utf8_is(what_ptr, what_len, what)) {
    free(what);
    return 0;
  }

  if (strcmp(what, "hello") == 0) {
    free(what);
    if (sf_win_has_key()) {
      sf_win_install_monitoring();
      return 1;
    }
    // (no PostHog: crashes still recorded for Cloud Trace, unless reports are off; the app is told there is no host)
    if (sf_win_reporting()) sf_win_install_monitoring();
    return 0;
  }
  if (strcmp(what, "reporting") == 0) {
    free(what);
    if (!sf_win_has_key()) return -1;
    return sf_win_reporting() ? 1 : 0;
  }
  if (strcmp(what, "set_reporting") == 0) {
    free(what);
    if (!sf_win_has_key()) return 0;
    AcquireSRWLockExclusive(&sf_state_lock);
    sf_win_state_load_locked();
    sf_reporting_on = n != 0 ? 1 : 0;
    sf_win_state_save_locked();
    ReleaseSRWLockExclusive(&sf_state_lock);
    return 0;
  }
  if (strcmp(what, "signed_in") == 0) {
    free(what);
    if (!sf_win_has_key()) return 0;
    sf_win_install_monitoring();
    char *account = sf_utf8_dup(a_ptr, a_len);
    if (account && account[0]) {
      AcquireSRWLockExclusive(&sf_state_lock);
      sf_win_state_load_locked();
      snprintf(sf_signed_in, sizeof sf_signed_in, "%s", account);
      if (strcmp(sf_persisted_account, account) != 0) {
        snprintf(sf_persisted_account, sizeof sf_persisted_account, "%s", account);
        sf_win_state_save_locked();
      }
      ReleaseSRWLockExclusive(&sf_state_lock);
    }
    free(account);
    sf_win_trigger_flush_crashes();
    return 0;
  }
  if (strcmp(what, "core_failed") == 0) {
    free(what);
    char *reason = sf_utf8_dup(a_ptr, a_len);
    if (reason) {
      sf_win_handled("CoreFailed", reason, "core_failed");
      free(reason);
    }
    return 0;
  }
  if (strcmp(what, "ui_fault") == 0) {
    free(what);
    char *cat = sf_utf8_dup(a_ptr, a_len);
    if (cat) {
      sf_win_handled("UiFault", cat, "ui_fault");
      free(cat);
    }
    return 0;
  }
  if (strcmp(what, "hang") == 0) {
    free(what);
    char *json = sf_utf8_dup(a_ptr, a_len);
    if (json) {
      sf_win_hang(json, "ui_hang");
      free(json);
    }
    return 0;
  }
  if (strcmp(what, "hang_summary") == 0) {
    free(what);
    char *json = sf_utf8_dup(a_ptr, a_len);
    if (json) {
      sf_win_hang(json, "ui_hang_summary");
      free(json);
    }
    return 0;
  }
  if (strcmp(what, "bar_switch_ready") == 0) {
    free(what);
    return sf_win_has_key() ? 1 : 0;
  }
  if (strcmp(what, "bar_switch") == 0) {
    free(what);
    char *json = sf_utf8_dup(a_ptr, a_len);
    if (json) {
      sf_win_hang(json, "bar_switch");
      free(json);
    }
    return 0;
  }
  if (strcmp(what, "crash_pending") == 0) {
    free(what);
    return sf_win_pending_crash_mask();
  }
  if (strcmp(what, "boot_ready") == 0) {
    free(what);
#ifdef MB_SF_ON_BOOT_READY
    MB_SF_ON_BOOT_READY();
#endif
    return 1;
  }
  free(what);
  return 0;
}

#endif  // !SF_REPORTS_PURE && _WIN32
