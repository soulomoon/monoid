import Testing
@testable import StillfailHelper

/// What the curtain asked of the Mac, in order.
private final class FakeHost: CurtainHost {
  var did: [String] = []
  var covers = true
  var blocks = true
  var secure = false
  /// What the next silences give, in turn (the last one again after).
  var audio: [AudioHold] = [.held("speakers\tmute")]
  /// The outputs `unsilence` does not put back.
  var stuck: Set<String> = []
  var held: [String] = []
  var decide: ((CurtainEvent) -> Bool)?
  var outputChanged: (() -> Void)?
  var follows = true
  /// The lock's `then`, held until the test says whether the screen locked (`locked`).
  var locking: ((Bool) -> Void)?

  func cover(words: String) -> Bool {
    did.append("cover")
    return covers
  }
  func uncover() { did.append("uncover") }
  func block(_ decide: @escaping (CurtainEvent) -> Bool) -> Bool {
    did.append("block")
    if blocks { self.decide = decide }
    return blocks
  }
  func unblock() {
    did.append("unblock")
    decide = nil
  }
  func secureInput() -> Bool { secure }
  func silence() -> AudioHold {
    did.append("silence")
    return audio.count > 1 ? audio.removeFirst() : audio[0]
  }
  func unsilence(_ held: String) -> Bool {
    did.append("unsilence \(held.split(separator: "\t")[0])")
    return !stuck.contains(held)
  }
  func followOutput(_ changed: @escaping () -> Void) -> Bool {
    if follows { outputChanged = changed }
    return follows
  }
  func unfollowOutput() {
    did.append("unfollow")
    outputChanged = nil
  }
  func lock(then: @escaping (Bool) -> Void) {
    did.append("lock")
    locking = then
  }
  func locked(_ yes: Bool = true) {
    let then = locking
    locking = nil
    then?(yes)
  }
}

private func key(_ code: Int, at: Double, down: Bool = true, injected: Bool = false) -> CurtainEvent {
  CurtainEvent(injected: injected, keyDown: down, keycode: code, at: at)
}

/// Why it was refused, nil where it was not.
private func refused(_ r: Result<Void, CurtainRefusal>) -> CurtainRefusal? {
  if case .failure(let why) = r { return why }
  return nil
}

private func up(_ host: FakeHost = FakeHost(), owner: String? = nil) -> (Curtain, FakeHost) {
  let curtain = Curtain(host: host)
  curtain.opened()
  _ = curtain.activate(owner: owner)
  return (curtain, host)
}

private let down = ["unfollow", "unblock", "uncover", "unsilence speakers"]

@Test
func itsMarkIsARandomNumberNotZero() {
  #expect(Curtain.mark != 0)
  #expect(Curtain.mark == Curtain.mark)
}

@Test
func itComesUpOnceAndTheDriverTakesItAwayWithoutALock() {
  let (curtain, host) = up()
  #expect(curtain.on)
  #expect(host.did == ["block", "cover", "silence"])
  #expect(host.held == ["speakers\tmute"])
  #expect(refused(curtain.activate()) == nil)
  #expect(host.did == ["block", "cover", "silence"])
  curtain.deactivate(.plain)
  curtain.deactivate(.plain)
  #expect(!curtain.on)
  #expect(host.did == ["block", "cover", "silence"] + down)
  #expect(host.held.isEmpty && host.outputChanged == nil)
}

@Test
func onlyItsOwnerTakesItAwayByName() {
  let (curtain, host) = up(owner: "a")
  #expect(!curtain.deactivate(.kept, owner: "b"))
  #expect(curtain.on && host.locking == nil)
  // Another view putting it up while it is up holds it from then on.
  #expect(refused(curtain.activate(owner: "b")) == nil)
  #expect(!curtain.deactivate(.kept, owner: "a"))
  #expect(curtain.deactivate(.kept, owner: "b"))
  host.locked()
  #expect(!curtain.on && curtain.owner == nil)
}

