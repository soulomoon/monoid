#if os(macOS)
import AppKit
import Combine
import SystemSettingsKit
import SwiftUI

@available(macOS 13.0, *)
@MainActor
public final class PermissionFlowController: ObservableObject {
    /// The package exposes a single active floating panel at a time so opening
    /// a second permission flow closes the previous panel automatically.
    private static var activeController: PermissionFlowController?
    private let systemSettingsBundleIdentifier = "com.apple.systempreferences"

    /// Apps currently represented in the floating panel.
    @Published public private(set) var droppedApps: [URL]

    /// The permission pane currently being guided.
    /// stillfail: internal(set) so unit tests can exercise panel views for a pane without launching System Settings.
    @Published public internal(set) var currentPane: PermissionFlowPane?

    /// Drives the visibility of the "reopen settings" action.
    @Published var isSettingsFrontmost = false

    /// Read-only permission results supplied by the owning authorization window.
    @Published public var guidanceSteps: [(pane: PermissionFlowPane, granted: Bool)] = []

    /// Drives the header icon animation while the app card is being dragged.
    @Published var isDraggingApp = false

    /// stillfail: edge of System Settings where the floating panel sits, so the header arrow points at the window.
    @Published var panelPlacementEdge: FloatingDropPanel.PlacementEdge = .below

    /// Drives the locale environment used by the floating SwiftUI panel.
    @Published public private(set) var localeIdentifier: String?

    public var onDrop: ((URL) -> Void)?

    private let configuration: PermissionFlowConfiguration
    private let tracker = SettingsWindowTracker()

    private var panel: FloatingDropPanel?
    /// stillfail: tracks whether showPanel() is active so lazy panel creation and queued tracker callbacks respect closePanel().
    private var isFlowActive = false
    /// stillfail: exposed for tests checking whether the panel stays hidden until System Settings is tracked.
    var isPanelVisible: Bool { panel?.isVisible == true }
    /// stillfail: deadline fallback so the drag panel appears at screen bottom if System Settings frame tracking stalls.
    static let trackingFallbackDelay: TimeInterval = 1.5
    private let scheduleFallback: (TimeInterval, @escaping @MainActor () -> Void) -> () -> Void
    private let presentFallback: (PermissionFlowController) -> Void
    private var cancelFallback: (() -> Void)?
    private var pendingLaunchSourceFrame: CGRect?
    private var previousFrontmostApplicationPID: pid_t?
    private var previousFrontmostApplicationBundleIdentifier: String?
    private var cancellables = Set<AnyCancellable>()

    public convenience init(configuration: PermissionFlowConfiguration = .init()) {
        self.init(
            configuration: configuration,
            scheduleFallback: { delay, action in
                // stillfail: timer: deadline fallback if System Settings frame tracking does not report a window.
                let timer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { _ in
                    Task { @MainActor in action() }
                }
                return { timer.invalidate() }
            },
            presentFallback: { $0.ensurePanel().showAtScreenBottom() }
        )
    }

    init(
        configuration: PermissionFlowConfiguration = .init(),
        scheduleFallback: @escaping (TimeInterval, @escaping @MainActor () -> Void) -> () -> Void,
        presentFallback: @escaping (PermissionFlowController) -> Void = { $0.ensurePanel().showAtScreenBottom() }
    ) {
        self.configuration = configuration
        self.scheduleFallback = scheduleFallback
        self.presentFallback = presentFallback
        self.droppedApps = configuration.requiredAppURLs.uniqueAppURLs()
        self.localeIdentifier = configuration.localeIdentifier

        updateFrontmostAppState()
        bindTrackerCallbacks()
        observeFrontmostApplication()
    }

