package com.hankun.paylist;

import android.app.Notification;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.text.TextUtils;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.net.ssl.HttpsURLConnection;

/**
 * Listens for incoming transfer notifications from K PLUS (Kasikornbank) and
 * optional KBank Live alerts in LINE. Parses incoming Baht credits locally,
 * persists pending events for HanKun WebView, and optionally forwards them to
 * the user's own free Supabase table in the background so the live website
 * updates automatically even while the app is closed.
 */
public class KPlusNotificationListener extends NotificationListenerService {

    public interface LiveCallback {
        void onTransferDetected(String eventJson);
    }

    public static final String KPLUS_PKG = "com.kasikorn.retail.mbanking.wap";
    public static final String LINE_PKG = "jp.naver.line.android";

    private static final String PREF_NAME = "hankun_kplus_store";
    private static final String KEY_PENDING = "pending_events";
    private static final String KEY_SEEN = "seen_ids";
    private static final String KEY_RAW_LOG = "raw_log";
    private static final String KEY_CLOUD_CFG = "cloud_config";
    private static final String KEY_CLOUD_STATUS = "last_cloud_status";

    private static final int MAX_PENDING = 50;
    private static final int MAX_SEEN = 120;
    private static final int MAX_RAW_LOG = 15;

    private static final Object STORE_LOCK = new Object();
    private static final ExecutorService CLOUD_EXEC = Executors.newSingleThreadExecutor();
    private static volatile LiveCallback liveCallback;

