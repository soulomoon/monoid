// The still.fail core's words: the mechanism is the base's (lang.ts, which says words of its own that name no program:
// lang.*.json), given here the whole of client/i18n/catalog and the product's name
// (client/i18n/brand.ts) as this module is first run. The catalog writes every key the base says as still.fail says
// it, in parts of their own named by more of their keys (core-logic.mesh.json, core-misc.wake.json, …), so given here
// they take the base's place: nothing of still.fail's says the base's own (test/base-words.test.ts holds each key to
// the catalog's text). Whatever says a word of the catalog imports this file, so it is run before that asks; and so
// does whatever loads a base file that says a word, itself or through what it imports (scripts/base.ts refuses a file
// of the repository that does not, and any other file outside the base that imports lang.ts itself).
import zh_android_chat from "../../i18n/catalog/zh/android-chat.json" with { type: "json" };
import zh_android_misc from "../../i18n/catalog/zh/android-misc.json" with { type: "json" };
import zh_android_settings from "../../i18n/catalog/zh/android-settings.json" with { type: "json" };
import zh_cloud from "../../i18n/catalog/zh/cloud.json" with { type: "json" };
import zh_common from "../../i18n/catalog/zh/common.json" with { type: "json" };
import zh_core_logic from "../../i18n/catalog/zh/core-logic.json" with { type: "json" };
import zh_core_logic_format from "../../i18n/catalog/zh/core-logic.format.json" with { type: "json" };
import zh_core_logic_mesh from "../../i18n/catalog/zh/core-logic.mesh.json" with { type: "json" };
import zh_core_misc from "../../i18n/catalog/zh/core-misc.json" with { type: "json" };
import zh_core_misc_call from "../../i18n/catalog/zh/core-misc.call.json" with { type: "json" };
import zh_core_misc_error from "../../i18n/catalog/zh/core-misc.error.json" with { type: "json" };
import zh_core_misc_host from "../../i18n/catalog/zh/core-misc.host.json" with { type: "json" };
import zh_core_misc_secure from "../../i18n/catalog/zh/core-misc.secure.json" with { type: "json" };
import zh_core_misc_wake from "../../i18n/catalog/zh/core-misc.wake.json" with { type: "json" };
import zh_core_views from "../../i18n/catalog/zh/core-views.json" with { type: "json" };
import zh_desktop from "../../i18n/catalog/zh/desktop.json" with { type: "json" };
import zh_station from "../../i18n/catalog/zh/station.json" with { type: "json" };
import zh_station_refused from "../../i18n/catalog/zh/station.refused.json" with { type: "json" };
import zh_web_main from "../../i18n/catalog/zh/web-main.json" with { type: "json" };
import zh_web_mobile from "../../i18n/catalog/zh/web-mobile.json" with { type: "json" };
import zh_web_pages from "../../i18n/catalog/zh/web-pages.json" with { type: "json" };
import zhTw_android_chat from "../../i18n/catalog/zh-TW/android-chat.json" with { type: "json" };
import zhTw_android_misc from "../../i18n/catalog/zh-TW/android-misc.json" with { type: "json" };
import zhTw_android_settings from "../../i18n/catalog/zh-TW/android-settings.json" with { type: "json" };
import zhTw_cloud from "../../i18n/catalog/zh-TW/cloud.json" with { type: "json" };
import zhTw_common from "../../i18n/catalog/zh-TW/common.json" with { type: "json" };
import zhTw_core_logic from "../../i18n/catalog/zh-TW/core-logic.json" with { type: "json" };
import zhTw_core_logic_format from "../../i18n/catalog/zh-TW/core-logic.format.json" with { type: "json" };
import zhTw_core_logic_mesh from "../../i18n/catalog/zh-TW/core-logic.mesh.json" with { type: "json" };
import zhTw_core_misc from "../../i18n/catalog/zh-TW/core-misc.json" with { type: "json" };
import zhTw_core_misc_call from "../../i18n/catalog/zh-TW/core-misc.call.json" with { type: "json" };
import zhTw_core_misc_error from "../../i18n/catalog/zh-TW/core-misc.error.json" with { type: "json" };
import zhTw_core_misc_host from "../../i18n/catalog/zh-TW/core-misc.host.json" with { type: "json" };
import zhTw_core_misc_secure from "../../i18n/catalog/zh-TW/core-misc.secure.json" with { type: "json" };
import zhTw_core_misc_wake from "../../i18n/catalog/zh-TW/core-misc.wake.json" with { type: "json" };
import zhTw_core_views from "../../i18n/catalog/zh-TW/core-views.json" with { type: "json" };
import zhTw_desktop from "../../i18n/catalog/zh-TW/desktop.json" with { type: "json" };
import zhTw_station from "../../i18n/catalog/zh-TW/station.json" with { type: "json" };
import zhTw_station_refused from "../../i18n/catalog/zh-TW/station.refused.json" with { type: "json" };
import zhTw_web_main from "../../i18n/catalog/zh-TW/web-main.json" with { type: "json" };
import zhTw_web_mobile from "../../i18n/catalog/zh-TW/web-mobile.json" with { type: "json" };
import zhTw_web_pages from "../../i18n/catalog/zh-TW/web-pages.json" with { type: "json" };
import en_android_chat from "../../i18n/catalog/en/android-chat.json" with { type: "json" };
import en_android_misc from "../../i18n/catalog/en/android-misc.json" with { type: "json" };
import en_android_settings from "../../i18n/catalog/en/android-settings.json" with { type: "json" };
import en_cloud from "../../i18n/catalog/en/cloud.json" with { type: "json" };
import en_common from "../../i18n/catalog/en/common.json" with { type: "json" };
import en_core_logic from "../../i18n/catalog/en/core-logic.json" with { type: "json" };
import en_core_logic_format from "../../i18n/catalog/en/core-logic.format.json" with { type: "json" };
import en_core_logic_mesh from "../../i18n/catalog/en/core-logic.mesh.json" with { type: "json" };
import en_core_misc from "../../i18n/catalog/en/core-misc.json" with { type: "json" };
import en_core_misc_call from "../../i18n/catalog/en/core-misc.call.json" with { type: "json" };
import en_core_misc_error from "../../i18n/catalog/en/core-misc.error.json" with { type: "json" };
import en_core_misc_host from "../../i18n/catalog/en/core-misc.host.json" with { type: "json" };
import en_core_misc_secure from "../../i18n/catalog/en/core-misc.secure.json" with { type: "json" };
import en_core_misc_wake from "../../i18n/catalog/en/core-misc.wake.json" with { type: "json" };
import en_core_views from "../../i18n/catalog/en/core-views.json" with { type: "json" };
import en_desktop from "../../i18n/catalog/en/desktop.json" with { type: "json" };
import en_station from "../../i18n/catalog/en/station.json" with { type: "json" };
import en_station_refused from "../../i18n/catalog/en/station.refused.json" with { type: "json" };
import en_web_main from "../../i18n/catalog/en/web-main.json" with { type: "json" };
import en_web_mobile from "../../i18n/catalog/en/web-mobile.json" with { type: "json" };
import en_web_pages from "../../i18n/catalog/en/web-pages.json" with { type: "json" };
import ja_android_chat from "../../i18n/catalog/ja/android-chat.json" with { type: "json" };
import ja_android_misc from "../../i18n/catalog/ja/android-misc.json" with { type: "json" };
import ja_android_settings from "../../i18n/catalog/ja/android-settings.json" with { type: "json" };
import ja_cloud from "../../i18n/catalog/ja/cloud.json" with { type: "json" };
import ja_common from "../../i18n/catalog/ja/common.json" with { type: "json" };
import ja_core_logic from "../../i18n/catalog/ja/core-logic.json" with { type: "json" };
import ja_core_logic_format from "../../i18n/catalog/ja/core-logic.format.json" with { type: "json" };
import ja_core_logic_mesh from "../../i18n/catalog/ja/core-logic.mesh.json" with { type: "json" };
import ja_core_misc from "../../i18n/catalog/ja/core-misc.json" with { type: "json" };
import ja_core_misc_call from "../../i18n/catalog/ja/core-misc.call.json" with { type: "json" };
import ja_core_misc_error from "../../i18n/catalog/ja/core-misc.error.json" with { type: "json" };
import ja_core_misc_host from "../../i18n/catalog/ja/core-misc.host.json" with { type: "json" };
import ja_core_misc_secure from "../../i18n/catalog/ja/core-misc.secure.json" with { type: "json" };
import ja_core_misc_wake from "../../i18n/catalog/ja/core-misc.wake.json" with { type: "json" };
import ja_core_views from "../../i18n/catalog/ja/core-views.json" with { type: "json" };
import ja_desktop from "../../i18n/catalog/ja/desktop.json" with { type: "json" };
import ja_station from "../../i18n/catalog/ja/station.json" with { type: "json" };
import ja_station_refused from "../../i18n/catalog/ja/station.refused.json" with { type: "json" };
import ja_web_main from "../../i18n/catalog/ja/web-main.json" with { type: "json" };
import ja_web_mobile from "../../i18n/catalog/ja/web-mobile.json" with { type: "json" };
import ja_web_pages from "../../i18n/catalog/ja/web-pages.json" with { type: "json" };
import ko_android_chat from "../../i18n/catalog/ko/android-chat.json" with { type: "json" };
import ko_android_misc from "../../i18n/catalog/ko/android-misc.json" with { type: "json" };
import ko_android_settings from "../../i18n/catalog/ko/android-settings.json" with { type: "json" };
import ko_cloud from "../../i18n/catalog/ko/cloud.json" with { type: "json" };
import ko_common from "../../i18n/catalog/ko/common.json" with { type: "json" };
import ko_core_logic from "../../i18n/catalog/ko/core-logic.json" with { type: "json" };
import ko_core_logic_format from "../../i18n/catalog/ko/core-logic.format.json" with { type: "json" };
import ko_core_logic_mesh from "../../i18n/catalog/ko/core-logic.mesh.json" with { type: "json" };
import ko_core_misc from "../../i18n/catalog/ko/core-misc.json" with { type: "json" };
import ko_core_misc_call from "../../i18n/catalog/ko/core-misc.call.json" with { type: "json" };
import ko_core_misc_error from "../../i18n/catalog/ko/core-misc.error.json" with { type: "json" };
import ko_core_misc_host from "../../i18n/catalog/ko/core-misc.host.json" with { type: "json" };
import ko_core_misc_secure from "../../i18n/catalog/ko/core-misc.secure.json" with { type: "json" };
import ko_core_misc_wake from "../../i18n/catalog/ko/core-misc.wake.json" with { type: "json" };
import ko_core_views from "../../i18n/catalog/ko/core-views.json" with { type: "json" };
import ko_desktop from "../../i18n/catalog/ko/desktop.json" with { type: "json" };
import ko_station from "../../i18n/catalog/ko/station.json" with { type: "json" };
import ko_station_refused from "../../i18n/catalog/ko/station.refused.json" with { type: "json" };
import ko_web_main from "../../i18n/catalog/ko/web-main.json" with { type: "json" };
import ko_web_mobile from "../../i18n/catalog/ko/web-mobile.json" with { type: "json" };
import ko_web_pages from "../../i18n/catalog/ko/web-pages.json" with { type: "json" };
import { branded } from "../../i18n/brand.ts";
import * as brand from "./brand.ts";
import { saidBy, words, type Words } from "./lang.ts";

