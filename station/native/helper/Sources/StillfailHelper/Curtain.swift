// The privacy curtain (`curtain`, Only This Screen): while a person drives this Mac from afar, the Mac's own displays
// are black to whoever sits at it, its keyboard and mouse do nothing, and its speakers are silent; what the view
// captures is the desktop as it is (ScreenView's filter leaves this helper's windows out). Two presses of Esc on the
// Mac's own keyboard within a second lock the screen and then take the curtain away, so nobody is ever shut out of
// their Mac and nobody passing by sees what the person far away was doing. It goes, whatever else happens, as the last
// view ends, as the helper quits or restarts or is told to end (each of those locking the screen first), and as the
// station asks (locking first unless the person driving asked it gone). Where the screen does not say it locked, the
// curtain stays up as the last view ends or the station lets go of it, and goes all the same as the Mac's Esc or the
// helper's end take it away (`CurtainGoing`). An app taking secure input as it is asked refuses it; one taking it while
// the curtain is up (the person far away typing a password) leaves it up, and the Mac's own person still locks the Mac
// with the system's own ⌃⌘Q or its power button, which no tap holds.
//
// What it cannot hold: keys typed while an app has secure event input on (`IsSecureEventInputEnabled()`: a password
// field) reach no session tap, so they reach that field, and the Esc presses among them are not seen; events another
// process posts with this helper's mark would pass, which is why the mark is a random number of this process's.
//
// What decides (`CurtainState`, `Curtain`) is plain values, tested; what it asks of macOS (the windows, the event
// tap, the speakers' mute, the lock) is `CurtainHost`, `MacCurtainHost` the real one.
import AppKit
import Carbon
import CoreAudio
import CoreGraphics
import Foundation

/// An event the curtain's tap sees: whether this helper posted it (a viewer's input: ScreenInput's source marks it),
/// whether it is a key going down, and which.
struct CurtainEvent {
  let injected: Bool
  let keyDown: Bool
  let keycode: Int
  /// When, in seconds (any monotonic clock).
  let at: TimeInterval
}

/// What becomes of an event while the curtain is up.
enum CurtainVerdict: Equatable {
  case pass
  case drop
  /// The second Esc: the curtain goes and the screen locks.
  case escape
}

/// What the curtain is, as values: whether it is up, how many views are open (it is up only while one is), the Mac's
/// last Esc.
struct CurtainState {
  static let escapeKey = 53
  /// Two Esc presses this close together end it.
  static let escapeWithin: TimeInterval = 1.0

  var on = false
  /// Taken away after the screen locks: until it says it is locked, the Mac's input is still held.
  var locking = false
  var views = 0
  var lastEscape: TimeInterval?

  /// What becomes of `e`: everything passes while it is down and whatever the helper posted passes always; else
  /// dropped, a second Esc within `escapeWithin` of the first the escape.
  mutating func take(_ e: CurtainEvent) -> CurtainVerdict {
    if locking && !e.injected { return .drop }
    guard on, !e.injected else { return .pass }
    guard e.keyDown else { return .drop }
    if e.keycode == CurtainState.escapeKey {
      if let last = lastEscape, e.at - last >= 0, e.at - last <= CurtainState.escapeWithin {
        lastEscape = nil
        return .escape
      }
      lastEscape = e.at
    } else {
      lastEscape = nil
    }
    return .drop
  }
}

/// What became of an output as the curtain came up.
enum AudioHold: Equatable {
  /// No output device (a headless Mac): nothing to silence.
  case none
  /// Muted already: left so, never unmuted after.
  case alreadyMuted
  /// Silenced by the curtain: what puts it back (MacCurtainHost's `held` line: its UID, and how).
  case held(String)
  /// An output there that could not be read or silenced.
  case failed
}

/// How the curtain goes: as the person driving asks (`plain`); the screen locked first, kept up where it does not
/// lock (`kept`: the last view gone, the station letting go of it, so nobody at the Mac sees what was left on it); the
/// screen locked first, gone however that went (`anyway`: the Mac's own Esc, the helper ending, so nobody is ever shut
/// out of their Mac).
enum CurtainGoing: Equatable {
  case plain
  case kept
  case anyway
}

