package dev.mbui;

import android.Manifest;
import android.app.Activity;
import android.app.Application;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

/**
 * Watched-chat live notification controller (Phase 1 Android): bridges Pion UI ({@code watch.state},
 * {@code watch.set}, {@code watch.texts} via {@code dev.invar.Natives} and {@code native:watch.state} via
 * {@code dev.invar.Native.post}), persists only the target coordinates (never message bodies/steps), tracks
 * foreground/background transitions across Activity restarts/rotations, and forwards core lifecycle readiness
 * to {@link LiveWatchService}.
 */
final class LiveWatch {
    private LiveWatch() {}

    static final int ID = 11;
    static final String CHANNEL = "live-watch";
    static final String ACTION_START = "dev.mbui.livewatch.START";
    static final String ACTION_STOP = "dev.mbui.livewatch.STOP";
    static final String ACTION_DISMISSED = "dev.mbui.livewatch.DISMISSED";
    static final String EXTRA_GEN = "gen";

    private static final String PREFS = "live_watch";
    private static final String K_STATION = "station";
    private static final String K_SESSION = "session";
    private static final String K_TITLE = "title";
    private static final String K_GEN = "gen";
    private static final String K_TEXTS = "texts";

    private static final Map<String, String> texts = new HashMap<>();
    private static volatile boolean background = false;
    private static volatile long dismissedGen = -1;
    private static volatile long cachedGen = 0;
    private static int startedActivities = 0;

    static Map<String, String> textsCopy() {
        synchronized (texts) {
            return new HashMap<>(texts);
        }
    }

    static String t(String key, String... vars) {
        synchronized (texts) {
            return LiveWatchSnapshot.tr(texts, key, vars);
        }
    }

