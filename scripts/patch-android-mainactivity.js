#!/usr/bin/env node
/**
 * Capacitor post-sync hook (`capacitor:sync:after`):
 * 1. Generates/patches MainActivity.java with:
 *    - Seamless native splash screen lifecycle (`androidx.core.splashscreen.SplashScreen` +
 *      in-Activity DecorView overlay held until WebView UI signals ready)
 *    - WebView media autoplay (`setMediaPlaybackRequiresUserGesture(false)`)
 *    - Native `@JavascriptInterface` (`MasroufiNative`) on Capacitor's WebView:
 *      * Splash screen dismissal bridge (`hideSplashScreen()`)
 *      * Floating YouTube mini-window Dialog blocking external App Links redirection
 *      * Real-time local ALG Poste SMS listener bridge (runtime permissions, pending queue sync,
 *        background notification actions sync, deep-link intent handoff, and simulator trigger)
 * 2. Generates native Android ALG Poste SMS classes under `dz.masroufi.app`:
 *    - AlgPosteSmsParser.java (strict sender check + local Regex parser + dedup hash)
 *    - AlgPosteSmsStore.java (SharedPreferences persistence for pending_sms_transactions,
 *      60-second deduplication history, background actions, and open intent handoff)
 *    - AlgPosteNotifier.java (interactive Android notifications with DEBIT/CREDIT action buttons)
 *    - AlgPosteSmsReceiver.java (BroadcastReceiver for Telephony.SMS_RECEIVED)
 *    - AlgPosteNotificationActionReceiver.java (BroadcastReceiver for background actions:
 *      سحب للجيب 💵 and تجاهل without opening the app)
 * 3. Idempotently injects SMS permissions & BroadcastReceiver declarations into AndroidManifest.xml.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const mainActivityPath = process.env.MASROUFI_MAIN_ACTIVITY_PATH
  ? path.resolve(process.env.MASROUFI_MAIN_ACTIVITY_PATH)
  : path.join(
      repoRoot,
      'android',
      'app',
      'src',
      'main',
      'java',
      'dz',
      'masroufi',
      'app',
      'MainActivity.java'
    );

if (!fs.existsSync(mainActivityPath)) {
  // No Android platform generated yet (e.g. web-only sync)
  process.exit(0);
}

const javaDir = path.dirname(mainActivityPath);
const manifestPath = process.env.MASROUFI_MANIFEST_PATH
  ? path.resolve(process.env.MASROUFI_MANIFEST_PATH)
  : path.join(repoRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');

const MARKER = 'MASROUFI_NATIVE_BRIDGE_V4_SPLASH_AND_ALG_POSTE_SMS';

const algPosteSmsParserJava = `package dz.masroufi.app;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.DecimalFormat;
import java.text.DecimalFormatSymbols;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class AlgPosteSmsParser {
    public static final String TYPE_CREDIT = "CREDIT";
    public static final String TYPE_DEBIT = "DEBIT";

    // Exact case-insensitive regex for ALG Poste Credit/Debit notifications (local only, no AI)
    private static final Pattern TX_PATTERN = Pattern.compile(
            "Compte(?:\\\\s+CCP)?\\\\s+(?:est|a\\\\s+[e\\\\u00e9\\\\u00c9]t[e\\\\u00e9\\\\u00c9])\\\\s+(Cr[e\\\\u00e9\\\\u00c9]dit[e\\\\u00e9\\\\u00c9]|D[e\\\\u00e9\\\\u00c9]bit[e\\\\u00e9\\\\u00c9])\\\\s+(?:d['\\\\u2019]un\\\\s+virement\\\\s+)?de\\\\s+[+-]?([\\\\d\\\\s.,]+)\\\\s*(?:DA|DZD)\\\\.?(?:\\\\s*Votre\\\\s+nouveau\\\\s+solde\\\\s+est\\\\s+de\\\\s*:\\\\s*([\\\\d\\\\s.,]+)\\\\s*(?:DA|DZD))?",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE
    );
    private static final Pattern VIREMENT_CREDIT_PATTERN = Pattern.compile(
            "Virement(?:\\\\s+(?:re[c\\\\u00e7\\\\u00c7]u|CCP|de\\\\s+salaire))?\\\\s+de\\\\s+[+-]?([\\\\d\\\\s.,]+)\\\\s*(?:DA|DZD)(?:[\\\\s\\\\S]*?nouveau\\\\s+solde\\\\s+est\\\\s+de\\\\s*:\\\\s*([\\\\d\\\\s.,]+)\\\\s*(?:DA|DZD))?",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE
    );

    private AlgPosteSmsParser() {}

    public static final class ParsedTransaction {
        public final String id;
        public final String type;
        public final double amount;
        public final double newBalance; // < 0 means balance was omitted in SMS
        public final String sender;
        public final String rawBody;
        public final String date;
        public final long timestamp;
        public final String dedupHash;

        public ParsedTransaction(
                String id,
                String type,
                double amount,
                double newBalance,
                String sender,
                String rawBody,
                String date,
                long timestamp,
                String dedupHash
        ) {
            this.id = id;
            this.type = type;
            this.amount = amount;
            this.newBalance = newBalance;
            this.sender = sender;
            this.rawBody = rawBody;
            this.date = date;
            this.timestamp = timestamp;
            this.dedupHash = dedupHash;
        }

        public boolean hasBalance() {
            return !Double.isNaN(newBalance) && newBalance >= 0.0d;
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("id", id);
                obj.put("type", type);
                obj.put("amount", amount);
                if (hasBalance()) {
                    obj.put("newBalance", newBalance);
                } else {
                    obj.put("newBalance", JSONObject.NULL);
                }
                obj.put("sender", sender);
                obj.put("rawBody", rawBody);
                obj.put("date", date);
                obj.put("timestamp", timestamp);
                obj.put("dedupHash", dedupHash);
                obj.put("status", "pending");
            } catch (Throwable ignored) {}
            return obj;
        }

        public static ParsedTransaction fromJson(JSONObject obj) {
            if (obj == null) return null;
            String id = obj.optString("id", "").trim();
            String type = obj.optString("type", "").trim();
            if (id.isEmpty() || (!TYPE_CREDIT.equals(type) && !TYPE_DEBIT.equals(type))) {
                return null;
            }
            double amount = round2(Math.abs(obj.optDouble("amount", 0.0)));
            double rawBal = obj.isNull("newBalance") ? -1.0d : obj.optDouble("newBalance", -1.0d);
            double newBalance = (!Double.isNaN(rawBal) && rawBal >= 0.0d) ? round2(rawBal) : -1.0d;
            if (amount <= 0.0) return null;
            String sender = obj.optString("sender", "ALG Poste");
            String rawBody = obj.optString("rawBody", "");
            long timestamp = obj.optLong("timestamp", System.currentTimeMillis());
            String date = obj.optString("date", formatYmd(timestamp));
            String dedupHash = obj.optString("dedupHash", computeDedupHash(type, amount, newBalance));
            return new ParsedTransaction(id, type, amount, newBalance, sender, rawBody, date, timestamp, dedupHash);
        }
    }

    public static boolean isAlgPosteSender(String sender) {
        if (sender == null) return false;
        return "alg poste".equals(sender.trim().toLowerCase(Locale.ROOT));
    }

    public static ParsedTransaction parse(String sender, String body, long timestampMs) {
        if (!isAlgPosteSender(sender)) return null;
        if (body == null || body.trim().isEmpty()) return null;

        String type;
        double amount;
        double newBalance = -1.0d;

        Matcher m = TX_PATTERN.matcher(body);
        if (m.find()) {
            String kindRaw = m.group(1);
            String amountRaw = m.group(2);
            String balanceRaw = m.group(3);
            if (kindRaw == null || amountRaw == null) return null;

            String kindLower = kindRaw.trim().toLowerCase(Locale.ROOT);
            type = kindLower.startsWith("cr") ? TYPE_CREDIT : TYPE_DEBIT;
            amount = parsePositiveAmount(amountRaw);
            if (balanceRaw != null && !balanceRaw.trim().isEmpty()) {
                double parsedBal = parseBalance(balanceRaw);
                if (!Double.isNaN(parsedBal) && parsedBal >= 0.0d) {
                    newBalance = parsedBal;
                }
            }
        } else {
            Matcher vm = VIREMENT_CREDIT_PATTERN.matcher(body);
            if (!vm.find()) {
                // Silently ignore OTP / verification codes / awareness SMS
                return null;
            }
            String amountRaw = vm.group(1);
            String balanceRaw = vm.group(2);
            if (amountRaw == null) return null;
            type = TYPE_CREDIT;
            amount = parsePositiveAmount(amountRaw);
            if (balanceRaw != null && !balanceRaw.trim().isEmpty()) {
                double parsedBal = parseBalance(balanceRaw);
                if (!Double.isNaN(parsedBal) && parsedBal >= 0.0d) {
                    newBalance = parsedBal;
                }
            }
        }

        if (Double.isNaN(amount) || amount <= 0.0) {
            return null;
        }

        long ts = timestampMs > 0L ? timestampMs : System.currentTimeMillis();
        String id = "sms_" + ts + "_" + UUID.randomUUID().toString().substring(0, 8);
        String date = formatYmd(ts);
        String dedupHash = computeDedupHash(type, amount, newBalance);

        return new ParsedTransaction(
                id,
                type,
                amount,
                newBalance,
                sender.trim(),
                body.trim(),
                date,
                ts,
                dedupHash
        );
    }

    public static double parsePositiveAmount(String raw) {
        double parsed = parseNumberString(raw);
        if (Double.isNaN(parsed)) return Double.NaN;
        return round2(Math.abs(parsed));
    }

    public static double parseBalance(String raw) {
        double parsed = parseNumberString(raw);
        if (Double.isNaN(parsed)) return Double.NaN;
        return round2(parsed);
    }

    private static double parseNumberString(String raw) {
        if (raw == null) return Double.NaN;
        String clean = raw.replaceAll("[\\\\s\\\\u00A0\\\\u202F]+", "").replace("+", "").replace("-", "").trim();
        if (clean.isEmpty()) return Double.NaN;

        int lastComma = clean.lastIndexOf(',');
        int lastDot = clean.lastIndexOf('.');
        if (lastComma >= 0 && lastDot >= 0) {
            if (lastComma > lastDot) {
                clean = clean.replace(".", "").replace(",", ".");
            } else {
                clean = clean.replace(",", "");
            }
        } else if (lastComma >= 0) {
            int digitsAfter = clean.length() - lastComma - 1;
            if (digitsAfter >= 1 && digitsAfter <= 2) {
                clean = clean.replace(",", ".");
            } else {
                clean = clean.replace(",", "");
            }
        }

        try {
            double v = Double.parseDouble(clean);
            if (Double.isNaN(v) || Double.isInfinite(v)) return Double.NaN;
            return v;
        } catch (Throwable e) {
            return Double.NaN;
        }
    }

    public static double round2(double value) {
        return Math.round(value * 100.0d) / 100.0d;
    }

    public static String computeDedupHash(String type, double amount, double newBalance) {
        double normBal = (!Double.isNaN(newBalance) && newBalance >= 0.0d) ? round2(newBalance) : -1.0d;
        String key = String.format(Locale.US, "%s|%.2f|%.2f", type, round2(Math.abs(amount)), normBal);
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(key.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (int i = 0; i < Math.min(12, digest.length); i++) {
                hex.append(String.format(Locale.US, "%02x", digest[i] & 0xff));
            }
            return hex.toString();
        } catch (Throwable e) {
            return key;
        }
    }

    public static String formatYmd(long timestampMs) {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        return sdf.format(new Date(timestampMs));
    }

    public static String formatAmountDzd(double amount) {
        double rounded = round2(amount);
        DecimalFormatSymbols sym = new DecimalFormatSymbols(Locale.FRANCE);
        sym.setGroupingSeparator(' ');
        sym.setDecimalSeparator('.');
        boolean hasFraction = Math.abs(rounded - Math.rint(rounded)) >= 0.005d;
        DecimalFormat df = new DecimalFormat(hasFraction ? "#,##0.00" : "#,##0", sym);
        return df.format(rounded);
    }
}
`;

const algPosteSmsStoreJava = `package dz.masroufi.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;

public final class AlgPosteSmsStore {
    private static final String PREFS_NAME = "masroufi_alg_poste_sms_prefs";
    private static final String KEY_ENABLED = "sms_auto_track_enabled";
    private static final String KEY_PENDING = "pending_sms_transactions";
    private static final String KEY_BG_ACTIONS = "resolved_background_actions";
    private static final String KEY_DEDUP = "dedup_history";
    private static final String KEY_OPEN_INTENT = "pending_open_intent";

    public static final long DEDUP_WINDOW_MS = 60_000L;
    private static final long DEDUP_RETENTION_MS = 10L * 60_000L;
    private static final Object LOCK = new Object();

    private AlgPosteSmsStore() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public static boolean isEnabled(Context ctx) {
        synchronized (LOCK) {
            return prefs(ctx).getBoolean(KEY_ENABLED, false);
        }
    }

    public static void setEnabled(Context ctx, boolean enabled) {
        synchronized (LOCK) {
            prefs(ctx).edit().putBoolean(KEY_ENABLED, enabled).apply();
        }
    }

    /**
     * Checks 60-second deduplication window on (type + amount + newBalance) hash.
     * If not a duplicate, records the hash + timestamp and appends item to pending_sms_transactions.
     * Returns true if stored (new), false if duplicate.
     */
    public static boolean recordIfNotDuplicate(Context ctx, AlgPosteSmsParser.ParsedTransaction tx) {
        if (ctx == null || tx == null) return false;
        synchronized (LOCK) {
            SharedPreferences sp = prefs(ctx);
            long now = tx.timestamp > 0L ? tx.timestamp : System.currentTimeMillis();

            JSONArray dedup = readArray(sp, KEY_DEDUP);
            JSONArray prunedDedup = new JSONArray();
            for (int i = 0; i < dedup.length(); i++) {
                JSONObject item = dedup.optJSONObject(i);
                if (item == null) continue;
                String h = item.optString("hash", "");
                long ts = item.optLong("timestamp", 0L);
                if (Math.abs(now - ts) <= DEDUP_WINDOW_MS && tx.dedupHash.equals(h)) {
                    return false;
                }
                if (Math.abs(System.currentTimeMillis() - ts) <= DEDUP_RETENTION_MS) {
                    prunedDedup.put(item);
                }
            }

            try {
                JSONObject entry = new JSONObject();
                entry.put("hash", tx.dedupHash);
                entry.put("timestamp", now);
                prunedDedup.put(entry);
            } catch (Throwable ignored) {}

            JSONArray pending = readArray(sp, KEY_PENDING);
            pending.put(tx.toJson());

            sp.edit()
                    .putString(KEY_DEDUP, prunedDedup.toString())
                    .putString(KEY_PENDING, pending.toString())
                    .apply();
            return true;
        }
    }

    public static void clearDedupHistory(Context ctx) {
        synchronized (LOCK) {
            prefs(ctx).edit().remove(KEY_DEDUP).apply();
        }
    }

    public static AlgPosteSmsParser.ParsedTransaction findPendingById(Context ctx, String txId) {
        if (ctx == null || txId == null || txId.trim().isEmpty()) return null;
        synchronized (LOCK) {
            JSONArray pending = readArray(prefs(ctx), KEY_PENDING);
            for (int i = 0; i < pending.length(); i++) {
                JSONObject obj = pending.optJSONObject(i);
                if (obj != null && txId.equals(obj.optString("id", ""))) {
                    return AlgPosteSmsParser.ParsedTransaction.fromJson(obj);
                }
            }
            return null;
        }
    }

    public static AlgPosteSmsParser.ParsedTransaction removePendingAndQueueBgAction(
            Context ctx,
            String txId,
            String actionType
    ) {
        if (ctx == null || txId == null || txId.trim().isEmpty()) return null;
        synchronized (LOCK) {
            SharedPreferences sp = prefs(ctx);
            JSONArray pending = readArray(sp, KEY_PENDING);
            JSONArray remaining = new JSONArray();
            JSONObject foundObj = null;

            for (int i = 0; i < pending.length(); i++) {
                JSONObject obj = pending.optJSONObject(i);
                if (obj == null) continue;
                if (txId.equals(obj.optString("id", ""))) {
                    foundObj = obj;
                } else {
                    remaining.put(obj);
                }
            }

            JSONArray bgActions = readArray(sp, KEY_BG_ACTIONS);
            boolean alreadyQueued = false;
            for (int i = 0; i < bgActions.length(); i++) {
                JSONObject act = bgActions.optJSONObject(i);
                if (act != null && txId.equals(act.optString("id", ""))) {
                    alreadyQueued = true;
                    break;
                }
            }
            if (!alreadyQueued) {
                try {
                    JSONObject actObj = new JSONObject();
                    actObj.put("id", txId);
                    actObj.put("action", actionType);
                    actObj.put("resolvedAt", System.currentTimeMillis());
                    if (foundObj != null) {
                        actObj.put("tx", foundObj);
                    }
                    bgActions.put(actObj);
                } catch (Throwable ignored) {}
            }

            sp.edit()
                    .putString(KEY_PENDING, remaining.toString())
                    .putString(KEY_BG_ACTIONS, bgActions.toString())
                    .apply();

            return AlgPosteSmsParser.ParsedTransaction.fromJson(foundObj);
        }
    }

    public static void removePendingById(Context ctx, String txId) {
        if (ctx == null || txId == null || txId.trim().isEmpty()) return;
        synchronized (LOCK) {
            SharedPreferences sp = prefs(ctx);
            JSONArray pending = readArray(sp, KEY_PENDING);
            JSONArray remaining = new JSONArray();
            for (int i = 0; i < pending.length(); i++) {
                JSONObject obj = pending.optJSONObject(i);
                if (obj == null) continue;
                if (!txId.equals(obj.optString("id", ""))) {
                    remaining.put(obj);
                }
            }
            sp.edit().putString(KEY_PENDING, remaining.toString()).apply();
        }
    }

    public static void ackBackgroundActions(Context ctx, String idsJson) {
        if (ctx == null || idsJson == null || idsJson.trim().isEmpty()) return;
        synchronized (LOCK) {
            Set<String> ackSet = new HashSet<>();
            try {
                JSONArray arr = new JSONArray(idsJson);
                for (int i = 0; i < arr.length(); i++) {
                    String id = arr.optString(i, "").trim();
                    if (!id.isEmpty()) ackSet.add(id);
                }
            } catch (Throwable ignored) {}
            if (ackSet.isEmpty()) return;

            SharedPreferences sp = prefs(ctx);
            JSONArray bgActions = readArray(sp, KEY_BG_ACTIONS);
            JSONArray remaining = new JSONArray();
            for (int i = 0; i < bgActions.length(); i++) {
                JSONObject act = bgActions.optJSONObject(i);
                if (act == null) continue;
                if (!ackSet.contains(act.optString("id", ""))) {
                    remaining.put(act);
                }
            }
            sp.edit().putString(KEY_BG_ACTIONS, remaining.toString()).apply();
        }
    }

    public static void setOpenIntent(Context ctx, String txId, String actionType) {
        if (ctx == null || txId == null || txId.trim().isEmpty()) return;
        synchronized (LOCK) {
            try {
                JSONObject obj = new JSONObject();
                obj.put("txId", txId.trim());
                obj.put("action", actionType == null ? "OPEN_PENDING" : actionType.trim());
                obj.put("timestamp", System.currentTimeMillis());
                prefs(ctx).edit().putString(KEY_OPEN_INTENT, obj.toString()).apply();
            } catch (Throwable ignored) {}
        }
    }

    public static void clearOpenIntent(Context ctx) {
        if (ctx == null) return;
        synchronized (LOCK) {
            prefs(ctx).edit().remove(KEY_OPEN_INTENT).apply();
        }
    }

    public static String getSyncBundleJson(Context ctx) {
        synchronized (LOCK) {
            SharedPreferences sp = prefs(ctx);
            JSONObject bundle = new JSONObject();
            try {
                bundle.put("enabled", sp.getBoolean(KEY_ENABLED, false));
                bundle.put("pending", readArray(sp, KEY_PENDING));
                bundle.put("backgroundActions", readArray(sp, KEY_BG_ACTIONS));
                String openRaw = sp.getString(KEY_OPEN_INTENT, null);
                if (openRaw != null && !openRaw.trim().isEmpty()) {
                    try {
                        bundle.put("openIntent", new JSONObject(openRaw));
                    } catch (Throwable ignored) {
                        bundle.put("openIntent", JSONObject.NULL);
                    }
                } else {
                    bundle.put("openIntent", JSONObject.NULL);
                }
            } catch (Throwable ignored) {}
            return bundle.toString();
        }
    }

    private static JSONArray readArray(SharedPreferences sp, String key) {
        String raw = sp.getString(key, "[]");
        if (raw == null || raw.trim().isEmpty()) return new JSONArray();
        try {
            return new JSONArray(raw);
        } catch (Throwable e) {
            return new JSONArray();
        }
    }
}
`;

const algPosteNotifierJava = `package dz.masroufi.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

