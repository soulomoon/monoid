// What the archive page says over its list: an empty or still coming list is said first, the cache of stations not
// reached only over what is shown (`archive.ts` `archiveNote`, Pion `views` `archive_note`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage, t } from "../src/i18n.ts";
import { archiveNote } from "../src/views/archive.ts";

holdLanguage();

test("the archive's note: none reached, reading, nothing found or archived before the cache of stations not reached", () => {
  assert.equal(archiveNote(0, [], 0, false, 0, false), t("core-views.archive.none_online"));
  // (a station not reached whose archive is kept here, nothing of it shown: what is empty or coming is said)
  assert.equal(archiveNote(0, ["willow"], 0, true, 0, false), t("core-views.archive.reading"));
  assert.equal(archiveNote(1, ["willow"], 0, false, 0, true), t("core-views.archive.no_match"));
  assert.equal(archiveNote(1, ["willow"], 0, false, 0, false), t("core-views.archive.empty"));
  assert.equal(archiveNote(1, ["willow"], 0, false, 0, false, true), t("core-views.archive.no_match_filter"));
  // (something shown: that some of it is this device's cache)
  assert.equal(archiveNote(1, ["willow", "ash"], 2, false, 0, false), t("core-views.archive.cached", { names: "willow、ash" }));
  assert.equal(archiveNote(0, ["willow"], 1, true, 0, true), t("core-views.archive.cached", { names: "willow" }));
  // (an error said by the page itself: no note over it)
  assert.equal(archiveNote(1, [], 0, false, 1, false), null);
  assert.equal(archiveNote(2, [], 3, false, 0, false), null);
});
