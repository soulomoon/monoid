package dev.mbui;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * Pure data model and projection logic for Android's watched-chat live notification ({@link LiveWatch},
 * {@link LiveWatchService}). Depends only on {@code org.json} so it can be verified standalone on the JVM.
 *
 * <p>All authorization, workspace membership, live-activity lookup, and fail-closed {@code notify.preview} / muted
 * redaction happen inside the core's {@code chatWatch} topic (which is marked {@code unseen: true} so background
 * updates are never withheld while no page is in view). This class formats the compact {@link WatchSnap} into the
 * Android notification card + lock-screen {@code publicVersion}.
 */
final class LiveWatchSnapshot {
    private LiveWatchSnapshot() {}

    /** Persisted target coordinates (never message bodies, steps, or secrets). */
    static final class Target {
        final String station;
        final String session;
        final String title;
        final long gen;

        Target(String station, String session, String title, long gen) {
            this.station = nonNull(station);
            this.session = nonNull(session);
            this.title = nonNull(title);
            this.gen = gen;
        }

        boolean valid() {
            return !station.isEmpty() && !session.isEmpty();
        }

        String workspace() {
            int slash = station.indexOf('/');
            return slash > 0 ? station.substring(0, slash) : "";
        }

        String stationId() {
            int slash = station.indexOf('/');
            return slash > 0 && slash + 1 < station.length() ? station.substring(slash + 1) : station;
        }

        /** Relative in-app deep-link path matching {@code Notices.OPENS} and {@code open_notice}. */
        String opensPath() {
            String ws = workspace();
            String st = stationId();
            if (ws.isEmpty() || st.isEmpty() || session.isEmpty()) return "";
            return "/o/" + encSeg(ws) + "/" + encSeg(st) + "/" + encSeg(session);
        }
    }

    /** Compact snapshot decoded from the core's {@code chatWatch {station, session}} topic. */
    static final class WatchSnap {
        static final WatchSnap PENDING = new WatchSnap(
                false, true, true, false, "", "", "", "", "", "", false, 0, 0, "", "");

        final boolean arrived;
        final boolean authorized;
        final boolean exists;
        final boolean preview;
        final String title;
        final String state;
        final String tone;
        final String stateText;
        final String activity;
        final String lastText;
        final boolean lastMine;
        final long lastSeq;
        final long sinceMs;
        final String offline;
        final String reconnecting;

        WatchSnap(boolean arrived, boolean authorized, boolean exists, boolean preview,
                  String title, String state, String tone, String stateText, String activity,
                  String lastText, boolean lastMine, long lastSeq, long sinceMs,
                  String offline, String reconnecting) {
            this.arrived = arrived;
            this.authorized = authorized;
            this.exists = exists;
            this.preview = preview;
            this.title = nonNull(title);
            this.state = nonNull(state);
            this.tone = nonNull(tone);
            this.stateText = nonNull(stateText);
            this.activity = nonNull(activity);
            this.lastText = nonNull(lastText);
            this.lastMine = lastMine;
            this.lastSeq = lastSeq;
            this.sinceMs = sinceMs;
            this.offline = nonNull(offline);
            this.reconnecting = nonNull(reconnecting);
        }

        boolean isRunning() {
            return "run".equals(state) || "busy".equals(tone);
        }

        boolean isWaiting() {
            return "block".equals(state) || "wait".equals(tone);
        }

        boolean isFailed() {
            return "failed".equals(state) || "alert".equals(tone);
        }

        boolean isDone() {
            return "done".equals(tone);
        }

        static WatchSnap parse(Object value) {
            if (!(value instanceof JSONObject)) {
                return PENDING;
            }
            JSONObject o = (JSONObject) value;
            return new WatchSnap(
                    true,
                    o.optBoolean("authorized", false),
                    o.optBoolean("exists", false),
                    o.optBoolean("preview", false),
                    o.optString("title", ""),
                    o.optString("state", ""),
                    o.optString("tone", ""),
                    o.optString("stateText", ""),
                    o.optString("activity", ""),
                    o.optString("lastText", ""),
                    o.optBoolean("lastMine", false),
                    o.optLong("lastSeq", 0),
                    o.optLong("since", 0),
                    o.optString("offline", ""),
                    o.optString("reconnecting", ""));
        }
    }

    /** Computed notification card ready for {@link LiveWatchService}. */
    static final class CardModel {
        final String title;
        final String body;
        final String bigText;
        final String shortChip;
        final String publicTitle;
        final String publicBody;
        final boolean promotable;
        final long chronometerSinceMs;
        final String opensPath;

