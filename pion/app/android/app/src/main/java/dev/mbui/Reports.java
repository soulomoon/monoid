package dev.mbui;

/** Host preferences, pending failures and bar timing for the Pion app. */
final class Reports {
    private static final String PREFS = "stillfail_ui", WORKSPACE_KEY = "last_workspace", LIST_QUERY_KEY = "last_list_query",
        COMMA_LOOK_KEY = "comma_look";
    private static boolean workspaceEnvPinned, listQueryEnvPinned;

    private Reports() {}

    /**
     * Restores the last active workspace into {@code MBUI_LAST_WORKSPACE} before Pion starts (app-side so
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
     * Restores the last active chat list query into {@code MBUI_LAST_LIST_QUERY} before Pion starts. Preserves an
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
            case "reporting":
                return Crashes.reporting(app) ? 1 : 0;
            // turned on (n 1) or off (0) in the settings
            case "set_reporting":
                Crashes.setReporting(app, n != 0);
                return 0;
            // bitmask of pending crash/ANR/MemoryRunaway diagnostics from the previous run (once per process)
            case "crash_pending":
                return Crashes.pendingCrashMask(app);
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
            // Comma's look as the prefs last said it (n 1 on, 0 off), kept so the next run's first frame is made in it
            case "set_comma_look": {
                android.content.SharedPreferences prefs = app.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE);
                if (prefs.getBoolean(COMMA_LOOK_KEY, false) != (n != 0)) prefs.edit().putBoolean(COMMA_LOOK_KEY, n != 0).apply();
                return 1;
            }
            // Comma's look kept: 1 on, 0 off or none kept
            case "comma_look":
                return app.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE).getBoolean(COMMA_LOOK_KEY, false) ? 1 : 0;
            // the workspace last in view, kept for frame-0 cold-start pre-subscription (Reports.saveLastWorkspace)
            case "set_last_workspace":
                saveLastWorkspace(app, a);
                return 1;
            // the active list filter/grouping last in view, kept for frame-0 cold-start pre-subscription
            case "set_last_list_query":
                saveLastListQuery(app, a);
                return 1;
            // what a hang summary says of the system (reports.pion's hang_summary_metric_params), as Apple's host
            // says it: the API level for its major version (35, 36: rising with each release, previews included),
            // Battery Saver as Low Power Mode (2 on, 1 off, 0 not known), and the thermal state
            case "os_major":
                return android.os.Build.VERSION.SDK_INT;
            case "low_power":
                return lowPowerSaid(app);
            case "thermal_status":
                return thermalStatusSaid(app);
            default:
                return 0;
        }
    }

    /** Battery Saver as {@code low_power} answers it: 2 on, 1 off, 0 not known. */
    private static int lowPowerSaid(android.content.Context c) {
        try {
            android.os.PowerManager pm =
                (android.os.PowerManager) c.getSystemService(android.content.Context.POWER_SERVICE);
            if (pm == null) return 0;
            return pm.isPowerSaveMode() ? 2 : 1;
        } catch (Throwable t) {
            return 0;
        }
    }

    /**
     * The thermal state as {@code thermal_status} answers it: 1 more than
     * {@code android.os.PowerManager.THERMAL_STATUS_*} (1 none .. 7 shutdown), 0 not known (before Android 10).
     */
    private static int thermalStatusSaid(android.content.Context c) {
        if (android.os.Build.VERSION.SDK_INT < 29) return 0;
        try {
            android.os.PowerManager pm =
                (android.os.PowerManager) c.getSystemService(android.content.Context.POWER_SERVICE);
            if (pm == null) return 0;
            int st = pm.getCurrentThermalStatus();
            return st >= 0 && st <= 6 ? st + 1 : 0;
        } catch (Throwable t) {
            return 0;
        }
    }
}