    /// Opens the requested privacy pane and starts the floating guidance flow.
    ///
    /// - Parameters:
    ///   - pane: The permission pane to open inside System Settings.
    ///   - suggestedAppURLs: Optional `.app` bundle URLs that should appear in
    ///     the floating panel as drag candidates. This parameter defaults to an
    ///     empty array, which means no explicit app list is injected here.
    ///     When this value is empty and no previously registered app is
    ///     available, the floating panel falls back to `Bundle.main.bundleURL`
    ///     if the current host bundle is itself an `.app`.
    ///   - sourceFrameInScreen: Optional source rect in screen coordinates used
    ///     as the launch point for the fly-to-settings animation. If omitted,
    ///     the panel still appears, but it skips the source-origin animation.
    public func authorize(
        pane: PermissionFlowPane,
        suggestedAppURLs: [URL] = [],
        sourceFrameInScreen: CGRect? = nil
    ) {
        closeOtherActivePanelIfNeeded()

        rememberPreviousFrontmostApplication()
        currentPane = pane
        pendingLaunchSourceFrame = sourceFrameInScreen
        mergeDroppedApps(with: suggestedAppURLs)
        SystemSettings.open(url: pane.settingsURL)

        Self.activeController = self
        // stillfail: start tracking before showing so an already-open System Settings frame is known immediately,
        // and cold launches wait for the tracked frame instead of flashing a centered floating panel over the window.
        tracker.startTracking(promptIfNeeded: configuration.promptForAccessibilityTrust)
        showPanel()
    }

    /// Shows the panel immediately. If the target System Settings frame is
    /// already known, the panel is positioned or animated into place at once.
    public func showPanel() {
        isFlowActive = true

        if let settingsFrame = tracker.currentFrame {
            presentPanel(for: settingsFrame)
            return
        }

        if let sourceFrame = pendingLaunchSourceFrame {
            cancelTrackingFallback()
            ensurePanel().show(at: sourceFrame)
            return
        }
        // stillfail: without a tracked System Settings frame or source frame, keep the panel hidden until
        // tracker.onFrameChange delivers the real settingsFrame. If tracking stalls (for example System Settings
        // is on another Space), fall back to the bottom of the screen after trackingFallbackDelay so the user is
        // never stranded without the drag card.
        armTrackingFallback()
    }

    public func closePanel(returnToPreviousApp: Bool = false) {
        isFlowActive = false
        cancelTrackingFallback()
        tracker.stopTracking()
        panel?.close()
        panel = nil
        pendingLaunchSourceFrame = nil

        if Self.activeController === self {
            Self.activeController = nil
        }

        if returnToPreviousApp {
            reactivatePreviousFrontmostApplication()
        }
    }

    public func resetDroppedApps() {
        droppedApps = configuration.requiredAppURLs.uniqueAppURLs()
    }

    /// Updates the locale injected into the floating panel.
    public func setLocaleIdentifier(_ localeIdentifier: String?) {
        guard self.localeIdentifier != localeIdentifier else { return }
        self.localeIdentifier = localeIdentifier
        panel?.updateLocaleIdentifier(localeIdentifier)
    }

    /// Registers a unique `.app` bundle URL and notifies the host if needed.
    /// stillfail: or any other file: an executable that is no app's (still.fail's station launcher) is what macOS lists,
    /// and what is dragged in, for the processes it starts.
    public func registerDroppedApp(_ url: URL) {
        guard url.isFileURL else { return }
        let normalizedURL = url.standardizedFileURL
        guard droppedApps.contains(normalizedURL) == false else { return }
        droppedApps.append(normalizedURL)
        onDrop?(normalizedURL)
    }

    /// The panel always renders a single primary app card. If the host has not
    /// supplied one yet, the host application's bundle becomes the fallback.
    var preferredAppURL: URL? {
        if let first = droppedApps.first {
            return first
        }
        let bundleURL = Bundle.main.bundleURL.standardizedFileURL
        return bundleURL.pathExtension.lowercased() == "app" ? bundleURL : nil
    }

    /// The panel becomes mouse-transparent while dragging so System Settings
    /// underneath can receive the drop.
    func setPanelDragging(_ isDragging: Bool) {
        isDraggingApp = isDragging
        panel?.setDraggingPassthrough(isDragging)
    }

    /// Keeps System Settings visually present whenever the floating panel is
    /// clicked or momentarily considered for focus.
    func keepSettingsVisible() {
        SystemSettings.activate()
        panel?.orderFrontRegardless()
    }

