// Native monotonic clock, peak RSS, GPU timed draw, renderer tag, and MBFB1
// frame-buffer binary recorder/replayer for `sfbench`.
//
// MBFB1 binary layout (little-endian, byte-for-byte compatible with
// `invar-bench-gpu --replay <path.mbfb>`):
//   Header (44 bytes):
//     char     magic[8]    = "MBFB1\0\0\0"
//     uint32_t inst_floats = 60 (`ui::inst_size`)
//     double   w, h, scale
//     uint32_t frame_count
//     uint32_t flags       (bit 0 = dark)
//   Followed by `frame_count` frames, each:
//     double   clear_r, clear_g, clear_b
//     uint32_t inst_count
//     uint32_t dirty_whole (0/1)
//     uint32_t dirty_n     (0..8)
//     double   dirty_rects[dirty_n * 4] (x, y, w, h logical coordinates)
//     float    inst[inst_count * inst_floats]

#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <direct.h>
#define PSAPI_VERSION 2
#include <psapi.h>
#include <windows.h>
#else
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <mach/mach.h>
#elif defined(__linux__)
#include <dlfcn.h>
#endif
#endif

double sfbench_now_ms(void) {
#if defined(_WIN32)
  LARGE_INTEGER freq, now;
  QueryPerformanceFrequency(&freq);
  QueryPerformanceCounter(&now);
  return (double)now.QuadPart * 1000.0 / (double)freq.QuadPart;
#else
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec * 1.0e-6;
#endif
}

#if defined(__linux__)
static int64_t sfbench_read_linux_vmhwm_kb(void) {
  FILE *f = fopen("/proc/self/status", "r");
  if (!f) {
    return 0;
  }
  char buf[16384];
  size_t total = fread(buf, 1, sizeof(buf) - 1, f);
  fclose(f);
  buf[total] = '\0';
  const char *p = strstr(buf, "VmHWM:");
  if (!p) {
    return 0;
  }
  p += 6;
  while (*p == ' ' || *p == '\t') {
    p++;
  }
  int64_t val = 0;
  while (*p >= '0' && *p <= '9') {
    val = val * 10 + (int64_t)(*p - '0');
    p++;
  }
  return val > 0 ? val : 0;
}
#endif

int64_t sfbench_rss_kb(void) {
#if defined(_WIN32)
  PROCESS_MEMORY_COUNTERS pmc;
  if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc))) {
    return (int64_t)(pmc.PeakWorkingSetSize / 1024);
  }
  return 0;
#else
#if defined(__linux__)
  int64_t hwm_kb = sfbench_read_linux_vmhwm_kb();
  if (hwm_kb > 0) {
    return hwm_kb;
  }
#endif
  int64_t peak_kb = 0;
  struct rusage ru;
  if (getrusage(RUSAGE_SELF, &ru) == 0) {
#if defined(__APPLE__)
    peak_kb = (int64_t)(ru.ru_maxrss / 1024);
#else
    peak_kb = (int64_t)ru.ru_maxrss;
#endif
  }
#if defined(__APPLE__)
  mach_task_basic_info_data_t info;
  mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
  if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) == KERN_SUCCESS) {
    int64_t cur_kb = (int64_t)(info.resident_size / 1024);
    if (cur_kb > peak_kb) {
      peak_kb = cur_kb;
    }
  }
#endif
  return peak_kb;
#endif
}

extern void mb_render_draw_timed(const float *inst, int32_t count, double r, double g, double b, double *out);
extern void mbf_dirty(double x, double y, double w, double h);

void sfbench_draw_timed(const float *inst, int32_t count, double r, double g, double b, double *out) {
  mb_render_draw_timed(inst, count, r, g, b, out);
}

void sfbench_render_dirty(double x, double y, double w, double h) {
  mbf_dirty(x, y, w, h);
}

