/* Where the Pion core keeps its files on Windows (stillfail_host_win_dir.h), held to client/hermes-host/win_core.c
 * `mb_core_data_dir`'s places for every variant of scripts/win.sh (pion/app/mbui.json) and its edges. Pure C, run on
 * any platform:
 *   cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined \
 *     pion/app/packages/stillfail_host/native/stillfail_host_win_dir_test.c -o /tmp/win_dir_test && /tmp/win_dir_test */

#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "stillfail_host_win_dir.h"

static const char *ROAMING = "C:\\Users\\林\\AppData\\Roaming";
static const char *LOCAL = "C:\\Users\\林\\AppData\\Local";

static int cases = 0;

static void expect(const sf_win_dir_parts *p, const char *want) {
  char out[512];
  memset(out, 'x', sizeof out);
  int r = sf_win_core_dir(p, out, sizeof out);
  if (want) {
    assert(r == 0);
    if (strcmp(out, want) != 0) {
      fprintf(stderr, "want %s\n got %s\n", want, out);
      assert(0);
    }
  } else {
    assert(r == -1);
    assert(out[0] == '\0');
  }
  cases++;
}

int main(void) {
  /* The variants as win.sh builds them (mbui.json): preview beside the desktop app, the others in its place. */
  sf_win_dir_parts preview = {NULL, NULL, "still.fail preview", "fail.still.mbui", ROAMING, LOCAL};
  expect(&preview, "C:\\Users\\林\\AppData\\Local\\fail.still.mbui\\core");
  sf_win_dir_parts stable = {NULL, "1", "still.fail", "fail.still.desktop", ROAMING, LOCAL};
  expect(&stable, "C:\\Users\\林\\AppData\\Roaming\\still.fail\\core");
  sf_win_dir_parts beta = {NULL, "1", "youdid.wtf", "fail.still.desktop.beta", ROAMING, LOCAL};
  expect(&beta, "C:\\Users\\林\\AppData\\Roaming\\youdid.wtf\\core");
  sf_win_dir_parts monoid = {NULL, "1", "monoid", "build.monoid.desktop", ROAMING, LOCAL};
  expect(&monoid, "C:\\Users\\林\\AppData\\Roaming\\monoid\\core");
  sf_win_dir_parts monoid_beta = {NULL, "1", "monoid.zone", "build.monoid.desktop.beta", ROAMING, LOCAL};
  expect(&monoid_beta, "C:\\Users\\林\\AppData\\Roaming\\monoid.zone\\core");

  /* $MBUI_CORE_DATA before everything, the desktop app's place too. */
  sf_win_dir_parts data = {"D:\\cores\\一", "1", "still.fail", "fail.still.desktop", ROAMING, LOCAL};
  expect(&data, "D:\\cores\\一");
  sf_win_dir_parts data_preview = {"D:\\cores\\two", NULL, NULL, NULL, NULL, NULL};
  expect(&data_preview, "D:\\cores\\two");
  /* (an empty one is none) */
  sf_win_dir_parts data_empty = {"", NULL, "still.fail preview", "fail.still.mbui", ROAMING, LOCAL};
  expect(&data_empty, "C:\\Users\\林\\AppData\\Local\\fail.still.mbui\\core");

  /* No id: fail.still.mbui's place. */
  sf_win_dir_parts no_id = {NULL, NULL, NULL, NULL, ROAMING, LOCAL};
  expect(&no_id, "C:\\Users\\林\\AppData\\Local\\fail.still.mbui\\core");
  sf_win_dir_parts empty_id = {NULL, NULL, NULL, "", ROAMING, LOCAL};
  expect(&empty_id, "C:\\Users\\林\\AppData\\Local\\fail.still.mbui\\core");

  /* MBUI_OWN only as "1", with a name and a roaming folder; else the app's own place, as win_core.c falls back. */
  const char *not_own[] = {"0", "", "true", "11", " 1"};
  for (size_t i = 0; i < sizeof not_own / sizeof not_own[0]; i++) {
    sf_win_dir_parts p = {NULL, not_own[i], "still.fail", "fail.still.desktop", ROAMING, LOCAL};
    expect(&p, "C:\\Users\\林\\AppData\\Local\\fail.still.desktop\\core");
  }
  sf_win_dir_parts own_no_name = {NULL, "1", NULL, "fail.still.desktop", ROAMING, LOCAL};
  expect(&own_no_name, "C:\\Users\\林\\AppData\\Local\\fail.still.desktop\\core");
  sf_win_dir_parts own_empty_name = {NULL, "1", "", "fail.still.desktop", ROAMING, LOCAL};
  expect(&own_empty_name, "C:\\Users\\林\\AppData\\Local\\fail.still.desktop\\core");
  sf_win_dir_parts own_no_roaming = {NULL, "1", "still.fail", "fail.still.desktop", NULL, LOCAL};
  expect(&own_no_roaming, "C:\\Users\\林\\AppData\\Local\\fail.still.desktop\\core");

  /* No local folder where one is needed: none (win_core.c's NULL), never a relative path. */
  sf_win_dir_parts no_local = {NULL, NULL, "still.fail preview", "fail.still.mbui", ROAMING, NULL};
  expect(&no_local, NULL);
  sf_win_dir_parts empty_local = {NULL, NULL, NULL, NULL, NULL, ""};
  expect(&empty_local, NULL);
  sf_win_dir_parts nothing = {NULL, NULL, NULL, NULL, NULL, NULL};
  expect(&nothing, NULL);
  expect(NULL, NULL);

  /* What does not fit is none, never cut; exactly fitting is the place. */
  char small[16];
  memset(small, 'x', sizeof small);
  assert(sf_win_core_dir(&preview, small, sizeof small) == -1 && small[0] == '\0');
  cases++;
  sf_win_dir_parts fit = {"C:\\a\\b", NULL, NULL, NULL, NULL, NULL};
  char exact[7];
  assert(sf_win_core_dir(&fit, exact, sizeof exact) == 0 && strcmp(exact, "C:\\a\\b") == 0);
  char one_short[6];
  assert(sf_win_core_dir(&fit, one_short, sizeof one_short) == -1 && one_short[0] == '\0');
  cases += 2;
  char keep = 'k';
  assert(sf_win_core_dir(&preview, &keep, 0) == -1 && keep == 'k');
  assert(sf_win_core_dir(&preview, NULL, 64) == -1);
  cases += 2;

  printf("stillfail_host_win_dir_test: all %d cases passed\n", cases);
  return 0;
}
