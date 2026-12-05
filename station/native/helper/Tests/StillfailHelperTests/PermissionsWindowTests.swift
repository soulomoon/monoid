import AppKit
import Testing
@testable import PermissionFlow
@testable import StillfailHelper

@MainActor
@Test
func permissionsWindowStaysAtNormalLevelSoSystemSettingsAppearsAboveIt() {
  #expect(Permissions.windowLevel == .normal)
  #expect(Permissions.windowStyleMask.contains([.titled, .closable, .fullSizeContentView]))
}

@MainActor
@Test
func floatingDropPanelPlacesBelowSystemSettingsWhenSpaceExists() {
  let screen = CGRect(x: 0, y: 60, width: 2560, height: 1350)
  let settings = CGRect(x: 922, y: 400, width: 715, height: 680)
  let resolved = FloatingDropPanel.resolveTargetFrame(for: settings, in: screen) { _ in 170 }

  #expect(resolved.edge == .below)
  #expect(resolved.frame.intersects(settings) == false)
  #expect(screen.contains(resolved.frame))
  #expect(resolved.frame.maxY == settings.minY)
}

@MainActor
@Test
func floatingDropPanelMovesBesideOrAboveWhenBelowWouldOverlapSystemSettings() {
  // 14" MacBook Pro visible frame with tall centered System Settings: clamping below would overlap System Settings.
  let macBook = CGRect(x: 0, y: 70, width: 1512, height: 875)
  let centered = CGRect(x: 398, y: 140, width: 715, height: 680)
  let right = FloatingDropPanel.resolveTargetFrame(for: centered, in: macBook) { _ in 175 }
  #expect(right.edge == .right)
  #expect(right.frame.intersects(centered) == false)
  #expect(macBook.contains(right.frame))
  #expect(right.frame.width >= 240)

  // System Settings pushed to the right edge: falls back to the left side without overlapping.
  let rightEdge = CGRect(x: 785, y: 140, width: 715, height: 680)
  let left = FloatingDropPanel.resolveTargetFrame(for: rightEdge, in: macBook) { _ in 175 }
  #expect(left.edge == .left)
  #expect(left.frame.intersects(rightEdge) == false)
  #expect(macBook.contains(left.frame))
  #expect(left.frame.width >= 240)

  // Narrow display where neither side fits 240pt, but space exists above System Settings.
  let narrow = CGRect(x: 0, y: 60, width: 960, height: 900)
  let lowSettings = CGRect(x: 120, y: 100, width: 715, height: 520)
  let above = FloatingDropPanel.resolveTargetFrame(for: lowSettings, in: narrow) { _ in 175 }
  #expect(above.edge == .above)
  #expect(above.frame.intersects(lowSettings) == false)
  #expect(narrow.contains(above.frame))

  // Maximized System Settings covering all four sides: stays inside visibleFrame at top-right (above the list area).
  let maximized = CGRect(x: 0, y: 70, width: 1512, height: 875)
  let fallback = FloatingDropPanel.resolveTargetFrame(for: maximized, in: macBook) { _ in 175 }
  #expect(macBook.contains(fallback.frame))
  #expect(fallback.edge == .above)
  #expect(fallback.frame.minY > macBook.midY)

  // Tracking-timeout fallback sits at the bottom center of the visible screen rather than screen center.
  let bottom = FloatingDropPanel.bottomFallbackFrame(in: macBook) { _ in 175 }
  #expect(macBook.contains(bottom))
  #expect(bottom.minY == macBook.minY + 12)
  #expect(abs(bottom.midX - macBook.midX) <= 0.5)
}

@MainActor
@Test
func permissionFlowControllerKeepsPanelHiddenUntilSettingsFrameOrFallbackDeadline() {
  var scheduledDelay: TimeInterval?
  var scheduledAction: (@MainActor () -> Void)?
  var cancelled = false
  var fallbackShownCount = 0
  let controller = PermissionFlowController(
    configuration: .init(promptForAccessibilityTrust: false),
    scheduleFallback: { delay, action in
      scheduledDelay = delay
      scheduledAction = action
      return { cancelled = true }
    },
    presentFallback: { _ in
      fallbackShownCount += 1
    }
  )
  defer { controller.closePanel(returnToPreviousApp: false) }

  controller.showPanel()
  #expect(controller.isPanelVisible == false)
  #expect(scheduledDelay == PermissionFlowController.trackingFallbackDelay)
  #expect(scheduledAction != nil)
  #expect(fallbackShownCount == 0)

  // Advancing to the fallback deadline displays the panel at screen bottom so the user is never stranded.
  scheduledAction?()
  #expect(fallbackShownCount == 1)

  controller.closePanel(returnToPreviousApp: false)
  #expect(cancelled == false)

  // Closing before the deadline cancels the pending fallback timer.
  controller.showPanel()
  #expect(controller.isPanelVisible == false)
  controller.closePanel(returnToPreviousApp: false)
  #expect(cancelled == true)
}
