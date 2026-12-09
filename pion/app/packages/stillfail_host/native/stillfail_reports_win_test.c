// Unit tests for `stillfail_reports_win.c`'s pure C logic: `apps/mbui/core/reports_test_win.c`'s JSON, UUID, timestamp,
// reports.json, crash-file and watchdog cases (the same port, kept 1:1) plus the borrowed UTF-8 `(ptr, len)` entry's
// slicing (`sf_utf8_dup`, `sf_utf8_is`) and the crash/hang details Cloud Trace is told (`sf_win_format_trace_detail`).
// Built and run on any OS, e.g.
// `cc -Wall -Wextra -Werror -std=c11 pion/app/packages/stillfail_host/native/stillfail_reports_win_test.c`
// (CI: `pion-ui-check` on Linux, `pion-app-host-windows` with clang for x86_64-pc-windows-msvc).

#ifndef SF_REPORTS_PURE
#define SF_REPORTS_PURE
#endif
#ifdef _WIN32
#define SF_WIN_CAPTURE_TEST 1
#endif
#include "stillfail_reports_win.c"

static int bad = 0;

static void check(const char *what, int cond) {
  if (!cond) {
    printf("stillfail_reports_win_test: FAIL: %s\n", what);
    bad = 1;
  }
}

static void check_eq(const char *what, const char *got, const char *want) {
  if ((got == NULL) != (want == NULL) || (got && strcmp(got, want) != 0)) {
    printf("stillfail_reports_win_test: FAIL: %s\n  got : %s\n  want: %s\n", what, got ? got : "(null)", want ? want : "(null)");
    bad = 1;
  }
}

static void test_json_escape(void) {
  sf_buf b;
  sf_buf_init(&b, 16);
  const char input[] = "a\"b\\c\bd\fe\nf\rg\th\x01\x1f中文";
  sf_buf_put_json_str(&b, input);
  char *out = sf_buf_take(&b);
  check_eq("json escape", out, "\"a\\\"b\\\\c\\bd\\fe\\nf\\rg\\th\\u0001\\u001f中文\"");
  free(out);
}

static void test_uuid_and_iso(void) {
  uint8_t z[16];
  memset(z, 0, sizeof z);
  char u1[37];
  sf_win_format_uuid(z, u1);
  check_eq("uuid zero bytes", u1, "00000000-0000-4000-8000-000000000000");

  uint8_t f[16];
  memset(f, 0xFF, sizeof f);
  char u2[37];
  sf_win_format_uuid(f, u2);
  check_eq("uuid 0xFF bytes", u2, "ffffffff-ffff-4fff-bfff-ffffffffffff");
  check("uuid length 36", strlen(u2) == 36);
  check("uuid version 4", u2[14] == '4');
  check("uuid variant rfc4122", u2[19] == '8' || u2[19] == '9' || u2[19] == 'a' || u2[19] == 'b');

  char ts[25];
  sf_win_format_iso_utc(2026, 11, 21, 5, 7, 9, 42, ts);
  check_eq("iso utc", ts, "2026-11-21T05:07:09.042Z");
}

static void test_batch_exception(void) {
  const char *here = "{\"release\":\"0.1.10925 (10925)\",\"app\":\"windows\",\"$os\":\"Windows\"}";
  char *j = sf_win_build_batch_exception("phc_key", "acct-1", "11111111-2222-4333-8444-555555555555",
                                         "2026-11-21T12:00:00.000Z", "CoreFailed", "boom \"line\"\n2", "core_failed", here);
  check("exception non-null", j != NULL);
  const char *want =
      "{\"api_key\":\"phc_key\",\"batch\":[{\"event\":\"$exception\",\"distinct_id\":\"acct-1\","
      "\"uuid\":\"11111111-2222-4333-8444-555555555555\",\"timestamp\":\"2026-11-21T12:00:00.000Z\","
      "\"properties\":{\"release\":\"0.1.10925 (10925)\",\"app\":\"windows\",\"$os\":\"Windows\","
      "\"reason\":\"core_failed\",\"$exception_level\":\"error\",\"$exception_list\":[{\"type\":\"CoreFailed\","
      "\"value\":\"boom \\\"line\\\"\\n2\",\"mechanism\":{\"handled\":true,\"synthetic\":true,\"type\":\"stillfail\"}}]}}]}";
  check_eq("CoreFailed batch", j, want);
  free(j);

  // Empty here_json should not produce a leading comma
  char *j2 = sf_win_build_batch_exception("phc_key", "windows-anonymous", "00000000-0000-4000-8000-000000000000",
                                          "2026-11-21T12:00:00.000Z", "UiFault", "layout", "ui_fault", "{}");
  check("UiFault empty here non-null", j2 != NULL);
  check("UiFault no stray comma", j2 && strstr(j2, "\"properties\":{\"reason\":\"ui_fault\"") != NULL);
  free(j2);

  // UTF-8 safe truncation at 1000 bytes: 998 ASCII 'a' + 3-byte Chinese "中" (0xE4 0xB8 0xAD) + 'z'
  // Byte 998..1000 straddles 1000, so truncation must stop at 998.
  char big[1100];
  memset(big, 'a', 998);
  memcpy(big + 998, "\xE4\xB8\xAD", 3);
  big[1001] = 'z';
  big[1002] = '\0';
  check("utf8 trunc straddling 3-byte char", sf_utf8_trunc_len(big, 1000) == 998);

  // 997 ASCII 'a' + 3-byte Chinese "中" (bytes 997,998,999) + 'z' (byte 1000) -> exact 1000 bytes kept.
  memset(big, 'a', 997);
  memcpy(big + 997, "\xE4\xB8\xAD", 3);
  big[1000] = 'z';
  big[1001] = '\0';
  check("utf8 trunc exact 3-byte boundary", sf_utf8_trunc_len(big, 1000) == 1000);

  // 998 ASCII 'a' + 4-byte emoji U+1F600 (0xF0 0x9F 0x98 0x80) -> stops at 998.
  memset(big, 'a', 998);
  memcpy(big + 998, "\xF0\x9F\x98\x80", 4);
  big[1002] = '\0';
  check("utf8 trunc straddling 4-byte char", sf_utf8_trunc_len(big, 1000) == 998);

  char *j3 = sf_win_build_batch_exception("phc_key", "acct-1", "00000000-0000-4000-8000-000000000000",
                                          "2026-11-21T12:00:00.000Z", "CoreFailed", big, "core_failed", "{}");
  check("truncated batch non-null", j3 != NULL);
  const char *vpos = j3 ? strstr(j3, "\"value\":\"") : NULL;
  check("truncated value present", vpos != NULL);
  if (vpos) {
    vpos += 9;
    const char *vend = strchr(vpos, '"');
    check("truncated value length 998", vend != NULL && (size_t)(vend - vpos) == 998);
  }
  free(j3);
}

