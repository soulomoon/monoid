package dev.mbui;

import android.content.Context;
import android.os.Debug;

/** Mark excessive native memory once per process for the next launch. */
final class MemoryWatch {
    private MemoryWatch() {}

    /** The native heap past which the app reports. */
    private static final long LIMIT = 1536L * 1024 * 1024;
    private static final long EVERY_MS = 30_000L;
    private static volatile boolean started;

    static void start(Context context) {
        if (started) return;
        started = true;
        Context app = context.getApplicationContext();
        Thread t = new Thread(() -> {
            try {
                while (Debug.getNativeHeapAllocatedSize() < LIMIT) Thread.sleep(EVERY_MS);
                Crashes.memoryRunaway(app);
            } catch (Throwable ignored) {
            }
        }, "stillfail-memory");
        t.setDaemon(true);
        t.setPriority(Thread.MIN_PRIORITY);
        t.start();
    }
}
