#include <stdint.h>
#include <stdlib.h>

#ifdef __APPLE__
#include <CoreGraphics/CoreGraphics.h>
#include <ImageIO/ImageIO.h>
#include <math.h>
#include <string.h>

static CGPDFDocumentRef sim_pdf_open(const char *path) {
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path,
                                                         (CFIndex)strlen(path), false);
    if (!url) return NULL;
    CGPDFDocumentRef pdf = CGPDFDocumentCreateWithURL(url);
    CFRelease(url);
    return pdf;
}

static int sim_bitmap_size(int width, int height) {
    if (width < 1 || height < 1 || width > 8192 || height > 8192) return 0;
    int size = width * height * 4;
    return size <= 64 * 1024 * 1024 ? size : 0;
}

int hc_sim_pdf_size(const char *path, int32_t *size) {
    CGPDFDocumentRef pdf = sim_pdf_open(path);
    if (!pdf) return 0;
    CGPDFPageRef page = CGPDFDocumentGetPage(pdf, 1);
    CGRect box = page ? CGPDFPageGetBoxRect(page, kCGPDFCropBox) : CGRectZero;
    int rotation = page ? CGPDFPageGetRotationAngle(page) : 0;
    double w = box.size.width, h = box.size.height;
    CGPDFDocumentRelease(pdf);
    if (!isfinite(w) || !isfinite(h) || w <= 0 || h <= 0 || w > 8192 || h > 8192) return 0;
    size[0] = lround((rotation % 180 == 0 ? w : h) * 1000);
    size[1] = lround((rotation % 180 == 0 ? h : w) * 1000);
    return 1;
}

/* Read the first curved outline, as sim-mask.ts does. A rectangular clip
   can precede it. CoreGraphics supplies the decoded PDF operators. */
struct sim_mask {
    CGAffineTransform matrix;
    CGPoint cursor;
    CGPoint corners[4];
    double nearest[4];
    bool curved;
    bool done;
};

static void sim_mask_point(struct sim_mask *mask, CGPoint point) {
    point = CGPointApplyAffineTransform(point, mask->matrix);
    for (int i = 0; i < 4; i++) {
        double distance = hypot(point.x - mask->corners[i].x, point.y - mask->corners[i].y);
        if (distance < mask->nearest[i]) mask->nearest[i] = distance;
    }
}

static bool sim_mask_numbers(CGPDFScannerRef scanner, CGFloat *numbers, size_t count) {
    while (count) if (!CGPDFScannerPopNumber(scanner, &numbers[--count])) return false;
    return true;
}

static void sim_mask_matrix(CGPDFScannerRef scanner, void *info) {
    struct sim_mask *mask = info;
    CGFloat a[6];
    if (!mask->done && sim_mask_numbers(scanner, a, 6))
        mask->matrix = CGAffineTransformConcat(CGAffineTransformMake(a[0], a[1], a[2], a[3], a[4], a[5]),
                                               mask->matrix);
}

static void sim_mask_line(CGPDFScannerRef scanner, void *info) {
    struct sim_mask *mask = info;
    CGFloat a[2];
    if (mask->done || !sim_mask_numbers(scanner, a, 2)) return;
    mask->cursor = CGPointMake(a[0], a[1]);
    sim_mask_point(mask, mask->cursor);
}

static void sim_mask_move(CGPDFScannerRef scanner, void *info) {
    struct sim_mask *mask = info;
    if (mask->curved) { mask->done = true; return; }
    for (int i = 0; i < 4; i++) mask->nearest[i] = INFINITY;
    sim_mask_line(scanner, info);
}

static void sim_mask_curve(struct sim_mask *mask, CGPoint a, CGPoint b, CGPoint end) {
    CGPoint start = mask->cursor;
    for (int i = 1; i <= 16; i++) {
        double t = i / 16.0, u = 1.0 - t;
        sim_mask_point(mask, CGPointMake(
            u*u*u*start.x + 3*u*u*t*a.x + 3*u*t*t*b.x + t*t*t*end.x,
            u*u*u*start.y + 3*u*u*t*a.y + 3*u*t*t*b.y + t*t*t*end.y));
    }
    mask->cursor = end;
    mask->curved = true;
}

static void sim_mask_full_curve(CGPDFScannerRef scanner, void *info) {
    struct sim_mask *mask = info;
    CGFloat a[6];
    if (!mask->done && sim_mask_numbers(scanner, a, 6))
        sim_mask_curve(mask, CGPointMake(a[0], a[1]), CGPointMake(a[2], a[3]), CGPointMake(a[4], a[5]));
}

static void sim_mask_curve_v(CGPDFScannerRef scanner, void *info) {
    struct sim_mask *mask = info;
    CGFloat a[4];
    if (!mask->done && sim_mask_numbers(scanner, a, 4))
        sim_mask_curve(mask, mask->cursor, CGPointMake(a[0], a[1]), CGPointMake(a[2], a[3]));
}

static void sim_mask_curve_y(CGPDFScannerRef scanner, void *info) {
    struct sim_mask *mask = info;
    CGFloat a[4];
    if (!mask->done && sim_mask_numbers(scanner, a, 4)) {
        CGPoint end = CGPointMake(a[2], a[3]);
        sim_mask_curve(mask, CGPointMake(a[0], a[1]), end, end);
    }
}

