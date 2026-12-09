// fatal.h alone (no Hermes): the fixed-buffer `{"fatal": …}` (escaped, cut at a whole UTF-8 sequence and never in an
// escape, valid JSON at every size) and sf_guard (no exception gets past it, std::bad_alloc's included).
#include "../fatal.h"

#include <cassert>
#include <cstdio>
#include <cstring>
#include <new>
#include <stdexcept>
#include <string>
#include <type_traits>

namespace {

std::string fatalJson(const char* reason, size_t cap = 256) {
  char buf[520];
  assert(cap < sizeof buf);
  std::memset(buf, 'x', sizeof buf);
  size_t n = sf_fatal_json(buf, cap, reason);
  assert(n < cap || (cap == 0 && n == 0));
  if (cap) assert(buf[n] == 0);
  assert(buf[cap] == 'x' || cap == 0);  // nothing written past cap
  return std::string(buf, n);
}

// Whether `s` is `{"fatal":"…"}` with only whole escapes and whole UTF-8 sequences between the quotes.
bool wellFormed(const std::string& s) {
  const std::string head = "{\"fatal\":\"", tail = "\"}";
  if (s.size() < head.size() + tail.size() || s.compare(0, head.size(), head) != 0 ||
      s.compare(s.size() - tail.size(), tail.size(), tail) != 0)
    return false;
  for (size_t i = head.size(); i < s.size() - tail.size();) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c < 0x20) return false;
    if (c == '\\') {
      char e = s[i + 1];
      if (e == 'u') {
        if (i + 6 > s.size() - tail.size()) return false;
        i += 6;
      } else if (e == '"' || e == '\\' || e == 'n' || e == 'r' || e == 't') {
        i += 2;
      } else {
        return false;
      }
      continue;
    }
    // RFC 3629's well-formed sequences alone
    size_t want = c < 0x80 ? 1 : c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
    if (!want || i + want > s.size() - tail.size()) return false;
    unsigned char lo = c == 0xe0 ? 0xa0 : c == 0xf0 ? 0x90 : 0x80, hi = c == 0xed ? 0x9f : c == 0xf4 ? 0x8f : 0xbf;
    if (want > 1 && ((unsigned char)s[i + 1] < lo || (unsigned char)s[i + 1] > hi)) return false;
    for (size_t k = 2; k < want; k++)
      if (((unsigned char)s[i + k] & 0xc0) != 0x80) return false;
    i += want;
  }
  return true;
}

}  // namespace

int main() {
  // plain, empty and NULL reasons
  assert(fatalJson("bad allocation") == "{\"fatal\":\"bad allocation\"}");
  assert(fatalJson("") == "{\"fatal\":\"the core failed\"}");
  assert(fatalJson(nullptr) == "{\"fatal\":\"the core failed\"}");

  // escapes
  assert(fatalJson("a\"b\\c\nd\re\tf") == "{\"fatal\":\"a\\\"b\\\\c\\nd\\re\\tf\"}");
  assert(fatalJson("\x01\x1f") == "{\"fatal\":\"\\u0001\\u001f\"}");
  // UTF-8 kept whole; a broken sequence is U+FFFD
  assert(fatalJson("内存不足") == "{\"fatal\":\"内存不足\"}");
  assert(fatalJson("a\xe5\x86z") == "{\"fatal\":\"a\xef\xbf\xbdz\"}");
  assert(fatalJson("\xff") == "{\"fatal\":\"\xef\xbf\xbd\"}");
  // bytes no sequence starts with, overlong forms, surrogates and what is past U+10FFFF: each U+FFFD, never passed on
  const char* broken[] = {"\xff\x80\x80", "\xf5\x80\x80\x80", "\xf8\x88\x80\x80\x80", "\x80", "\xbf", "\xc0\xaf",
                          "\xc1\xbf", "\xe0\x80\xaf", "\xed\xa0\x80", "\xed\xbf\xbf", "\xf0\x80\x80\xaf",
                          "\xf4\x90\x80\x80", "\xe2\x82", "\xf0\x9f\x99"};
  for (const char* b : broken) {
    std::string got = fatalJson(b);
    assert(wellFormed(got));
    assert(got.find("\xef\xbf\xbd") != std::string::npos);
  }
  // the highest and lowest of each length kept whole
  assert(fatalJson("\xc2\x80\xdf\xbf\xe0\xa0\x80\xed\x9f\xbf\xee\x80\x80\xf0\x90\x80\x80\xf4\x8f\xbf\xbf") ==
         "{\"fatal\":\"\xc2\x80\xdf\xbf\xe0\xa0\x80\xed\x9f\xbf\xee\x80\x80\xf0\x90\x80\x80\xf4\x8f\xbf\xbf\"}");
  // a broken lead takes only itself when what follows starts a sequence of its own
  assert(fatalJson("\xe2\xe4\xb8\xad") == "{\"fatal\":\"\xef\xbf\xbd\xe4\xb8\xad\"}");

  // cut to fit, at every size from the least to more than needed: always well formed, never past cap
  const char* hard = "out of memory: \"quoted\" \\ 内存 \x01 tail 🙂 end";
  std::string whole = fatalJson(hard, 512);
  assert(wellFormed(whole));
  for (size_t cap = 0; cap <= 200; cap++) {
    std::string got = fatalJson(hard, cap);
    if (cap < 13) {
      assert(got.empty());
      continue;
    }
    assert(wellFormed(got));
    assert(got.size() < cap);
    // a prefix of the whole, but for its tail
    assert(whole.compare(0, got.size() - 2, got, 0, got.size() - 2) == 0);
  }
  // a long reason in the engine's 256 bytes
  std::string longReason(10000, 'a');
  std::string cut = fatalJson(longReason.c_str(), 256);
  assert(cut.size() == 255 && wellFormed(cut));

  // sf_guard: noexcept, and what each kind of exception says
  auto nothing = [] {};
  auto ignore = [](const char*) {};
  static_assert(noexcept(sf_guard(nothing, ignore)), "sf_guard lets nothing out");
  std::string said;
  auto keep = [&](const char* what) { said = what; };
  assert(sf_guard([] {}, keep) && said.empty());
  assert(!sf_guard([] { throw std::bad_alloc(); }, keep) && !said.empty());
  said.clear();
  assert(!sf_guard([] { throw std::runtime_error("the script threw"); }, keep) && said == "the script threw");
  assert(!sf_guard([] { throw 42; }, keep) && said == "unknown exception");
  // a real allocation that cannot be made
  said.clear();
  bool ran = sf_guard([] {
    std::string s;
    s.reserve(size_t(-1) / 2);
  }, keep);
  assert(!ran && !said.empty());
  // a guard inside a guard: the inner one's failure is its own, the outer goes on
  int outer = 0;
  assert(sf_guard([&] {
    sf_guard([] { throw std::bad_alloc(); }, [&](const char*) { outer = 1; });
    outer += 1;
  }, keep) && outer == 2);

  std::printf("FATAL_TEST ok\n");
  return 0;
}
