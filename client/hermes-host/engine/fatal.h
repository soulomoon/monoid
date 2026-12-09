// What a core says as it ends when nothing more can be allocated (engine.cpp, apple_core.mm): `{"fatal": …}` written
// into the caller's fixed buffer, and the guard every C entry and callback of a core runs its body under, so that no
// C++ exception (std::bad_alloc first: MSVC's "bad allocation") crosses into C, Rust or the UI's code, where it ends
// the process (std::terminate, abort) with nothing said. Neither allocates or throws. Header-only, no Hermes:
// engine/tests/fatal.cpp tests it alone.
#pragma once

#include <cstddef>
#include <cstring>
#include <exception>
#include <new>

/// `{"fatal":"<reason>"}` in `out` (`cap` bytes, at least 16), NUL-ended, with `reason` JSON-escaped and cut, at a
/// whole UTF-8 sequence and never inside an escape, to what fits: its length. Reads `reason` as UTF-8 (NULL: "the core
/// failed").
inline size_t sf_fatal_json(char* out, size_t cap, const char* reason) noexcept {
  static const char head[] = "{\"fatal\":\"";
  static const char tail[] = "\"}";
  const size_t headLen = sizeof head - 1, tailLen = sizeof tail - 1;
  if (!out || cap < headLen + tailLen + 1) {
    if (out && cap) out[0] = 0;
    return 0;
  }
  if (!reason || !*reason) reason = "the core failed";
  std::memcpy(out, head, headLen);
  size_t o = headLen;
  const size_t room = cap - tailLen - 1;  // what the reason may reach, the tail and the NUL kept
  static const char hex[] = "0123456789abcdef";
  for (const unsigned char* p = reinterpret_cast<const unsigned char*>(reason); *p;) {
    unsigned char c = *p;
    char esc[7];
    size_t n = 0, take = 1;
    switch (c) {
      case '"': esc[0] = '\\', esc[1] = '"', n = 2; break;
      case '\\': esc[0] = '\\', esc[1] = '\\', n = 2; break;
      case '\n': esc[0] = '\\', esc[1] = 'n', n = 2; break;
      case '\r': esc[0] = '\\', esc[1] = 'r', n = 2; break;
      case '\t': esc[0] = '\\', esc[1] = 't', n = 2; break;
      default:
        if (c < 0x20) {
          esc[0] = '\\', esc[1] = 'u', esc[2] = '0', esc[3] = '0', esc[4] = hex[c >> 4], esc[5] = hex[c & 15], n = 6;
        } else if (c < 0x80) {
          esc[0] = char(c), n = 1;
        } else {
          // a whole well-formed UTF-8 sequence (RFC 3629: no overlong form, no surrogate, nothing past U+10FFFF), or
          // U+FFFD for the longest broken start of one (the JSON stays valid UTF-8)
          size_t want = c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
          unsigned char lo = c == 0xe0 ? 0xa0 : c == 0xf0 ? 0x90 : 0x80;
          unsigned char hi = c == 0xed ? 0x9f : c == 0xf4 ? 0x8f : 0xbf;
          size_t got = 1;
          while (want && got < want) {
            unsigned char b = p[got];
            if (got == 1 ? (b < lo || b > hi) : (b & 0xc0) != 0x80) break;
            got++;
          }
          if (want && got == want) {
            std::memcpy(esc, p, want);
            n = take = want;
          } else {
            esc[0] = char(0xef), esc[1] = char(0xbf), esc[2] = char(0xbd), n = 3;
            take = got;
          }
        }
    }
    if (o + n > room) break;
    std::memcpy(out + o, esc, n);
    o += n;
    p += take;
  }
  std::memcpy(out + o, tail, tailLen);
  o += tailLen;
  out[o] = 0;
  return o;
}

/// Runs `body()`; an exception it lets out goes to `fail(what)` (a `const char*`: the exception's what(), "out of
/// memory" for a std::bad_alloc whose what() is empty, "unknown exception" for what is no std::exception) and no
/// further. True when `body` returned. `fail` must not throw.
template <class Body, class Fail>
bool sf_guard(Body&& body, Fail&& fail) noexcept {
  try {
    body();
    return true;
  } catch (const std::bad_alloc& e) {
    const char* what = e.what();
    fail(what && *what ? what : "out of memory");
  } catch (const std::exception& e) {
    const char* what = e.what();
    fail(what && *what ? what : "the core failed");
  } catch (...) {
    fail("unknown exception");
  }
  return false;
}
