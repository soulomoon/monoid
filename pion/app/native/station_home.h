// Resolves which local station home a desktop app manages (macOS, Windows, Linux):
// - still.fail / youdid.wtf apps always manage `.stillfail` (or their configured MBUI_STATION_ID).
// - monoid / monoid.zone apps prefer their own `.monoid` whenever it exists as (or was) a station
//   (symlink/junction including dangling, mesh/cloud.json, app/, uninstalled, or its OS service).
// - When `.monoid` has no station yet but legacy `.stillfail` does, monoid falls back to managing `.stillfail`
//   together with its matching service family and CLI name, so migrated users keep their existing station.
// - Custom MBUI_STATION_ID / MBUI_STATION_LABEL values preserve their derived systemd unit and launchd rescue names.
// Plain C11 with no platform headers, tested by station_home_test.c on every system.
#ifndef MB_STATION_HOME_H
#define MB_STATION_HOME_H
#include <stdio.h>
#include <string.h>

typedef struct {
  char id[64];             // "stillfail", "monoid", or custom MBUI_STATION_ID (dir leaf ".<id>", CLI "<id>")
  char product_name[64];   // "still.fail", "monoid", or custom MBUI_STATION_NAME (Windows task "<name> station")
  char mac_label[128];     // "fail.still.station", "build.monoid.station", or custom MBUI_STATION_LABEL
  char mac_rescue[128];    // derived from mac_label (".station" -> ".rescue", else "+.rescue")
  char linux_unit[128];    // "<id>-station.service"
  char linux_rescue[128];  // "<id>-rescue.service"
  int is_legacy_fallback;  // 1 when a monoid app fell back to legacy .stillfail
} station_target;

static inline void station_copy_str(char *dst, size_t cap, const char *src) {
  if (!dst || cap == 0) return;
  if (!src) {
    dst[0] = 0;
    return;
  }
  snprintf(dst, cap, "%s", src);
}

static inline void station_derive_mac_rescue(const char *label, char *out, size_t cap) {
  size_t len = label ? strlen(label) : 0;
  if (len > 8 && strcmp(label + len - 8, ".station") == 0) {
    snprintf(out, cap, "%.*s.rescue", (int)(len - 8), label);
  } else if (len > 0) {
    snprintf(out, cap, "%s.rescue", label);
  } else {
    station_copy_str(out, cap, "fail.still.rescue");
  }
}

static inline station_target station_home_resolve(
    const char *configured_id,
    const char *configured_name,
    const char *configured_label,
    int own_present,
    int legacy_present) {
  const char *id = (configured_id && *configured_id) ? configured_id : "stillfail";
  station_target t;
  memset(&t, 0, sizeof t);
  if (strcmp(id, "monoid") == 0) {
    if (!own_present && legacy_present) {
      station_copy_str(t.id, sizeof t.id, "stillfail");
      station_copy_str(t.product_name, sizeof t.product_name, "still.fail");
      station_copy_str(t.mac_label, sizeof t.mac_label, "fail.still.station");
      station_copy_str(t.mac_rescue, sizeof t.mac_rescue, "fail.still.rescue");
      station_copy_str(t.linux_unit, sizeof t.linux_unit, "stillfail-station.service");
      station_copy_str(t.linux_rescue, sizeof t.linux_rescue, "stillfail-rescue.service");
      t.is_legacy_fallback = 1;
      return t;
    }
    station_copy_str(t.id, sizeof t.id, "monoid");
    station_copy_str(t.product_name, sizeof t.product_name, (configured_name && *configured_name) ? configured_name : "monoid");
    station_copy_str(t.mac_label, sizeof t.mac_label, (configured_label && *configured_label) ? configured_label : "build.monoid.station");
    station_derive_mac_rescue(t.mac_label, t.mac_rescue, sizeof t.mac_rescue);
    snprintf(t.linux_unit, sizeof t.linux_unit, "%s-station.service", t.id);
    snprintf(t.linux_rescue, sizeof t.linux_rescue, "%s-rescue.service", t.id);
    t.is_legacy_fallback = 0;
    return t;
  }
  station_copy_str(t.id, sizeof t.id, id);
  station_copy_str(t.product_name, sizeof t.product_name, (configured_name && *configured_name) ? configured_name : "still.fail");
  station_copy_str(t.mac_label, sizeof t.mac_label, (configured_label && *configured_label) ? configured_label : "fail.still.station");
  station_derive_mac_rescue(t.mac_label, t.mac_rescue, sizeof t.mac_rescue);
  snprintf(t.linux_unit, sizeof t.linux_unit, "%s-station.service", t.id);
  snprintf(t.linux_rescue, sizeof t.linux_rescue, "%s-rescue.service", t.id);
  t.is_legacy_fallback = 0;
  return t;
}

#endif