        CardModel(String title, String body, String bigText, String shortChip,
                  String publicTitle, String publicBody, boolean promotable,
                  long chronometerSinceMs, String opensPath) {
            this.title = nonNull(title);
            this.body = nonNull(body);
            this.bigText = nonNull(bigText);
            this.shortChip = nonNull(shortChip);
            this.publicTitle = nonNull(publicTitle);
            this.publicBody = nonNull(publicBody);
            this.promotable = promotable;
            this.chronometerSinceMs = chronometerSinceMs;
            this.opensPath = nonNull(opensPath);
        }

        boolean sameContent(CardModel other) {
            if (other == null) return false;
            return promotable == other.promotable
                    && chronometerSinceMs == other.chronometerSinceMs
                    && title.equals(other.title)
                    && body.equals(other.body)
                    && bigText.equals(other.bigText)
                    && shortChip.equals(other.shortChip)
                    && publicTitle.equals(other.publicTitle)
                    && publicBody.equals(other.publicBody)
                    && opensPath.equals(other.opensPath);
        }
    }

    static CardModel build(Target target, WatchSnap snap, long fallbackSinceMs,
                           long baselineSeq, boolean background, Map<String, String> texts) {
        String privateTitle = tr(texts, "android-misc.liveWatch.privateTitle");
        String privateBody = tr(texts, "android-misc.liveWatch.privateBody");
        String opensPath = target.opensPath();

        if (!snap.arrived) {
            String connecting = tr(texts, "android-misc.liveWatch.connecting");
            return new CardModel(
                    privateTitle, connecting, connecting, "",
                    privateTitle, connecting, false, 0, opensPath);
        }

        boolean allowPreview = snap.preview;
        String displayTitle = allowPreview
                ? firstNonEmpty(snap.title, target.title, privateTitle)
                : privateTitle;

        if (!background) {
            String fgBody = tr(texts, "android-misc.liveWatch.foreground");
            return new CardModel(
                    displayTitle, fgBody, fgBody, "",
                    privateTitle, privateBody, false, 0, opensPath);
        }

        boolean hasNewMessage = snap.lastSeq > baselineSeq && !snap.lastMine;
        long sinceMs = snap.sinceMs > 0 ? snap.sinceMs : fallbackSinceMs;

        // Station offline or reconnecting takes precedence so stale agent state is never misrepresented as live.
        if (!snap.offline.isEmpty() || !snap.reconnecting.isEmpty()) {
            String netText = allowPreview
                    ? firstNonEmpty(snap.reconnecting, snap.offline, tr(texts, "android-misc.liveWatch.connecting"))
                    : tr(texts, "android-misc.liveWatch.connecting");
            return new CardModel(
                    displayTitle, netText, netText, "",
                    privateTitle, tr(texts, "android-misc.liveWatch.connecting"), false, 0, opensPath);
        }

        if (snap.isFailed()) {
            String body = allowPreview
                    ? firstNonEmpty(snap.stateText, tr(texts, "android-misc.liveWatch.failedHidden"))
                    : tr(texts, "android-misc.liveWatch.failedHidden");
            return new CardModel(
                    displayTitle,
                    clip(body, 120),
                    clip(body, 320),
                    clipChip(tr(texts, "android-misc.liveWatch.chip.fail")),
                    privateTitle,
                    tr(texts, "android-misc.liveWatch.failedHidden"),
                    true,
                    0,
                    opensPath);
        }

        if (snap.isWaiting()) {
            String body = allowPreview
                    ? firstNonEmpty(snap.stateText, tr(texts, "android-misc.liveWatch.waitingHidden"))
                    : tr(texts, "android-misc.liveWatch.waitingHidden");
            return new CardModel(
                    displayTitle,
                    clip(body, 120),
                    clip(body, 320),
                    clipChip(tr(texts, "android-misc.liveWatch.chip.wait")),
                    privateTitle,
                    tr(texts, "android-misc.liveWatch.waitingHidden"),
                    true,
                    0,
                    opensPath);
        }

        if (snap.isRunning()) {
            String rawStep = allowPreview
                    ? firstNonEmpty(snap.activity, snap.stateText, tr(texts, "android-misc.liveWatch.working"))
                    : tr(texts, "android-misc.liveWatch.working");
            return new CardModel(
                    displayTitle,
                    clip(rawStep, 120),
                    clip(rawStep, 320),
                    clipChip(tr(texts, "android-misc.liveWatch.chip.run")),
                    privateTitle,
                    tr(texts, "android-misc.liveWatch.working"),
                    true,
                    sinceMs,
                    opensPath);
        }

        if (hasNewMessage) {
            String body = allowPreview && !snap.lastText.isEmpty()
                    ? tr(texts, "android-misc.liveWatch.newMessage", "text", clip(snap.lastText, 120))
                    : tr(texts, "android-misc.liveWatch.newMessageHidden");
            String big = allowPreview && !snap.lastText.isEmpty()
                    ? tr(texts, "android-misc.liveWatch.newMessage", "text", clip(snap.lastText, 320))
                    : tr(texts, "android-misc.liveWatch.newMessageHidden");
            return new CardModel(
                    displayTitle,
                    body,
                    big,
                    clipChip(tr(texts, "android-misc.liveWatch.chip.new")),
                    privateTitle,
                    tr(texts, "android-misc.liveWatch.newMessageHidden"),
                    false,
                    0,
                    opensPath);
        }

        if (snap.isDone()) {
            String body = allowPreview
                    ? firstNonEmpty(snap.stateText, snap.lastText, tr(texts, "android-misc.liveWatch.doneHidden"))
                    : tr(texts, "android-misc.liveWatch.doneHidden");
            return new CardModel(
                    displayTitle,
                    clip(body, 120),
                    clip(body, 320),
                    clipChip(tr(texts, "android-misc.liveWatch.chip.done")),
                    privateTitle,
                    tr(texts, "android-misc.liveWatch.doneHidden"),
                    false,
                    0,
                    opensPath);
        }

        String idle = allowPreview
                ? firstNonEmpty(snap.stateText, snap.lastText, tr(texts, "android-misc.liveWatch.idle"))
                : tr(texts, "android-misc.liveWatch.idle");
        return new CardModel(
                displayTitle,
                clip(idle, 120),
                clip(idle, 320),
                "",
                privateTitle,
                tr(texts, "android-misc.liveWatch.idle"),
                false,
                0,
                opensPath);
    }