static void test_batch_hang(void) {
  const char *here = "{\"app\":\"windows\",\"$os\":\"Windows\"}";
  const char *payload = "  {\"ms\":420,\"slow_frames\":[12,34],\"unheld\":{\"chat\":[3,1024]}}  ";
  char *j = sf_win_build_batch_hang("phc_key", "acct-1", "11111111-2222-4333-8444-555555555555",
                                    "2026-11-21T12:00:00.000Z", "ui_hang", payload, here);
  const char *want =
      "{\"api_key\":\"phc_key\",\"batch\":[{\"event\":\"ui_hang\",\"distinct_id\":\"acct-1\","
      "\"uuid\":\"11111111-2222-4333-8444-555555555555\",\"timestamp\":\"2026-11-21T12:00:00.000Z\","
      "\"properties\":{\"app\":\"windows\",\"$os\":\"Windows\","
      "\"ms\":420,\"slow_frames\":[12,34],\"unheld\":{\"chat\":[3,1024]}}}]}";
  check_eq("ui_hang batch", j, want);
  free(j);

  // Empty payload `{}` should not leave a trailing comma
  char *j_empty = sf_win_build_batch_hang("phc_key", "acct-1", "11111111-2222-4333-8444-555555555555",
                                          "2026-11-21T12:00:00.000Z", "ui_hang_summary", " { } ", here);
  const char *want_empty =
      "{\"api_key\":\"phc_key\",\"batch\":[{\"event\":\"ui_hang_summary\",\"distinct_id\":\"acct-1\","
      "\"uuid\":\"11111111-2222-4333-8444-555555555555\",\"timestamp\":\"2026-11-21T12:00:00.000Z\","
      "\"properties\":{\"app\":\"windows\",\"$os\":\"Windows\"}}]}";
  check_eq("ui_hang_summary empty payload", j_empty, want_empty);
  free(j_empty);

  // Invalid payloads rejected
  check("reject NULL payload", sf_win_build_batch_hang("k", "d", "u", "t", "ui_hang", NULL, here) == NULL);
  check("reject empty payload", sf_win_build_batch_hang("k", "d", "u", "t", "ui_hang", "", here) == NULL);
  check("reject array payload", sf_win_build_batch_hang("k", "d", "u", "t", "ui_hang", "[1,2]", here) == NULL);
  check("reject unclosed payload", sf_win_build_batch_hang("k", "d", "u", "t", "ui_hang", "{\"a\":1", here) == NULL);
  check("reject scalar payload", sf_win_build_batch_hang("k", "d", "u", "t", "ui_hang", "123", here) == NULL);
}

static void test_reports_json_roundtrip(void) {
  int reporting = -1;
  char acct[128];

  sf_win_parse_reports_json(NULL, &reporting, acct, sizeof acct);
  check("null defaults reporting=1", reporting == 1);
  check_eq("null defaults account empty", acct, "");

  sf_win_parse_reports_json("{}", &reporting, acct, sizeof acct);
  check("empty obj defaults reporting=1", reporting == 1);
  check_eq("empty obj defaults account empty", acct, "");

  sf_win_parse_reports_json(" { \"sent\" : [\"id1\", \"id2\"], \"reporting\" : false , \"account\" : \"user\\\"a\\\\b\" } ",
                            &reporting, acct, sizeof acct);
  check("parse reporting=false", reporting == 0);
  check_eq("parse escaped account", acct, "user\"a\\b");

  char *fmt = sf_win_format_reports_json(0, "user\"a\\b");
  check_eq("format reports.json", fmt, "{\"reporting\":false,\"account\":\"user\\\"a\\\\b\"}");
  int r2 = 1;
  char a2[128];
  sf_win_parse_reports_json(fmt, &r2, a2, sizeof a2);
  check("roundtrip reporting=0", r2 == 0);
  check_eq("roundtrip account", a2, "user\"a\\b");
  free(fmt);

  char *fmt2 = sf_win_format_reports_json(1, "");
  check_eq("format reports.json without account", fmt2, "{\"reporting\":true}");
  free(fmt2);
}

