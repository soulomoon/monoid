package dev.mbui;

/**
 * Pure-Java classification of Android {@code ApplicationExitInfo} reasons into the bitmask returned by
 * {@link Crashes#pendingCrashMask} and read by {@code report_crash_pending} in {@code reports.pion}.
 * Holds no {@code android.*} imports so {@code pion/app/android/test/CrashBitsTest.java} runs directly on a plain JVM;
 * its numbers are the platform's own constants, fixed API.
 */
final class CrashBits {
    private CrashBits() {}

    // ApplicationExitInfo.REASON_*
    static final int REASON_UNKNOWN = 0;
    static final int REASON_EXIT_SELF = 1;
    static final int REASON_SIGNALED = 2;
    static final int REASON_LOW_MEMORY = 3;
    static final int REASON_CRASH = 4;
    static final int REASON_CRASH_NATIVE = 5;
    static final int REASON_ANR = 6;
    static final int REASON_INITIALIZATION_FAILURE = 7;
    static final int REASON_PERMISSION_CHANGE = 8;
    static final int REASON_EXCESSIVE_RESOURCE_USAGE = 9;
    static final int REASON_USER_REQUESTED = 10;
    static final int REASON_USER_STOPPED = 11;
    static final int REASON_DEPENDENCY_DIED = 12;
    static final int REASON_OTHER = 13;
    static final int REASON_FREEZER = 14; // API 33
    static final int REASON_PACKAGE_STATE_CHANGE = 15; // API 34
    static final int REASON_PACKAGE_UPDATED = 16; // API 34

    // ActivityManager.RunningAppProcessInfo.IMPORTANCE_*
    static final int IMPORTANCE_FOREGROUND = 100;
    static final int IMPORTANCE_VISIBLE = 200;

    // Bitmask returned by Crashes.pendingCrashMask and read by report_crash_pending in reports.pion.
    static final int PENDING_CRASH = 1;
    static final int PENDING_ANR = 2;
    static final int PENDING_MEMORY = 4;
    static final int PENDING_JAVA_CRASH = 16;
    static final int PENDING_NATIVE_CRASH = 32;

    /**
     * Killed by the system for a reason the person sees as a crash while the app is on screen (killed in the
     * background is how Android works). Must match IMPORTANCE_FOREGROUND (100) or IMPORTANCE_VISIBLE (200) explicitly
     * rather than {@code <= IMPORTANCE_VISIBLE}, because IMPORTANCE_FOREGROUND_SERVICE (125) lies between them and
     * would misreport OEM background kills while a foreground service such as AdbShareService keeps the process alive
     * off-screen.
     */
    static boolean killedInSight(int reason, int importance) {
        if (importance != IMPORTANCE_FOREGROUND && importance != IMPORTANCE_VISIBLE) return false;
        switch (reason) {
            case REASON_LOW_MEMORY:
            case REASON_SIGNALED:
            case REASON_EXCESSIVE_RESOURCE_USAGE:
            case REASON_INITIALIZATION_FAILURE:
            case REASON_DEPENDENCY_DIED:
            case REASON_OTHER:
                return true;
            default:
                return false;
        }
    }

    /**
     * Pending failure bits contributed by one {@code ApplicationExitInfo} entry, ORed across all exits since the last
     * scan by {@code Crashes.pendingCrashMask}.
     */
    static int pendingCrashBits(int reason, int importance) {
        if (reason == REASON_CRASH) {
            return PENDING_CRASH | PENDING_JAVA_CRASH;
        }
        if (reason == REASON_CRASH_NATIVE) {
            return PENDING_CRASH | PENDING_NATIVE_CRASH;
        }
        if (reason == REASON_ANR) {
            return PENDING_ANR;
        }
        if (killedInSight(reason, importance)) {
            if (reason == REASON_LOW_MEMORY || reason == REASON_EXCESSIVE_RESOURCE_USAGE) {
                return PENDING_MEMORY;
            }
            return PENDING_CRASH;
        }
        return 0;
    }
}