    static SharedPreferences prefs(Context c) {
        return c.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean canNotify(Context c) {
        if (Build.VERSION.SDK_INT >= 33
                && c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        return nm != null && nm.areNotificationsEnabled();
    }

    static boolean canPostPromoted(Context c) {
        if (Build.VERSION.SDK_INT < 36) return false;
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null) return false;
        try {
            return nm.canPostPromotedNotifications();
        } catch (Throwable ignored) {
            return false;
        }
    }

    static boolean isBackground() {
        return background;
    }

    static boolean isDismissed(long gen) {
        return dismissedGen == gen && gen > 0;
    }

    /** Swipe-dismiss only suppresses updates for the current background stretch; foreground swipes never suppress background cards. */
    static void markDismissed(long gen) {
        if (background && gen > 0 && gen == cachedGen) {
            dismissedGen = gen;
        }
    }

    /** Loads the persisted watch target (null if none is active). */
    static synchronized LiveWatchSnapshot.Target currentTarget(Context c) {
        SharedPreferences p = prefs(c);
        String station = p.getString(K_STATION, "");
        String session = p.getString(K_SESSION, "");
        if (station == null || station.isEmpty() || session == null || session.isEmpty()) return null;
        String title = p.getString(K_TITLE, "");
        long gen = p.getLong(K_GEN, 0);
        cachedGen = gen;
        return new LiveWatchSnapshot.Target(station, session, title, gen);
    }

    static synchronized LiveWatchSnapshot.Target saveTarget(Context c, String station, String session, String title) {
        SharedPreferences p = prefs(c);
        long gen = Math.max(cachedGen, p.getLong(K_GEN, 0)) + 1;
        cachedGen = gen;
        dismissedGen = -1;
        p.edit()
                .putString(K_STATION, station)
                .putString(K_SESSION, session)
                .putString(K_TITLE, title == null ? "" : title)
                .putLong(K_GEN, gen)
                .apply();
        return new LiveWatchSnapshot.Target(station, session, title, gen);
    }

    /** Clears watch target if {@code expectedGen <= 0} or matches current generation. Returns true if cleared. */
    static synchronized boolean clearTarget(Context c, long expectedGen) {
        SharedPreferences p = prefs(c);
        long cur = Math.max(cachedGen, p.getLong(K_GEN, 0));
        if (expectedGen > 0 && cur != expectedGen) return false;
        long nextGen = cur + 1;
        cachedGen = nextGen;
        dismissedGen = -1;
        p.edit()
                .remove(K_STATION)
                .remove(K_SESSION)
                .remove(K_TITLE)
                .putLong(K_GEN, nextGen)
                .apply();
        return true;
    }

    /** Updates localized texts while defensively ignoring untranslated raw i18n keys. */
    static void updateTexts(Context c, JSONObject words) {
        if (words == null) return;
        JSONObject kept = new JSONObject();
        synchronized (texts) {
            for (Iterator<String> it = words.keys(); it.hasNext(); ) {
                String k = it.next();
                String v = words.optString(k, "");
                if (!v.isEmpty() && !v.equals(k) && !v.startsWith("android-misc.liveWatch.")) {
                    texts.put(k, v);
                }
            }
            for (Map.Entry<String, String> e : texts.entrySet()) {
                try {
                    kept.put(e.getKey(), e.getValue());
                } catch (Exception ignored) {
                }
            }
        }
        if (kept.length() > 0) {
            prefs(c).edit().putString(K_TEXTS, kept.toString()).apply();
        }
    }

    private static void restoreTexts(Context c) {
        String raw = prefs(c).getString(K_TEXTS, "");
        if (raw == null || raw.isEmpty()) return;
        try {
            JSONObject words = new JSONObject(raw);
            synchronized (texts) {
                for (Iterator<String> it = words.keys(); it.hasNext(); ) {
                    String k = it.next();
                    if (!texts.containsKey(k)) {
                        String v = words.optString(k, "");
                        if (!v.isEmpty() && !v.equals(k) && !v.startsWith("android-misc.liveWatch.")) {
                            texts.put(k, v);
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
    }

    static JSONObject stateJson(Context c) {
        JSONObject j = new JSONObject();
        try {
            j.put("supported", true);
            j.put("canNotify", canNotify(c));
            j.put("promoted", canPostPromoted(c));
            LiveWatchSnapshot.Target target = currentTarget(c);
            if (target != null && target.valid()) {
                JSONObject w = new JSONObject();
                w.put("station", target.station);
                w.put("session", target.session);
                w.put("title", target.title);
                j.put("watch", w);
            } else {
                j.put("watch", JSONObject.NULL);
            }
        } catch (Exception e) {
            Host.log("livewatch: stateJson: " + e);
        }
        return j;
    }

    static void tellState(Context c) {
        try {
            Native.post("native:watch.state", stateJson(c).toString());
        } catch (Throwable ignored) {
        }
    }

    /** Called by {@link StillfailApp} once initial {@link CoreHost#startAlone} finishes so active watches subscribe. */
    static void coreStarted(Context c) {
        LiveWatchService.onCoreStarted();
    }

    /** Starts or updates {@link LiveWatchService} from an active foreground UI context. */
    static boolean startInForeground(Context c, LiveWatchSnapshot.Target target) {
        if (target == null || !target.valid()) return false;
        if (!canNotify(c)) return false;
        try {
            Intent i = new Intent(c, LiveWatchService.class)
                    .setAction(ACTION_START)
                    .putExtra(EXTRA_GEN, target.gen);
            c.startForegroundService(i);
            return true;
        } catch (Throwable e) {
            Host.log("livewatch: startForegroundService failed: " + e);
            return false;
        }
    }

    static void stopNow(Context c, long expectedGen) {
        if (!clearTarget(c, expectedGen)) return;
        LiveWatchService.stopRunning();
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(ID);
        tellState(c);
    }

    /** Installs native bridges and Activity foreground/background lifecycle tracking once at Application startup. */
    static void install(Application app) {
        Context c = app.getApplicationContext();
        restoreTexts(c);
        LiveWatchSnapshot.Target initial = currentTarget(c);
        if (initial != null) cachedGen = initial.gen;

        Natives.put("watch.state", (params, reply) -> reply.ok(stateJson(c).toString()));

        Natives.put("watch.texts", (params, reply) -> {
            try {
                updateTexts(c, new JSONObject(params));
                LiveWatchService.onTextsUpdated();
                reply.ok("{}");
                tellState(c);
            } catch (Exception e) {
                reply.fail(String.valueOf(e));
            }
        });

        Natives.put("watch.set", (params, reply) -> {
            try {
                JSONObject p = new JSONObject(params);
                if (p.optBoolean("clear", false)) {
                    stopNow(c, -1);
                    reply.ok(stateJson(c).toString());
                    return;
                }
                JSONObject words = p.optJSONObject("texts");
                if (words != null) updateTexts(c, words);
                String station = p.optString("station", "");
                String session = p.optString("session", "");
                String title = p.optString("title", "");
                if (station.isEmpty() || session.isEmpty()) {
                    reply.fail("missing station or session");
                    return;
                }
                if (!canNotify(c)) {
                    reply.fail("notifications_denied");
                    return;
                }
                LiveWatchSnapshot.Target target = saveTarget(c, station, session, title);
                if (!startInForeground(c, target)) {
                    clearTarget(c, target.gen);
                    reply.fail("service_start_failed");
                    return;
                }
                tellState(c);
                reply.ok(stateJson(c).toString());
            } catch (Exception e) {
                reply.fail(String.valueOf(e));
            }
        });

        app.registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
            @Override
            public void onActivityStarted(Activity a) {
                boolean wasBg = startedActivities == 0;
                startedActivities++;
                if (wasBg && !a.isChangingConfigurations()) {
                    background = false;
                    dismissedGen = -1;
                    LiveWatchSnapshot.Target target = currentTarget(c);
                    if (target != null && target.valid()) {
                        if (LiveWatchService.isRunning()) {
                            LiveWatchService.onEnterForeground();
                        } else if (canNotify(c)) {
                            // Recover service cleanly from foreground after process restart.
                            startInForeground(c, target);
                        }
                    }
                }
            }

            @Override
            public void onActivityResumed(Activity a) {
                tellState(c);
                LiveWatchService.ensureSubscribed();
            }

            @Override
            public void onActivityStopped(Activity a) {
                startedActivities = Math.max(0, startedActivities - 1);
                if (startedActivities == 0 && !a.isChangingConfigurations()) {
                    background = true;
                    // Clear any foreground swipe dismissal so entering background always displays the live card.
                    dismissedGen = -1;
                    // Never call startForegroundService from onStop: only update the already-running service in-process.
                    LiveWatchService.onEnterBackground();
                }
            }

            @Override public void onActivityCreated(Activity a, Bundle b) {}
            @Override public void onActivityPaused(Activity a) {}
            @Override public void onActivitySaveInstanceState(Activity a, Bundle out) {}
            @Override public void onActivityDestroyed(Activity a) {}
        });
    }

    /** Non-exported BroadcastReceiver for notification "停止关注" action and swipe-dismiss callback. */
    public static final class ActionReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            String action = intent.getAction();
            long gen = intent.getLongExtra(EXTRA_GEN, -1);
            Context app = context.getApplicationContext();
            if (ACTION_STOP.equals(action)) {
                Host.log("livewatch: stop tapped gen=" + gen);
                stopNow(app, gen);
            } else if (ACTION_DISMISSED.equals(action)) {
                Host.log("livewatch: card dismissed gen=" + gen + " bg=" + background);
                markDismissed(gen);
            }
        }
    }
}
