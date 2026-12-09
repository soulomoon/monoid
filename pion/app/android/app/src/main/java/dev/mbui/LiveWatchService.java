package dev.mbui;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;

import org.json.JSONObject;

/**
 * Foreground service maintaining a live notification card for the user's watched chat ({@link LiveWatch}).
 * Starts only from foreground UI actions (avoiding Android 12–16 background FGS start restrictions), subscribes
 * to the single {@code chatWatch {station, session}} topic (marked {@code unseen: true} in the core so background
 * updates are never withheld while no page is in view), holds a silent minimal indicator while the app is visible,
 * and upgrades the same notification ID in-place to an Android 16 promoted Live Update (or expandable card on
 * Android 11–15) once the app enters the background.
 */
public final class LiveWatchService extends Service {
    /** still.fail accent color (matching AdbShare). */
    private static final int ACCENT = 0xFFE5704A;
    /** Coalescing window for rapid live-step updates (bounded so continuous work never starves). */
    private static final long COALESCE_MS = 1_500L;

    private static volatile LiveWatchService active;

    private final Handler main = new Handler(Looper.getMainLooper());
    private LiveWatchSnapshot.Target target;
    private LiveWatchSnapshot.WatchSnap snap = LiveWatchSnapshot.WatchSnap.PENDING;
    private long subWatch = -1;

    private long baselineSeq = 0;
    private boolean baselineSet = false;
    private long runningFallbackSince = 0;
    private LiveWatchSnapshot.CardModel lastPosted;
    private long lastPostElapsed = 0;
    private boolean postScheduled = false;

    private final Runnable flushPost = () -> {
        postScheduled = false;
        renderNow(false);
    };

    static boolean isRunning() {
        return active != null;
    }

    static void onEnterForeground() {
        LiveWatchService s = active;
        if (s == null) return;
        s.main.post(() -> {
            if (active != s || s.target == null) return;
            if (s.snap.arrived && s.snap.exists) {
                s.baselineSeq = Math.max(s.baselineSeq, s.snap.lastSeq);
                s.baselineSet = true;
            }
            s.renderImmediate(false);
        });
    }

    static void onEnterBackground() {
        LiveWatchService s = active;
        if (s == null) return;
        s.main.post(() -> {
            if (active != s || s.target == null) return;
            if (s.snap.arrived && s.snap.exists) {
                s.baselineSeq = Math.max(s.baselineSeq, s.snap.lastSeq);
                s.baselineSet = true;
            }
            // Force posting on foreground -> background transition even if the foreground card was swiped away.
            s.renderImmediate(true);
        });
    }

    static void onTextsUpdated() {
        LiveWatchService s = active;
        if (s == null) return;
        s.main.post(() -> {
            if (active != s || s.target == null) return;
            s.ensureChannel();
            s.renderImmediate(false);
        });
    }

    /** Called when the core starts (or restarts): drops any stale handle and re-subscribes immediately. */
    static void onCoreStarted() {
        LiveWatchService s = active;
        if (s == null) return;
        s.main.post(() -> {
            if (active != s || s.target == null) return;
            s.unsubscribe();
            if (AdbCore.bound) s.subscribeWatch();
        });
    }

    static void ensureSubscribed() {
        LiveWatchService s = active;
        if (s == null) return;
        s.main.post(() -> {
            if (active != s || s.target == null) return;
            if (s.subWatch < 0 && AdbCore.bound) s.subscribeWatch();
        });
    }

