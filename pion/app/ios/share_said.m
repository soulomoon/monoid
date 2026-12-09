// What the share extension (ios_share.m) decides of what is shared, apart from UIKit so a Mac can test it
// (pion/app/scripts/ios-product-test.sh).
#import "share_said.h"

// Whether `text` already says the link `url` whole (web/src/mbui/share.ts linkSaid): followed by its end, a sentence's
// stops or closing marks then a character no link has, and not just after what goes on a link before it (an opening
// bracket or quote may be): never part of a longer link (`https://example.org/a` is not said by
// `https://example.org/abc`, nor by `https://web.archive.org/web/2026/https://example.org/a`).
BOOL mb_share_link_said(NSString *text, NSString *url) {
  if (!url.length) return NO;
  static NSRegularExpression *ends;
  static NSCharacterSet *before;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    before = [NSCharacterSet characterSetWithCharactersInString:
                                 @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&*+,;=%"];
    ends = [NSRegularExpression regularExpressionWithPattern:@"^[.,;:!?'\")\\]}>]*(?:[^A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%]|$)" options:0 error:nil];
  });
  NSRange from = NSMakeRange(0, text.length);
  for (;;) {
    NSRange at = [text rangeOfString:url options:NSLiteralSearch range:from];
    if (at.location == NSNotFound) return NO;
    NSUInteger after = NSMaxRange(at);
    BOOL starts = at.location == 0 || ![before characterIsMember:[text characterAtIndex:at.location - 1]];
    if (starts && [ends firstMatchInString:text options:NSMatchingAnchored range:NSMakeRange(after, text.length - after)]) return YES;
    from = NSMakeRange(at.location + 1, text.length - at.location - 1);
  }
}