int64_t sfbench_renderer_name(char *out, int64_t cap) {
  if (!out || cap <= 1) {
    return 0;
  }
  char tmp[256];
  tmp[0] = '\0';
#if defined(__APPLE__)
  snprintf(tmp, sizeof(tmp), "Apple Metal");
#elif defined(_WIN32)
  snprintf(tmp, sizeof(tmp), "Direct3D 11");
#elif defined(__linux__)
  typedef const unsigned char *(*gl_get_string_fn)(unsigned int);
  gl_get_string_fn fn = (gl_get_string_fn)dlsym(RTLD_DEFAULT, "glGetString");
  const char *gl_ren = NULL;
  if (fn) {
    // GL_RENDERER = 0x1F01
    gl_ren = (const char *)fn(0x1F01u);
  }
  if (gl_ren && gl_ren[0] != '\0') {
    snprintf(tmp, sizeof(tmp), "EGL/GLES3 (%s)", gl_ren);
  } else {
    snprintf(tmp, sizeof(tmp), "EGL/GLES3");
  }
#else
  snprintf(tmp, sizeof(tmp), "Native GPU");
#endif
  size_t len = strlen(tmp);
  if ((int64_t)len >= cap) {
    len = (size_t)(cap - 1);
  }
  memcpy(out, tmp, len);
  out[len] = '\0';
  return (int64_t)len;
}


int64_t sfbench_make_temp_dir(const char *prefix, int64_t prefix_len, char *out, int64_t cap) {
  if (!out || cap <= 1) {
    return 0;
  }
  char pfx[128];
  size_t plen = (prefix && prefix_len > 0) ? (size_t)prefix_len : 0;
  if (plen >= sizeof(pfx)) {
    plen = sizeof(pfx) - 1;
  }
  if (plen > 0) {
    memcpy(pfx, prefix, plen);
  }
  pfx[plen] = '\0';
  if (plen == 0) {
    snprintf(pfx, sizeof(pfx), "sfbench");
  }
#if defined(_WIN32)
  char base[MAX_PATH];
  DWORD blen = GetTempPathA((DWORD)sizeof(base), base);
  if (blen == 0 || blen >= sizeof(base)) {
    return 0;
  }
  char dir[4096];
  unsigned long pid = (unsigned long)GetCurrentProcessId();
  unsigned long long tick = (unsigned long long)GetTickCount64();
  for (int attempt = 0; attempt < 64; attempt++) {
    int n = snprintf(dir, sizeof(dir), "%s%s-%lu-%llu-%d", base, pfx, pid, tick, attempt);
    if (n <= 0 || (int64_t)n >= cap || (size_t)n >= sizeof(dir)) {
      return 0;
    }
    if (_mkdir(dir) == 0) {
      memcpy(out, dir, (size_t)n + 1);
      return (int64_t)n;
    }
  }
  return 0;
#else
  const char *tmp = getenv("TMPDIR");
  if (!tmp || tmp[0] == '\0') {
    tmp = "/tmp";
  }
  size_t tlen = strlen(tmp);
  while (tlen > 1 && tmp[tlen - 1] == '/') {
    tlen--;
  }
  char tmpl[4096];
  int n = snprintf(tmpl, sizeof(tmpl), "%.*s/%s-XXXXXX", (int)tlen, tmp, pfx);
  if (n <= 0 || (int64_t)n >= cap || (size_t)n >= sizeof(tmpl)) {
    return 0;
  }
  if (!mkdtemp(tmpl)) {
    return 0;
  }
  size_t len = strlen(tmpl);
  memcpy(out, tmpl, len + 1);
  return (int64_t)len;
#endif
}

int32_t sfbench_remove_file(const char *path, int64_t path_len) {
  if (!path || path_len <= 0 || path_len >= 4096) {
    return 0;
  }
  char pbuf[4096];
  memcpy(pbuf, path, (size_t)path_len);
  pbuf[path_len] = '\0';
  return remove(pbuf) == 0 ? 1 : 0;
}

int32_t sfbench_remove_dir(const char *path, int64_t path_len) {
  if (!path || path_len <= 0 || path_len >= 4096) {
    return 0;
  }
  char pbuf[4096];
  memcpy(pbuf, path, (size_t)path_len);
  pbuf[path_len] = '\0';
#if defined(_WIN32)
  return _rmdir(pbuf) == 0 ? 1 : 0;
#else
  return rmdir(pbuf) == 0 ? 1 : 0;
#endif
}

int32_t sfbench_mkdir_p(const char *path, int64_t len) {
  if (!path || len <= 0 || len >= 4096) {
    return 0;
  }
  char buf[4096];
  memcpy(buf, path, (size_t)len);
  buf[len] = '\0';
  for (int64_t i = 1; i < len; i++) {
    if (buf[i] == '/' || buf[i] == '\\') {
      char saved = buf[i];
      buf[i] = '\0';
#if defined(_WIN32)
      _mkdir(buf);
#else
      mkdir(buf, 0755);
#endif
      buf[i] = saved;
    }
  }
#if defined(_WIN32)
  int rc = _mkdir(buf);
#else
  int rc = mkdir(buf, 0755);
#endif
  if (rc == 0 || errno == EEXIST) {
    return 1;
  }
  return 0;
}

