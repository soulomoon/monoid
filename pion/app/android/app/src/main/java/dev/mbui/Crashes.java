package dev.mbui;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.SharedPreferences;

import java.io.File;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** Local failure markers for Cloud Trace. The core receives only a bit per failure class. */
final class Crashes {
    private Crashes() {}

    private static final String DIR = "crashes";
    /** Where the last report left off in the system's record (its timestamp, ms). */
    private static final String SINCE = "crashes.since";
    /** How far back the first start with this looks: the crashes from before it are what we want to see first. */
    private static final long LOOK_BACK = 7L * 24 * 3600 * 1000;
    /** Whether usage statistics and error reports go out from this device: yes until turned off; this device's only. */
    private static final String REPORTING = "telemetry";
    /** Persisted marker set when MemoryWatch detects a MemoryRunaway, cleared when reported via crash_pending. */
    private static final String MEMORY_RUNAWAY_PENDING = "crashes.memory_runaway_pending";
    /** Ensures pendingCrashMask returns non-zero at most once per process. */
    private static final java.util.concurrent.atomic.AtomicBoolean crashPendingRead = new java.util.concurrent.atomic.AtomicBoolean(false);

    private static final ThreadPoolExecutor telemetryExecutor = new ThreadPoolExecutor(
            1, 1, 0L, TimeUnit.MILLISECONDS, new ArrayBlockingQueue<>(128),
            new ThreadFactory() {
                @Override
                public Thread newThread(Runnable r) {
                    Thread t = new Thread(() -> {
                        try {
                            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
                        } catch (RuntimeException ignored) {
                        }
                        r.run();
                    }, "stillfail-telemetry");
                    t.setDaemon(true);
                    t.setPriority(Thread.MIN_PRIORITY);
                    return t;
                }
            },
            new ThreadPoolExecutor.DiscardPolicy());

    static void runTelemetry(Runnable r) {
        telemetryExecutor.execute(r);
    }

    private static volatile Boolean cachedReporting;

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("stillfail", Context.MODE_PRIVATE);
    }

    /** Keeps a Java crash marker in the app's files before the system's handler ends the process. */
    static void install(Context context) {
        Thread.UncaughtExceptionHandler before = Thread.getDefaultUncaughtExceptionHandler();
        if (!(before instanceof Keeper)) {
            Thread.setDefaultUncaughtExceptionHandler(new Keeper(new File(context.getFilesDir(), DIR), before));
        }
        Context app = context.getApplicationContext();
        runTelemetry(() -> reporting(app));
    }

    private static final class Keeper implements Thread.UncaughtExceptionHandler {
        final File dir;
        final Thread.UncaughtExceptionHandler next;

        Keeper(File dir, Thread.UncaughtExceptionHandler next) {
            this.dir = dir;
            this.next = next;
        }

        @Override
        public void uncaughtException(Thread thread, Throwable e) {
            try {
                dir.mkdirs();
                if (!Boolean.FALSE.equals(cachedReporting)) {
                    // One marker is enough. No stack, message or thread name needs to survive.
                    new File(dir, "java-crash").createNewFile();
                }
            } catch (Throwable ignored) {
            }
            if (next != null) next.uncaughtException(thread, e);
        }
    }

    /** Remember crossing the native heap limit until the next launch. */
    static void memoryRunaway(Context context) {
        if (reporting(context)) {
            prefs(context).edit().putBoolean(MEMORY_RUNAWAY_PENDING, true).apply();
        }
    }

    /**
     * Failure classes since the previous scan. Only the core sends them, subject to its reporting switch.
     * bit 0 (1) = crash / native crash, bit 1 (2) = ANR / watchdog hang, bit 2 (4) = MemoryRunaway / OOM kill;
     * bits 4 (16) and 5 (32) qualify bit 0 as Java and/or native crashes.
     */
    static int pendingCrashMask(Context context) {
        if (!reporting(context)) return 0;
        if (!crashPendingRead.compareAndSet(false, true)) return 0;
        int mask = 0;
        SharedPreferences p = prefs(context);
        if (p.getBoolean(MEMORY_RUNAWAY_PENDING, false)) {
            mask |= CrashBits.PENDING_MEMORY;
            p.edit().remove(MEMORY_RUNAWAY_PENDING).apply();
        }
        long now = System.currentTimeMillis();
        long since = p.getLong(SINCE, now - LOOK_BACK);
        File dir = new File(context.getFilesDir(), DIR);
        File[] files = dir.listFiles();
        if (files != null) {
            for (File f : files) {
                String n = f.getName();
                if (n.equals("java-crash")) {
                    if (f.lastModified() > since) mask |= CrashBits.PENDING_CRASH | CrashBits.PENDING_JAVA_CRASH;
                    f.delete();
                    continue;
                }
                // Older releases kept timestamped crash records.
                if (!n.endsWith(".json")) continue;
                try {
                    long at = Long.parseLong(n.substring(0, n.length() - 5));
                    if (at > since) {
                        mask |= CrashBits.PENDING_CRASH | CrashBits.PENDING_JAVA_CRASH;
                    }
                    f.delete();
                } catch (NumberFormatException ignored) {
                    // Leave unrelated files untouched.
                }
            }
        }
        try {
            ActivityManager am = context.getSystemService(ActivityManager.class);
            if (am != null) {
                List<ApplicationExitInfo> exits = am.getHistoricalProcessExitReasons(context.getPackageName(), 0, 0);
                for (ApplicationExitInfo exit : exits) {
                    if (exit.getTimestamp() <= since) continue;
                    mask |= CrashBits.pendingCrashBits(exit.getReason(), exit.getImportance());
                }
            }
        } catch (Exception ignored) {
        }
        p.edit().putLong(SINCE, now).apply();
        return mask;
    }

    static boolean reporting(Context context) {
        Boolean v = cachedReporting;
        if (v != null) return v;
        boolean on = prefs(context).getBoolean(REPORTING, true);
        cachedReporting = on;
        return on;
    }

    /** Turned on or off on this device (the settings' 「发送使用统计和错误报告」: src/sfapp/settings/home.mbt). */
    static void setReporting(Context context, boolean on) {
        cachedReporting = on;
        prefs(context).edit().putBoolean(REPORTING, on).remove(MEMORY_RUNAWAY_PENDING)
                .putLong(SINCE, System.currentTimeMillis()).apply();
    }
}