    private static final Pattern LINE_KBANK_HINT = Pattern.compile(
        "(kbank|k\\s*plus|k-plus|กสิกร|line\\s*bk)",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern OUTGOING_PATTERN = Pattern.compile(
        "(เงินออก|โอนเงินออก|โอนออก|โอนสำเร็จ|จ่ายเงิน|ชำระเงิน|ชำระบิล|จ่ายบิล|หักบัญชี|ถอนเงิน|ซื้อสินค้า|รหัส\\s*OTP|\\bOTP\\b|รหัสผ่าน|transferred\\s+out|paid\\b|debited|withdrawn|payment\\s+successful|sent\\s+to|outgoing)",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern STRONG_INCOMING_PATTERN = Pattern.compile(
        "(เงินเข้า|รับโอน|ได้รับเงิน|credited|received)",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern INCOMING_PATTERN = Pattern.compile(
        "(เงินเข้า|รับโอน|ได้รับเงิน|เข้าบัญชี|ยอดเข้า|ฝากเงิน|เงินฝากเข้า|received|credited|incoming|deposit)",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern AMOUNT_SUFFIX_PATTERN = Pattern.compile(
        "(?:^|[^\\d.])(\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)\\s*(?:บาท|บ\\.|THB|฿)",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern AMOUNT_PREFIX_PATTERN = Pattern.compile(
        "(?:THB|฿|จำนวน|ยอดเงิน|เงินเข้า|รับโอน|received|credited)\\s*[:+]?\\s*(\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern SENDER_PATTERN = Pattern.compile(
        "(?:จาก|from)\\s+([^\\n•|()]{2,40})",
        Pattern.CASE_INSENSITIVE
    );

    private static final Pattern SUPABASE_URL_PATTERN = Pattern.compile(
        "^https://[a-zA-Z0-9-]+\\.supabase\\.co$"
    );

    private static final Pattern ROOM_CODE_PATTERN = Pattern.compile(
        "^[a-zA-Z0-9_-]{3,40}$"
    );

    public static void setLiveCallback(LiveCallback callback) {
        liveCallback = callback;
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null || sbn.isOngoing()) return;

        String pkg = sbn.getPackageName();
        if (!KPLUS_PKG.equals(pkg) && !LINE_PKG.equals(pkg)) {
            return;
        }

        Notification notif = sbn.getNotification();
        if (notif == null) return;
        if ((notif.flags & Notification.FLAG_GROUP_SUMMARY) != 0) return;

        Bundle extras = notif.extras;
        if (extras == null) return;

        String title = safeCharSeq(extras.getCharSequence(Notification.EXTRA_TITLE));
        String body = extractNotificationBody(extras);
        String combined = (title.isEmpty() ? "" : title + " ") + body;
        combined = combined.trim();
        if (combined.isEmpty()) return;

        // For LINE, only inspect notifications explicitly from KBank Live / K PLUS / LINE BK
        if (LINE_PKG.equals(pkg) && !LINE_KBANK_HINT.matcher(combined).find()) {
            return;
        }

        long postTime = sbn.getPostTime() > 0 ? sbn.getPostTime() : System.currentTimeMillis();
        String source = KPLUS_PKG.equals(pkg) ? "kplus" : "line";

        JSONObject parsed = parseIncoming(title, body, source, postTime);
        recordRawLog(this, source, title, body, postTime, parsed != null);

        if (parsed == null) return;

        String eventId = parsed.optString("eventId", "");
        if (eventId.isEmpty()) return;

        boolean added = storePendingIfNew(this, parsed, eventId);
        if (!added) return;

        String jsonStr = parsed.toString();
        LiveCallback cb = liveCallback;
        if (cb != null) {
            cb.onTransferDetected(jsonStr);
        }

        pushToCloudAsync(getApplicationContext(), parsed);
    }

    private static String extractNotificationBody(Bundle extras) {
        StringBuilder sb = new StringBuilder();
        String big = safeCharSeq(extras.getCharSequence(Notification.EXTRA_BIG_TEXT));
        String text = safeCharSeq(extras.getCharSequence(Notification.EXTRA_TEXT));
        String sub = safeCharSeq(extras.getCharSequence(Notification.EXTRA_SUB_TEXT));

        if (!big.isEmpty()) {
            sb.append(big);
        } else if (!text.isEmpty()) {
            sb.append(text);
        }

        CharSequence[] lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
        if (lines != null && lines.length > 0) {
            for (CharSequence line : lines) {
                String ls = safeCharSeq(line);
                if (!ls.isEmpty() && sb.indexOf(ls) < 0) {
                    if (sb.length() > 0) sb.append(' ');
                    sb.append(ls);
                }
            }
        }

        if (!sub.isEmpty() && sb.indexOf(sub) < 0) {
            if (sb.length() > 0) sb.append(' ');
            sb.append(sub);
        }
        return sb.toString().trim();
    }

    private static String safeCharSeq(CharSequence cs) {
        return cs == null ? "" : cs.toString().trim();
    }

    private static JSONObject parseIncoming(String title, String body, String source, long postTimeMs) {
        String combined = ((title.isEmpty() ? "" : title + " ") + body).trim();
        if (combined.isEmpty()) return null;

        if (OUTGOING_PATTERN.matcher(combined).find() && !STRONG_INCOMING_PATTERN.matcher(combined).find()) {
            return null;
        }
        if (!INCOMING_PATTERN.matcher(combined).find()) {
            return null;
        }

        Double amount = extractAmount(combined);
        if (amount == null || amount <= 0.0 || amount > 10000000.0) {
            return null;
        }

        double rounded = Math.round(amount * 100.0) / 100.0;
        String senderHint = "";
        Matcher sm = SENDER_PATTERN.matcher(combined);
        if (sm.find()) {
            senderHint = sm.group(1).trim();
        }

        long bucket = postTimeMs / 15000L;
        String keyInput = source + "|" + String.format(Locale.US, "%.2f", rounded) + "|" + combined + "|" + bucket;
        String eventId = "kp_" + sha256Short(keyInput);

        try {
            JSONObject obj = new JSONObject();
            obj.put("eventId", eventId);
            obj.put("amount", rounded);
            obj.put("source", source);
            obj.put("senderHint", senderHint);
            obj.put("rawText", combined.length() > 240 ? combined.substring(0, 240) : combined);
            obj.put("receivedAt", toIsoUtc(postTimeMs));
            return obj;
        } catch (Exception e) {
            return null;
        }
    }

    private static Double extractAmount(String text) {
        Matcher m1 = AMOUNT_SUFFIX_PATTERN.matcher(text);
        if (m1.find()) {
            Double v = parsePositiveDouble(m1.group(1));
            if (v != null) return v;
        }
        Matcher m2 = AMOUNT_PREFIX_PATTERN.matcher(text);
        if (m2.find()) {
            Double v = parsePositiveDouble(m2.group(1));
            if (v != null) return v;
        }
        return null;
    }

    private static Double parsePositiveDouble(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            double v = Double.parseDouble(raw.replace(",", ""));
            if (Double.isFinite(v) && v > 0.0 && v <= 10000000.0) {
                return v;
            }
        } catch (NumberFormatException ignored) {
        }
        return null;
    }

    private static String sha256Short(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(16);
            for (int i = 0; i < 8 && i < digest.length; i++) {
                hex.append(String.format(Locale.US, "%02x", digest[i] & 0xff));
            }
            return hex.toString();
        } catch (Exception e) {
            return Integer.toHexString(input.hashCode());
        }
    }

    private static String toIsoUtc(long epochMs) {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date(epochMs));
    }

    // ---- SharedPreferences persistence helpers (called by Listener & MainActivity) ----

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
    }

