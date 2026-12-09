import AppKit
import CoreGraphics
import Foundation

// Renders 1x (600x380) and 2x (1200x760) minimalist macOS DMG drag-to-Applications
// background images. Pure borderless canvas + centered vector arrow (no box around
// Applications so Finder icon labels never collide with background lines in any locale).
//
// Usage: swift mac-dmg-bg.swift <out-1x.png> <out-2x.png>

let args = CommandLine.arguments
guard args.count >= 3 else {
  fputs("usage: swift mac-dmg-bg.swift <out-1x.png> <out-2x.png>\n", stderr)
  exit(2)
}

let out1x = args[1]
let out2x = args[2]

let W: CGFloat = 600
let H: CGFloat = 380

func render(scale: Int, to path: String) throws {
  let pxW = Int(W) * scale
  let pxH = Int(H) * scale
  let cs = CGColorSpace(name: CGColorSpace.sRGB)!
  guard let ctx = CGContext(
    data: nil,
    width: pxW,
    height: pxH,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: cs,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ) else {
    throw NSError(domain: "mac-dmg-bg", code: 1)
  }

  // Flip Y so coordinates match Finder .DS_Store Iloc (top-left origin).
  ctx.translateBy(x: 0, y: CGFloat(pxH))
  ctx.scaleBy(x: CGFloat(scale), y: -CGFloat(scale))
  ctx.setAllowsAntialiasing(true)
  ctx.setShouldAntialias(true)

  // 1. Subtle neutral macOS canvas gradient (blends cleanly with Finder titlebar).
  let colors = [
    CGColor(srgbRed: 0.973, green: 0.975, blue: 0.980, alpha: 1.0),
    CGColor(srgbRed: 0.941, green: 0.945, blue: 0.953, alpha: 1.0),
  ] as CFArray
  if let grad = CGGradient(colorsSpace: cs, colors: colors, locations: [0.0, 1.0]) {
    ctx.drawLinearGradient(
      grad,
      start: CGPoint(x: W * 0.5, y: 0),
      end: CGPoint(x: W * 0.5, y: H),
      options: []
    )
  }

  // 2. Clean minimalist floating vector arrow centered between App (170, 175) and Applications (430, 175).
  let cx: CGFloat = 300
  let cy: CGFloat = 175
  ctx.saveGState()
  ctx.setStrokeColor(CGColor(srgbRed: 0.62, green: 0.635, blue: 0.67, alpha: 1.0))
  ctx.setLineWidth(2.6)
  ctx.setLineCap(.round)
  ctx.setLineJoin(.round)
  ctx.move(to: CGPoint(x: cx - 22, y: cy))
  ctx.addLine(to: CGPoint(x: cx + 22, y: cy))
  ctx.move(to: CGPoint(x: cx + 10, y: cy - 11))
  ctx.addLine(to: CGPoint(x: cx + 22, y: cy))
  ctx.addLine(to: CGPoint(x: cx + 10, y: cy + 11))
  ctx.strokePath()
  ctx.restoreGState()

  guard let image = ctx.makeImage() else {
    throw NSError(domain: "mac-dmg-bg", code: 2)
  }
  let rep = NSBitmapImageRep(cgImage: image)
  rep.size = NSSize(width: W, height: H)
  guard let png = rep.representation(using: .png, properties: [:]) else {
    throw NSError(domain: "mac-dmg-bg", code: 3)
  }
  let url = URL(fileURLWithPath: path)
  try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
  try png.write(to: url)
}

do {
  try render(scale: 1, to: out1x)
  try render(scale: 2, to: out2x)
} catch {
  fputs("mac-dmg-bg.swift: \(error)\n", stderr)
  exit(1)
}