    static void stopRunning() {
        LiveWatchService s = active;
        if (s == null) return;
        s.main.post(() -> {
            if (active == s) s.stopSelf();
        });
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannel();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        LiveWatchSnapshot.Target next = LiveWatch.currentTarget(this);
        if (next == null || !next.valid() || !LiveWatch.canNotify(this)) {
            // If started via startForegroundService, we must still satisfy startForeground before stopping.
            Notification placeholder = buildNotification(
                    new LiveWatchSnapshot.CardModel(
                            LiveWatch.t("android-misc.liveWatch.privateTitle"),
                            LiveWatch.t("android-misc.liveWatch.connecting"),
                            LiveWatch.t("android-misc.liveWatch.connecting"),
                            "",
                            LiveWatch.t("android-misc.liveWatch.privateTitle"),
                            LiveWatch.t("android-misc.liveWatch.connecting"),
                            false, 0, ""),
                    0);
            promoteForeground(placeholder);
            stopSelf();
            return START_NOT_STICKY;
        }

        boolean changedTarget = target == null || target.gen != next.gen;
        active = this;
        if (changedTarget) {
            unsubscribe();
            target = next;
            snap = LiveWatchSnapshot.WatchSnap.PENDING;
            baselineSeq = 0;
            baselineSet = false;
            runningFallbackSince = 0;
            lastPosted = null;
        }

        LiveWatchSnapshot.CardModel initial = computeModel();
        promoteForeground(buildNotification(initial, target.gen));
        lastPosted = initial;
        lastPostElapsed = SystemClock.elapsedRealtime();

        if (changedTarget || subWatch < 0) {
            if (AdbCore.bound) subscribeWatch();
        }
        return START_NOT_STICKY;
    }

    private void promoteForeground(Notification n) {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(LiveWatch.ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(LiveWatch.ID, n);
        }
    }

    private void ensureChannel() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        // Android 16 Live Updates require channel importance != IMPORTANCE_MIN; use silent IMPORTANCE_DEFAULT.
        NotificationChannel ch = new NotificationChannel(
                LiveWatch.CHANNEL,
                LiveWatch.t("android-misc.liveWatch.channel"),
                NotificationManager.IMPORTANCE_DEFAULT);
        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    private void subscribeWatch() {
        final LiveWatchSnapshot.Target t = target;
        if (t == null || !AdbCore.bound) return;
        try {
            JSONObject q = new JSONObject()
                    .put("topic", "chatWatch")
                    .put("station", t.station)
                    .put("session", t.session);
            subWatch = AdbCore.follow(q, v -> {
                if (target == null || target.gen != t.gen) return;
                onWatchChanged(t, LiveWatchSnapshot.WatchSnap.parse(v));
            });
        } catch (Exception e) {
            Host.log("livewatch: follow chatWatch failed: " + e);
            subWatch = -1;
        }
    }

    private void onWatchChanged(LiveWatchSnapshot.Target t, LiveWatchSnapshot.WatchSnap next) {
        if (!next.arrived) {
            // Transient topic error (AdbCore delivers null): keep current state without wiping the watch.
            return;
        }
        if (!next.authorized) {
            Host.log("livewatch: chatWatch unauthorized (sign-out or workspace removed), stopping");
            LiveWatch.stopNow(this, t.gen);
            return;
        }
        if (!next.exists) {
            Host.log("livewatch: watched chat archived or gone, stopping");
            LiveWatch.stopNow(this, t.gen);
            return;
        }

        LiveWatchSnapshot.WatchSnap prev = snap;
        snap = next;

        if (!baselineSet || !LiveWatch.isBackground()) {
            baselineSet = true;
            baselineSeq = Math.max(baselineSeq, next.lastSeq);
        }
        if (next.isRunning()) {
            if (runningFallbackSince == 0) runningFallbackSince = System.currentTimeMillis();
        } else {
            runningFallbackSince = 0;
        }

        boolean urgent = !prev.arrived
                || prev.preview != next.preview
                || !prev.state.equals(next.state)
                || !prev.tone.equals(next.tone)
                || (next.lastSeq > prev.lastSeq && !next.lastMine)
                || !prev.offline.equals(next.offline)
                || !prev.reconnecting.equals(next.reconnecting);
        if (urgent) renderImmediate(false);
        else renderCoalesced();
    }

    private void unsubscribe() {
        main.removeCallbacks(flushPost);
        postScheduled = false;
        if (subWatch >= 0) {
            AdbCore.unfollow(subWatch);
            subWatch = -1;
        }
    }

