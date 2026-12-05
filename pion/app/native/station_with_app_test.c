// station_with_app.h's unit tests:
//   cc -std=c11 -Wall -Wextra -Werror -I native native/station_with_app_test.c -o out/station_with_app_test && out/station_with_app_test
#include <stdio.h>
#include "station_with_app.h"

static int failed;

#define CHECK(c)                                                      \
  do {                                                                \
    if (!(c)) {                                                       \
      fprintf(stderr, "%s:%d: failed: %s\n", __FILE__, __LINE__, #c); \
      failed = 1;                                                     \
    }                                                                 \
  } while (0)

int main(void) {
  // 1. Directory equality & trailing slashes / case / slash direction
  CHECK(station_dirs_equal("C:\\Users\\pengx\\AppData\\Local\\Programs\\monoid", "c:/users/pengx/appdata/local/programs/monoid\\"));
  CHECK(!station_dirs_equal("C:\\Programs\\monoid", "C:\\Programs\\monoid-beta"));
  CHECK(!station_dirs_equal("", "C:\\Programs\\monoid"));

  // 2. UninstallString boundary check (fixes prefix collision bug: ...\monoid must NOT match ...\monoid-beta\...)
  CHECK(station_uninstall_cmd_in_dir("C:\\Programs\\monoid", "\"C:\\Programs\\monoid\\Uninstall monoid.exe\" --uninstall"));
  CHECK(station_uninstall_cmd_in_dir("C:\\Programs\\monoid\\", "\"c:\\programs\\monoid\\Uninstall monoid.exe\" --uninstall"));
  CHECK(!station_uninstall_cmd_in_dir("C:\\Programs\\monoid", "\"C:\\Programs\\monoid-beta\\Uninstall monoid.zone.exe\" --uninstall"));
  CHECK(!station_uninstall_cmd_in_dir("C:\\Programs\\stillfail", "\"C:\\Programs\\stillfail-beta\\Uninstall youdid.wtf.exe\" --uninstall"));

  // 3. Monoid cloud origin detection
  CHECK(station_origin_is_monoid("https://app.monoid.build"));
  CHECK(station_origin_is_monoid("https://app.monoid.build/"));
  CHECK(station_origin_is_monoid("https://app.monoid.zone:443/v1"));
  CHECK(station_origin_is_monoid("https://monoid.build"));
  CHECK(station_origin_is_monoid("https://MONOID.ZONE"));
  CHECK(!station_origin_is_monoid("https://app.still.fail"));
  CHECK(!station_origin_is_monoid("https://evilmonoid.build"));
  CHECK(!station_origin_is_monoid("https://monoid.build.evil.com"));
  CHECK(station_cloud_json_is_monoid("{\"origin\":\"https://app.monoid.build\",\"workspace\":\"ws1\"}"));
  CHECK(!station_cloud_json_is_monoid("{\"origin\":\"https://app.still.fail\",\"workspace\":\"ws1\"}"));
  CHECK(!station_cloud_json_is_monoid("{not json"));

  // 4. Uninstall still.fail / youdid.wtf decision table
  CHECK(station_with_app_should_uninstall("fail.still.desktop.beta", 0, 0, 0) == 1);
  CHECK(station_with_app_should_uninstall("fail.still.desktop", 1, 0, 0) == 0);
  CHECK(station_with_app_should_uninstall("fail.still.desktop.beta", 0, 1, 0) == 0);
  CHECK(station_with_app_should_uninstall("fail.still.desktop.beta", 0, 0, 1) == 0);
  CHECK(station_with_app_should_uninstall("fail.still.desktop", 0, 1, 1) == 0);

  // 5. Uninstall monoid / monoid.zone decision table (only touches .monoid; kept if other monoid exists)
  CHECK(station_with_app_should_uninstall("build.monoid.desktop.beta", 0, 0, 1) == 1);
  CHECK(station_with_app_should_uninstall("build.monoid.desktop.beta", 1, 0, 1) == 1);
  CHECK(station_with_app_should_uninstall("build.monoid.desktop.beta", 0, 1, 1) == 0);

  // 6. Preview app never uninstalls a station
  CHECK(station_with_app_should_uninstall("fail.still.mbui", 0, 0, 0) == 0);

  // 7. Legacy Electron/NSIS GUID Uninstall entries (DisplayName / UninstallString in custom dirs)
  CHECK(station_legacy_product_brand("still.fail", NULL) == 1);
  CHECK(station_legacy_product_brand("youdid.wtf", NULL) == 1);
  CHECK(station_legacy_product_brand("monoid", NULL) == 2);
  CHECK(station_legacy_product_brand("monoid.zone", NULL) == 2);
  CHECK(station_legacy_product_brand(NULL, "\"D:\\Apps\\Custom\\Uninstall monoid.zone.exe\" /currentuser") == 2);
  CHECK(station_legacy_product_brand(NULL, "\"D:\\Apps\\Custom\\Uninstall youdid.wtf.exe\" --uninstall") == 1);
  CHECK(station_legacy_product_brand("Visual Studio Code", "\"C:\\Program Files\\VSCode\\unins000.exe\"") == 0);

  if (!failed) puts("station_with_app: path boundaries, monoid origin, legacy metadata and cross-brand uninstall rules");
  return failed;
}
