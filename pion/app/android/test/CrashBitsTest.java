package dev.mbui;

/**
 * Plain-JVM unit test for {@link CrashBits} (compiled and run directly with {@code javac} + {@code java}, never into
 * the APK): verifies every pending-crash bitmask constant, Java/native crash distinction, ANR, foreground OOM vs
 * background reclaim (including IMPORTANCE_FOREGROUND_SERVICE = 125), killed-in-sight and normal exits.
 */
public final class CrashBitsTest {
    private static int failed;

    private static void expect(String what, int got, int want) {
        if (got != want) {
            System.err.println("FAIL " + what + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    private static void expectBool(String what, boolean got, boolean want) {
        if (got != want) {
            System.err.println("FAIL " + what + ": " + got + " (expected " + want + ")");
            failed++;
        }
    }

    public static void main(String[] args) {
        // pending crash bitmask constants shared with reports.pion's report_crash_pending
        expect("PENDING_CRASH", CrashBits.PENDING_CRASH, 1);
        expect("PENDING_ANR", CrashBits.PENDING_ANR, 2);
        expect("PENDING_MEMORY", CrashBits.PENDING_MEMORY, 4);
        expect("PENDING_JAVA_CRASH", CrashBits.PENDING_JAVA_CRASH, 16);
        expect("PENDING_NATIVE_CRASH", CrashBits.PENDING_NATIVE_CRASH, 32);

        // Java crash vs native crash vs both (regardless of importance)
        expect("pending Java crash fg", CrashBits.pendingCrashBits(CrashBits.REASON_CRASH, 100), 17);
        expect("pending Java crash bg", CrashBits.pendingCrashBits(CrashBits.REASON_CRASH, 400), 17);
        expect("pending native crash fg", CrashBits.pendingCrashBits(CrashBits.REASON_CRASH_NATIVE, 100), 33);
        expect("pending native crash bg", CrashBits.pendingCrashBits(CrashBits.REASON_CRASH_NATIVE, 400), 33);
        int both = CrashBits.pendingCrashBits(CrashBits.REASON_CRASH, 100)
                | CrashBits.pendingCrashBits(CrashBits.REASON_CRASH_NATIVE, 100);
        expect("pending Java and native combined", both, 49);
        int all = both
                | CrashBits.pendingCrashBits(CrashBits.REASON_ANR, 100)
                | CrashBits.pendingCrashBits(CrashBits.REASON_LOW_MEMORY, 100);
        expect("pending Java, native, ANR and OOM combined", all, 55);

        // ANR (regardless of importance)
        expect("pending ANR fg", CrashBits.pendingCrashBits(CrashBits.REASON_ANR, 100), 2);
        expect("pending ANR bg", CrashBits.pendingCrashBits(CrashBits.REASON_ANR, 400), 2);

        // foreground OOM / excessive resource usage vs background reclaim (including foreground service 125)
        for (int r : new int[] {CrashBits.REASON_LOW_MEMORY, CrashBits.REASON_EXCESSIVE_RESOURCE_USAGE}) {
            expectBool("killedInSight memory " + r + " fg", CrashBits.killedInSight(r, 100), true);
            expectBool("killedInSight memory " + r + " visible", CrashBits.killedInSight(r, 200), true);
            expect("pending memory reason " + r + " fg", CrashBits.pendingCrashBits(r, 100), 4);
            expect("pending memory reason " + r + " visible", CrashBits.pendingCrashBits(r, 200), 4);
            for (int imp : new int[] {125, 230, 300, 400, 1000}) {
                expectBool("killedInSight memory " + r + " bg " + imp, CrashBits.killedInSight(r, imp), false);
                expect("pending memory reason " + r + " bg " + imp, CrashBits.pendingCrashBits(r, imp), 0);
            }
        }

        // other killed-in-sight reasons report generic crash bit (1) without Java/native qualifier
        for (int r : new int[] {
                CrashBits.REASON_SIGNALED,
                CrashBits.REASON_INITIALIZATION_FAILURE,
                CrashBits.REASON_DEPENDENCY_DIED,
                CrashBits.REASON_OTHER
        }) {
            expectBool("killedInSight " + r + " fg", CrashBits.killedInSight(r, 100), true);
            expectBool("killedInSight " + r + " visible", CrashBits.killedInSight(r, 200), true);
            expect("pending killed-in-sight " + r + " fg", CrashBits.pendingCrashBits(r, 100), 1);
            expect("pending killed-in-sight " + r + " visible", CrashBits.pendingCrashBits(r, 200), 1);
            for (int imp : new int[] {125, 230, 300, 400}) {
                expectBool("killedInSight " + r + " bg " + imp, CrashBits.killedInSight(r, imp), false);
                expect("pending killed-in-sight " + r + " bg " + imp, CrashBits.pendingCrashBits(r, imp), 0);
            }
        }

        // normal / unknown / future exits produce 0
        for (int r : new int[] {
                CrashBits.REASON_UNKNOWN,
                CrashBits.REASON_EXIT_SELF,
                CrashBits.REASON_PERMISSION_CHANGE,
                CrashBits.REASON_USER_REQUESTED,
                CrashBits.REASON_USER_STOPPED,
                CrashBits.REASON_FREEZER,
                CrashBits.REASON_PACKAGE_STATE_CHANGE,
                CrashBits.REASON_PACKAGE_UPDATED,
                17,
                -1
        }) {
            expectBool("killedInSight non-crash " + r + " fg", CrashBits.killedInSight(r, 100), false);
            expect("pending non-crash " + r + " fg", CrashBits.pendingCrashBits(r, 100), 0);
            expect("pending non-crash " + r + " bg", CrashBits.pendingCrashBits(r, 400), 0);
        }

        if (failed > 0) {
            System.err.println("CrashBitsTest: " + failed + " failed");
            System.exit(1);
        }
        System.out.println("CrashBitsTest: OK");
    }
}