@Test
func thePassiveGoingLocksFirstHoldsTheInputMeanwhileAndStaysUpWhereTheScreenDidNotLock() {
  let (curtain, host) = up()
  var told: [String] = []
  curtain.told = { told.append($0) }
  var released = 0
  curtain.deactivate(.kept, told: "ended")
  curtain.whenDown { released += 1 }
  // (still on the displays while it locks: up, as every answer says)
  #expect(curtain.on && curtain.state.locking && host.did.last == "lock" && released == 0)
  // Locking: the windows still up, the Mac's own input still held, the viewer's let through; none put up meanwhile.
  #expect(!curtain.decide(key(0, at: 1)))
  #expect(curtain.decide(key(0, at: 1, injected: true)))
  #expect(refused(curtain.activate()) == .locking)
  // The screen did not say it locked: kept up, nothing told, the Mac's Esc still its way out.
  host.locked(false)
  #expect(curtain.on && released == 1 && told.isEmpty)
  #expect(host.did.last == "lock")
  #expect(!curtain.decide(key(0, at: 2)))
  #expect(!curtain.decide(key(53, at: 3)))
  #expect(!curtain.decide(key(53, at: 3.5)))
  #expect(host.did.last == "lock")
  // The Esc goes however the lock goes.
  host.locked(false)
  #expect(!curtain.on && told == ["escape"])
  #expect(Array(host.did.suffix(4)) == down)
}

@Test
func theScreenLockedItGoesAndSaysWhy() {
  let (curtain, host) = up()
  var told: [String] = []
  curtain.told = { told.append($0) }
  var released = false
  curtain.deactivate(.kept, told: "ended")
  curtain.whenDown { released = true }
  host.locked(true)
  #expect(!curtain.on && released && told == ["ended"])
  #expect(Array(host.did.suffix(5)) == ["lock"] + down)
  #expect(curtain.decide(key(0, at: 2)))
}

@Test
func theHelpersEndTakesItAwayEvenWhereTheScreenDidNotLock() {
  let (curtain, host) = up()
  var released = false
  curtain.deactivate(.anyway)
  curtain.whenDown { released = true }
  host.locked(false)
  #expect(!curtain.on && released)
  #expect(Array(host.did.suffix(4)) == down)
}

@Test
func itIsRefusedWithNoViewSecureInputTheInputNotHeldOrTheSpeakersNotSilenced() {
  let host = FakeHost()
  let curtain = Curtain(host: host)
  #expect(refused(curtain.activate()) == .noView)
  curtain.opened()
  host.secure = true
  #expect(refused(curtain.activate()) == .secureInput)
  #expect(host.did.isEmpty)
  host.secure = false
  host.blocks = false
  #expect(refused(curtain.activate()) == .input)
  #expect(!curtain.on && host.did == ["block"])
  host.blocks = true
  host.covers = false
  #expect(refused(curtain.activate()) == .windows)
  #expect(host.did == ["block", "block", "cover", "unblock"] && host.decide == nil)
  host.did = []
  host.covers = true
  host.audio = [.failed]
  #expect(refused(curtain.activate()) == .audio)
  // (nothing left half up)
  #expect(!curtain.on && host.did == ["block", "cover", "silence", "unfollow", "uncover", "unblock"] && host.decide == nil && host.held.isEmpty && host.outputChanged == nil)
}

@Test
func speakersMutedBeforeOrNoneAreLeftAsTheyWere() {
  let muted = FakeHost()
  muted.audio = [.alreadyMuted]
  let (curtain, _) = up(muted)
  #expect(curtain.on && muted.held.isEmpty)
  curtain.deactivate(.plain)
  #expect(!muted.did.contains { $0.hasPrefix("unsilence") })
  // A headless Mac, no output: up all the same.
  let none = FakeHost()
  none.audio = [.none]
  let (headless, _) = up(none)
  #expect(headless.on)
  headless.deactivate(.plain)
  #expect(none.did == ["block", "cover", "silence", "unfollow", "unblock", "uncover"])
}

@Test
func anOutputSwitchedToWhileItIsUpIsSilencedTooAndEachPutBack() {
  let host = FakeHost()
  host.audio = [.held("speakers\tmute"), .held("hdmi\tvolume\t1=0.5,2=0.5"), .alreadyMuted]
  let (curtain, _) = up(host)
  host.outputChanged?()
  host.outputChanged?()
  #expect(host.held == ["speakers\tmute", "hdmi\tvolume\t1=0.5,2=0.5"])
  curtain.deactivate(.plain)
  #expect(host.did.suffix(2) == ["unsilence speakers", "unsilence hdmi"])
  #expect(host.held.isEmpty && host.outputChanged == nil)
}