static void test_exception_names_and_crash_json(void) {
  char name[64];
  sf_win_format_exception_name(0xC0000005u, name, sizeof name);
  check_eq("access violation name", name, "EXCEPTION_ACCESS_VIOLATION");
  sf_win_format_exception_name(0xC00000FDu, name, sizeof name);
  check_eq("stack overflow name", name, "EXCEPTION_STACK_OVERFLOW");
  sf_win_format_exception_name(0xC0000409u, name, sizeof name);
  check_eq("stack buffer overrun name", name, "STATUS_STACK_BUFFER_OVERRUN");
  sf_win_format_exception_name(0xE06D7363u, name, sizeof name);
  check_eq("unknown exception fallback", name, "EXCEPTION_0xE06D7363");

  sf_win_crash_rec rec;
  memset(&rec, 0, sizeof rec);
  snprintf(rec.kind, sizeof rec.kind, "crash");
  snprintf(rec.uuid, sizeof rec.uuid, "11111111-2222-4333-8444-555555555555");
  snprintf(rec.at, sizeof rec.at, "2026-11-22T10:00:00.123Z");
  rec.exc_code = 0xC0000005u;
  snprintf(rec.exception_name, sizeof rec.exception_name, "EXCEPTION_ACCESS_VIOLATION");
  snprintf(rec.fault_module, sizeof rec.fault_module, "stillfail.exe");
  rec.fault_offset = 0x1234;
  rec.frame_count = 2;
  snprintf(rec.frames[0].module, sizeof rec.frames[0].module, "stillfail.exe");
  rec.frames[0].offset = 0x1234;
  snprintf(rec.frames[1].module, sizeof rec.frames[1].module, "stillfail_shell.dll");
  rec.frames[1].offset = 0x5678;

  char json_buf[2048];
  size_t n = sf_win_write_crash_json_buf(&rec, json_buf, sizeof json_buf);
  check("crash json written", n > 0);

  sf_win_crash_rec parsed;
  check("crash json parse ok", sf_win_parse_crash_json(json_buf, &parsed) == 1);
  check_eq("parsed kind", parsed.kind, "crash");
  check_eq("parsed uuid", parsed.uuid, "11111111-2222-4333-8444-555555555555");
  check_eq("parsed at", parsed.at, "2026-11-22T10:00:00.123Z");
  check("parsed exception_code", parsed.exc_code == 0xC0000005u);
  check_eq("parsed exception_name", parsed.exception_name, "EXCEPTION_ACCESS_VIOLATION");
  check_eq("parsed fault_module", parsed.fault_module, "stillfail.exe");
  check("parsed fault_offset", parsed.fault_offset == 0x1234);
  check("parsed frame_count", parsed.frame_count == 2);
  check_eq("parsed frame 0 mod", parsed.frames[0].module, "stillfail.exe");
  check("parsed frame 0 off", parsed.frames[0].offset == 0x1234);
  check_eq("parsed frame 1 mod", parsed.frames[1].module, "stillfail_shell.dll");
  check("parsed frame 1 off", parsed.frames[1].offset == 0x5678);

  char fp[256];
  sf_win_build_crash_fingerprint(&parsed, fp, sizeof fp);
  check_eq("crash fingerprint", fp, "windows:EXCEPTION_ACCESS_VIOLATION:stillfail.exe + 0x1234|stillfail_shell.dll + 0x5678");

  const char *here = "{\"app\":\"windows\",\"$os\":\"Windows\"}";
  char *batch = sf_win_build_batch_crash("phc_key", "acct-1", &parsed, here);
  check("crash batch non-null", batch != NULL);
  check("crash batch fatal", batch && strstr(batch, "\"$exception_level\":\"fatal\"") != NULL);
  check("crash batch reason", batch && strstr(batch, "\"reason\":\"crash\"") != NULL);
  check("crash batch fp", batch && strstr(batch, "\"$exception_fingerprint\":\"windows:EXCEPTION_ACCESS_VIOLATION:stillfail.exe + 0x1234|stillfail_shell.dll + 0x5678\"") != NULL);
  check("crash batch seh mechanism", batch && strstr(batch, "\"type\":\"seh\"") != NULL);
  free(batch);

  // watchdog_hang record roundtrip & batch
  sf_win_crash_rec wd;
  memset(&wd, 0, sizeof wd);
  snprintf(wd.kind, sizeof wd.kind, "watchdog_hang");
  snprintf(wd.uuid, sizeof wd.uuid, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  snprintf(wd.at, sizeof wd.at, "2026-11-22T10:05:00.000Z");
  wd.hang_ms = 3100;
  size_t wn = sf_win_write_crash_json_buf(&wd, json_buf, sizeof json_buf);
  check("watchdog json written", wn > 0);
  sf_win_crash_rec wp;
  check("watchdog json parse ok", sf_win_parse_crash_json(json_buf, &wp) == 1);
  check_eq("wd kind", wp.kind, "watchdog_hang");
  check("wd hang_ms", wp.hang_ms == 3100);
  sf_win_build_crash_fingerprint(&wp, fp, sizeof fp);
  check_eq("wd fingerprint", fp, "windows:MainThreadHang:watchdog");
  char *wbatch = sf_win_build_batch_crash("phc_key", "acct-1", &wp, here);
  check("wd batch non-null", wbatch != NULL);
  check("wd batch reason", wbatch && strstr(wbatch, "\"reason\":\"watchdog_hang\"") != NULL);
  check("wd batch hang_ms", wbatch && strstr(wbatch, "\"hang_ms\":3100") != NULL);
  check("wd batch type", wbatch && strstr(wbatch, "\"type\":\"MainThreadHang\"") != NULL);
  check("wd batch mechanism", wbatch && strstr(wbatch, "\"type\":\"watchdog\"") != NULL);
  check("wd batch frameless omits frames", wbatch && strstr(wbatch, "\"frames\":[") == NULL);
  check("wd batch frameless omits trace", wbatch && strstr(wbatch, "\"trace\":") == NULL);
  free(wbatch);

  // watchdog_hang record with captured frames: roundtrip, top-4 function-level fingerprint, frames & trace in batch
  sf_win_crash_rec wdf;
  memset(&wdf, 0, sizeof wdf);
  snprintf(wdf.kind, sizeof wdf.kind, "watchdog_hang");
  snprintf(wdf.uuid, sizeof wdf.uuid, "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff");
  snprintf(wdf.at, sizeof wdf.at, "2026-12-03T03:18:48.000Z");
  wdf.hang_ms = 2501;
  wdf.frame_count = 8;
  for (size_t i = 0; i < 8; i++) {
    snprintf(wdf.frames[i].module, sizeof wdf.frames[i].module, i == 0 ? "ntdll.dll" : "stillfail.exe");
    wdf.frames[i].offset = 0x1008u + (uint64_t)(i * 0x10u);
    wdf.frames[i].func_offset = 0x1000u + (uint64_t)(i * 0x10u);
  }
  size_t wfn = sf_win_write_crash_json_buf(&wdf, json_buf, sizeof json_buf);
  check("watchdog frames json written", wfn > 0);
  sf_win_crash_rec wfp;
  check("watchdog frames json parse ok", sf_win_parse_crash_json(json_buf, &wfp) == 1);
  check("wfp frame_count", wfp.frame_count == 8);
  check_eq("wfp frame 0 mod", wfp.frames[0].module, "ntdll.dll");
  check("wfp frame 7 off", wfp.frames[7].offset == 0x1078u);
  check("wfp frame 0 func_offset", wfp.frames[0].func_offset == 0x1000u);
  sf_win_build_crash_fingerprint(&wfp, fp, sizeof fp);
  check_eq("wfp top-4 function fingerprint", fp,
           "windows:MainThreadHang:ntdll.dll + 0x1000|stillfail.exe + 0x1010|stillfail.exe + 0x1020|stillfail.exe + 0x1030");
  // Different PC offset inside the same function (same func_offset) produces identical fingerprint
  wfp.frames[0].offset = 0x100cu;
  char fp2[512];
  sf_win_build_crash_fingerprint(&wfp, fp2, sizeof fp2);
  check_eq("wfp same-func stable fingerprint", fp2, fp);
  wfp.frames[0].offset = 0x1008u;
  char *wfbatch = sf_win_build_batch_crash("phc_key", "acct-1", &wfp, here);
  check("wfp batch non-null", wfbatch != NULL);
  check("wfp batch frames", wfbatch && strstr(wfbatch, "\"frames\":[{\"binary\":\"ntdll.dll\",\"offset\":4104}") != NULL);
  check("wfp batch trace header", wfbatch && strstr(wfbatch, "\"trace\":\"the main thread did not respond for 2.5 s\\nMain thread:\\n0   ntdll.dll + 0x1008\\n") != NULL);
  check("wfp batch fp", wfbatch && strstr(wfbatch, "\"$exception_fingerprint\":\"windows:MainThreadHang:ntdll.dll + 0x1000|stillfail.exe + 0x1010|stillfail.exe + 0x1020|stillfail.exe + 0x1030\"") != NULL);
  check("wfp batch error level", wfbatch && strstr(wfbatch, "\"$exception_level\":\"error\"") != NULL);
  free(wfbatch);

  // Invalid crash JSON rejected
  check("reject bad kind", sf_win_parse_crash_json("{\"kind\":\"other\",\"uuid\":\"u\",\"at\":\"t\"}", &parsed) == 0);
  check("reject zero watchdog hang", sf_win_parse_crash_json("{\"kind\":\"watchdog_hang\",\"uuid\":\"u\",\"at\":\"t\",\"hang_ms\":0}", &parsed) == 0);
}

static void test_watchdog_state(void) {
  sf_win_wd_state st;
  memset(&st, 0, sizeof st);
  uint64_t hang_ms = 0;

  // Inactive window never triggers
  check("inactive ignored", sf_win_wd_on_probe(&st, 0, 1, 3000, 10000, &hang_ms) == 0);
  // Short timeout (<2500ms) never triggers
  check("short timeout ignored", sf_win_wd_on_probe(&st, 1, 1, 2400, 11000, &hang_ms) == 0);
  // Real >=2500ms foreground hang triggers once
  check("hang fires", sf_win_wd_on_probe(&st, 1, 1, 2600, 15000, &hang_ms) == 1);
  check("hang_ms reported", hang_ms == 2600);
  // Continued stall is deduplicated
  check("stall deduped", sf_win_wd_on_probe(&st, 1, 1, 2600, 18000, &hang_ms) == 0);
  // Recovery re-arms
  check("recovery resets", sf_win_wd_on_probe(&st, 1, 0, 5, 20000, &hang_ms) == 0);
  // 4 more stalls in 10 min fire (total 5)
  uint64_t t = 25000;
  for (int i = 0; i < 4; i++) {
    check("rate limit allows up to 5", sf_win_wd_on_probe(&st, 1, 1, 2700, t, &hang_ms) == 1);
    sf_win_wd_on_probe(&st, 1, 0, 5, t + 1000, &hang_ms);
    t += 5000;
  }
  // 6th within 10 min suppressed
  check("6th suppressed", sf_win_wd_on_probe(&st, 1, 1, 2800, t, &hang_ms) == 0);
  sf_win_wd_on_probe(&st, 1, 0, 5, t + 1000, &hang_ms);
  // After 10-minute window passes, allowed again
  check("after window fires", sf_win_wd_on_probe(&st, 1, 1, 2900, 15000 + SF_WIN_WD_WINDOW_MS + 1000, &hang_ms) == 1);
  check("after window hang_ms", hang_ms == 2900);
}

// The entry's slices: read by their lengths only, never past them, kept whole in UTF-8 (CJK, emoji), at the edges.
static void test_utf8_slices(void) {
  // not NUL-terminated: "hellohang" read as its first 5 bytes, then as its last 4
  const char glued[] = {'h', 'e', 'l', 'l', 'o', 'h', 'a', 'n', 'g'};
  char *d = sf_utf8_dup(glued, 5);
  check_eq("dup reads only len bytes", d, "hello");
  free(d);
  d = sf_utf8_dup(glued + 5, 4);
  check_eq("dup of an inner slice", d, "hang");
  free(d);
  check("is: exact slice", sf_utf8_is(glued, 5, "hello"));
  check("is: slice of hang", sf_utf8_is(glued + 5, 4, "hang"));
  check("is: prefix is not the word", !sf_utf8_is(glued, 4, "hello"));
  check("is: longer slice is not the word", !sf_utf8_is(glued, 6, "hello"));
  check("is: hang vs hang_summary", !sf_utf8_is("hang_summary", 12, "hang") && sf_utf8_is("hang_summary", 4, "hang"));
  const char nul_inside[] = {'h', 'e', 'l', 'l', 'o', '\0', 'x'};
  char *n = sf_utf8_dup(nul_inside, 7);
  check("dup with a NUL inside is cut there as a C string", n && strcmp(n, "hello") == 0);
  check("is: a NUL inside never matches the word", !sf_utf8_is(nul_inside, 7, n ? n : ""));
  free(n);

  // empty, negative, NULL: "" (never a read)
  d = sf_utf8_dup("ignored", 0);
  check_eq("dup len 0", d, "");
  free(d);
  d = sf_utf8_dup("ignored", -1);
  check_eq("dup negative len", d, "");
  free(d);
  d = sf_utf8_dup(NULL, 8);
  check_eq("dup NULL", d, "");
  free(d);
  check("is: NULL", !sf_utf8_is(NULL, 0, ""));
  check("is: negative", !sf_utf8_is("x", -1, "x"));
  check("is: empty word, empty slice", sf_utf8_is("x", 0, ""));

  // multi-byte UTF-8 whole: an account and a JSON payload with CJK and emoji (U+1F680, 4 bytes)
  const char *acct = "林@example.com 🚀";
  d = sf_utf8_dup(acct, (int64_t)strlen(acct));
  check_eq("dup CJK + emoji whole", d, acct);
  check("dup CJK + emoji length", d && strlen(d) == strlen(acct));
  free(d);
  // a slice ending inside the emoji keeps exactly the bytes asked for (the length is the caller's, never guessed)
  size_t cut = strlen(acct) - 2;
  d = sf_utf8_dup(acct, (int64_t)cut);
  check("dup of a cut slice keeps len bytes", d && strlen(d) == cut && memcmp(d, acct, cut) == 0);
  free(d);

  // a slice carried into a hang event's JSON exactly (the payload is the app's JSON object, its CJK kept)
  const char payload[] = "{\"ms\":2600,\"where\":\"对话列表\"}XYZ";
  char *json = sf_utf8_dup(payload, (int64_t)(sizeof payload - 1 - 3));
  char *body = sf_win_build_batch_hang("phc_test", "lin@example.com", "00000000-0000-4000-8000-000000000000",
                                       "2026-01-02T03:04:05.006Z", "ui_hang", json, "{}");
  check("hang batch carries the slice's JSON, not what follows it",
        body && strstr(body, "\"where\":\"对话列表\"") && !strstr(body, "XYZ"));
  free(body);
  free(json);

  // what `crash_pending` answers of each crash file's kind
  check("crash mask", sf_win_crash_mask_for_kind("crash") == 1 && sf_win_crash_mask_for_kind("watchdog_hang") == 2 &&
                          sf_win_crash_mask_for_kind("memory_runaway") == 4 && sf_win_crash_mask_for_kind("hang") == 8 &&
                          sf_win_crash_mask_for_kind("hang_summary") == 0 && sf_win_crash_mask_for_kind(NULL) == 0);

  // the longest account kept (`sf_signed_in`, 256 bytes): a slice of 300 bytes is copied whole first
  char big[300];
  memset(big, 'a', sizeof big);
  d = sf_utf8_dup(big, (int64_t)sizeof big);
  check("dup 300-byte slice whole", d && strlen(d) == sizeof big);
  free(d);
}

static void sf_test_frame(sf_win_crash_rec *r, const char *mod, uint64_t off) {
  if (r->frame_count >= SF_WIN_MAX_FRAMES) return;
  snprintf(r->frames[r->frame_count].module, sizeof r->frames[0].module, "%s", mod);
  r->frames[r->frame_count].offset = off;
  r->frame_count++;
}

static void sf_test_crash(sf_win_crash_rec *r, uint32_t code, const char *at_mod, uint64_t at_off) {
  memset(r, 0, sizeof *r);
  snprintf(r->kind, sizeof r->kind, "crash");
  snprintf(r->uuid, sizeof r->uuid, "11111111-2222-4333-8444-555555555555");
  snprintf(r->at, sizeof r->at, "2026-12-07T10:00:00.000Z");
  r->exc_code = code;
  sf_win_format_exception_name(code, r->exception_name, sizeof r->exception_name);
  if (at_mod) {
    snprintf(r->fault_module, sizeof r->fault_module, "%s", at_mod);
    r->fault_offset = at_off;
  }
}

static void test_trace_detail(void) {
  char out[SF_WIN_DETAIL_MAX + 1];
  sf_win_crash_rec r;

  // an access violation: the faulting frame first, the reporter's and the system's frames above it left out
  sf_test_crash(&r, 0xC0000005u, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);   // (the fault, put first by the filter)
  sf_test_frame(&r, "stillfail.exe", 0x99000);   // the filter itself
  sf_test_frame(&r, "KERNELBASE.dll", 0x1000);   // UnhandledExceptionFilter
  sf_test_frame(&r, "ntdll.dll", 0x2000);        // the dispatcher
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);   // the fault, walked to again
  sf_test_frame(&r, "d3d11.dll", 0x45f0);
  size_t n = sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail access violation", out,
           "exc=ACCESS_VIOLATION(0xc0000005) at=stillfail.exe+0x12ab0 frames=stillfail.exe+0x12ab0,d3d11.dll+0x45f0");
  check("detail length returned", n == strlen(out));

  // where the stack never reaches the fault again, from the first frame
  sf_test_crash(&r, 0xC0000005u, "stillfail.exe", 0x10);
  sf_test_frame(&r, "stillfail.exe", 0x10);
  sf_test_frame(&r, "ucrtbase.dll", 0x20);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail without a second fault frame", out,
           "exc=ACCESS_VIOLATION(0xc0000005) at=stillfail.exe+0x10 frames=stillfail.exe+0x10,ucrtbase.dll+0x20");

  // abort(), a pure virtual call, an invalid parameter and std::terminate: no fault address, the stack alone
  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, NULL, 0);
  sf_test_frame(&r, "stillfail.exe", 0x500);
  sf_test_frame(&r, "ucrtbase.dll", 0x7c);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail SIGABRT", out, "exc=SIGABRT(0xe05f0001) frames=stillfail.exe+0x500,ucrtbase.dll+0x7c");
  sf_test_crash(&r, SF_WIN_CODE_PURECALL, NULL, 0);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail PURECALL (no frames)", out, "exc=PURECALL(0xe05f0002)");
  sf_test_crash(&r, SF_WIN_CODE_INVALID_PARAM, NULL, 0);
  sf_test_frame(&r, "stillfail.exe", 0x1);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail INVALID_PARAM", out, "exc=INVALID_PARAM(0xe05f0003) frames=stillfail.exe+0x1");
  sf_test_crash(&r, SF_WIN_CODE_TERMINATE, "KERNELBASE.dll", 0x3b0);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail TERMINATE (the engine's, raised)", out, "exc=TERMINATE(0xe05f0004) at=KERNELBASE.dll+0x3b0");
  // STATUS_ names lose their head too; an unknown code is said by its number
  sf_test_crash(&r, 0xC0000409u, NULL, 0);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail STATUS_ head", out, "exc=STACK_BUFFER_OVERRUN(0xc0000409)");
  sf_test_crash(&r, 0xC0001234u, NULL, 0);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail unknown code", out, "exc=0XC0001234(0xc0001234)");

  // a main-thread hang
  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "watchdog_hang");
  r.hang_ms = 5200;
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "user32.dll", 0x1f00);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail watchdog_hang", out, "hang_ms=5200 frames=stillfail.exe+0x12ab0,user32.dll+0x1f00");
  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "watchdog_hang");
  r.hang_ms = 2600;
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail watchdog_hang without frames", out, "hang_ms=2600");

  // other kinds and no record: none
  memset(&r, 0, sizeof r);
  snprintf(r.kind, sizeof r.kind, "memory_runaway");
  check("detail none for another kind", sf_win_format_trace_detail(&r, out, sizeof out) == 0 && out[0] == '\0');
  check("detail none for no record", sf_win_format_trace_detail(NULL, out, sizeof out) == 0 && out[0] == '\0');

  // module names: base name alone, nothing but [A-Za-z0-9._+-], at most 48 bytes, "unknown" for none
  sf_test_crash(&r, 0xC0000005u, "C:\\Users\\lin\\AppData\\Local\\still.fail\\stillfail.exe", 0x10);
  sf_test_frame(&r, "C:/Users/lin/evil \"name\".dll", 0x20);
  sf_test_frame(&r, "", 0x30);
  sf_test_frame(&r, "\xe4\xb8\xad\xe6\x96\x87.dll", 0x40);
  sf_test_frame(&r, "a123456789b123456789c123456789d123456789e123456789f123456789.dll", 0x50);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail modules sanitized", out,
           "exc=ACCESS_VIOLATION(0xc0000005) at=stillfail.exe+0x10 frames=evil__name_.dll+0x20,unknown+0x30,"
           "______.dll+0x40,a123456789b123456789c123456789d123456789e1234567+0x50");
  check("detail has no path", strstr(out, "Users") == NULL && strstr(out, "lin") == NULL && strchr(out, '\\') == NULL &&
                                  strchr(out, '/') == NULL && strchr(out, '"') == NULL);

  // at most 6 frames
  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, NULL, 0);
  for (int i = 0; i < 20; i++) sf_test_frame(&r, "m.dll", (uint64_t)i);
  sf_win_format_trace_detail(&r, out, sizeof out);
  check_eq("detail six frames", out, "exc=SIGABRT(0xe05f0001) frames=m.dll+0x0,m.dll+0x1,m.dll+0x2,m.dll+0x3,m.dll+0x4,m.dll+0x5");

  // at most SF_WIN_DETAIL_MAX bytes, frames left out whole; a smaller buffer is kept to too
  char longmod[64];
  memset(longmod, 'x', 47);
  memcpy(longmod + 47, ".dll", 5);
  sf_test_crash(&r, 0xC0000005u, longmod, 0xffffffffffffffffULL);
  for (int i = 0; i < 12; i++) sf_test_frame(&r, longmod, 0xffffffffffffff00ULL + (uint64_t)i);
  n = sf_win_format_trace_detail(&r, out, sizeof out);
  check("detail within 480 bytes", n <= SF_WIN_DETAIL_MAX && n == strlen(out));
  check("detail frames whole", n > 0 && out[n - 1] != ',' && strstr(out, " frames=") != NULL);
  {
    // every frame said is whole: the text ends right after a frame's last hex digit
    const char *last = strrchr(out, '+');
    check("detail last frame whole", last && strncmp(last, "+0xffffffffffffff", 17) == 0 && strlen(last) == 19);
  }
  char small[64];
  memset(small, 'z', sizeof small);
  n = sf_win_format_trace_detail(&r, small, 40);
  check("detail in a small buffer", n < 40 && small[n] == '\0' && small[40] == 'z');

  // a record written to its file and read back says the same
  sf_test_crash(&r, 0xC0000005u, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "stillfail.exe", 0x12ab0);
  sf_test_frame(&r, "d3d11.dll", 0x45f0);
  char json[8192], again[SF_WIN_DETAIL_MAX + 1];
  check("detail record written", sf_win_write_crash_json_buf(&r, json, sizeof json) > 0);
  sf_win_crash_rec back;
  check("detail record read back", sf_win_parse_crash_json(json, &back) == 1);
  sf_win_format_trace_detail(&r, out, sizeof out);
  sf_win_format_trace_detail(&back, again, sizeof again);
  check_eq("detail of the record read back", again, out);
  // an abort()'s record keeps its name through the file
  sf_test_crash(&r, SF_WIN_CODE_SIGABRT, NULL, 0);
  check("abort record written", sf_win_write_crash_json_buf(&r, json, sizeof json) > 0);
  check("abort record read back", sf_win_parse_crash_json(json, &back) == 1);
  check_eq("abort record's name", back.exception_name, "SIGABRT");

  // the latest of several
  sf_test_crash(&r, 0xC0000005u, NULL, 0);
  check("later than none", sf_win_rec_later(&r, ""));
  check("later than earlier", sf_win_rec_later(&r, "2026-12-07T09:59:59.999Z"));
  check("not later than itself", !sf_win_rec_later(&r, "2026-12-07T10:00:00.000Z"));
  check("not later than later", !sf_win_rec_later(&r, "2026-12-08T00:00:00.000Z"));
}

