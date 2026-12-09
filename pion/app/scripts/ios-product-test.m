#import <Foundation/Foundation.h>
#include "../native/apple_product.h"
#import "../ios/share_said.h"

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc != 2) return 1;
    unsetenv("MBUI_PRODUCT");
    unsetenv("MBUI_CLOUD");
    unsetenv("MBUI_CORE_ACCOUNT");
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:@(argv[1])];
    sf_product_environment(info[@"MBUIEnvironment"]);
    if (!getenv("MBUI_PRODUCT") || strcmp(getenv("MBUI_PRODUCT"), "monoid")) return 2;
    if (!getenv("MBUI_CLOUD") || strcmp(getenv("MBUI_CLOUD"), "https://app.monoid.build")) return 3;
    // A simulator's explicit cloud takes precedence; unrecognized or malformed settings do nothing.
    setenv("MBUI_CLOUD", "http://127.0.0.1:18900", 1);
    sf_product_environment(@{@"MBUI_CLOUD": @"https://other.example", @"MBUI_CORE_ACCOUNT": @"no", @"MBUI_PRODUCT": @7});
    sf_product_environment(NSNull.null);
    if (strcmp(getenv("MBUI_CLOUD"), "http://127.0.0.1:18900")) return 4;
    if (strcmp(getenv("MBUI_PRODUCT"), "monoid") || getenv("MBUI_CORE_ACCOUNT")) return 5;
  }
  // The share extension adds a shared link after the words only when they do not say it whole already.
  @autoreleasepool {
    NSString *a = @"https://example.org/a";
    if (mb_share_link_said(@"see https://example.org/abc", a)) return 6;
    if (mb_share_link_said(@"https://example.org/a/b and https://example.org/a?q=1", a)) return 7;
    if (!mb_share_link_said(@"https://example.org/a", a)) return 8;
    if (!mb_share_link_said(@"看这里https://example.org/a。", a)) return 9;
    if (!mb_share_link_said(@"(https://example.org/a).", a)) return 10;
    if (!mb_share_link_said(@"https://example.org/abc, then https://example.org/a", a)) return 11;
    if (mb_share_link_said(@"anything", @"")) return 12;
    if (mb_share_link_said(@"https://web.archive.org/web/2026/https://example.org/a", a)) return 13;
    if (mb_share_link_said(@"https://proxy.example/?next=https://example.org/a", a)) return 14;
    if (!mb_share_link_said(@"\"https://example.org/a\"", a)) return 15;
  }
  puts("iOS bundle product environment: passed");
  return 0;
}