// ── MBFB1 exact 44-byte header + per-frame binary format ───────────────

static int write_u32_le(FILE *fp, uint32_t v) {
  uint8_t b[4];
  b[0] = (uint8_t)(v & 0xFFu);
  b[1] = (uint8_t)((v >> 8) & 0xFFu);
  b[2] = (uint8_t)((v >> 16) & 0xFFu);
  b[3] = (uint8_t)((v >> 24) & 0xFFu);
  return fwrite(b, 1, 4, fp) == 4;
}

static int read_u32_le(FILE *fp, uint32_t *out) {
  uint8_t b[4];
  if (fread(b, 1, 4, fp) != 4) {
    return 0;
  }
  *out = (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) | ((uint32_t)b[3] << 24);
  return 1;
}

static int write_f64_le(FILE *fp, double v) {
  uint64_t bits = 0;
  memcpy(&bits, &v, 8);
  uint8_t b[8];
  for (int i = 0; i < 8; i++) {
    b[i] = (uint8_t)((bits >> (i * 8)) & 0xFFu);
  }
  return fwrite(b, 1, 8, fp) == 8;
}

static int read_f64_le(FILE *fp, double *out) {
  uint8_t b[8];
  if (fread(b, 1, 8, fp) != 8) {
    return 0;
  }
  uint64_t bits = 0;
  for (int i = 0; i < 8; i++) {
    bits |= ((uint64_t)b[i] << (i * 8));
  }
  memcpy(out, &bits, 8);
  return 1;
}

static int write_mbfb_header(FILE *fp, uint32_t inst_floats, double w, double h, double scale,
                             uint32_t frame_count, uint32_t flags) {
  static const char magic[8] = {'M', 'B', 'F', 'B', '1', 0, 0, 0};
  return fwrite(magic, 1, 8, fp) == 8 &&
         write_u32_le(fp, inst_floats) &&
         write_f64_le(fp, w) &&
         write_f64_le(fp, h) &&
         write_f64_le(fp, scale) &&
         write_u32_le(fp, frame_count) &&
         write_u32_le(fp, flags);
}

typedef struct {
  FILE *fp;
  uint32_t inst_floats;
  double w;
  double h;
  double scale;
  uint32_t flags;
  uint32_t frames_written;
} mbfb_writer_t;

int64_t sfbench_mbfb_open_write(const char *path, int64_t path_len, int32_t inst_floats,
                                double w, double h, double scale, int32_t flags) {
  if (!path || path_len <= 0 || path_len >= 4096 || inst_floats <= 0) {
    return 0;
  }
  char pbuf[4096];
  memcpy(pbuf, path, (size_t)path_len);
  pbuf[path_len] = '\0';
  FILE *fp = fopen(pbuf, "wb");
  if (!fp) {
    return 0;
  }
  mbfb_writer_t *wr = (mbfb_writer_t *)calloc(1, sizeof(mbfb_writer_t));
  if (!wr) {
    fclose(fp);
    return 0;
  }
  wr->fp = fp;
  wr->inst_floats = (uint32_t)inst_floats;
  wr->w = w;
  wr->h = h;
  wr->scale = scale;
  wr->flags = (uint32_t)flags;
  wr->frames_written = 0u;
  if (!write_mbfb_header(fp, wr->inst_floats, w, h, scale, 0u, wr->flags)) {
    fclose(fp);
    free(wr);
    return 0;
  }
  return (int64_t)(intptr_t)wr;
}