#ifdef _WIN32
typedef struct {
  HANDLE ready_ev;
  HANDLE release_ev;
  volatile int sink;
} sf_test_wd_worker;

#ifdef _MSC_VER
__declspec(noinline)
#else
__attribute__((noinline))
#endif
static void sf_test_wd_block_inner(sf_test_wd_worker *w) {
  SetEvent(w->ready_ev);
  WaitForSingleObject(w->release_ev, 5000);
  w->sink += 1;
}

#ifdef _MSC_VER
__declspec(noinline)
#else
__attribute__((noinline))
#endif
static void sf_test_wd_block_outer(sf_test_wd_worker *w) {
  sf_test_wd_block_inner(w);
  w->sink += 2;
}

static DWORD WINAPI sf_test_wd_worker_proc(LPVOID lp) {
  sf_test_wd_worker *w = (sf_test_wd_worker *)lp;
  sf_test_wd_block_outer(w);
  return (DWORD)w->sink;
}

static uint64_t sf_test_fn_begin_rva(const void *fn_ptr) {
#if defined(_M_X64) || defined(__x86_64__)
  DWORD64 base = 0;
  PRUNTIME_FUNCTION rf = RtlLookupFunctionEntry((DWORD64)(uintptr_t)fn_ptr, &base, NULL);
  if (rf && rf->BeginAddress) return (uint64_t)rf->BeginAddress;
#elif defined(_M_ARM64) || defined(__aarch64__)
  ULONG_PTR base = 0;
  PRUNTIME_FUNCTION rf = RtlLookupFunctionEntry((ULONG_PTR)fn_ptr, &base, NULL);
  if (rf && rf->BeginAddress) return (uint64_t)rf->BeginAddress;
#endif
  HMODULE hmod = NULL;
  if (GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                         (LPCWSTR)fn_ptr, &hmod) &&
      hmod) {
    return (uint64_t)((uintptr_t)fn_ptr - (uintptr_t)hmod);
  }
  return 0;
}