    private LiveWatchSnapshot.CardModel computeModel() {
        return LiveWatchSnapshot.build(
                target, snap, runningFallbackSince, baselineSeq,
                LiveWatch.isBackground(), LiveWatch.textsCopy());
    }

    private void renderImmediate(boolean force) {
        main.removeCallbacks(flushPost);
        postScheduled = false;
        renderNow(force);
    }

    /** Coalesces rapid updates with a fixed deadline so continuous tool calls emit at least every ~1.5s. */
    private void renderCoalesced() {
        long elapsed = SystemClock.elapsedRealtime() - lastPostElapsed;
        if (elapsed >= COALESCE_MS) {
            renderImmediate(false);
            return;
        }
        if (!postScheduled) {
            postScheduled = true;
            main.postDelayed(flushPost, Math.max(50L, COALESCE_MS - elapsed));
        }
    }

    private void renderNow(boolean force) {
        LiveWatchSnapshot.Target t = target;
        if (t == null) return;
        if (LiveWatch.isBackground() && LiveWatch.isDismissed(t.gen)) return;
        LiveWatchSnapshot.CardModel model = computeModel();
        if (!force && model.sameContent(lastPosted)) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        nm.notify(LiveWatch.ID, buildNotification(model, t.gen));
        lastPosted = model;
        lastPostElapsed = SystemClock.elapsedRealtime();
    }

    private Notification buildNotification(LiveWatchSnapshot.CardModel model, long gen) {
        Context c = getApplicationContext();

        Intent openIntent = new Intent(c, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (!model.opensPath.isEmpty()) openIntent.putExtra(Notices.OPENS, model.opensPath);
        PendingIntent openPi = PendingIntent.getActivity(
                c, LiveWatch.ID, openIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        Intent stopIntent = new Intent(c, LiveWatch.ActionReceiver.class)
                .setAction(LiveWatch.ACTION_STOP)
                .putExtra(LiveWatch.EXTRA_GEN, gen);
        PendingIntent stopPi = PendingIntent.getBroadcast(
                c, LiveWatch.ID + 1, stopIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        Intent dismissIntent = new Intent(c, LiveWatch.ActionReceiver.class)
                .setAction(LiveWatch.ACTION_DISMISSED)
                .putExtra(LiveWatch.EXTRA_GEN, gen);
        PendingIntent dismissPi = PendingIntent.getBroadcast(
                c, LiveWatch.ID + 2, dismissIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        Notification publicVersion = new Notification.Builder(c, LiveWatch.CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setColor(ACCENT)
                .setContentTitle(model.publicTitle)
                .setContentText(model.publicBody)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .build();

        Notification.Builder b = new Notification.Builder(c, LiveWatch.CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setColor(ACCENT)
                .setContentTitle(model.title)
                .setContentText(model.body)
                .setStyle(new Notification.BigTextStyle().bigText(model.bigText))
                .setContentIntent(openPi)
                .setDeleteIntent(dismissPi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_STATUS)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setPublicVersion(publicVersion)
                .addAction(new Notification.Action.Builder(
                        null, LiveWatch.t("android-misc.liveWatch.stop"), stopPi).build());

        if (Build.VERSION.SDK_INT >= 31) {
            b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }

        if (model.chronometerSinceMs > 0) {
            b.setShowWhen(true)
                    .setWhen(model.chronometerSinceMs)
                    .setUsesChronometer(true);
        } else {
            b.setShowWhen(false)
                    .setUsesChronometer(false);
        }

        // Android 16 (API 36.0 & 36.1) Live Updates promotion:
        // Use the extra key directly so compileSdk 36 builds cleanly and 36.0 never hits NoSuchMethodError
        // on 36.1's Notification.Builder.setRequestPromotedOngoing().
        if (Build.VERSION.SDK_INT >= 36 && model.promotable) {
            b.getExtras().putBoolean("android.requestPromotedOngoing", true);
            if (!model.shortChip.isEmpty()) {
                b.setShortCriticalText(model.shortChip);
            }
        }
        return b.build();
    }

    @Override
    public void onDestroy() {
        if (active == this) active = null;
        unsubscribe();
        super.onDestroy();
    }
}