    static String tr(Map<String, String> texts, String key, String... vars) {
        String s = texts != null ? texts.get(key) : null;
        if (s == null || s.isEmpty()) s = fallbackText(key);
        for (int i = 0; i + 1 < vars.length; i += 2) {
            s = s.replace("{" + vars[i] + "}", vars[i + 1]);
        }
        return s;
    }

    private static String fallbackText(String key) {
        switch (key) {
            case "android-misc.liveWatch.channel": return "Live notification";
            case "android-misc.liveWatch.stop": return "Stop";
            case "android-misc.liveWatch.foreground": return "Live notification enabled · shows automatically in background";
            case "android-misc.liveWatch.connecting": return "Syncing chat status…";
            case "android-misc.liveWatch.working": return "Working…";
            case "android-misc.liveWatch.idle": return "No new activity";
            case "android-misc.liveWatch.privateTitle": return "Live chat";
            case "android-misc.liveWatch.privateBody": return "New chat activity";
            case "android-misc.liveWatch.chip.run": return "Working";
            case "android-misc.liveWatch.chip.wait": return "Action";
            case "android-misc.liveWatch.chip.fail": return "Failed";
            case "android-misc.liveWatch.chip.new": return "New";
            case "android-misc.liveWatch.chip.done": return "Done";
            case "android-misc.liveWatch.newMessage": return "New: {text}";
            case "android-misc.liveWatch.newMessageHidden": return "New message received";
            case "android-misc.liveWatch.waitingHidden": return "Needs your input";
            case "android-misc.liveWatch.failedHidden": return "Something went wrong";
            case "android-misc.liveWatch.doneHidden": return "Done";
            default: return "";
        }
    }

    static String clip(String s, int maxCodePoints) {
        if (s == null) return "";
        String cleaned = s.replace('\r', ' ').replace('\n', ' ').trim();
        if (cleaned.codePointCount(0, cleaned.length()) <= maxCodePoints) return cleaned;
        int end = cleaned.offsetByCodePoints(0, Math.max(1, maxCodePoints - 1));
        return cleaned.substring(0, end) + "…";
    }

    /** Android 16 status-bar chips truncate past ~7 characters; keep concise without trailing ellipsis if possible. */
    static String clipChip(String s) {
        if (s == null) return "";
        String cleaned = s.trim();
        if (cleaned.codePointCount(0, cleaned.length()) <= 7) return cleaned;
        int end = cleaned.offsetByCodePoints(0, 7);
        return cleaned.substring(0, end);
    }

    /** RFC-3986 path segment encoder (matches JS {@code encodeURIComponent}). */
    static String encSeg(String s) {
        if (s == null || s.isEmpty()) return "";
        byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
        StringBuilder out = new StringBuilder(bytes.length);
        for (byte b : bytes) {
            int c = b & 0xFF;
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == '-' || c == '_' || c == '.' || c == '~') {
                out.append((char) c);
            } else {
                out.append('%');
                out.append(Character.toUpperCase(Character.forDigit((c >> 4) & 0xF, 16)));
                out.append(Character.toUpperCase(Character.forDigit(c & 0xF, 16)));
            }
        }
        return out.toString();
    }

    private static String firstNonEmpty(String... values) {
        for (String v : values) {
            if (v != null) {
                String t = v.trim();
                if (!t.isEmpty()) return t;
            }
        }
        return "";
    }

    private static String nonNull(String s) {
        return s == null ? "" : s;
    }
}