int32_t sfbench_mbfb_write_frame(int64_t handle, double clear_r, double clear_g, double clear_b,
                                 const float *inst, int32_t inst_count,
                                 int32_t dirty_whole, int32_t dirty_n, const double *dirty_rects) {
  mbfb_writer_t *wr = (mbfb_writer_t *)(intptr_t)handle;
  if (!wr || !wr->fp || inst_count < 0) {
    return 0;
  }
  uint32_t dn = (dirty_n < 0) ? 0u : (dirty_n > 8 ? 8u : (uint32_t)dirty_n);
  if (!write_f64_le(wr->fp, clear_r) ||
      !write_f64_le(wr->fp, clear_g) ||
      !write_f64_le(wr->fp, clear_b) ||
      !write_u32_le(wr->fp, (uint32_t)inst_count) ||
      !write_u32_le(wr->fp, dirty_whole ? 1u : 0u) ||
      !write_u32_le(wr->fp, dn)) {
    return 0;
  }
  for (uint32_t i = 0; i < dn * 4u; i++) {
    double v = dirty_rects ? dirty_rects[i] : 0.0;
    if (!write_f64_le(wr->fp, v)) {
      return 0;
    }
  }
  size_t nfloats = (size_t)inst_count * (size_t)wr->inst_floats;
  if (nfloats > 0) {
    if (!inst || fwrite(inst, sizeof(float), nfloats, wr->fp) != nfloats) {
      return 0;
    }
  }
  wr->frames_written += 1u;
  return 1;
}

int32_t sfbench_mbfb_close_write(int64_t handle) {
  mbfb_writer_t *wr = (mbfb_writer_t *)(intptr_t)handle;
  if (!wr) {
    return 0;
  }
  int32_t ok = 1;
  if (wr->fp) {
    if (fseek(wr->fp, 0, SEEK_SET) != 0 ||
        !write_mbfb_header(wr->fp, wr->inst_floats, wr->w, wr->h, wr->scale,
                           wr->frames_written, wr->flags)) {
      ok = 0;
    }
    if (fclose(wr->fp) != 0) {
      ok = 0;
    }
  }
  free(wr);
  return ok;
}

typedef struct {
  double clear_r;
  double clear_g;
  double clear_b;
  uint32_t inst_count;
  uint32_t dirty_whole;
  uint32_t dirty_n;
  double dirty_rects[32];
  float *inst;
} mbfb_frame_t;

typedef struct {
  uint32_t inst_floats;
  double w;
  double h;
  double scale;
  uint32_t frame_count;
  uint32_t flags;
  mbfb_frame_t *frames;
} mbfb_recording_t;

int64_t sfbench_mbfb_load(const char *path, int64_t path_len) {
  if (!path || path_len <= 0 || path_len >= 4096) {
    return 0;
  }
  char pbuf[4096];
  memcpy(pbuf, path, (size_t)path_len);
  pbuf[path_len] = '\0';
  FILE *fp = fopen(pbuf, "rb");
  if (!fp) {
    return 0;
  }
  mbfb_recording_t *rec = (mbfb_recording_t *)calloc(1, sizeof(mbfb_recording_t));
  if (!rec) {
    fclose(fp);
    return 0;
  }
  char magic[8];
  if (fread(magic, 1, 8, fp) != 8 || memcmp(magic, "MBFB1\0\0\0", 8) != 0) {
    fclose(fp);
    free(rec);
    return 0;
  }
  if (!read_u32_le(fp, &rec->inst_floats) ||
      !read_f64_le(fp, &rec->w) ||
      !read_f64_le(fp, &rec->h) ||
      !read_f64_le(fp, &rec->scale) ||
      !read_u32_le(fp, &rec->frame_count) ||
      !read_u32_le(fp, &rec->flags) ||
      rec->inst_floats == 0u || rec->inst_floats > 256u) {
    fclose(fp);
    free(rec);
    return 0;
  }
  if (rec->frame_count > 0u) {
    rec->frames = (mbfb_frame_t *)calloc(rec->frame_count, sizeof(mbfb_frame_t));
    if (!rec->frames) {
      fclose(fp);
      free(rec);
      return 0;
    }
  }
  for (uint32_t i = 0; i < rec->frame_count; i++) {
    mbfb_frame_t *fr = &rec->frames[i];
    if (!read_f64_le(fp, &fr->clear_r) ||
        !read_f64_le(fp, &fr->clear_g) ||
        !read_f64_le(fp, &fr->clear_b) ||
        !read_u32_le(fp, &fr->inst_count) ||
        !read_u32_le(fp, &fr->dirty_whole) ||
        !read_u32_le(fp, &fr->dirty_n)) {
      goto fail;
    }
    if (fr->dirty_n > 8u) {
      goto fail;
    }
    for (uint32_t d = 0; d < fr->dirty_n * 4u; d++) {
      if (!read_f64_le(fp, &fr->dirty_rects[d])) {
        goto fail;
      }
    }
    size_t nfloats = (size_t)fr->inst_count * (size_t)rec->inst_floats;
    if (nfloats > 0) {
      fr->inst = (float *)malloc(nfloats * sizeof(float));
      if (!fr->inst) {
        goto fail;
      }
      if (fread(fr->inst, sizeof(float), nfloats, fp) != nfloats) {
        goto fail;
      }
    }
  }
  fclose(fp);
  return (int64_t)(intptr_t)rec;

fail:
  fclose(fp);
  if (rec->frames) {
    for (uint32_t j = 0; j < rec->frame_count; j++) {
      free(rec->frames[j].inst);
    }
    free(rec->frames);
  }
  free(rec);
  return 0;
}

