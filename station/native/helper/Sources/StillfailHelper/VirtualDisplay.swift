// A display of this helper's own (Core Graphics' CGVirtualDisplay), HiDPI, for a view whose size the Mac's displays
// have no mode of (an iPad's 4:3, a phone's), or a Mac with no display at all (a Mac mini with none plugged in): made
// as the size is asked (`resolution`) or the view opens with nothing to capture, the Mac's own display mirroring it
// (what is on it shows on both), and gone again once the station puts the resolution back, the last view of it ends
// or the helper quits, so no display of it is left behind. CGVirtualDisplay is no part of the SDK's headers: its
// classes are found at run time (no private framework linked), and where macOS has them no more there is none, each
// view then on the Mac's own display as before.
import CoreGraphics
import Foundation
import ObjectiveC

final class VirtualDisplays {
  static let shared = VirtualDisplays()

  /// What a display of its own may be, in points (`Resolution.set`'s size): at most `widths` × `heights`, its short
  /// side at least `shortest` and its long side at least `longest` either way round (a phone's 390×844, turned 844×390).
  static let widths = 1...7680
  static let heights = 1...4320
  static let shortest = 360
  static let longest = 600
  static let name = "still.fail Display"
  /// The rates it may be at (`hz` asked of `resolution`); none asked, or another, the first.
  static let rates = [60.0, 120.0]
  /// Points per millimetre at a HiDPI panel's density (about 220 pixels an inch, as a Retina display's).
  static let pointsPerMillimetre = 220.0 / 25.4 / 2

  /// Whether `width`×`height` points is a size a display of its own may be.
  static func fits(width: Int, height: Int) -> Bool {
    widths.contains(width) && heights.contains(height) && min(width, height) >= shortest && max(width, height) >= longest
  }

  /// The rate a display of its own is at for `asked`: one of `rates`, else the first.
  static func rate(_ asked: Double?) -> Double {
    asked.flatMap { a in rates.first { $0 == a } } ?? rates[0]
  }
  /// Whether `width`×`height` points is a display of its own's: within its bounds (`fits`), and a size no mode of the
  /// Mac's own display has (`modes`, as Resolution offers them).
  static func wanted(width: Int, height: Int, modes: [(Int, Int)]) -> Bool {
    fits(width: width, height: height) && !modes.contains { $0 == (width, height) }
  }

  /// The pixels behind `width`×`height` points (HiDPI: twice each way), and its size in millimetres.
  static func spec(width: Int, height: Int) -> (pixelWidth: Int, pixelHeight: Int, millimetres: CGSize) {
    (width * 2, height * 2, CGSize(width: (Double(width) / pointsPerMillimetre).rounded(), height: (Double(height) / pointsPerMillimetre).rounded()))
  }

  /// The most pixels each way its one display takes (CGVirtualDisplayDescriptor's `maxPixelsWide`/`maxPixelsHigh`),
  /// as it is first made `width`×`height` points: its longer side's either way, so the same display turns (a phone's
  /// 390×844 to 844×390), and at least a 1920-point display's.
  static func most(width: Int, height: Int) -> Int {
    let spec = spec(width: width, height: height)
    return max(spec.pixelWidth, spec.pixelHeight, 1920 * 2)
  }

  /// Whether macOS has what makes one.
  static var available: Bool {
    ["CGVirtualDisplay", "CGVirtualDisplayDescriptor", "CGVirtualDisplaySettings", "CGVirtualDisplayMode"].allSatisfy { NSClassFromString($0) != nil }
  }

  private let lock = NSLock()
  /// The display made (its object, kept for as long as it is to be), its id, its size in points, and the Mac's own
  /// display that mirrors it (none on a Mac with none).
  private var display: NSObject?
  private(set) var id: CGDirectDisplayID?
  private(set) var size: (Int, Int)?
  private(set) var hz = VirtualDisplays.rates[0]
  private(set) var physical: CGDirectDisplayID?
  /// Whether `physical` mirrors it (`mirrors`).
  private var mirrored = false
  /// Views open on it.
  private var views = 0

  /// The display a view of `asked` captures: the one of its own where there is one, else `asked`.
  func shown(_ asked: CGDirectDisplayID) -> CGDirectDisplayID {
    lock.lock()
    defer { lock.unlock() }
    return id ?? asked
  }

