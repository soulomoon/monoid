// The app's terminals as the app reaches them (pion/app/scripts/check-terminal.sh builds and runs it): Pion's calls
// (invar's packages/host/src/terminal_native.pion) go to compat/pion_mb_compat.c's pion_host_term_* and to
// terminal_ghostty.c's mb_host_term_* over libghostty-vt, all three linked here as the app links them. A terminal is
// opened, written ANSI colours, cursor moves and modes, its frame read as hostapi::Terminal reads it (invar's
// packages/hostapi/src/terminal.pion: a 42-byte header, then rows of cells), its text, a selection, the mouse as a
// program that asked for SGR reports gets it, resized, scrolled and closed; every slot opened and given back.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int32_t mb_host_term_open(int32_t cols, int32_t rows);
void mb_host_term_resize(int32_t id, int32_t cols, int32_t rows, int32_t cw, int32_t ch);
int32_t mb_host_term_modes(int32_t id);
void mb_host_term_scroll(int32_t id, int32_t kind, int32_t value);
int32_t mb_host_term_select(int32_t id, int32_t kind, int32_t x0, int32_t y0, int32_t x1, int32_t y1);
void mb_host_term_close(int32_t id);
void pion_host_term_write(int32_t id, const uint8_t *data, int64_t len);
void *pion_host_term_frame(int32_t id, int32_t flags);
void *pion_host_term_text(int32_t id, int32_t sel);
void *pion_host_term_mouse(int32_t id, int32_t action, int32_t button, int32_t mods, int32_t x, int32_t y, int32_t w,
                           int32_t h, int32_t cw, int32_t ch);
int32_t pion_mb_bytes_len(void *p);
void moonbit_decref(void *p);

static int failures;
#define CHECK(c)                                                       \
  do {                                                                 \
    if (!(c)) {                                                        \
      fprintf(stderr, "terminal_ghostty_test:%d: %s\n", __LINE__, #c); \
      failures++;                                                      \
    }                                                                  \
  } while (0)

static uint16_t u16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }

static void put(int32_t id, const char *s) { pion_host_term_write(id, (const uint8_t *)s, (int64_t)strlen(s)); }

// What a frame says, as hostapi::Terminal reads it.
typedef struct {
  int ok, cols, rows, cx, cy, modes, row_count;
  int red_r;    // the 'r' of "red": drawn with a colour of its own, red
  int saw_xy;   // "xy" where the cursor was put
  int selected; // a row with a selection
} frame_t;

static frame_t read_frame(int32_t id, int32_t flags) {
  frame_t f = {0};
  uint8_t *b = pion_host_term_frame(id, flags);
  int32_t n = b ? pion_mb_bytes_len(b) : 0;
  if (n < 42 || b[0] != 1) {
    if (b) moonbit_decref(b);
    return f;
  }
  f.cols = u16(b + 2), f.rows = u16(b + 4), f.cx = u16(b + 6), f.cy = u16(b + 8), f.modes = u16(b + 12);
  f.row_count = u16(b + 36);
  int32_t at = 42;
  f.ok = 1;
  for (int r = 0; r < f.row_count; r++) {
    if (at + 8 > n) { f.ok = 0; break; }
    uint16_t y = u16(b + at), sel_start = u16(b + at + 2), cells = u16(b + at + 6);
    at += 8;
    if (sel_start != 0xffff) f.selected = 1;
    char line[256] = {0};
    for (int c = 0; c < cells; c++) {
      if (at + 6 > n) { f.ok = 0; break; }
      uint16_t x = u16(b + at), fl = u16(b + at + 4);
      uint8_t glen = b[at + 3];
      at += 6;
      int fg = at;
      if (fl & 2048) at += 3;
      if (fl & 4096) at += 3;
      if (fl & 8192) at += 3;
      if (at + glen > n) { f.ok = 0; break; }
      if (glen == 1 && x < sizeof line - 1) line[x] = (char)b[at];
      if (y == 0 && x == 0 && glen == 1 && b[at] == 'r' && (fl & 2048) && b[fg] > 128 && b[fg + 1] < 128) f.red_r = 1;
      at += glen;
    }
    if (y == 1 && line[4] == 'x' && line[5] == 'y') f.saw_xy = 1;
  }
  if (at != n) f.ok = 0;
  moonbit_decref(b);
  return f;
}

