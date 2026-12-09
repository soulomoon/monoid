package dev.mbui;

/**
 * What the MoonBit app tells still.fail's own host (src/stillfail/reports.mbt, through src/host/android_reports.c), on
 * the UI's (GL) thread: the account signed in, the core failing, what the UI could not do as asked, the bar's switches and the topics their pages subscribe, the window
 * thread's hangs.
 */
final class Reports {
    private static final String PREFS = "stillfail_ui", WORKSPACE_KEY = "last_workspace", LIST_QUERY_KEY = "last_list_query";
    private static boolean workspaceEnvPinned, listQueryEnvPinned;

    private Reports() {}

    /**
     * Restores the last active workspace into {@code MBUI_LAST_WORKSPACE} before MoonBit starts (app-side so
     * {@code libs/ui} knows nothing about workspaces). Preserves an explicit process env override if already present.
     */
    static void restoreLastWorkspace(android.content.Context c) {
        if (System.getenv("MBUI_LAST_WORKSPACE") != null) {
            workspaceEnvPinned = true;
            return;
        }
        try {
            String ws = c.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE).getString(WORKSPACE_KEY, "");
            if (ws != null && !ws.isEmpty()) android.system.Os.setenv("MBUI_LAST_WORKSPACE", ws, false);
        } catch (Throwable ignored) {}
    }

    static void saveLastWorkspace(android.content.Context c, String ws) {
        if (ws == null) ws = "";
        android.content.SharedPreferences prefs = c.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE);
        if (!ws.equals(prefs.getString(WORKSPACE_KEY, ""))) {
            prefs.edit().putString(WORKSPACE_KEY, ws).apply();
        }
        // Keep the process env in sync for same-process Activity recreation unless pinned by an external test env.
        if (!workspaceEnvPinned) {
            try {
                if (ws.isEmpty()) android.system.Os.unsetenv("MBUI_LAST_WORKSPACE");
                else android.system.Os.setenv("MBUI_LAST_WORKSPACE", ws, true);
            } catch (Throwable ignored) {}
        }
    }

    /**
     * Restores the last active chat list query into {@code MBUI_LAST_LIST_QUERY} before MoonBit starts. Preserves an
     * explicit process env override if already present.
     */
    static void restoreLastListQuery(android.content.Context c) {
        if (System.getenv("MBUI_LAST_LIST_QUERY") != null) {
            listQueryEnvPinned = true;
            return;
        }
        try {
            String q = c.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE).getString(LIST_QUERY_KEY, "");
            if (q != null && !q.isEmpty()) android.system.Os.setenv("MBUI_LAST_LIST_QUERY", q, false);
        } catch (Throwable ignored) {}
    }

    static void saveLastListQuery(android.content.Context c, String q) {
        if (q == null) q = "";
        android.content.SharedPreferences prefs = c.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE);
        if (!q.equals(prefs.getString(LIST_QUERY_KEY, ""))) {
            prefs.edit().putString(LIST_QUERY_KEY, q).apply();
        }
        if (!listQueryEnvPinned) {
            try {
                if (q.isEmpty()) android.system.Os.unsetenv("MBUI_LAST_LIST_QUERY");
                else android.system.Os.setenv("MBUI_LAST_LIST_QUERY", q, true);
            } catch (Throwable ignored) {}
        }
    }

    /** {@code what} with its words ({@code a}, {@code b}) and numbers ({@code n}, {@code m}); what it answers. */
    static int tell(String what, String a, String b, int n, int m) {
        StillfailApp app = StillfailApp.app;
        if (app == null) return 0;
        long now = System.nanoTime();
        switch (what) {
            // whether this host takes them
            case "hello":
                return 1;
            // whether usage statistics and error reports go out from this device: 1 yes, 0 turned off, -1 a build
            // without PostHog's key, which sends nothing (the settings show no row then)
            case "reporting":
                return !Crashes.hasKey() ? -1 : Crashes.reporting(app) ? 1 : 0;
            // turned on (n 1) or off (0) in the settings
            case "set_reporting":
                Crashes.setReporting(app, n != 0);
                return 0;
            // the first account signed in (its `sub`): what crashed before this start goes as it (Crashes.report)
            case "signed_in":
                Crashes.report(app, a);
                return 0;
            // bitmask of pending crash/ANR/MemoryRunaway diagnostics from the previous run (once per process)
            case "crash_pending":
                return Crashes.pendingCrashMask(app);
            // the core failed, its reason (Crashes.coreFailed: StillFailCore.onFailed's)
            case "core_failed":
                Crashes.coreFailed(app, a);
                return 0;
            // what the UI was asked that it could not do as asked (Crashes.uiFault: @view's fault_told)
            case "ui_fault":
                Crashes.uiFault(app, a);
                return 0;
            // the window thread's hang, as JSON (mbui's src/ui/journal.mbt; Crashes.hang)
            case "hang":
                Crashes.hang(app, a, "ui_hang");
                return 0;
            // what the app did while shown, as it is hidden: its hangs counted (Crashes.hang)
            case "hang_summary":
                Crashes.hang(app, a, "ui_hang_summary");
                return 0;
            // this build fell back from the pure-Pion core to Hermes as it started (stillfail_host_android.c's
            // core_mode_fallback, JSON: its reason and build), told once (Crashes.hang sends it as its own event)
            case "core_pion_fallback":
                Crashes.hang(app, a, "core_pion_fallback");
                return 0;
            // active core implementation for this process ("pion" or "ts", resolved after dual-core fallback)
            case "core_kind":
                BarTiming.setCoreKind(a);
                return 0;
            // cumulative JSON decode time (hundredths of ms) for the active bar switch
            case "bar_decode":
                BarTiming.setDecodeMs(n / 100.0);
                return 0;
            // a place's page put on the stack: the place left ("" none), the place
            case "placed":
                BarTiming.placed(a, b, now);
                return 0;
            // the first frame's build that had it, over
            case "built":
                BarTiming.built(a, now);
                return 0;
            // a topic subscribed (its name, its subscription's id): 1 when a switch times it
            case "followed":
                return BarTiming.followed(n, a, now) ? 1 : 0;
            // its first message taken: its id, its value's size in bytes (-1: an error), and of a heavy one where its
            // bytes are, by field (`b`: {path: bytes}, src/core/weights.mbt; "" none)
            case "decoded":
                BarTiming.decoded(n, m, b, now);
                return 0;
            // the theme the person chose ("light", "dark" or "system"), kept for the window's ground as the app next
            // starts (Host.saveThemePref): 1 taken
            case "set_theme_pref":
                Host.saveThemePref(app, a);
                return 1;
            // the theme kept: 1 light, 2 dark, 0 the system's (none kept)
            case "theme_pref": {
                String p = Host.cachedThemePref(app);
                return "light".equals(p) ? 1 : "dark".equals(p) ? 2 : 0;
            }
            // the workspace last in view, kept for frame-0 cold-start pre-subscription (Reports.saveLastWorkspace)
            case "set_last_workspace":
                saveLastWorkspace(app, a);
                return 1;
            // the active list filter/grouping last in view, kept for frame-0 cold-start pre-subscription
            case "set_last_list_query":
                saveLastListQuery(app, a);
                return 1;
            default:
                return 0;
        }
    }
}