    private static boolean storePendingIfNew(Context ctx, JSONObject event, String eventId) {
        synchronized (STORE_LOCK) {
            SharedPreferences p = prefs(ctx);
            JSONArray seen = parseJsonArray(p.getString(KEY_SEEN, "[]"));
            for (int i = 0; i < seen.length(); i++) {
                if (eventId.equals(seen.optString(i))) {
                    return false;
                }
            }

            JSONArray nextSeen = new JSONArray();
            nextSeen.put(eventId);
            for (int i = 0; i < seen.length() && nextSeen.length() < MAX_SEEN; i++) {
                nextSeen.put(seen.optString(i));
            }

            JSONArray pending = parseJsonArray(p.getString(KEY_PENDING, "[]"));
            JSONArray nextPending = new JSONArray();
            nextPending.put(event);
            for (int i = 0; i < pending.length() && nextPending.length() < MAX_PENDING; i++) {
                JSONObject item = pending.optJSONObject(i);
                if (item != null && !eventId.equals(item.optString("eventId"))) {
                    nextPending.put(item);
                }
            }

            p.edit()
                .putString(KEY_SEEN, nextSeen.toString())
                .putString(KEY_PENDING, nextPending.toString())
                .apply();
            return true;
        }
    }

    private static void recordRawLog(Context ctx, String source, String title, String body, long timeMs, boolean accepted) {
        synchronized (STORE_LOCK) {
            try {
                SharedPreferences p = prefs(ctx);
                JSONArray log = parseJsonArray(p.getString(KEY_RAW_LOG, "[]"));
                JSONObject row = new JSONObject();
                row.put("source", source);
                row.put("title", title.length() > 80 ? title.substring(0, 80) : title);
                row.put("body", body.length() > 180 ? body.substring(0, 180) : body);
                row.put("accepted", accepted);
                row.put("at", toIsoUtc(timeMs));

                JSONArray next = new JSONArray();
                next.put(row);
                for (int i = 0; i < log.length() && next.length() < MAX_RAW_LOG; i++) {
                    JSONObject prev = log.optJSONObject(i);
                    if (prev != null) next.put(prev);
                }
                p.edit().putString(KEY_RAW_LOG, next.toString()).apply();
            } catch (Exception ignored) {
            }
        }
    }