int hc_sim_pdf_panel(const char *path, int32_t *out) {
    CGPDFDocumentRef pdf = sim_pdf_open(path);
    if (!pdf) return 0;
    CGPDFPageRef page = CGPDFDocumentGetPage(pdf, 1);
    CGRect box = page ? CGPDFPageGetBoxRect(page, kCGPDFMediaBox) : CGRectZero;
    double width = box.size.width, height = box.size.height;
    if (box.origin.x != 0 || box.origin.y != 0 || !isfinite(width) || !isfinite(height) ||
        width <= 0 || height <= 0 || width > 8192 || height > 8192) {
        CGPDFDocumentRelease(pdf);
        return 0;
    }
    struct sim_mask mask = {
        .matrix = CGAffineTransformIdentity,
        .corners = {{0, height}, {width, height}, {width, 0}, {0, 0}},
        .nearest = {INFINITY, INFINITY, INFINITY, INFINITY},
    };
    CGPDFOperatorTableRef ops = CGPDFOperatorTableCreate();
    if (!ops) { CGPDFDocumentRelease(pdf); return 0; }
    CGPDFOperatorTableSetCallback(ops, "cm", sim_mask_matrix);
    CGPDFOperatorTableSetCallback(ops, "m", sim_mask_move);
    CGPDFOperatorTableSetCallback(ops, "l", sim_mask_line);
    CGPDFOperatorTableSetCallback(ops, "c", sim_mask_full_curve);
    CGPDFOperatorTableSetCallback(ops, "v", sim_mask_curve_v);
    CGPDFOperatorTableSetCallback(ops, "y", sim_mask_curve_y);
    CGPDFContentStreamRef content = CGPDFContentStreamCreateWithPage(page);
    CGPDFScannerRef scanner = content ? CGPDFScannerCreate(content, ops, &mask) : NULL;
    bool found = scanner && CGPDFScannerScan(scanner) && mask.curved;
    if (scanner) CGPDFScannerRelease(scanner);
    if (content) CGPDFContentStreamRelease(content);
    CGPDFOperatorTableRelease(ops);
    CGPDFDocumentRelease(pdf);
    if (!found) return 0;
    out[0] = lround(width * 1000);
    out[1] = lround(height * 1000);
    for (int i = 0; i < 4; i++) {
        double radius = mask.nearest[i] / ((sqrt(2.0) - 1.0) * width);
        if (!(radius >= 0 && radius < 0.50005)) return 0;
        out[i + 2] = lround(radius * 10000);
    }
    return 1;
}

unsigned char *hc_sim_pdf_pixels(const char *path, int width, int height) {
    int size = sim_bitmap_size(width, height);
    if (!size) return NULL;
    CGPDFDocumentRef pdf = sim_pdf_open(path);
    if (!pdf) return NULL;
    CGPDFPageRef page = CGPDFDocumentGetPage(pdf, 1);
    unsigned char *pixels = page ? calloc(1, (size_t)size) : NULL;
    if (pixels) {
        CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef ctx = color ? CGBitmapContextCreate(pixels, width, height, 8, width * 4, color,
                                                        kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big) : NULL;
        if (color) CGColorSpaceRelease(color);
        if (ctx) {
            CGRect rect = CGRectMake(0, 0, width, height);
            CGContextConcatCTM(ctx, CGPDFPageGetDrawingTransform(page, kCGPDFCropBox, rect, 0, false));
            CGContextDrawPDFPage(ctx, page);
            CGContextRelease(ctx);
        } else {
            free(pixels);
            pixels = NULL;
        }
    }
    CGPDFDocumentRelease(pdf);
    return pixels;
}

unsigned char *hc_sim_png(const unsigned char *pixels, int width, int height, int32_t *length) {
    *length = 0;
    const int size = sim_bitmap_size(width, height);
    if (!size) return NULL;
    CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGDataProviderRef src = CGDataProviderCreateWithData(NULL, pixels, size, NULL);
    CGImageRef bitmap = (color && src) ? CGImageCreate(width, height, 8, 32, width * 4, color,
        kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big, src, NULL, false, kCGRenderingIntentDefault) : NULL;
    CFMutableDataRef data = bitmap ? CFDataCreateMutable(NULL, 0) : NULL;
    CGImageDestinationRef png = data ? CGImageDestinationCreateWithData(data, CFSTR("public.png"), 1, NULL) : NULL;
    unsigned char *out = NULL;
    if (png) {
        CGImageDestinationAddImage(png, bitmap, NULL);
        if (CGImageDestinationFinalize(png)) {
            CFIndex n = CFDataGetLength(data);
            if (n > 0 && n <= size + 1024 * 1024) {
                out = malloc((size_t)n);
                if (out) { memcpy(out, CFDataGetBytePtr(data), (size_t)n); *length = (int32_t)n; }
            }
        }
        CFRelease(png);
    }
    if (data) CFRelease(data);
    if (bitmap) CGImageRelease(bitmap);
    if (src) CGDataProviderRelease(src);
    if (color) CGColorSpaceRelease(color);
    return out;
}
#else
int hc_sim_pdf_size(const char *path, int32_t *size) { (void)path; (void)size; return 0; }
int hc_sim_pdf_panel(const char *path, int32_t *out) { (void)path; (void)out; return 0; }
unsigned char *hc_sim_pdf_pixels(const char *path, int width, int height) {
    (void)path; (void)width; (void)height; return NULL;
}
unsigned char *hc_sim_png(const unsigned char *pixels, int width, int height, int32_t *length) {
    (void)pixels; (void)width; (void)height; *length = 0; return NULL;
}
#endif