    func reopenCurrentSettingsPane() {
        guard let currentPane else { return }
        SystemSettings.open(url: currentPane.settingsURL)
        panel?.orderFrontRegardless()
    }

    /// Merges unique app bundle URLs into the current panel list.
    func mergeDroppedApps(with urls: [URL]) {
        for url in urls.uniqueAppURLs() {
            registerDroppedApp(url)
        }
    }

    private func bindTrackerCallbacks() {
        tracker.onFrameChange = { [weak self] frame in
            Task { @MainActor [weak self] in
                guard let self, self.isFlowActive else { return }
                self.presentPanel(for: frame)
            }
        }
        tracker.onTrackingEnded = { [weak self] in
            Task { @MainActor [weak self] in
                self?.closePanel()
            }
        }
    }

    private func observeFrontmostApplication() {
        NSWorkspace.shared.notificationCenter
            .publisher(for: NSWorkspace.didActivateApplicationNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.updateFrontmostAppState()
            }
            .store(in: &cancellables)
    }

    private func closeOtherActivePanelIfNeeded() {
        if let activeController = Self.activeController, activeController !== self {
            activeController.closePanel()
        }
    }

    private func rememberPreviousFrontmostApplication() {
        let frontmostApplication = NSWorkspace.shared.frontmostApplication
        guard frontmostApplication?.bundleIdentifier != systemSettingsBundleIdentifier else { return }
        previousFrontmostApplicationPID = frontmostApplication?.processIdentifier
        previousFrontmostApplicationBundleIdentifier = frontmostApplication?.bundleIdentifier
    }

    private func reactivatePreviousFrontmostApplication() {
        defer {
            previousFrontmostApplicationPID = nil
            previousFrontmostApplicationBundleIdentifier = nil
        }

        if let previousFrontmostApplicationPID,
           let application = NSRunningApplication(processIdentifier: previousFrontmostApplicationPID) {
            application.activate(options: [.activateIgnoringOtherApps])
            return
        }

        guard let previousFrontmostApplicationBundleIdentifier else { return }
        NSRunningApplication.runningApplications(withBundleIdentifier: previousFrontmostApplicationBundleIdentifier)
            .first?
            .activate(options: [.activateIgnoringOtherApps])
    }

    private func ensurePanel() -> FloatingDropPanel {
        if let panel { return panel }
        let created = FloatingDropPanel(controller: self)
        panel = created
        return created
    }

    private func presentPanel(for settingsFrame: CGRect) {
        cancelTrackingFallback()
        let panel = ensurePanel()

        if let sourceFrame = pendingLaunchSourceFrame {
            panel.present(from: sourceFrame, to: settingsFrame)
            pendingLaunchSourceFrame = nil
        } else {
            panel.snap(to: settingsFrame)
        }
    }

    private func armTrackingFallback() {
        cancelTrackingFallback()
        cancelFallback = scheduleFallback(Self.trackingFallbackDelay) { [weak self] in
            guard let self, self.isFlowActive, !self.isPanelVisible else { return }
            self.cancelFallback = nil
            self.presentFallback(self)
        }
    }

    private func cancelTrackingFallback() {
        cancelFallback?()
        cancelFallback = nil
    }

    private func updateFrontmostAppState() {
        isSettingsFrontmost =
            NSWorkspace.shared.frontmostApplication?.bundleIdentifier == systemSettingsBundleIdentifier
    }
}

@available(macOS 13.0, *)
private extension Array where Element == URL {
    /// Normalizes and de-duplicates `.app` bundle URLs.
    func uniqueAppURLs() -> [URL] {
        var seen = Set<String>()
        return compactMap { url in
            let normalized = url.standardizedFileURL
            // stillfail: any file, not only an `.app` (registerDroppedApp).
            guard normalized.isFileURL else { return nil }
            return seen.insert(normalized.path).inserted ? normalized : nil
        }
    }

    /// Uses normalized file paths for containment because equivalent file URLs
    /// can differ in their string representation.
    func contains(_ url: URL) -> Bool {
        contains(where: { $0.standardizedFileURL.path == url.standardizedFileURL.path })
    }
}
#endif