import androidx.core.app.NotificationCompat;

public final class AlgPosteNotifier {
    public static final String CHANNEL_ID = "masroufi_alg_poste_sms_v1";
    public static final String EXTRA_TX_ID = "masroufi_sms_tx_id";
    public static final String EXTRA_ACTION = "masroufi_sms_action";
    public static final String EXTRA_NOTIF_ID = "masroufi_sms_notif_id";

    public static final String ACTION_OPEN_PENDING = "OPEN_PENDING";
    public static final String ACTION_OPEN_EXPENSE = "OPEN_EXPENSE";
    public static final String ACTION_OPEN_CREDIT = "OPEN_CREDIT";
    public static final String ACTION_BG_WITHDRAW_POCKET = "dz.masroufi.app.ACTION_ALG_POSTE_WITHDRAW_POCKET";
    public static final String ACTION_BG_IGNORE = "dz.masroufi.app.ACTION_ALG_POSTE_IGNORE";

    private AlgPosteNotifier() {}

    public static int getNotificationIdForTx(String txId) {
        if (txId == null) return 61001;
        return 60000 + Math.abs(txId.hashCode() % 9000);
    }

    public static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return;

        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "إشعارات بريد الجزائر (ALG Poste)",
                NotificationManager.IMPORTANCE_HIGH
        );
        ch.setDescription("تنبيهات فورية لعمليات الإيداع والسحب في حساب CCP");
        ch.enableVibration(true);
        ch.enableLights(true);
        Uri soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
        ch.setSound(soundUri, attrs);
        nm.createNotificationChannel(ch);
    }

    public static void showTransactionNotification(Context ctx, AlgPosteSmsParser.ParsedTransaction tx) {
        if (ctx == null || tx == null) return;
        ensureChannel(ctx);

        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        int notifId = getNotificationIdForTx(tx.id);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }

        String amountStr = AlgPosteSmsParser.formatAmountDzd(tx.amount);
        String balPrefix = tx.hasBalance()
                ? ("الرصيد الجديد: " + AlgPosteSmsParser.formatAmountDzd(tx.newBalance) + " دج")
                : "إشعار بريد الجزائر (CCP)";
        boolean isDebit = AlgPosteSmsParser.TYPE_DEBIT.equals(tx.type);

        String title = isDebit
                ? ("خصم من CCP: " + amountStr + " دج")
                : ("إيداع في CCP: " + amountStr + " دج");
        String body = isDebit
                ? (balPrefix + " — اختر نوع العملية:")
                : balPrefix;

        Intent tapIntent = new Intent(ctx, MainActivity.class);
        tapIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        tapIntent.putExtra(EXTRA_TX_ID, tx.id);
        tapIntent.putExtra(EXTRA_ACTION, isDebit ? ACTION_OPEN_PENDING : ACTION_OPEN_CREDIT);
        tapIntent.putExtra(EXTRA_NOTIF_ID, notifId);
        PendingIntent contentPi = PendingIntent.getActivity(ctx, notifId * 10 + 1, tapIntent, piFlags);

        int smallIcon = ctx.getApplicationInfo() != null && ctx.getApplicationInfo().icon != 0
                ? ctx.getApplicationInfo().icon
                : android.R.drawable.ic_dialog_info;

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_ID)
                .setSmallIcon(smallIcon)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setContentIntent(contentPi);

        if (isDebit) {
            // Action 1: Withdraw to Pocket Cash in background without opening the app
            Intent withdrawIntent = new Intent(ctx, AlgPosteNotificationActionReceiver.class);
            withdrawIntent.setAction(ACTION_BG_WITHDRAW_POCKET);
            withdrawIntent.putExtra(EXTRA_TX_ID, tx.id);
            withdrawIntent.putExtra(EXTRA_NOTIF_ID, notifId);
            PendingIntent withdrawPi = PendingIntent.getBroadcast(ctx, notifId * 10 + 2, withdrawIntent, piFlags);
            builder.addAction(0, "سحب للجيب 💵", withdrawPi);

            // Action 2: Open Quick Expense modal pre-filled with amount + CCP source
            Intent expenseIntent = new Intent(ctx, MainActivity.class);
            expenseIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            expenseIntent.putExtra(EXTRA_TX_ID, tx.id);
            expenseIntent.putExtra(EXTRA_ACTION, ACTION_OPEN_EXPENSE);
            expenseIntent.putExtra(EXTRA_NOTIF_ID, notifId);
            PendingIntent expensePi = PendingIntent.getActivity(ctx, notifId * 10 + 3, expenseIntent, piFlags);
            builder.addAction(0, "مصروف / تحويل 🧾", expensePi);

            // Action 3: Ignore in background
            Intent ignoreIntent = new Intent(ctx, AlgPosteNotificationActionReceiver.class);
            ignoreIntent.setAction(ACTION_BG_IGNORE);
            ignoreIntent.putExtra(EXTRA_TX_ID, tx.id);
            ignoreIntent.putExtra(EXTRA_NOTIF_ID, notifId);
            PendingIntent ignorePi = PendingIntent.getBroadcast(ctx, notifId * 10 + 4, ignoreIntent, piFlags);
            builder.addAction(0, "تجاهل", ignorePi);
        } else {
            // Credit Action 1: Add to CCP (opens quick confirmation modal: Salary vs Extra Income)
            Intent creditIntent = new Intent(ctx, MainActivity.class);
            creditIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            creditIntent.putExtra(EXTRA_TX_ID, tx.id);
            creditIntent.putExtra(EXTRA_ACTION, ACTION_OPEN_CREDIT);
            creditIntent.putExtra(EXTRA_NOTIF_ID, notifId);
            PendingIntent creditPi = PendingIntent.getActivity(ctx, notifId * 10 + 5, creditIntent, piFlags);
            builder.addAction(0, "إضافة للـ CCP ✅", creditPi);

            // Credit Action 2: Ignore in background
            Intent ignoreIntent = new Intent(ctx, AlgPosteNotificationActionReceiver.class);
            ignoreIntent.setAction(ACTION_BG_IGNORE);
            ignoreIntent.putExtra(EXTRA_TX_ID, tx.id);
            ignoreIntent.putExtra(EXTRA_NOTIF_ID, notifId);
            PendingIntent ignorePi = PendingIntent.getBroadcast(ctx, notifId * 10 + 6, ignoreIntent, piFlags);
            builder.addAction(0, "تجاهل", ignorePi);
        }

        try {
            nm.notify(notifId, builder.build());
        } catch (SecurityException ignored) {
            // POST_NOTIFICATIONS not granted yet; pending item remains safely queued in AlgPosteSmsStore
        } catch (Throwable ignored) {}
    }

    public static void cancelNotificationForTx(Context ctx, String txId) {
        if (ctx == null || txId == null) return;
        cancelNotification(ctx, getNotificationIdForTx(txId));
    }

    public static void cancelNotification(Context ctx, int notifId) {
        if (ctx == null || notifId <= 0) return;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(notifId);
            }
        } catch (Throwable ignored) {}
    }
}
`;

const algPosteSmsReceiverJava = `package dz.masroufi.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.provider.Telephony;
import android.telephony.SmsMessage;

