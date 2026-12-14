package dev.mbui;

import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 共享调试's own way to the core (AdbShare.java): its service asks the core and follows the `adbShare` topic while the
 * app is behind, when the app's frames (and so its MoonBit client) have stopped. On the UI's own client
 * (src/host/android_core.c java_send), with ids of its own from 1e9 on, which the app's client never reaches; what the
 * core says to them comes back to {@link #says} instead of the app. Its answers and values on the main thread; a video's
 * parts its player reads past the app ({@link #read}) on the core's.
 */
final class AdbCore {
    private AdbCore() {}

    /** To the core (android_core.c registers it once the core's classes are found); nothing before the core runs. */
    static native void send(String json);

    /**
     * Set by android_core.c once it has registered {@link #send} and its core runs (cleared as the core stops): before
     * then (the process just started, the core's library not loaded yet, or its engine not started) nothing is sent,
     * and the caller is told the core is not running, as it retries (AdbShare.followSwitch) or answers so, instead of
     * the runtime's UnsatisfiedLinkError for a native not yet bound or a call no engine takes.
     */
    static volatile boolean bound;

    private static void sent(String json) {
        if (!bound) throw new IllegalStateException("the core is not running yet");
        send(json);
    }

    /** A call's answer: its `ok`, or the core's error's message (and its code, for one that goes by which it was). */
    interface Answer {
        void ok(Object value);

        void error(String why);

        default void error(String why, String code) {
            error(why);
        }
    }

    /** A topic's whole value as it changes (its deltas applied), or its error. */
    interface Follow {
        void value(Object value);
    }

    private static final AtomicLong next = new AtomicLong(1_000_000_000L);
    private static final ConcurrentHashMap<Long, Answer> calls = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<Long, Topic> topics = new ConcurrentHashMap<>();
    private static final Handler main = new Handler(Looper.getMainLooper());

    private static final class Topic {
        final Follow follow;
        Object value;
        boolean hasValue;

        Topic(Follow follow) {
            this.follow = follow;
        }
    }

    /** `name` asked with `params`; `answer` told on the main thread. */
    static void call(String name, JSONObject params, Answer answer) {
        long id = next.getAndIncrement();
        if (answer != null) calls.put(id, answer);
        try {
            JSONObject m = new JSONObject();
            m.put("id", id);
            m.put("call", name);
            m.put("params", params == null ? new JSONObject() : params);
            sent(m.toString());
        } catch (Throwable e) {
            calls.remove(id);
            if (answer != null) main.post(() -> answer.error(String.valueOf(e)));
        }
    }

    /** `topic` followed until `unfollow` with the id this gives. */
    static long follow(String topic, Follow follow) {
        try {
            return follow(new JSONObject().put("topic", topic), follow);
        } catch (Throwable e) {
            Host.log("adb core: " + e);
            return -1;
        }
    }

    /** Parameterized `subscribe` query (e.g. `{topic, station, session}`) followed until `unfollow`. */
    static long follow(JSONObject subscribe, Follow follow) {
        long id = next.getAndIncrement();
        topics.put(id, new Topic(follow));
        try {
            JSONObject m = new JSONObject();
            m.put("id", id);
            m.put("subscribe", subscribe);
            sent(m.toString());
        } catch (Throwable e) {
            topics.remove(id);
            Host.log("adb core: " + e);
            return -1;
        }
        return id;
    }

    static void unfollow(long id) {
        if (topics.remove(id) == null) return;
        try {
            sent(new JSONObject().put("id", id).put("unsubscribe", true).toString());
        } catch (Throwable e) {
            Host.log("adb core: " + e);
        }
    }

    /** A part read for a video's player (Read), its pieces handed on as they come, on the core's thread. */
    private static final class Part {
        final NativeViews.Answers to;
        final double size;

        Part(NativeViews.Answers to, double size) {
            this.to = to;
            this.size = size;
        }
    }

    private static final ConcurrentHashMap<Long, Part> parts = new ConcurrentHashMap<>();

    /**
     * A video's reads past the app (NativeViews.Direct): `how` the call its reader would make (sfbase direct_part:
     * `{call, params, size}`), asked here with each read's offset and length, its bytes handed to the player as they
     * come, on the core's own thread: as the app's own stream_part, none of it waiting on the app's (GL) thread.
     */
    static Runnable read(String how, long offset, int length, NativeViews.Answers to) {
        long id = next.getAndIncrement();
        try {
            JSONObject h = new JSONObject(how);
            JSONObject params = new JSONObject(h.getJSONObject("params").toString());
            params.put("offset", offset);
            params.put("length", length);
            double size = h.optDouble("size", 0);
            parts.put(id, new Part(to, size > 0 ? size : -1));
            JSONObject m = new JSONObject();
            m.put("id", id);
            m.put("call", h.getString("call"));
            m.put("params", params);
            sent(m.toString());
        } catch (Throwable e) {
            parts.remove(id);
            Host.log("adb core: a part not asked: " + e);
            return null;
        }
        return () -> {
            if (parts.remove(id) == null) return;
            try {
                sent(new JSONObject().put("id", id).put("cancel", true).toString());
            } catch (Throwable e) {
                Host.log("adb core: " + e);
            }
        };
    }

    /** What the core said to one of these ids, `bytes` beside it (null: none) (android_core.c, the core's thread). */
    static void says(byte[] json, byte[] bytes) {
        final JSONObject m;
        try {
            m = new JSONObject(new String(json, StandardCharsets.UTF_8));
        } catch (Exception e) {
            Host.log("adb core: an unreadable message: " + e);
            return;
        }
        long id = m.optLong("id", -1);
        Part part = parts.get(id);
        if (part != null) {
            took(id, part, m, bytes);
            return;
        }
        main.post(() -> take(id, m));
    }

    /** A part's piece (a value, its bytes beside it), or its end: how many bytes the whole has, or that it failed. */
    private static void took(long id, Part part, JSONObject m, byte[] bytes) {
        if (m.has("value")) {
            if (bytes != null && bytes.length > 0) part.to.answer(bytes, part.size, true);
            return;
        }
        if (parts.remove(id) == null) return;
        if (m.has("error")) {
            Host.log("adb core: a part failed: " + why(m.opt("error")));
            part.to.answer(new byte[0], -2, false);
            return;
        }
        JSONObject ok = m.optJSONObject("ok");
        double total = ok != null && ok.has("total") ? ok.optDouble("total", part.size) : part.size;
        part.to.answer(new byte[0], total, false);
    }

    private static void take(long id, JSONObject m) {
        Answer a = calls.get(id);
        if (a != null) {
            calls.remove(id);
            if (m.has("error")) a.error(why(m.opt("error")), code(m.opt("error")));
            else a.ok(m.opt("ok"));
            return;
        }
        Topic t = topics.get(id);
        if (t == null) return;
        if (m.has("value")) {
            t.value = m.opt("value");
            t.hasValue = true;
        } else if (m.has("delta")) {
            if (!t.hasValue) return;
            JSONArray ops = m.optJSONArray("delta");
            if (ops != null) for (int i = 0; i < ops.length(); i++) t.value = apply(t.value, ops.optJSONObject(i));
        } else if (m.has("error")) {
            t.value = null;
            t.hasValue = false;
        } else {
            return;
        }
        t.follow.value(t.value);
    }

    private static String why(Object error) {
        if (error instanceof JSONObject) {
            String s = ((JSONObject) error).optString("message", "");
            if (!s.isEmpty()) return s;
        }
        return String.valueOf(error);
    }

    /** The core's error's `code` (error.ts), "" for none. */
    private static String code(Object error) {
        return error instanceof JSONObject ? ((JSONObject) error).optString("code", "") : "";
    }

    /**
     * One of the core's delta ops (client/core-ts delta.ts: set, append, remove at a path) applied to `value`. An append
     * adds an array's items to an array, or a string's end to a string (written back to its holder: a string is not
     * changed in place); anything else is skipped.
     */
    static Object apply(Object value, JSONObject op) {
        if (op == null) return value;
        JSONArray path = op.optJSONArray("path");
        int n = path == null ? 0 : path.length();
        if (n == 0) {
            if (op.has("set")) return op.opt("set");
            if (op.has("append") && value instanceof JSONArray) {
                JSONArray more = op.optJSONArray("append");
                for (int i = 0; more != null && i < more.length(); i++) ((JSONArray) value).put(more.opt(i));
            }
            if (value instanceof String && op.opt("append") instanceof String) return (String) value + (String) op.opt("append");
            return op.has("remove") ? null : value;
        }
        // down to the parent of the path's last step
        Object at = value;
        for (int i = 0; i < n - 1; i++) at = step(at, path.opt(i));
        Object last = path.opt(n - 1);
        try {
            if (op.has("set")) {
                if (at instanceof JSONObject) ((JSONObject) at).put(String.valueOf(last), op.opt("set"));
                else if (at instanceof JSONArray && last instanceof Number) {
                    int idx = ((Number) last).intValue();
                    JSONArray a = (JSONArray) at;
                    if (idx >= 0 && idx < a.length()) a.put(idx, op.opt("set"));
                }
            } else if (op.has("append")) {
                Object arr = step(at, last);
                Object more = op.opt("append");
                if (arr instanceof JSONArray && more instanceof JSONArray) {
                    JSONArray items = (JSONArray) more;
                    for (int i = 0; i < items.length(); i++) ((JSONArray) arr).put(items.opt(i));
                } else if (arr instanceof String && more instanceof String) {
                    String grown = (String) arr + (String) more;
                    if (at instanceof JSONObject) ((JSONObject) at).put(String.valueOf(last), grown);
                    else if (at instanceof JSONArray && last instanceof Number) ((JSONArray) at).put(((Number) last).intValue(), grown);
                }
            } else if (op.has("remove")) {
                if (at instanceof JSONObject) ((JSONObject) at).remove(String.valueOf(last));
                else if (at instanceof JSONArray && last instanceof Number) {
                    int idx = ((Number) last).intValue();
                    JSONArray a = (JSONArray) at;
                    if (idx >= 0 && idx < a.length()) a.remove(idx);
                }
            }
        } catch (Exception e) {
            Host.log("adb core: a delta not applied: " + e);
        }
        return value;
    }

    private static Object step(Object at, Object key) {
        if (at instanceof JSONObject) return ((JSONObject) at).opt(String.valueOf(key));
        if (at instanceof JSONArray && key instanceof Number) return ((JSONArray) at).opt(((Number) key).intValue());
        return null;
    }
}