@Test
func theOutputsMutedArePutBackByUIDAndKeptWhereOneCouldNotBe() {
  let host = FakeHost()
  host.audio = [.held("speakers\tmute"), .held("hdmi\tvolume\t0=0.7")]
  host.stuck = ["hdmi\tvolume\t0=0.7"]
  let (curtain, _) = up(host)
  host.outputChanged?()
  curtain.deactivate(.plain)
  #expect(host.held == ["hdmi\tvolume\t0=0.7"])
  // The next helper starting: put back, and let go of.
  let next = FakeHost()
  next.held = ["hdmi\tvolume\t0=0.7"]
  Curtain(host: next).recover()
  #expect(next.did == ["unsilence hdmi"] && next.held.isEmpty)
  let clean = FakeHost()
  Curtain(host: clean).recover()
  #expect(clean.did.isEmpty)
}

@Test
func onlyTheMacsOwnInputIsHeldAndTheViewersPasses() {
  let (curtain, host) = up()
  let decide = host.decide!
  #expect(!decide(key(0, at: 1)))
  #expect(!decide(key(0, at: 1, down: false)))
  #expect(decide(key(0, at: 1, injected: true)))
  // A viewer's Esc is never the Mac's.
  #expect(decide(key(53, at: 2, injected: true)))
  #expect(decide(key(53, at: 2.1, injected: true)))
  #expect(curtain.on)
  curtain.deactivate(.plain)
  #expect(curtain.decide(key(0, at: 3)))
}

@Test
func twoEscapesWithinASecondLockTheScreenThenTakeItAway() {
  let (curtain, host) = up()
  var told: [String] = []
  curtain.told = { told.append($0) }
  #expect(!curtain.decide(key(53, at: 10)))
  // (its key going up, and another key between, start over)
  #expect(!curtain.decide(key(53, at: 10.2, down: false)))
  #expect(!curtain.decide(key(12, at: 10.3)))
  #expect(!curtain.decide(key(53, at: 10.5)))
  #expect(curtain.on)
  // Too late after the first.
  #expect(!curtain.decide(key(53, at: 11.6)))
  #expect(curtain.on)
  #expect(!curtain.decide(key(53, at: 12.5)))
  #expect(curtain.on && curtain.state.locking && host.did.last == "lock")
  host.locked()
  #expect(told == ["escape"])
  #expect(Array(host.did.suffix(5)) == ["lock"] + down)
}

@Test
func theLastViewsEndLocksTheScreenThenTakesItAway() {
  let host = FakeHost()
  let curtain = Curtain(host: host)
  var told: [String] = []
  curtain.told = { told.append($0) }
  curtain.opened()
  curtain.opened()
  _ = curtain.activate()
  curtain.ended()
  #expect(curtain.on)
  curtain.ended()
  #expect(curtain.on && curtain.state.locking && host.did.last == "lock")
  host.locked()
  #expect(told == ["ended"])
  #expect(Array(host.did.suffix(4)) == down)
  // (an end more than were opened is none)
  curtain.ended()
  #expect(curtain.state.views == 0 && told == ["ended"])
}

@Test
func itIsRefusedWhereTheOutputCannotBeFollowedBeforeAnyIsSilenced() {
  let host = FakeHost()
  host.follows = false
  let curtain = Curtain(host: host)
  curtain.opened()
  #expect(refused(curtain.activate()) == .audio)
  #expect(!curtain.on && host.held.isEmpty && host.decide == nil)
  #expect(host.did == ["block", "cover", "uncover", "unblock"])
}

@Test
func anOutputSwitchedToThatCannotBeSilencedLocksTheScreenAndTakesItAway() {
  let host = FakeHost()
  host.audio = [.held("speakers\tmute"), .failed]
  let (curtain, _) = up(host)
  var told: [String] = []
  curtain.told = { told.append($0) }
  host.outputChanged?()
  #expect(curtain.on && curtain.state.locking && host.did.last == "lock")
  host.locked(true)
  #expect(told == ["ended"] && host.held.isEmpty)
  // Where the screen did not lock: kept up, the Mac's own input held.
  let other = FakeHost()
  other.audio = [.held("speakers\tmute"), .failed]
  let (kept, _) = up(other)
  other.outputChanged?()
  other.locked(false)
  #expect(kept.on && !kept.decide(key(0, at: 1)))
}