import java.util.LinkedHashMap;
import java.util.Map;

public class AlgPosteSmsReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) return;
        if (!AlgPosteSmsStore.isEnabled(context)) return;

        SmsMessage[] messages;
        try {
            messages = Telephony.Sms.Intents.getMessagesFromIntent(intent);
        } catch (Throwable e) {
            return;
        }
        if (messages == null || messages.length == 0) return;

        // Reassemble multi-part SMS by originating sender
        Map<String, StringBuilder> bodiesBySender = new LinkedHashMap<>();
        Map<String, Long> timestampBySender = new LinkedHashMap<>();
        for (SmsMessage msg : messages) {
            if (msg == null) continue;
            String sender = msg.getOriginatingAddress();
            if (!AlgPosteSmsParser.isAlgPosteSender(sender)) continue;
            String key = sender.trim();
            StringBuilder sb = bodiesBySender.get(key);
            if (sb == null) {
                sb = new StringBuilder();
                bodiesBySender.put(key, sb);
            }
            String part = msg.getMessageBody();
            if (part != null) {
                sb.append(part);
            }
            long ts = msg.getTimestampMillis();
            if (ts <= 0L) ts = System.currentTimeMillis();
            timestampBySender.put(key, ts);
        }

        boolean anyAdded = false;
        for (Map.Entry<String, StringBuilder> entry : bodiesBySender.entrySet()) {
            String sender = entry.getKey();
            String fullBody = entry.getValue().toString();
            Long tsObj = timestampBySender.get(sender);
            long ts = tsObj != null ? tsObj : System.currentTimeMillis();

            AlgPosteSmsParser.ParsedTransaction tx = AlgPosteSmsParser.parse(sender, fullBody, ts);
            if (tx == null) {
                // Non-transaction SMS (OTP, awareness, etc.) -> silently ignore
                continue;
            }
            if (AlgPosteSmsStore.recordIfNotDuplicate(context, tx)) {
                AlgPosteNotifier.showTransactionNotification(context, tx);
                anyAdded = true;
            }
        }

        if (anyAdded) {
            MainActivity.notifyWebViewSmsUpdated();
        }
    }
}
`;

const algPosteNotificationActionReceiverJava = `package dz.masroufi.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class AlgPosteNotificationActionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        String txId = intent.getStringExtra(AlgPosteNotifier.EXTRA_TX_ID);
        int notifId = intent.getIntExtra(
                AlgPosteNotifier.EXTRA_NOTIF_ID,
                txId != null ? AlgPosteNotifier.getNotificationIdForTx(txId) : -1
        );

        if (AlgPosteNotifier.ACTION_BG_WITHDRAW_POCKET.equals(action)) {
            if (txId != null && !txId.trim().isEmpty()) {
                AlgPosteSmsStore.removePendingAndQueueBgAction(context, txId, "withdraw_to_pocket");
            }
            AlgPosteNotifier.cancelNotification(context, notifId);
            MainActivity.notifyWebViewSmsUpdated();
        } else if (AlgPosteNotifier.ACTION_BG_IGNORE.equals(action)) {
            if (txId != null && !txId.trim().isEmpty()) {
                AlgPosteSmsStore.removePendingAndQueueBgAction(context, txId, "ignore");
            }
            AlgPosteNotifier.cancelNotification(context, notifId);
            MainActivity.notifyWebViewSmsUpdated();
        }
    }
}
`;

const mainActivityJava = `package dz.masroufi.app;

