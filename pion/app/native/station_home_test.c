// station_home.h's unit test: verifies monoid -> legacy .stillfail fallback, own .monoid preference,
// and custom MBUI_STATION_ID / MBUI_STATION_LABEL service derivation.
#include "station_home.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void check(int cond, const char *what) {
  if (!cond) {
    fprintf(stderr, "station_home_test: FAILED: %s\n", what);
    exit(1);
  }
}

int main(void) {
  // 1. Default (still.fail / youdid.wtf) always stays on .stillfail.
  {
    station_target t = station_home_resolve(NULL, NULL, NULL, 0, 1);
    check(strcmp(t.id, "stillfail") == 0, "default id");
    check(strcmp(t.product_name, "still.fail") == 0, "default product_name");
    check(strcmp(t.mac_label, "fail.still.station") == 0, "default mac_label");
    check(strcmp(t.mac_rescue, "fail.still.rescue") == 0, "default mac_rescue");
    check(strcmp(t.linux_unit, "stillfail-station.service") == 0, "default linux_unit");
    check(strcmp(t.linux_rescue, "stillfail-rescue.service") == 0, "default linux_rescue");
    check(t.is_legacy_fallback == 0, "default not fallback");
  }

  // 2. Monoid app with no .monoid station and legacy .stillfail present -> falls back to .stillfail.
  {
    station_target t = station_home_resolve("monoid", "monoid", "build.monoid.station", 0, 1);
    check(strcmp(t.id, "stillfail") == 0, "fallback id");
    check(strcmp(t.product_name, "still.fail") == 0, "fallback product_name");
    check(strcmp(t.mac_label, "fail.still.station") == 0, "fallback mac_label");
    check(strcmp(t.mac_rescue, "fail.still.rescue") == 0, "fallback mac_rescue");
    check(strcmp(t.linux_unit, "stillfail-station.service") == 0, "fallback linux_unit");
    check(strcmp(t.linux_rescue, "stillfail-rescue.service") == 0, "fallback linux_rescue");
    check(t.is_legacy_fallback == 1, "fallback flag");
  }

  // 3. Monoid app with both .monoid and .stillfail present -> keeps own .monoid (no silent merge).
  {
    station_target t = station_home_resolve("monoid", "monoid", "build.monoid.station", 1, 1);
    check(strcmp(t.id, "monoid") == 0, "both present keeps monoid id");
    check(strcmp(t.product_name, "monoid") == 0, "both present keeps monoid product_name");
    check(strcmp(t.mac_label, "build.monoid.station") == 0, "both present keeps monoid mac_label");
    check(strcmp(t.mac_rescue, "build.monoid.rescue") == 0, "both present keeps monoid mac_rescue");
    check(strcmp(t.linux_unit, "monoid-station.service") == 0, "both present keeps monoid linux_unit");
    check(strcmp(t.linux_rescue, "monoid-rescue.service") == 0, "both present keeps monoid linux_rescue");
    check(t.is_legacy_fallback == 0, "both present not fallback");
  }

  // 4. Monoid app on a fresh machine (neither .monoid nor .stillfail) -> installs into .monoid.
  {
    station_target t = station_home_resolve("monoid", NULL, NULL, 0, 0);
    check(strcmp(t.id, "monoid") == 0, "fresh monoid id");
    check(strcmp(t.product_name, "monoid") == 0, "fresh monoid product_name");
    check(strcmp(t.mac_label, "build.monoid.station") == 0, "fresh monoid mac_label");
    check(strcmp(t.mac_rescue, "build.monoid.rescue") == 0, "fresh monoid mac_rescue");
    check(strcmp(t.linux_unit, "monoid-station.service") == 0, "fresh monoid linux_unit");
    check(strcmp(t.linux_rescue, "monoid-rescue.service") == 0, "fresh monoid linux_rescue");
    check(t.is_legacy_fallback == 0, "fresh monoid not fallback");
  }

  // 5. Custom MBUI_STATION_ID / MBUI_STATION_LABEL derives its own systemd unit & macOS rescue label.
  {
    station_target t = station_home_resolve("acme", "Acme", "com.acme.station", 0, 1);
    check(strcmp(t.id, "acme") == 0, "custom id preserved");
    check(strcmp(t.product_name, "Acme") == 0, "custom product_name preserved");
    check(strcmp(t.mac_label, "com.acme.station") == 0, "custom mac_label preserved");
    check(strcmp(t.mac_rescue, "com.acme.rescue") == 0, "custom mac_rescue derived from .station");
    check(strcmp(t.linux_unit, "acme-station.service") == 0, "custom linux_unit derived from id");
    check(strcmp(t.linux_rescue, "acme-rescue.service") == 0, "custom linux_rescue derived from id");
    check(t.is_legacy_fallback == 0, "custom id never triggers monoid fallback");
  }

  // 6. Custom MBUI_STATION_LABEL without .station suffix appends .rescue.
  {
    station_target t = station_home_resolve("monoid", "monoid", "com.custom.agent", 1, 0);
    check(strcmp(t.mac_label, "com.custom.agent") == 0, "non-.station label preserved");
    check(strcmp(t.mac_rescue, "com.custom.agent.rescue") == 0, "non-.station rescue appends .rescue");
  }

  printf("station_home: monoid fallback to legacy .stillfail, own .monoid and custom service derivation\n");
  return 0;
}