export { LANGS, current, follows, fromLocale, has, holdLanguage, isLang, setCurrent, t, tr, type Args, type Lang } from "./lang.ts";

words({
  zh: { ...zh_android_chat, ...zh_android_misc, ...zh_android_settings, ...zh_cloud, ...zh_common, ...zh_core_logic, ...zh_core_logic_format, ...zh_core_logic_mesh, ...zh_core_misc, ...zh_core_misc_call, ...zh_core_misc_error, ...zh_core_misc_host, ...zh_core_misc_secure, ...zh_core_misc_wake, ...zh_core_views, ...zh_desktop, ...zh_station, ...zh_station_refused, ...zh_web_main, ...zh_web_mobile, ...zh_web_pages } as Words,
  "zh-TW": { ...zhTw_android_chat, ...zhTw_android_misc, ...zhTw_android_settings, ...zhTw_cloud, ...zhTw_common, ...zhTw_core_logic, ...zhTw_core_logic_format, ...zhTw_core_logic_mesh, ...zhTw_core_misc, ...zhTw_core_misc_call, ...zhTw_core_misc_error, ...zhTw_core_misc_host, ...zhTw_core_misc_secure, ...zhTw_core_misc_wake, ...zhTw_core_views, ...zhTw_desktop, ...zhTw_station, ...zhTw_station_refused, ...zhTw_web_main, ...zhTw_web_mobile, ...zhTw_web_pages } as Words,
  en: { ...en_android_chat, ...en_android_misc, ...en_android_settings, ...en_cloud, ...en_common, ...en_core_logic, ...en_core_logic_format, ...en_core_logic_mesh, ...en_core_misc, ...en_core_misc_call, ...en_core_misc_error, ...en_core_misc_host, ...en_core_misc_secure, ...en_core_misc_wake, ...en_core_views, ...en_desktop, ...en_station, ...en_station_refused, ...en_web_main, ...en_web_mobile, ...en_web_pages } as Words,
  ja: { ...ja_android_chat, ...ja_android_misc, ...ja_android_settings, ...ja_cloud, ...ja_common, ...ja_core_logic, ...ja_core_logic_format, ...ja_core_logic_mesh, ...ja_core_misc, ...ja_core_misc_call, ...ja_core_misc_error, ...ja_core_misc_host, ...ja_core_misc_secure, ...ja_core_misc_wake, ...ja_core_views, ...ja_desktop, ...ja_station, ...ja_station_refused, ...ja_web_main, ...ja_web_mobile, ...ja_web_pages } as Words,
  ko: { ...ko_android_chat, ...ko_android_misc, ...ko_android_settings, ...ko_cloud, ...ko_common, ...ko_core_logic, ...ko_core_logic_format, ...ko_core_logic_mesh, ...ko_core_misc, ...ko_core_misc_call, ...ko_core_misc_error, ...ko_core_misc_host, ...ko_core_misc_secure, ...ko_core_misc_wake, ...ko_core_views, ...ko_desktop, ...ko_station, ...ko_station_refused, ...ko_web_main, ...ko_web_mobile, ...ko_web_pages } as Words,
});
// (another product's cloud: its name for still.fail's, client/i18n/brand.ts)
saidBy((text) => branded(text, brand.current()));