    private static JSONArray parseJsonArray(String raw) {
        if (raw == null || raw.isEmpty()) return new JSONArray();
        try {
            return new JSONArray(raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    public static boolean isNotificationAccessEnabled(Context ctx) {
        if (ctx == null) return false;
        try {
            String flat = Settings.Secure.getString(ctx.getContentResolver(), "enabled_notification_listeners");
            if (TextUtils.isEmpty(flat)) return false;
            ComponentName expected = new ComponentName(ctx.getPackageName(), KPlusNotificationListener.class.getName());
            String[] names = flat.split(":");
            for (String name : names) {
                ComponentName cn = ComponentName.unflattenFromString(name);
                if (cn != null && expected.equals(cn)) {
                    return true;
                }
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    public static String getPendingTransfersJson(Context ctx) {
        synchronized (STORE_LOCK) {
            return prefs(ctx).getString(KEY_PENDING, "[]");
        }
    }

    public static boolean ackTransfer(Context ctx, String eventId) {
        if (eventId == null || eventId.isEmpty()) return false;
        synchronized (STORE_LOCK) {
            SharedPreferences p = prefs(ctx);
            JSONArray pending = parseJsonArray(p.getString(KEY_PENDING, "[]"));
            JSONArray next = new JSONArray();
            for (int i = 0; i < pending.length(); i++) {
                JSONObject item = pending.optJSONObject(i);
                if (item != null && !eventId.equals(item.optString("eventId"))) {
                    next.put(item);
                }
            }
            p.edit().putString(KEY_PENDING, next.toString()).apply();
            return true;
        }
    }

    public static boolean clearPendingTransfers(Context ctx) {
        synchronized (STORE_LOCK) {
            prefs(ctx).edit().putString(KEY_PENDING, "[]").apply();
            return true;
        }
    }

    public static String getRecentLogJson(Context ctx) {
        synchronized (STORE_LOCK) {
            return prefs(ctx).getString(KEY_RAW_LOG, "[]");
        }
    }

    public static String getLastCloudStatusJson(Context ctx) {
        synchronized (STORE_LOCK) {
            return prefs(ctx).getString(KEY_CLOUD_STATUS, "{}");
        }
    }

    public static boolean saveCloudConfig(Context ctx, String jsonStr) {
        synchronized (STORE_LOCK) {
            try {
                if (jsonStr == null || jsonStr.trim().isEmpty()) {
                    prefs(ctx).edit().remove(KEY_CLOUD_CFG).apply();
                    return true;
                }
                JSONObject in = new JSONObject(jsonStr);
                boolean enabled = in.optBoolean("enabled", false);
                String url = in.optString("supabaseUrl", "").trim().replaceAll("/+$", "");
                String key = in.optString("anonKey", "").trim();
                String room = in.optString("roomCode", "").trim();
                String secret = in.optString("syncSecret", "").trim();

                JSONObject clean = new JSONObject();
                clean.put("enabled", enabled && isValidCloudParams(url, key, room, secret));
                clean.put("supabaseUrl", url);
                clean.put("anonKey", key);
                clean.put("roomCode", room);
                clean.put("syncSecret", secret);

                prefs(ctx).edit().putString(KEY_CLOUD_CFG, clean.toString()).apply();
                return true;
            } catch (Exception e) {
                return false;
            }
        }
    }

    public static String getCloudConfig(Context ctx) {
        synchronized (STORE_LOCK) {
            return prefs(ctx).getString(KEY_CLOUD_CFG, "{}");
        }
    }

    private static boolean isValidCloudParams(String url, String key, String room, String secret) {
        return SUPABASE_URL_PATTERN.matcher(url).matches()
            && key.length() >= 20
            && ROOM_CODE_PATTERN.matcher(room).matches()
            && secret.length() >= 6;
    }

    private static void saveCloudStatus(Context ctx, boolean ok, int code, String msg) {
        synchronized (STORE_LOCK) {
            try {
                JSONObject st = new JSONObject();
                st.put("ok", ok);
                st.put("code", code);
                st.put("message", msg != null ? msg : "");
                st.put("at", toIsoUtc(System.currentTimeMillis()));
                prefs(ctx).edit().putString(KEY_CLOUD_STATUS, st.toString()).apply();
            } catch (Exception ignored) {
            }
        }
    }

    public static void pushToCloudAsync(final Context ctx, final JSONObject event) {
        final String cfgRaw = getCloudConfig(ctx);
        if (cfgRaw == null || cfgRaw.length() < 10) return;

        CLOUD_EXEC.execute(new Runnable() {
            @Override
            public void run() {
                HttpsURLConnection conn = null;
                try {
                    JSONObject cfg = new JSONObject(cfgRaw);
                    if (!cfg.optBoolean("enabled", false)) return;

                    String urlStr = cfg.optString("supabaseUrl", "").trim().replaceAll("/+$", "");
                    String key = cfg.optString("anonKey", "").trim();
                    String room = cfg.optString("roomCode", "").trim();
                    String secret = cfg.optString("syncSecret", "").trim();
                    if (!isValidCloudParams(urlStr, key, room, secret)) return;

                    JSONObject payload = new JSONObject();
                    payload.put("room_code", room);
                    payload.put("sync_secret", secret);
                    payload.put("event_id", event.optString("eventId", ""));
                    payload.put("amount", event.optDouble("amount", 0.0));
                    payload.put("source", event.optString("source", "kplus"));
                    payload.put("sender_hint", event.optString("senderHint", ""));
                    payload.put("raw_text", event.optString("rawText", ""));
                    payload.put("received_at", event.optString("receivedAt", toIsoUtc(System.currentTimeMillis())));

                    byte[] bodyBytes = payload.toString().getBytes(StandardCharsets.UTF_8);
                    URL url = new URL(urlStr + "/rest/v1/hankun_transfers?on_conflict=room_code,event_id");
                    conn = (HttpsURLConnection) url.openConnection();
                    conn.setRequestMethod("POST");
                    conn.setConnectTimeout(10000);
                    conn.setReadTimeout(10000);
                    conn.setDoOutput(true);
                    conn.setRequestProperty("apikey", key);
                    conn.setRequestProperty("Authorization", "Bearer " + key);
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    conn.setRequestProperty("Prefer", "resolution=ignore-duplicates,return=minimal");
                    conn.setFixedLengthStreamingMode(bodyBytes.length);

                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(bodyBytes);
                        os.flush();
                    }

                    int code = conn.getResponseCode();
                    if (code >= 200 && code < 300) {
                        saveCloudStatus(ctx, true, code, "ส่งยอดขึ้นเว็บสำเร็จ");
                    } else {
                        String err = readStreamShort(conn.getErrorStream());
                        saveCloudStatus(ctx, false, code, "HTTP " + code + (err.isEmpty() ? "" : ": " + err));
                    }
                } catch (Exception e) {
                    saveCloudStatus(ctx, false, 0, e.getMessage() != null ? e.getMessage() : "เชื่อมต่อคลาวด์ไม่สำเร็จ");
                } finally {
                    if (conn != null) {
                        conn.disconnect();
                    }
                }
            }
        });
    }

    private static String readStreamShort(InputStream is) {
        if (is == null) return "";
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null && sb.length() < 160) {
                sb.append(line);
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }
}