  func owns(_ display: CGDirectDisplayID) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return id == display
  }

  /// Whether the Mac's own display mirrors it (what is on it is then on that display too).
  var mirroredNow: Bool {
    lock.lock()
    defer { lock.unlock() }
    return mirrored
  }

  /// Whether the Mac has no display to capture (none online, or the only one asleep for good: a headless Mac mini).
  static func headless() -> Bool {
    var count: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &count)
    return count == 0
  }

  /// A display of its own `width`×`height` points at `hz` (one of `rates`, else the first; a mirroring display shows
  /// it at its own rate) (made, or the one there made that size: one display of its own at most, its one identity),
  /// the Mac's own `physical` mirroring it; its id, nil where macOS makes none.
  func show(width: Int, height: Int, hz asked: Double? = nil, physical: CGDirectDisplayID?) -> CGDirectDisplayID? {
    let rate = VirtualDisplays.rate(asked)
    lock.lock()
    defer { lock.unlock() }
    if let display, let id {
      guard VirtualDisplays.apply(display, width: width, height: height, hz: rate) else { return nil }
      size = (width, height)
      hz = rate
      return id
    }
    guard VirtualDisplays.available, let made = VirtualDisplays.make(width: width, height: height) else { return nil }
    guard VirtualDisplays.apply(made.display, width: width, height: height, hz: rate) else { return nil }
    display = made.display
    id = made.id
    size = (width, height)
    hz = rate
    self.physical = physical
    if let physical, physical != made.id {
      mirrored = true
      VirtualDisplays.mirror(physical, of: made.id)
    }
    return made.id
  }

  /// The display of its own gone (the Mac's own no longer mirrors it).
  func remove() {
    lock.lock()
    let had = display, mirroring = mirrored ? physical : nil
    mirrored = false
    display = nil
    id = nil
    size = nil
    physical = nil
    views = 0
    hz = VirtualDisplays.rates[0]
    lock.unlock()
    if let mirroring { VirtualDisplays.mirror(mirroring, of: kCGNullDirectDisplay) }
    // (released here: macOS takes the display away as its last reference goes)
    _ = had
  }

  /// A view opened on it, or ended: the last one's end takes it away.
  func opened() {
    lock.lock()
    if id != nil { views += 1 }
    lock.unlock()
  }

  func ended() {
    lock.lock()
    let last = id != nil && views > 0 && views - 1 == 0
    if views > 0 { views -= 1 }
    lock.unlock()
    if last { remove() }
  }

  // MARK: the classes found at run time

  private static func make(width: Int, height: Int) -> (display: NSObject, id: CGDirectDisplayID)? {
    guard let descriptorClass = NSClassFromString("CGVirtualDisplayDescriptor") as? NSObject.Type,
      let displayClass = NSClassFromString("CGVirtualDisplay") as? NSObject.Type
    else { return nil }
    let spec = spec(width: width, height: height)
    let descriptor = descriptorClass.init()
    descriptor.setValue(name, forKey: "name")
    let most = most(width: width, height: height)
    descriptor.setValue(NSNumber(value: UInt32(most)), forKey: "maxPixelsWide")
    descriptor.setValue(NSNumber(value: UInt32(most)), forKey: "maxPixelsHigh")
    descriptor.setValue(NSValue(size: spec.millimetres), forKey: "sizeInMillimeters")
    descriptor.setValue(NSNumber(value: UInt32(0x5346)), forKey: "vendorID")
    descriptor.setValue(NSNumber(value: UInt32(0x0001)), forKey: "productID")
    descriptor.setValue(NSNumber(value: UInt32(1)), forKey: "serialNum")
    descriptor.setValue(DispatchQueue.main, forKey: "queue")
    let initWith = NSSelectorFromString("initWithDescriptor:")
    guard let method = class_getInstanceMethod(displayClass, initWith) else { return nil }
    typealias InitWith = @convention(c) (AnyObject, Selector, AnyObject) -> Unmanaged<NSObject>?
    let allocated = (displayClass as AnyObject).perform(NSSelectorFromString("alloc"))?.takeUnretainedValue()
    guard let allocated, let display = unsafeBitCast(method_getImplementation(method), to: InitWith.self)(allocated, initWith, descriptor)?.takeRetainedValue() else { return nil }
    guard let id = (display.value(forKey: "displayID") as? NSNumber)?.uint32Value, id != 0 else { return nil }
    return (display, id)
  }

  /// Its mode: `width`×`height` points, HiDPI, at `hz`.
  private static func apply(_ display: NSObject, width: Int, height: Int, hz: Double) -> Bool {
    guard let settingsClass = NSClassFromString("CGVirtualDisplaySettings") as? NSObject.Type,
      let modeClass = NSClassFromString("CGVirtualDisplayMode") as? NSObject.Type
    else { return false }
    let spec = spec(width: width, height: height)
    let initMode = NSSelectorFromString("initWithWidth:height:refreshRate:")
    guard let method = class_getInstanceMethod(modeClass, initMode) else { return false }
    typealias InitMode = @convention(c) (AnyObject, Selector, UInt, UInt, Double) -> Unmanaged<NSObject>?
    let make = unsafeBitCast(method_getImplementation(method), to: InitMode.self)
    let mode = { (w: Int, h: Int) -> NSObject? in
      guard let a = (modeClass as AnyObject).perform(NSSelectorFromString("alloc"))?.takeUnretainedValue() else { return nil }
      return make(a, initMode, UInt(w), UInt(h), hz)?.takeRetainedValue()
    }
    // (the HiDPI mode's pixels, and its points as a 1x mode beside it: macOS shows the first as "looks like" the second)
    guard let sharp = mode(spec.pixelWidth, spec.pixelHeight), let plain = mode(width, height) else { return false }
    let settings = settingsClass.init()
    settings.setValue(NSNumber(value: UInt32(1)), forKey: "hiDPI")
    settings.setValue([sharp, plain], forKey: "modes")
    let applySettings = NSSelectorFromString("applySettings:")
    guard let applied = class_getInstanceMethod(type(of: display), applySettings) else { return false }
    typealias Apply = @convention(c) (AnyObject, Selector, AnyObject) -> Bool
    return unsafeBitCast(method_getImplementation(applied), to: Apply.self)(display, applySettings, settings)
  }

  /// The Mac's own `display` mirroring `of` (kCGNullDirectDisplay: none), for this login session alone.
  private static func mirror(_ display: CGDirectDisplayID, of: CGDirectDisplayID) {
    var config: CGDisplayConfigRef?
    guard CGBeginDisplayConfiguration(&config) == .success, let config else { return }
    guard CGConfigureDisplayMirrorOfDisplay(config, display, of) == .success else {
      CGCancelDisplayConfiguration(config)
      return
    }
    CGCompleteDisplayConfiguration(config, .forSession)
  }
}