/// What the curtain asks of the Mac.
protocol CurtainHost: AnyObject {
  /// Black windows over every display of the Mac's own (`words` said in their middle); whether they are up.
  func cover(words: String) -> Bool
  func uncover()
  /// The event tap, each event put to `decide` (true: it passes); whether it is installed.
  func block(_ decide: @escaping (CurtainEvent) -> Bool) -> Bool
  func unblock()
  /// Whether an app has secure event input on (a password field): keys then reach no tap.
  func secureInput() -> Bool
  /// The default output silenced where it was not.
  func silence() -> AudioHold
  /// An output put back as `held` says (`AudioHold.held`); whether nothing is left to put back (put back, or gone).
  func unsilence(_ held: String) -> Bool
  /// The outputs the curtain silenced and has not put back (kept on disk, so a helper that ended without doing it
  /// puts them back as the next starts).
  var held: [String] { get set }
  /// `changed` each time the default output changes, until `unfollowOutput`; whether it is followed.
  func followOutput(_ changed: @escaping () -> Void) -> Bool
  func unfollowOutput()
  /// The screen locked; `then` once the session says it is (true), or it said nothing in a moment (false), on the
  /// main thread.
  func lock(then: @escaping (Bool) -> Void)
}

final class Curtain {
  /// What `eventSourceUserData` says on an event this helper posted (ScreenInput's source): a random number, not 0,
  /// of this process's.
  static let mark: Int64 = {
    var v: Int64 = 0
    while v == 0 { v = Int64.random(in: Int64.min...Int64.max) }
    return v
  }()
  /// Said on the black when the station gives no words.
  static let words = "still.fail · Press Esc twice to end remote control and lock this Mac"

  static let shared = Curtain(host: MacCurtainHost())

  let host: CurtainHost
  private(set) var state = CurtainState()
  /// Who put it up (the station's word for the view, `owner`): only they take it away by name.
  private(set) var owner: String?
  /// Who waits for it to be down (the process ending once the screen is locked).
  private var afterDown: [() -> Void] = []
  /// Told as the curtain goes by itself (the Mac's Esc, the last view's end): the station's watch.
  var told: ((_ reason: String) -> Void)?

  init(host: CurtainHost) {
    self.host = host
  }

  /// Whether it is on the Mac's displays: up, or going once the screen locks (what every answer says).
  var on: Bool { state.on || state.locking }

  /// Whether `window` is one of the curtain's (any thread).
  func covers(_ window: CGWindowID) -> Bool {
    (host as? MacCurtainHost)?.covers(window) ?? false
  }

  /// Where it keeps the outputs it silenced (beside the helper's socket), then what a helper before it left.
  func keep(in directory: String) {
    (host as? MacCurtainHost)?.marker = (directory as NSString).appendingPathComponent("curtain-muted")
    recover()
  }

  /// Up (held by `owner`), or already up. Refused while no view is open, while an app has secure event input on, where
  /// the Mac's input cannot be held (no Accessibility) or where its speakers cannot be silenced: a curtain that let the
  /// keyboard or the sound through would not be one.
  func activate(words: String? = nil, owner: String? = nil) -> Result<Void, CurtainRefusal> {
    if state.on {
      if let owner { self.owner = owner }
      return .success(())
    }
    guard !state.locking else { return .failure(.locking) }
    guard state.views > 0 else { return .failure(.noView) }
    guard !host.secureInput() else { return .failure(.secureInput) }
    guard host.block({ [weak self] e in self?.decide(e) ?? true }) else { return .failure(.input) }
    guard host.cover(words: words ?? Curtain.words) else {
      host.unblock()
      return .failure(.windows)
    }
    // (followed first: an output switched to meanwhile, or unseen, would play)
    guard host.followOutput({ [weak self] in self?.outputChanged() }) else {
      host.uncover()
      host.unblock()
      return .failure(.audio)
    }
    switch host.silence() {
    case .failed:
      host.unfollowOutput()
      host.uncover()
      host.unblock()
      return .failure(.audio)
    case .held(let held): host.held = host.held + [held]
    case .none, .alreadyMuted: break
    }
    state.on = true
    state.lastEscape = nil
    self.owner = owner
    return .success(())
  }