static int text_has(int32_t id, int32_t sel, const char *want) {
  char *t = pion_host_term_text(id, sel);
  int has = t && strstr(t, want);
  free(t);
  return has;
}

int main(void) {
  int32_t id = mb_host_term_open(20, 6);
  CHECK(id > 0);
  if (id <= 0) return 1;
  frame_t f = read_frame(id, 1);
  CHECK(f.ok && f.cols == 20 && f.rows == 6 && f.cx == 0 && f.cy == 0);

  put(id, "\x1b[31mred\x1b[0m ok\r\n\x1b[2;5Hxy");
  f = read_frame(id, 1);
  CHECK(f.ok);
  CHECK(f.row_count == 6);
  CHECK(f.red_r);
  CHECK(f.saw_xy);
  CHECK(f.cx == 6 && f.cy == 1);
  // (nothing changed since: a frame of no rows)
  f = read_frame(id, 0);
  CHECK(f.ok && f.row_count == 0);
  CHECK(text_has(id, 0, "red ok"));
  CHECK(text_has(id, 0, "xy"));

  // modes: cursor keys (1), bracketed paste (2), mouse reports (4), the alternate screen (8), focus events (32)
  CHECK((mb_host_term_modes(id) & (1 | 2 | 4 | 8 | 32)) == 0);
  put(id, "\x1b[?1h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?1004h");
  int32_t m = mb_host_term_modes(id);
  CHECK((m & 1) && (m & 2) && (m & 4) && (m & 32) && !(m & 8));
  // the mouse, reported as SGR (a press of the first button on the first cell)
  uint8_t *mouse = pion_host_term_mouse(id, 0, 1, 0, 2, 2, 160, 96, 8, 16);
  int32_t ml = mouse ? pion_mb_bytes_len(mouse) : 0;
  CHECK(ml >= 6 && memcmp(mouse, "\x1b[<0;1;1M", ml < 9 ? (size_t)ml : 9) == 0);
  if (mouse) moonbit_decref(mouse);
  put(id, "\x1b[?1049h");
  CHECK(mb_host_term_modes(id) & 8);
  put(id, "\x1b[?1049l\x1b[?1000l\x1b[?1006l");

  // a selection: all of it, its text, then none
  CHECK(mb_host_term_select(id, 4, 0, 0, 0, 0) == 1);
  CHECK(mb_host_term_modes(id) & 64);
  f = read_frame(id, 1);
  CHECK(f.ok && f.selected);
  CHECK(text_has(id, 1, "red ok"));
  mb_host_term_select(id, 0, 0, 0, 0, 0);
  CHECK(!(mb_host_term_modes(id) & 64));

  // resized, then scrolled back over what scrolled off
  mb_host_term_resize(id, 40, 10, 8, 16);
  f = read_frame(id, 1);
  CHECK(f.ok && f.cols == 40 && f.rows == 10);
  for (int i = 0; i < 30; i++) put(id, "line\r\n");
  CHECK(mb_host_term_modes(id) & 128);
  mb_host_term_scroll(id, 1, 0);
  CHECK(!(mb_host_term_modes(id) & 128));
  mb_host_term_scroll(id, 2, 0);
  CHECK(mb_host_term_modes(id) & 128);

  mb_host_term_close(id);
  // a terminal closed answers nothing more, and its slot is given again
  CHECK(mb_host_term_modes(id) == 0);
  f = read_frame(id, 1);
  CHECK(!f.ok);
  int32_t ids[64];
  int opened = 0;
  for (int i = 0; i < 64; i++) opened += (ids[i] = mb_host_term_open(4, 2)) > 0;
  CHECK(opened == 64);
  CHECK(mb_host_term_open(4, 2) == 0);
  for (int i = 0; i < 64; i++) mb_host_term_close(ids[i]);
  int32_t again = mb_host_term_open(4, 2);
  CHECK(again > 0);
  mb_host_term_close(again);

  if (failures) {
    fprintf(stderr, "terminal_ghostty_test: %d failed\n", failures);
    return 1;
  }
  printf("terminal_ghostty_test: open, write (ANSI colour, cursor, modes), frame, text, selection, mouse, resize, "
         "scroll, close: ok\n");
  return 0;
}