static void test_watchdog_live_capture(void) {
  sf_win_frame self_frames[4];
  check("live capture refuses self", sf_win_capture_thread_frames(GetCurrentThreadId(), self_frames, 4) == 0);

  sf_test_wd_worker w;
  w.ready_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
  w.release_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
  w.sink = 0;
  check("live capture events created", w.ready_ev != NULL && w.release_ev != NULL);
  if (!w.ready_ev || !w.release_ev) return;

  DWORD worker_tid = 0;
  HANDLE th = CreateThread(NULL, 0, sf_test_wd_worker_proc, &w, 0, &worker_tid);
  check("live capture worker created", th != NULL && worker_tid != 0);
  if (th) {
    check("live capture worker ready", WaitForSingleObject(w.ready_ev, 5000) == WAIT_OBJECT_0);
    sf_win_wd_preload();
    sf_win_frame captured[SF_WIN_MAX_FRAMES];
    memset(captured, 0, sizeof captured);
    size_t depth = sf_win_capture_thread_frames(worker_tid, captured, SF_WIN_MAX_FRAMES);
    SetEvent(w.release_ev);
    check("live capture worker exited", WaitForSingleObject(th, 5000) == WAIT_OBJECT_0);
    CloseHandle(th);

    uint64_t rva_inner = sf_test_fn_begin_rva((const void *)(uintptr_t)sf_test_wd_block_inner);
    uint64_t rva_outer = sf_test_fn_begin_rva((const void *)(uintptr_t)sf_test_wd_block_outer);
    uint64_t rva_proc = sf_test_fn_begin_rva((const void *)(uintptr_t)sf_test_wd_worker_proc);

    printf("stillfail_reports_win_test: live capture path=%s is_ec=%d native=0x%x depth=%zu want=(0x%llx,0x%llx,0x%llx)",
           sf_wd_last_path, sf_wd_last_pc0_ec, (unsigned)sf_wd_native_machine, depth,
           (unsigned long long)rva_inner, (unsigned long long)rva_outer, (unsigned long long)rva_proc);
    for (size_t i = 0; i < depth && i < 10; i++) {
      printf(" [%zu]=%s+0x%llx(fn=0x%llx)", i, captured[i].module, (unsigned long long)captured[i].offset,
             (unsigned long long)captured[i].func_offset);
    }
    printf("\n");

    check("live capture depth >= 3", depth >= 3);
    check("live capture frame 0 module", depth > 0 && captured[0].module[0] != '\0');
    int idx_inner = -1, idx_outer = -1, idx_proc = -1;
    for (size_t i = 0; i < depth; i++) {
      if (strstr(captured[i].module, ".exe") != NULL || strstr(captured[i].module, ".EXE") != NULL) {
        if (idx_inner < 0 && rva_inner && captured[i].func_offset == rva_inner) idx_inner = (int)i;
        if (idx_outer < 0 && rva_outer && captured[i].func_offset == rva_outer) idx_outer = (int)i;
        if (idx_proc < 0 && rva_proc && captured[i].func_offset == rva_proc) idx_proc = (int)i;
      }
    }
    check("live capture resolves inner -> outer -> worker_proc in order",
          idx_inner >= 0 && idx_outer > idx_inner && idx_proc > idx_outer);
    check("live capture uses real unwinder", strcmp(sf_wd_last_path, "none") != 0 && strcmp(sf_wd_last_path, "pc0_only") != 0);
  }
  CloseHandle(w.ready_ev);
  CloseHandle(w.release_ev);
}
#endif

int main(void) {
  test_utf8_slices();
  test_json_escape();
  test_uuid_and_iso();
  test_batch_exception();
  test_batch_hang();
  test_reports_json_roundtrip();
  test_exception_names_and_crash_json();
  test_watchdog_state();
  test_trace_detail();
#ifdef _WIN32
  test_watchdog_live_capture();
#endif
  if (!bad) printf("stillfail_reports_win_test: ok\n");
  return bad;
}