  /// The default output changed while it is up: the new one silenced too; one that cannot be is never left playing,
  /// the screen locked and the curtain taken away (kept up where it does not lock).
  func outputChanged() {
    guard state.on || state.locking else { return }
    switch host.silence() {
    case .held(let held): if !host.held.contains(held) { host.held = host.held + [held] }
    case .failed: if state.on { deactivate(.kept, told: "ended") }
    case .none, .alreadyMuted: break
    }
  }

  /// Down as `going` says; where `owner` is named, only if it is theirs. Whether it goes (or goes once locked).
  @discardableResult
  func deactivate(_ going: CurtainGoing, owner: String? = nil, told reason: String? = nil) -> Bool {
    guard state.on else { return false }
    if let owner, owner != self.owner { return false }
    state.on = false
    state.lastEscape = nil
    guard going != .plain else {
      down(reason)
      return true
    }
    state.locking = true
    host.lock { [weak self] locked in
      guard let self else { return }
      if !locked && going == .kept {
        // (not locked: kept up, the Mac's own Esc still ending it)
        self.state.locking = false
        self.state.on = true
        self.released()
        return
      }
      self.down(reason)
    }
    return true
  }

  private func down(_ reason: String?) {
    state.locking = false
    owner = nil
    host.unfollowOutput()
    host.unblock()
    host.uncover()
    putBack()
    if let reason { told?(reason) }
    released()
  }

  private func released() {
    let waiting = afterDown
    afterDown = []
    for f in waiting { f() }
  }

  /// `f` once the curtain is down or kept (at once where it is not locking).
  func whenDown(_ f: @escaping () -> Void) {
    if state.locking { afterDown.append(f) } else { f() }
  }

  /// A helper starting: speakers a helper before it silenced and did not put back are put back.
  func recover() {
    putBack()
  }

  private func putBack() {
    let held = host.held
    guard !held.isEmpty else { return }
    // (kept where one could not be: the next start tries again)
    host.held = held.filter { !host.unsilence($0) }
  }

  /// A view of the Mac opened, or ended: the last one's end locks the screen and takes the curtain away (kept up
  /// where the screen does not lock).
  func opened() {
    state.views += 1
  }

  func ended() {
    state.views = max(0, state.views - 1)
    if state.views == 0 && state.on { deactivate(.kept, told: "ended") }
  }

  /// What the tap does with `e` (true: it passes); the second Esc locks the screen and takes the curtain away.
  func decide(_ e: CurtainEvent) -> Bool {
    switch state.take(e) {
    case .pass: return true
    case .drop: return false
    case .escape:
      deactivate(.anyway, told: "escape")
      return false
    }
  }
}

enum CurtainRefusal: Error, Equatable {
  case noView
  case secureInput
  case input
  case windows
  case audio
  case locking

  var said: String {
    switch self {
    case .noView: "no view of this Mac is open"
    case .secureInput: "an app on the Mac takes secure input (a password field) now"
    case .input: "the Mac's keyboard and mouse could not be held (Accessibility)"
    case .windows: "the Mac's displays could not be covered"
    case .audio: "the Mac's speakers could not be muted"
    case .locking: "the Mac is locking"
    }
  }
}

// MARK: macOS

/// The windows, the tap, the speakers and the lock, on the main thread (AppKit's, the tap's run loop).
final class MacCurtainHost: CurtainHost {
  private var windows: [NSWindow] = []
  private var words = Curtain.words
  private var tap: CFMachPort?
  private var source: CFRunLoopSource?
  private var decide: ((CurtainEvent) -> Bool)?
  private var screensChanged: NSObjectProtocol?
  /// The windows' numbers (any thread).
  private let numbersLock = NSLock()
  private var numbers: Set<CGWindowID> = []

  /// Where `held` is kept: beside the helper's socket (Daemon sets it as it starts).
  var marker: String?

  /// Whether the curtain's windows are up (any thread).
  var covering: Bool {
    numbersLock.lock()
    defer { numbersLock.unlock() }
    return !numbers.isEmpty
  }