void sfbench_mbfb_free(int64_t handle) {
  mbfb_recording_t *rec = (mbfb_recording_t *)(intptr_t)handle;
  if (!rec) {
    return;
  }
  if (rec->frames) {
    for (uint32_t i = 0; i < rec->frame_count; i++) {
      free(rec->frames[i].inst);
    }
    free(rec->frames);
  }
  free(rec);
}

int32_t sfbench_mbfb_frame_count(int64_t handle) {
  mbfb_recording_t *rec = (mbfb_recording_t *)(intptr_t)handle;
  return rec ? (int32_t)rec->frame_count : 0;
}

int32_t sfbench_mbfb_inst_stride(int64_t handle) {
  mbfb_recording_t *rec = (mbfb_recording_t *)(intptr_t)handle;
  return rec ? (int32_t)rec->inst_floats : 0;
}

void sfbench_mbfb_header_dims(int64_t handle, double *out4) {
  mbfb_recording_t *rec = (mbfb_recording_t *)(intptr_t)handle;
  if (!rec || !out4) {
    return;
  }
  out4[0] = rec->w;
  out4[1] = rec->h;
  out4[2] = rec->scale;
  out4[3] = (double)rec->flags;
}

int32_t sfbench_mbfb_frame_inst_count(int64_t handle, int32_t idx) {
  mbfb_recording_t *rec = (mbfb_recording_t *)(intptr_t)handle;
  if (!rec || idx < 0 || (uint32_t)idx >= rec->frame_count) {
    return 0;
  }
  return (int32_t)rec->frames[idx].inst_count;
}

void sfbench_mbfb_frame_clear(int64_t handle, int32_t idx, double *out3) {
  mbfb_recording_t *rec = (mbfb_recording_t *)(intptr_t)handle;
  if (!rec || !out3 || idx < 0 || (uint32_t)idx >= rec->frame_count) {
    return;
  }
  out3[0] = rec->frames[idx].clear_r;
  out3[1] = rec->frames[idx].clear_g;
  out3[2] = rec->frames[idx].clear_b;
}

int32_t sfbench_mbfb_frame_kind_count(int64_t handle, int32_t idx, int32_t kind) {
  mbfb_recording_t *rec = (mbfb_recording_t *)(intptr_t)handle;
  if (!rec || idx < 0 || (uint32_t)idx >= rec->frame_count || rec->inst_floats <= 5u) {
    return 0;
  }
  mbfb_frame_t *fr = &rec->frames[idx];
  int32_t n = 0;
  for (uint32_t i = 0; i < fr->inst_count; i++) {
    if (fr->inst[(size_t)i * rec->inst_floats + 5u] == (float)kind) {
      n++;
    }
  }
  return n;
}

double sfbench_mbfb_replay_frame(int64_t handle, int32_t idx) {
  mbfb_recording_t *rec = (mbfb_recording_t *)(intptr_t)handle;
  if (!rec || idx < 0 || (uint32_t)idx >= rec->frame_count) {
    return 0.0;
  }
  mbfb_frame_t *fr = &rec->frames[idx];
  if (fr->dirty_whole || fr->dirty_n == 0u) {
    mbf_dirty(0.0, 0.0, -1.0, -1.0);
  } else {
    for (uint32_t i = 0; i < fr->dirty_n; i++) {
      const double *rc = &fr->dirty_rects[i * 4u];
      mbf_dirty(rc[0], rc[1], rc[2], rc[3]);
    }
  }
  double out[2] = {0.0, -1.0};
  mb_render_draw_timed(fr->inst, (int32_t)fr->inst_count,
                       fr->clear_r, fr->clear_g, fr->clear_b, out);
  return out[0];
}