import android.Manifest;
import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.annotation.SuppressLint;
import android.app.Dialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.splashscreen.SplashScreenViewProvider;

import com.getcapacitor.BridgeActivity;

import org.json.JSONObject;

import java.lang.ref.WeakReference;
import java.net.URLDecoder;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

// ${MARKER}
public class MainActivity extends BridgeActivity {
    private static final int REQ_CODE_ALG_POSTE_SMS = 4721;
    private static final long SPLASH_FALLBACK_TIMEOUT_MS = 4500L;
    private static final long SPLASH_FADE_DURATION_MS = 220L;
    private static volatile WeakReference<MainActivity> activeInstanceRef = new WeakReference<>(null);

    private WebView boundBridgeWebView;

    private final Handler splashHandler = new Handler(Looper.getMainLooper());
    private FrameLayout splashOverlayView;
    private boolean splashDismissed = false;
    private boolean hasSavedNavBarColor = false;
    private int savedNavBarColor = Color.TRANSPARENT;
    private final Runnable splashFallbackRunnable = new Runnable() {
        @Override
        public void run() {
            dismissSplashOverlayInternal();
        }
    };

    private Dialog ytMiniDialog;
    private WebView ytMiniWebView;
    private View ytCustomVideoView;
    private WebChromeClient.CustomViewCallback ytCustomViewCallback;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen splashScreen = SplashScreen.installSplashScreen(this);
        splashScreen.setOnExitAnimationListener(new SplashScreen.OnExitAnimationListener() {
            @Override
            public void onSplashScreenExit(SplashScreenViewProvider splashScreenViewProvider) {
                if (splashScreenViewProvider != null) {
                    splashScreenViewProvider.remove();
                }
            }
        });
        super.onCreate(savedInstanceState);
        activeInstanceRef = new WeakReference<>(this);
        installNativeSplashOverlay();
        configureMasroufiWebView();
        handleAlgPosteLaunchIntent(getIntent());
    }

    @Override
    public void onStart() {
        super.onStart();
        activeInstanceRef = new WeakReference<>(this);
        configureMasroufiWebView();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleAlgPosteLaunchIntent(intent);
    }

    @Override
    public void onPause() {
        if (ytMiniWebView != null) {
            try {
                ytMiniWebView.onPause();
            } catch (Throwable ignored) {}
        }
        super.onPause();
    }

    @Override
    public void onResume() {
        super.onResume();
        activeInstanceRef = new WeakReference<>(this);
        if (ytMiniWebView != null) {
            try {
                ytMiniWebView.onResume();
            } catch (Throwable ignored) {}
        }
        dispatchAlgPosteSmsEventToWebView();
    }

    @Override
    public void onDestroy() {
        splashHandler.removeCallbacks(splashFallbackRunnable);
        detachSplashOverlayView();
        MainActivity current = activeInstanceRef.get();
        if (current == this) {
            activeInstanceRef = new WeakReference<>(null);
        }
        closeYouTubeMiniWindowInternal();
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CODE_ALG_POSTE_SMS) {
            final String payload = buildAlgPosteConfigJson();
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    WebView wv = getActiveWebView();
                    if (wv != null) {
                        String escaped = JSONObject.quote(payload);
                        wv.evaluateJavascript(
                                "if (window.__onMasroufiSmsPermissionsResult) { window.__onMasroufiSmsPermissionsResult(" + escaped + "); }",
                                null
                        );
                    }
                }
            });
        }
    }

    public static void notifyWebViewSmsUpdated() {
        MainActivity activity = activeInstanceRef.get();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        activity.dispatchAlgPosteSmsEventToWebView();
    }

    private WebView getActiveWebView() {
        if (this.bridge == null) return null;
        return this.bridge.getWebView();
    }

    private void dispatchAlgPosteSmsEventToWebView() {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                WebView wv = getActiveWebView();
                if (wv != null) {
                    wv.evaluateJavascript(
                            "if (window.__onMasroufiAlgPosteSmsEvent) { window.__onMasroufiAlgPosteSmsEvent(); }",
                            null
                    );
                }
            }
        });
    }

    private void handleAlgPosteLaunchIntent(Intent intent) {
        if (intent == null) return;
        String txId = intent.getStringExtra(AlgPosteNotifier.EXTRA_TX_ID);
        String action = intent.getStringExtra(AlgPosteNotifier.EXTRA_ACTION);
        if (txId != null && !txId.trim().isEmpty() && action != null && !action.trim().isEmpty()) {
            int notifId = intent.getIntExtra(
                    AlgPosteNotifier.EXTRA_NOTIF_ID,
                    AlgPosteNotifier.getNotificationIdForTx(txId)
            );
            AlgPosteNotifier.cancelNotification(this, notifId);
            AlgPosteSmsStore.setOpenIntent(this, txId, action);
            // Clear extras so screen rotation does not re-trigger
            intent.removeExtra(AlgPosteNotifier.EXTRA_TX_ID);
            intent.removeExtra(AlgPosteNotifier.EXTRA_ACTION);
            dispatchAlgPosteSmsEventToWebView();
        }
    }

    private boolean hasSmsReceivePermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasPostNotificationsPermission() {
        if (Build.VERSION.SDK_INT < 33) return true;
        return ContextCompat.checkSelfPermission(this, "android.permission.POST_NOTIFICATIONS") == PackageManager.PERMISSION_GRANTED;
    }

    private String buildAlgPosteConfigJson() {
        JSONObject obj = new JSONObject();
        try {
            obj.put("isAndroid", true);
            obj.put("enabled", AlgPosteSmsStore.isEnabled(this));
            obj.put("hasSmsPermission", hasSmsReceivePermission());
            obj.put("hasNotificationPermission", hasPostNotificationsPermission());
        } catch (Throwable ignored) {}
        return obj.toString();
    }

    private void installNativeSplashOverlay() {
        if (splashDismissed || splashOverlayView != null || isFinishing() || isDestroyed()) {
            return;
        }
        int splashColor = ContextCompat.getColor(this, R.color.splashBackground);
        Window window = getWindow();
        if (window != null) {
            if (!hasSavedNavBarColor) {
                savedNavBarColor = window.getNavigationBarColor();
                hasSavedNavBarColor = true;
            }
            window.setBackgroundDrawableResource(R.color.splashBackground);
            window.setStatusBarColor(splashColor);
            window.setNavigationBarColor(splashColor);
        }

        ViewGroup root = null;
        if (window != null && window.getDecorView() instanceof ViewGroup) {
            root = (ViewGroup) window.getDecorView();
        }
        if (root == null) {
            View content = findViewById(android.R.id.content);
            if (content instanceof ViewGroup) {
                root = (ViewGroup) content;
            }
        }
        if (root == null) return;

        FrameLayout overlay = new FrameLayout(this);
        overlay.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        overlay.setBackgroundColor(splashColor);
        overlay.setClickable(true);
        overlay.setFocusable(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            overlay.setElevation(dp(100));
        }

        ImageView logoView = new ImageView(this);
        int iconBoxPx = dp(288);
        FrameLayout.LayoutParams logoLp = new FrameLayout.LayoutParams(iconBoxPx, iconBoxPx);
        logoLp.gravity = Gravity.CENTER;
        logoView.setLayoutParams(logoLp);
        logoView.setScaleType(ImageView.ScaleType.FIT_CENTER);
        logoView.setImageResource(R.drawable.splash_icon);
        logoView.setContentDescription("مصروفي");

        overlay.addView(logoView);
        root.addView(overlay);
        splashOverlayView = overlay;

        splashHandler.removeCallbacks(splashFallbackRunnable);
        splashHandler.postDelayed(splashFallbackRunnable, SPLASH_FALLBACK_TIMEOUT_MS);
    }

    private void detachSplashOverlayView() {
        final FrameLayout overlay = splashOverlayView;
        splashOverlayView = null;
        if (overlay == null) return;
        try {
            overlay.animate().cancel();
        } catch (Throwable ignored) {}
        try {
            if (overlay.getParent() instanceof ViewGroup) {
                ((ViewGroup) overlay.getParent()).removeView(overlay);
            }
        } catch (Throwable ignored) {}
    }

    private void dismissSplashOverlayInternal() {
        splashHandler.removeCallbacks(splashFallbackRunnable);
        if (splashDismissed) return;
        splashDismissed = true;

        int appBgColor = ContextCompat.getColor(this, R.color.appBackground);
        int statusColor = ContextCompat.getColor(this, R.color.colorPrimaryDark);
        Window window = getWindow();
        if (window != null) {
            window.setBackgroundDrawableResource(R.color.appBackground);
            window.setStatusBarColor(statusColor);
            if (hasSavedNavBarColor) {
                window.setNavigationBarColor(savedNavBarColor);
            }
        }

        WebView webView = getActiveWebView();
        if (webView != null) {
            webView.setBackgroundColor(appBgColor);
        }

        final FrameLayout overlay = splashOverlayView;
        if (overlay == null) return;
        if (isFinishing() || isDestroyed()) {
            detachSplashOverlayView();
            return;
        }

        overlay.animate()
                .alpha(0f)
                .setDuration(SPLASH_FADE_DURATION_MS)
                .setListener(new AnimatorListenerAdapter() {
                    @Override
                    public void onAnimationEnd(Animator animation) {
                        detachSplashOverlayView();
                    }

                    @Override
                    public void onAnimationCancel(Animator animation) {
                        detachSplashOverlayView();
                    }
                })
                .start();
    }

    @SuppressLint("JavascriptInterface")
    private void configureMasroufiWebView() {
        if (this.bridge == null) return;
        WebView webView = this.bridge.getWebView();
        if (webView == null) return;

        if (!splashDismissed) {
            webView.setBackgroundColor(ContextCompat.getColor(this, R.color.splashBackground));
        }

        WebSettings settings = webView.getSettings();
        if (settings != null) {
            settings.setMediaPlaybackRequiresUserGesture(false);
        }

        if (boundBridgeWebView != webView) {
            webView.addJavascriptInterface(new MasroufiNativeBridge(), "MasroufiNative");
            boundBridgeWebView = webView;
        }
    }

    private final class MasroufiNativeBridge {
        @JavascriptInterface
        public void hideSplashScreen() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    dismissSplashOverlayInternal();
                }
            });
        }

        @JavascriptInterface
        public void openYouTubeMiniWindow(final String url, final String title) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    showYouTubeMiniWindow(url, title);
                }
            });
        }

        @JavascriptInterface
        public void closeYouTubeMiniWindow() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    closeYouTubeMiniWindowInternal();
                }
            });
        }

        @JavascriptInterface
        public String getAlgPosteSmsConfig() {
            return buildAlgPosteConfigJson();
        }

        @JavascriptInterface
        public String setAlgPosteSmsEnabled(final boolean enabled) {
            AlgPosteSmsStore.setEnabled(MainActivity.this, enabled);
            return buildAlgPosteConfigJson();
        }

        @JavascriptInterface
        public void requestAlgPosteSmsPermissions() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    List<String> needed = new ArrayList<>();
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED) {
                        needed.add(Manifest.permission.RECEIVE_SMS);
                    }
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.READ_SMS) != PackageManager.PERMISSION_GRANTED) {
                        needed.add(Manifest.permission.READ_SMS);
                    }
                    if (Build.VERSION.SDK_INT >= 33 &&
                            ContextCompat.checkSelfPermission(MainActivity.this, "android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
                        needed.add("android.permission.POST_NOTIFICATIONS");
                    }
                    if (needed.isEmpty()) {
                        final String payload = buildAlgPosteConfigJson();
                        WebView wv = getActiveWebView();
                        if (wv != null) {
                            wv.evaluateJavascript(
                                    "if (window.__onMasroufiSmsPermissionsResult) { window.__onMasroufiSmsPermissionsResult(" + JSONObject.quote(payload) + "); }",
                                    null
                            );
                        }
                        return;
                    }
                    ActivityCompat.requestPermissions(
                            MainActivity.this,
                            needed.toArray(new String[0]),
                            REQ_CODE_ALG_POSTE_SMS
                    );
                }
            });
        }

        @JavascriptInterface
        public String getAlgPosteSmsSyncBundle() {
            return AlgPosteSmsStore.getSyncBundleJson(MainActivity.this);
        }

        @JavascriptInterface
        public void ackAlgPosteBackgroundActions(final String idsJson) {
            AlgPosteSmsStore.ackBackgroundActions(MainActivity.this, idsJson);
        }

        @JavascriptInterface
        public void resolveAlgPostePendingNative(final String txId) {
            AlgPosteSmsStore.removePendingById(MainActivity.this, txId);
            AlgPosteNotifier.cancelNotificationForTx(MainActivity.this, txId);
        }

        @JavascriptInterface
        public void clearAlgPosteOpenIntent() {
            AlgPosteSmsStore.clearOpenIntent(MainActivity.this);
        }

        @JavascriptInterface
        public void clearAlgPosteDedupHistory() {
            AlgPosteSmsStore.clearDedupHistory(MainActivity.this);
        }

        @JavascriptInterface
        public String simulateAlgPosteSms(final String sender, final String body) {
            JSONObject res = new JSONObject();
            try {
                if (!AlgPosteSmsParser.isAlgPosteSender(sender)) {
                    res.put("status", "ignored_sender");
                    return res.toString();
                }
                AlgPosteSmsParser.ParsedTransaction tx = AlgPosteSmsParser.parse(sender, body, System.currentTimeMillis());
                if (tx == null) {
                    res.put("status", "ignored_format");
                    return res.toString();
                }
                boolean stored = AlgPosteSmsStore.recordIfNotDuplicate(MainActivity.this, tx);
                if (!stored) {
                    res.put("status", "duplicate");
                    res.put("tx", tx.toJson());
                    return res.toString();
                }
                AlgPosteNotifier.showTransactionNotification(MainActivity.this, tx);
                res.put("status", "parsed");
                res.put("tx", tx.toJson());
            } catch (Throwable e) {
                try {
                    res.put("status", "error");
                } catch (Throwable ignored) {}
            }
            return res.toString();
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                value,
                getResources().getDisplayMetrics()
        ));
    }

    private String normalizeYouTubeMobileUrl(String rawUrl) {
        String u = rawUrl == null ? "" : rawUrl.trim();
        if (u.isEmpty()) return "https://m.youtube.com";
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            return "https://m.youtube.com/results?search_query=" + Uri.encode(u);
        }
        try {
            Uri parsed = Uri.parse(u);
            String host = parsed.getHost() == null ? "" : parsed.getHost().toLowerCase(Locale.ROOT);
            if ("www.youtube.com".equals(host) || "youtube.com".equals(host)) {
                return parsed.buildUpon().scheme("https").authority("m.youtube.com").build().toString();
            }
            if ("youtu.be".equals(host)) {
                String seg = parsed.getLastPathSegment();
                if (seg != null && !seg.isEmpty()) {
                    return "https://m.youtube.com/watch?v=" + Uri.encode(seg);
                }
            }
        } catch (Throwable ignored) {}
        return u;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void showYouTubeMiniWindow(String rawUrl, String rawTitle) {
        if (isFinishing() || isDestroyed()) return;
        closeYouTubeMiniWindowInternal();

        final String initialUrl = normalizeYouTubeMobileUrl(rawUrl);
        final String headerTitle = (rawTitle != null && !rawTitle.trim().isEmpty())
                ? rawTitle.trim()
                : "🎥 وصفات يوتيوب";

        final Dialog dialog = new Dialog(MainActivity.this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setCanceledOnTouchOutside(true);

        final DisplayMetrics dm = getResources().getDisplayMetrics();
        final int normalWidth = Math.round(dm.widthPixels * 0.96f);
        final int normalHeight = Math.round(dm.heightPixels * 0.84f);

        final FrameLayout rootFrame = new FrameLayout(MainActivity.this);
        rootFrame.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        final LinearLayout sheetLayout = new LinearLayout(MainActivity.this);
        sheetLayout.setOrientation(LinearLayout.VERTICAL);
        sheetLayout.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        GradientDrawable sheetBg = new GradientDrawable();
        sheetBg.setColor(Color.parseColor("#0F172A"));
        float topR = dp(18);
        float botR = dp(14);
        sheetBg.setCornerRadii(new float[]{topR, topR, topR, topR, botR, botR, botR, botR});
        sheetBg.setStroke(dp(1), Color.parseColor("#334155"));
        sheetLayout.setBackground(sheetBg);
        sheetLayout.setClipToOutline(true);

        LinearLayout topBar = new LinearLayout(MainActivity.this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(Color.parseColor("#111827"));
        topBar.setPadding(dp(10), dp(8), dp(12), dp(8));

        TextView titleView = new TextView(MainActivity.this);
        titleView.setText(headerTitle);
        titleView.setTextColor(Color.parseColor("#F8FAFC"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        titleView.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                0,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                1f
        );
        titleLp.setMarginEnd(dp(8));
        titleView.setLayoutParams(titleLp);

        final TextView backBtn = createMiniBarButton("←", "#1F2937", "#F8FAFC", dp(10), dp(6));
        backBtn.setVisibility(View.GONE);
        LinearLayout.LayoutParams backLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        backLp.setMarginEnd(dp(6));
        backBtn.setLayoutParams(backLp);

        final TextView externalBtn = createMiniBarButton("↗️", "#1F2937", "#E2E8F0", dp(9), dp(6));
        externalBtn.setContentDescription("فتح في تطبيق يوتيوب");
        LinearLayout.LayoutParams extLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        extLp.setMarginEnd(dp(6));
        externalBtn.setLayoutParams(extLp);

        final TextView closeBtn = createMiniBarButton("✖ إغلاق", "#DC2626", "#FFFFFF", dp(11), dp(6));
        LinearLayout.LayoutParams closeLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        closeBtn.setLayoutParams(closeLp);

        topBar.addView(titleView);
        topBar.addView(backBtn);
        topBar.addView(externalBtn);
        topBar.addView(closeBtn);

        final ProgressBar progressBar = new ProgressBar(
                MainActivity.this,
                null,
                android.R.attr.progressBarStyleHorizontal
        );
        progressBar.setMax(100);
        progressBar.setProgress(12);
        progressBar.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(3)
        ));

        final WebView webView = new WebView(MainActivity.this);
        webView.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
        ));
        webView.setBackgroundColor(Color.parseColor("#0F172A"));

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        ws.setSupportZoom(false);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        try {
            String ua = ws.getUserAgentString();
            if (ua != null && ua.contains("; wv")) {
                ws.setUserAgentString(ua.replace("; wv", ""));
            }
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setAcceptThirdPartyCookies(webView, true);
        } catch (Throwable ignored) {}

        final FrameLayout fullscreenContainer = new FrameLayout(MainActivity.this);
        fullscreenContainer.setBackgroundColor(Color.BLACK);
        fullscreenContainer.setVisibility(View.GONE);
        fullscreenContainer.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        final Runnable updateBackState = new Runnable() {
            @Override
            public void run() {
                try {
                    backBtn.setVisibility(webView.canGoBack() ? View.VISIBLE : View.GONE);
                } catch (Throwable ignored) {}
            }
        };

        final Runnable exitFullscreen = new Runnable() {
            @Override
            public void run() {
                if (ytCustomVideoView != null) {
                    fullscreenContainer.removeView(ytCustomVideoView);
                    ytCustomVideoView = null;
                }
                fullscreenContainer.setVisibility(View.GONE);
                sheetLayout.setVisibility(View.VISIBLE);
                if (ytCustomViewCallback != null) {
                    try {
                        ytCustomViewCallback.onCustomViewHidden();
                    } catch (Throwable ignored) {}
                    ytCustomViewCallback = null;
                }
                Window w = dialog.getWindow();
                if (w != null) {
                    w.setLayout(normalWidth, normalHeight);
                    w.setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
                }
            }
        };

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(Math.max(10, newProgress));
                }
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (ytCustomVideoView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                ytCustomVideoView = view;
                ytCustomViewCallback = callback;
                fullscreenContainer.removeAllViews();
                fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                ));
                sheetLayout.setVisibility(View.GONE);
                fullscreenContainer.setVisibility(View.VISIBLE);
                Window w = dialog.getWindow();
                if (w != null) {
                    w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
                    w.setGravity(Gravity.CENTER);
                }
            }

            @Override
            public void onHideCustomView() {
                exitFullscreen.run();
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String target = (request != null && request.getUrl() != null)
                        ? request.getUrl().toString()
                        : "";
                return handleMiniYouTubeNavigation(view, target);
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleMiniYouTubeNavigation(view, url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                updateBackState.run();
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                super.doUpdateVisitedHistory(view, url, isReload);
                updateBackState.run();
            }
        });

        backBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (webView.canGoBack()) {
                    webView.goBack();
                }
            }
        });

        externalBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String currentUrl = webView.getUrl();
                String target = (currentUrl != null && currentUrl.startsWith("http")) ? currentUrl : initialUrl;
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(target));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Throwable ignored) {}
            }
        });

        closeBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });

        sheetLayout.addView(topBar);
        sheetLayout.addView(progressBar);
        sheetLayout.addView(webView);
        rootFrame.addView(sheetLayout);
        rootFrame.addView(fullscreenContainer);

        dialog.setContentView(rootFrame);

        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.setDimAmount(0.58f);
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            window.setLayout(normalWidth, normalHeight);
            window.setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.y = dp(6);
            window.setAttributes(lp);
        }

        dialog.setOnKeyListener(new DialogInterface.OnKeyListener() {
            @Override
            public boolean onKey(DialogInterface d, int keyCode, KeyEvent event) {
                if (keyCode == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) {
                    if (ytCustomVideoView != null) {
                        exitFullscreen.run();
                        return true;
                    }
                    if (webView.canGoBack()) {
                        webView.goBack();
                        updateBackState.run();
                        return true;
                    }
                    dialog.dismiss();
                    return true;
                }
                return false;
            }
        });

        dialog.setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override
            public void onDismiss(DialogInterface d) {
                exitFullscreen.run();
                destroyMiniWebView(webView);
                if (ytMiniDialog == dialog) {
                    ytMiniDialog = null;
                }
                if (ytMiniWebView == webView) {
                    ytMiniWebView = null;
                }
            }
        });

        ytMiniDialog = dialog;
        ytMiniWebView = webView;

        dialog.show();
        webView.loadUrl(initialUrl);
    }

    private TextView createMiniBarButton(String label, String bgHex, String textHex, int padH, int padV) {
        TextView btn = new TextView(MainActivity.this);
        btn.setText(label);
        btn.setTextColor(Color.parseColor(textHex));
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(padH, padV, padH, padV);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor(bgHex));
        bg.setCornerRadius(dp(9));
        btn.setBackground(bg);
        btn.setClickable(true);
        btn.setFocusable(true);
        return btn;
    }

    /**
     * Strictly prevents Android / Samsung One UI App Links from escaping to the external YouTube app.
     */
    private boolean handleMiniYouTubeNavigation(WebView view, String targetUrl) {
        if (targetUrl == null || targetUrl.trim().isEmpty()) {
            return true;
        }
        String trimmed = targetUrl.trim();
        Uri uri;
        try {
            uri = Uri.parse(trimmed);
        } catch (Throwable e) {
            return true;
        }

        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if ("http".equals(scheme) || "https".equals(scheme)) {
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
            if (isInAppYouTubeHost(host)) {
                return false;
            }
            return false;
        }

        if ("intent".equals(scheme)) {
            String fallback = extractIntentFallbackUrl(trimmed);
            if (fallback != null && !fallback.equals(view.getUrl())) {
                view.loadUrl(normalizeYouTubeMobileUrl(fallback));
            }
            return true;
        }

        if ("vnd.youtube".equals(scheme) || "youtube".equals(scheme)) {
            String mapped = convertCustomYouTubeSchemeToHttps(uri, trimmed);
            if (mapped != null && !mapped.equals(view.getUrl())) {
                view.loadUrl(mapped);
            }
            return true;
        }

        return true;
    }

    private boolean isInAppYouTubeHost(String host) {
        return host.equals("youtube.com")
                || host.endsWith(".youtube.com")
                || host.equals("youtu.be")
                || host.equals("youtube-nocookie.com")
                || host.endsWith(".youtube-nocookie.com")
                || host.equals("accounts.google.com")
                || host.equals("consent.youtube.com")
                || host.equals("consent.google.com");
    }

    private String extractIntentFallbackUrl(String intentUrl) {
        try {
            int marker = intentUrl.indexOf("S.browser_fallback_url=");
            if (marker >= 0) {
                int start = marker + "S.browser_fallback_url=".length();
                int end = intentUrl.indexOf(';', start);
                String encoded = end > start ? intentUrl.substring(start, end) : intentUrl.substring(start);
                String decoded = URLDecoder.decode(encoded, "UTF-8");
                if (decoded.startsWith("https://") || decoded.startsWith("http://")) {
                    Uri parsed = Uri.parse(decoded);
                    String host = parsed.getHost() == null ? "" : parsed.getHost().toLowerCase(Locale.ROOT);
                    if (isInAppYouTubeHost(host)) {
                        return decoded;
                    }
                }
            }
            int hashIdx = intentUrl.indexOf("#Intent");
            if (hashIdx > "intent://".length()) {
                String pathPart = intentUrl.substring("intent://".length(), hashIdx);
                if (pathPart.startsWith("m.youtube.com/") || pathPart.startsWith("www.youtube.com/") || pathPart.startsWith("youtube.com/")) {
                    return "https://" + pathPart;
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private String convertCustomYouTubeSchemeToHttps(Uri uri, String raw) {
        try {
            String videoId = uri.getQueryParameter("v");
            if (videoId != null && !videoId.trim().isEmpty()) {
                return "https://m.youtube.com/watch?v=" + Uri.encode(videoId.trim());
            }
            String ssp = uri.getSchemeSpecificPart();
            if (ssp != null) {
                String clean = ssp.replaceFirst("^/+", "");
                if (clean.matches("^[a-zA-Z0-9_-]{6,20}$")) {
                    return "https://m.youtube.com/watch?v=" + Uri.encode(clean);
                }
                if (clean.startsWith("m.youtube.com/") || clean.startsWith("www.youtube.com/") || clean.startsWith("youtube.com/")) {
                    return "https://" + clean;
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private void destroyMiniWebView(WebView webView) {
        if (webView == null) return;
        try {
            webView.stopLoading();
        } catch (Throwable ignored) {}
        try {
            webView.loadUrl("about:blank");
        } catch (Throwable ignored) {}
        try {
            webView.clearHistory();
        } catch (Throwable ignored) {}
        try {
            webView.onPause();
        } catch (Throwable ignored) {}
        try {
            webView.setWebChromeClient(null);
            webView.setWebViewClient(new WebViewClient());
        } catch (Throwable ignored) {}
        try {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) {
                parent.removeView(webView);
            }
        } catch (Throwable ignored) {}
        try {
            webView.destroy();
        } catch (Throwable ignored) {}
    }

    private void closeYouTubeMiniWindowInternal() {
        Dialog dlg = ytMiniDialog;
        WebView wv = ytMiniWebView;
        ytMiniDialog = null;
        if (dlg != null) {
            try {
                if (dlg.isShowing()) {
                    dlg.dismiss();
                }
            } catch (Throwable ignored) {}
        }
        if (wv != null && ytMiniWebView == wv) {
            ytMiniWebView = null;
            destroyMiniWebView(wv);
        }
    }
}
`;

// Write all native Java files into dz.masroufi.app
const filesToWrite = [
  ['AlgPosteSmsParser.java', algPosteSmsParserJava],
  ['AlgPosteSmsStore.java', algPosteSmsStoreJava],
  ['AlgPosteNotifier.java', algPosteNotifierJava],
  ['AlgPosteSmsReceiver.java', algPosteSmsReceiverJava],
  ['AlgPosteNotificationActionReceiver.java', algPosteNotificationActionReceiverJava],
  ['MainActivity.java', mainActivityJava]
];

for (const [filename, content] of filesToWrite) {
  const dest = path.join(javaDir, filename);
  fs.writeFileSync(dest, content, 'utf8');
}
console.log('[masroufi] Generated MainActivity.java + ALG Poste SMS native listener classes.');

// Patch AndroidManifest.xml with SMS permissions, optional telephony feature, and BroadcastReceivers
if (fs.existsSync(manifestPath)) {
  let xml = fs.readFileSync(manifestPath, 'utf8');
  let changed = false;

  const requiredPermissions = [
    'android.permission.RECEIVE_SMS',
    'android.permission.READ_SMS',
    'android.permission.POST_NOTIFICATIONS'
  ];
  for (const perm of requiredPermissions) {
    if (!xml.includes(perm)) {
      xml = xml.replace('<application', `    <uses-permission android:name="${perm}" />\n    <application`);
      changed = true;
    }
  }

  if (!xml.includes('android.hardware.telephony')) {
    xml = xml.replace(
      '<application',
      '    <uses-feature android:name="android.hardware.telephony" android:required="false" />\n    <application'
    );
    changed = true;
  }

  if (!xml.includes('.AlgPosteSmsReceiver')) {
    const smsReceiverXml = `
        <receiver
            android:name=".AlgPosteSmsReceiver"
            android:enabled="true"
            android:exported="true"
            android:permission="android.permission.BROADCAST_SMS">
            <intent-filter android:priority="999">
                <action android:name="android.provider.Telephony.SMS_RECEIVED" />
            </intent-filter>
        </receiver>
`;
    xml = xml.replace('</application>', `${smsReceiverXml}    </application>`);
    changed = true;
  }

  if (!xml.includes('.AlgPosteNotificationActionReceiver')) {
    const actionReceiverXml = `
        <receiver
            android:name=".AlgPosteNotificationActionReceiver"
            android:enabled="true"
            android:exported="false" />
`;
    xml = xml.replace('</application>', `${actionReceiverXml}    </application>`);
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(manifestPath, xml, 'utf8');
    console.log('[masroufi] Patched AndroidManifest.xml with ALG Poste SMS permissions and BroadcastReceivers.');
  } else {
    console.log('[masroufi] AndroidManifest.xml already includes ALG Poste SMS declarations.');
  }
}