  /// Whether `window` is one of the curtain's.
  func covers(_ window: CGWindowID) -> Bool {
    numbersLock.lock()
    defer { numbersLock.unlock() }
    return numbers.contains(window)
  }

  func cover(words: String) -> Bool {
    self.words = words
    place()
    screensChanged = NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
      self?.place()
    }
    // (a Mac with no display of its own, a headless one's: nothing to cover)
    return true
  }

  /// A black window on each display of the Mac's own, above everything, letting the viewer's clicks through to what
  /// is under it; never on the helper's own display unless the Mac's own mirrors it (macOS lists a mirrored pair as
  /// the one display). Never captured: no capture shows this helper's windows (ScreenView's filter), nor one shared
  /// as none.
  private func place() {
    close()
    let own = VirtualDisplays.shared
    windows = NSScreen.screens.compactMap { screen -> NSWindow? in
      let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
      if let id, own.owns(id), !own.mirroredNow { return nil }
      let window = NSWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
      window.isReleasedWhenClosed = false
      window.sharingType = .none
      window.backgroundColor = .black
      window.isOpaque = true
      window.hasShadow = false
      window.ignoresMouseEvents = true
      window.level = NSWindow.Level(rawValue: Int(CGShieldingWindowLevel()))
      window.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
      let label = NSTextField(labelWithString: words)
      label.textColor = NSColor(white: 1, alpha: 0.35)
      label.font = .systemFont(ofSize: 15, weight: .regular)
      label.alignment = .center
      label.translatesAutoresizingMaskIntoConstraints = false
      let content = NSView()
      content.addSubview(label)
      NSLayoutConstraint.activate([label.centerXAnchor.constraint(equalTo: content.centerXAnchor), label.centerYAnchor.constraint(equalTo: content.centerYAnchor)])
      window.contentView = content
      window.setFrame(screen.frame, display: false)
      window.orderFrontRegardless()
      return window
    }
    numbersLock.lock()
    numbers = Set(windows.map { CGWindowID($0.windowNumber) })
    numbersLock.unlock()
    if !windows.isEmpty { ScreenView.helperShown() }
  }

  /// The windows there gone for good.
  private func close() {
    for w in windows { w.close() }
    windows = []
    numbersLock.lock()
    numbers = []
    numbersLock.unlock()
  }

  func uncover() {
    if let screensChanged { NotificationCenter.default.removeObserver(screensChanged) }
    screensChanged = nil
    close()
  }

  func block(_ decide: @escaping (CurtainEvent) -> Bool) -> Bool {
    self.decide = decide
    // Keys, the mouse's moves, presses and wheel, and the system's own keys (volume, brightness: type 14). A session
    // tap: a tap where HID events come in is the root user's alone.
    let types: [CGEventType] = [
      .keyDown, .keyUp, .flagsChanged, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown,
      .otherMouseUp, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel,
    ]
    var mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
    mask |= CGEventMask(1) << 14
    let me = Unmanaged.passUnretained(self).toOpaque()
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask, callback: curtainTapped, userInfo: me) else {
      self.decide = nil
      return false
    }
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    self.tap = tap
    self.source = source
    return true
  }

  func unblock() {
    if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
    if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
    if let tap { CFMachPortInvalidate(tap) }
    tap = nil
    source = nil
    decide = nil
  }

  fileprivate func tapped(_ type: CGEventType, _ event: CGEvent) -> Unmanaged<CGEvent>? {
    // macOS turns a slow tap off: on again, at once.
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
      return Unmanaged.passUnretained(event)
    }
    guard let decide else { return Unmanaged.passUnretained(event) }
    let e = CurtainEvent(
      injected: event.getIntegerValueField(.eventSourceUserData) == Curtain.mark,
      keyDown: type == .keyDown,
      keycode: Int(event.getIntegerValueField(.keyboardEventKeycode)),
      at: ProcessInfo.processInfo.systemUptime)
    return decide(e) ? Unmanaged.passUnretained(event) : nil
  }

  func secureInput() -> Bool { IsSecureEventInputEnabled() }

  // The outputs, each known by its UID: muted, or where it has no mute its volume set to 0. What puts one back is a
  // line of `held`: its UID, then `mute`, or `volume` and each channel's level before (`<channel>=<level>`).

  private static func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope, _ element: UInt32 = kAudioObjectPropertyElementMain) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: element)
  }

  private static var defaultOutput = address(kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal)

  /// The default output: nil where there is none, an error where CoreAudio did not say.
  private static func output() -> Result<AudioObjectID?, CoreAudioError> {
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    let said = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &defaultOutput, 0, nil, &size, &device)
    guard said == noErr else { return .failure(CoreAudioError(status: said)) }
    return .success(device == kAudioObjectUnknown ? nil : device)
  }

  private static func uid(_ device: AudioObjectID) -> String? {
    var uid: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var at = address(kAudioDevicePropertyDeviceUID, kAudioObjectPropertyScopeGlobal)
    guard AudioObjectGetPropertyData(device, &at, 0, nil, &size, &uid) == noErr, let uid else { return nil }
    return uid.takeRetainedValue() as String
  }

  private static func device(_ uid: String) -> AudioObjectID? {
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    var at = address(kAudioHardwarePropertyTranslateUIDToDevice, kAudioObjectPropertyScopeGlobal)
    var name = uid as CFString
    let found = withUnsafePointer(to: &name) { pointer in
      AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &at, UInt32(MemoryLayout<CFString>.size), pointer, &size, &device)
    }
    return found == noErr && device != kAudioObjectUnknown ? device : nil
  }

  /// Whether `device` has a mute it can set; nil where it has none.
  private static func muted(_ device: AudioObjectID) -> Result<Bool, CoreAudioError>? {
    var at = address(kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput)
    var settable: DarwinBoolean = false
    guard AudioObjectHasProperty(device, &at), AudioObjectIsPropertySettable(device, &at, &settable) == noErr, settable.boolValue else { return nil }
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    let said = AudioObjectGetPropertyData(device, &at, 0, nil, &size, &value)
    return said == noErr ? .success(value != 0) : .failure(CoreAudioError(status: said))
  }

  private static func mute(_ device: AudioObjectID, _ on: Bool) -> Bool {
    var at = address(kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput)
    var value: UInt32 = on ? 1 : 0
    return AudioObjectSetPropertyData(device, &at, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value) == noErr
  }

  /// `device`'s output volume on `channel` (0 the main one), where it can be set.
  private static func volume(_ device: AudioObjectID, _ channel: UInt32) -> Float32? {
    var at = address(kAudioDevicePropertyVolumeScalar, kAudioDevicePropertyScopeOutput, channel)
    var settable: DarwinBoolean = false
    guard AudioObjectHasProperty(device, &at), AudioObjectIsPropertySettable(device, &at, &settable) == noErr, settable.boolValue else { return nil }
    var value: Float32 = 0
    var size = UInt32(MemoryLayout<Float32>.size)
    return AudioObjectGetPropertyData(device, &at, 0, nil, &size, &value) == noErr ? value : nil
  }

  private static func setVolume(_ device: AudioObjectID, _ channel: UInt32, _ level: Float32) -> Bool {
    var at = address(kAudioDevicePropertyVolumeScalar, kAudioDevicePropertyScopeOutput, channel)
    var value = level
    return AudioObjectSetPropertyData(device, &at, 0, nil, UInt32(MemoryLayout<Float32>.size), &value) == noErr
  }

  func silence() -> AudioHold {
    let device: AudioObjectID
    switch MacCurtainHost.output() {
    case .failure: return .failed
    case .success(nil): return .none
    case .success(let found?): device = found
    }
    guard let uid = MacCurtainHost.uid(device), !uid.contains("\t"), !uid.contains("\n") else { return .failed }
    switch MacCurtainHost.muted(device) {
    case .success(true)?: return .alreadyMuted
    case .success(false)?: return MacCurtainHost.mute(device, true) ? .held("\(uid)\tmute") : .failed
    case .failure?: return .failed
    case nil:
      // (no mute, an HDMI or DisplayPort output's: its volume to 0, the main one or each channel's)
      let channels = [UInt32(0)] + (MacCurtainHost.volume(device, 0) == nil ? [1, 2] : [])
      var before: [(UInt32, Float32)] = []
      for channel in channels {
        guard let level = MacCurtainHost.volume(device, channel) else { continue }
        guard MacCurtainHost.setVolume(device, channel, 0) else {
          // (the channels already at 0 put back: none left half silenced)
          for (done, was) in before { _ = MacCurtainHost.setVolume(device, done, was) }
          return .failed
        }
        before.append((channel, level))
      }
      let said = before.map { "\($0.0)=\($0.1)" }
      return said.isEmpty ? .failed : .held("\(uid)\tvolume\t\(said.joined(separator: ","))")
    }
  }

  func unsilence(_ held: String) -> Bool {
    let parts = held.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
    guard let uid = parts.first, let device = MacCurtainHost.device(uid) else { return true }
    if parts.count >= 3, parts[1] == "volume" {
      var all = true
      for pair in parts[2].split(separator: ",") {
        let kv = pair.split(separator: "=")
        guard kv.count == 2, let channel = UInt32(kv[0]), let level = Float32(kv[1]) else { continue }
        all = MacCurtainHost.setVolume(device, channel, level) && all
      }
      return all
    }
    return MacCurtainHost.mute(device, false)
  }

  var held: [String] {
    get {
      guard let marker, let data = FileManager.default.contents(atPath: marker), let text = String(data: data, encoding: .utf8) else { return [] }
      return text.split(separator: "\n").map(String.init).filter { !$0.isEmpty }
    }
    set {
      guard let marker else { return }
      if newValue.isEmpty { try? FileManager.default.removeItem(atPath: marker) }
      else { FileManager.default.createFile(atPath: marker, contents: Data((newValue.joined(separator: "\n") + "\n").utf8), attributes: [.posixPermissions: 0o600]) }
    }
  }

  private var outputListener: AudioObjectPropertyListenerBlock?

  func followOutput(_ changed: @escaping () -> Void) -> Bool {
    unfollowOutput()
    let listener: AudioObjectPropertyListenerBlock = { _, _ in changed() }
    guard AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &MacCurtainHost.defaultOutput, .main, listener) == noErr else { return false }
    outputListener = listener
    return true
  }

  func unfollowOutput() {
    guard let listener = outputListener else { return }
    AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &MacCurtainHost.defaultOutput, .main, listener)
    outputListener = nil
  }

  /// The login window's lock (as ⌃⌘Q does), through login.framework where it is, else ⌃⌘Q itself (marked: the tap
  /// is still on); `then(true)` once the session says it is locked, `then(false)` where it said nothing in a second
  /// (never waiting on the main thread: macOS turns off a tap whose thread stands still).
  func lock(then: @escaping (Bool) -> Void) {
    typealias Lock = @convention(c) () -> Int32
    if let handle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY),
      let symbol = dlsym(handle, "SACLockScreenImmediate")
    {
      _ = unsafeBitCast(symbol, to: Lock.self)()
    } else {
      let source = CGEventSource(stateID: .hidSystemState)
      source?.userData = Curtain.mark
      for down in [true, false] {
        let key = CGEvent(keyboardEventSource: source, virtualKey: 0x0C, keyDown: down)
        key?.flags = [.maskCommand, .maskControl]
        key?.post(tap: .cghidEventTap)
      }
    }
    var left = 20
    func look() {
      left -= 1
      let session = CGSessionCopyCurrentDictionary() as? [String: Any]
      if session?["CGSSessionScreenIsLocked"] as? Bool == true { return then(true) }
      if left <= 0 { return then(false) }
      // timer: the session says nothing as it locks; looked at for a second at most
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05, execute: look)
    }
    look()
  }
}

/// What CoreAudio said where it did not answer.
struct CoreAudioError: Error {
  let status: OSStatus
}

private func curtainTapped(_ proxy: CGEventTapProxy, _ type: CGEventType, _ event: CGEvent, _ me: UnsafeMutableRawPointer?) -> Unmanaged<CGEvent>? {
  guard let me else { return Unmanaged.passUnretained(event) }
  return Unmanaged<MacCurtainHost>.fromOpaque(me).takeUnretainedValue().tapped(type, event)
}
