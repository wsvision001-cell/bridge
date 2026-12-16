package com.claudebridge.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

/**
 * 会话消息通知（2026-11-07）：像微信那样，每个 Claude 会话单独一条通知——标题是会话名、头像是会话名首字，
 * 同一个会话后来的消息叠进同一条（MessagingStyle），点开直接进那个会话；铃声与振动由这里自己放。
 *
 * 通知条目来自服务端 src/runtime/notices.mjs（{id, kind, sub, sessionId, title, body}），两条路送到这里：
 *   · AgentService 轮询 /api/active 的 notices（App 在后台 / 锁屏 / 页面被冻住时靠它）；
 *   · 网页 JS 收到总线推送、页面已经藏到后台时调 AndroidStore.postSessionNotice（更快）。
 * 两边同一条按 id 去重（进程内记账）。
 *
 * 声音为什么自己放：通知通道的铃声在 Android 8+ 建好后就改不了，而用户要在 app 里随时换提示音、关声音、换振动方式。
 * 所以通道本身静音不振（只管横幅与锁屏），这里按「设置 + 系统铃声模式 + 免打扰」决定响不响：
 *   静音模式 → 不响不振；振动模式 → 只振；免打扰开着 → 都不提醒；通知被系统关掉 → 都不提醒。
 *
 * 设置：SharedPreferences("bridge") 的 bridge-msg-notify（网页 lib/notices.svelte.js 同步写进来，JSON）。
 */
final class MsgNotify {
    static final String CH_MSG = "bridge_msg";
    static final String GROUP = "bridge_sessions";
    static final int ID_SUMMARY = 8990;
    static final int ID_BASE = 9000;          // 9000–10023：按会话散列
    static final String EXTRA_SESSION = "openSession";

    private MsgNotify() {}

    // —— 进程内状态 ——
    private static final LinkedHashSet<String> seen = new LinkedHashSet<>();
    private static final LinkedHashMap<String, Conv> convs = new LinkedHashMap<>();   // sid → 这个会话最近几条
    private static long lastAlert = 0;
    private static Ringtone playing = null;

    private static final class Msg {
        final String kind, text; final long at;
        Msg(String kind, String text, long at) { this.kind = kind; this.text = text; this.at = at; }
    }
    private static final class Conv {
        String title = ""; String sub = ""; final List<Msg> msgs = new ArrayList<>();
    }

    // —— 设置 ——
    static final class Prefs {
        boolean on = true, preview = true, sound = true, vibrate = true, keepAlive = false;
        boolean question = true, permission = true, done = true, error = true;
        String tone = "system", toneUri = "", vibe = "double";
    }
    static Prefs prefs(Context c) {
        Prefs p = new Prefs();
        try {
            SharedPreferences sp = c.getApplicationContext().getSharedPreferences("bridge", Context.MODE_PRIVATE);
            String raw = sp.getString("bridge-msg-notify", null);
            if (raw == null) return p;
            JSONObject o = new JSONObject(raw);
            p.on = o.optBoolean("on", true);
            p.preview = o.optBoolean("preview", true);
            p.sound = o.optBoolean("sound", true);
            p.vibrate = o.optBoolean("vibrate", true);
            p.keepAlive = o.optBoolean("keepAlive", false);
            p.question = o.optBoolean("question", true);
            p.permission = o.optBoolean("permission", true);
            p.done = o.optBoolean("done", true);
            p.error = o.optBoolean("error", true);
            p.tone = o.optString("tone", "system");
            p.toneUri = o.optString("toneUri", "");
            p.vibe = o.optString("vibe", "double");
        } catch (Exception ignored) {}
        return p;
    }
    static boolean kindOn(Prefs p, String kind) {
        if (!p.on) return false;
        switch (kind == null ? "" : kind) {
            case "question": return p.question;
            case "permission": return p.permission;
            case "done": return p.done;
            case "error": return p.error;
            default: return true;    // push：模型特意推给你的提醒，只跟总开关
        }
    }

    /** 通道（幂等）：横幅 + 锁屏可见，静音不振（声音振动由 alert 自己按设置放）。refresh=true 时换语言后刷新名称。 */
    static void ensureChannel(Context c, boolean refresh) {
        if (Build.VERSION.SDK_INT < 26) return;
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (!refresh && nm.getNotificationChannel(CH_MSG) != null) return;
            NotificationChannel ch = new NotificationChannel(CH_MSG, L.t(c, "会话消息", "Session messages"), NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription(L.t(c, "Claude 会话待回复、待批准、已完成或失败时发送通知，每个会话单独一条。提示音与振动可在应用的「设置 › 通用 › 通知」中更改。",
                    "One notification per Claude session when it’s awaiting your reply or approval, completes, or fails. Change sound and vibration in the app under Settings → General → Notifications."));
            ch.setSound(null, null);
            ch.enableVibration(false);
            ch.setShowBadge(true);
            ch.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
            nm.createNotificationChannel(ch);
        } catch (Exception ignored) {}
    }

    /** 网页 JS 送来的一条（JSON 字符串）。返回 true = 真弹了。 */
    static boolean postFromJs(Context c, String json) {
        try { return post(c, new JSONObject(json), true); } catch (Exception e) { return false; }
    }

    /** 一条通知条目 → 按会话的通知。alert=true 时顺带按设置响铃 / 振动。已经弹过的同 id 不再弹。 */
    static synchronized boolean post(Context c, JSONObject n, boolean alert) {
        String id = n.optString("id", "");
        if (id.isEmpty() || seen.contains(id)) return false;
        markSeen(id);
        Prefs p = prefs(c);
        String kind = n.optString("kind", "done");
        if (!kindOn(p, kind)) return false;
        if (!canPost(c)) return false;
        ensureChannel(c, false);

        String sid = n.optString("sessionId", "");
        if ("null".equals(sid)) sid = "";
        boolean test = n.optBoolean("test", false);
        String key = !sid.isEmpty() ? sid : (test ? "test" : "n:" + id);
        String sub = n.optString("sub", "");
        String rawTitle = n.optString("title", "");
        // agent：这条通知属于哪个分页（不带 = Claude；agy = Antigravity）——没有会话名、或关了详情预览时拿它当标题
        String who = "agy".equals(n.optString("agent", "")) ? "Antigravity" : "Claude";
        String title = "routine".equals(sub)
                ? L.t(c, "定时任务「" + rawTitle + "」", "Routine “" + rawTitle + "”")
                : (rawTitle.isEmpty() || "null".equals(rawTitle) ? who : rawTitle);
        String body = n.optString("body", "");
        if ("null".equals(body)) body = "";
        String text = p.preview ? (label(c, kind, sub) + (body.isEmpty() ? fallback(c, kind) : L.t(c, "：", ": ") + body))
                : L.t(c, "你有一条新消息", "You have a new message");
        if (!p.preview) title = who;

        Conv cv = convs.remove(key);
        if (cv == null) cv = new Conv();
        cv.title = title; cv.sub = sub;
        cv.msgs.add(new Msg(kind, text, System.currentTimeMillis()));
        while (cv.msgs.size() > 6) cv.msgs.remove(0);
        convs.put(key, cv);
        while (convs.size() > 40) { Iterator<String> it = convs.keySet().iterator(); String old = it.next(); it.remove(); cancel(c, idFor(old)); }

        notify(c, idFor(key), build(c, key, sid, cv));
        updateSummary(c);
        if (alert) alert(c, kind, p);
        return true;
    }

    /** 这个会话的通知收掉（人点进去了 / 正看着它）。 */
    static synchronized void clear(Context c, String sid) {
        if (sid == null || sid.isEmpty()) return;
        if (convs.remove(sid) == null) { cancel(c, idFor(sid)); return; }
        cancel(c, idFor(sid));
        updateSummary(c);
    }

    /** 问题已经在别处答了：这个会话最后一条还是「在等你」的话，把它撤掉（别留一条过时的「在等你回答」）。 */
    static synchronized void retractAsk(Context c, String sid) {
        Conv cv = convs.get(sid);
        if (cv == null || cv.msgs.isEmpty()) return;
        String k = cv.msgs.get(cv.msgs.size() - 1).kind;
        if (!"question".equals(k) && !"permission".equals(k)) return;
        clear(c, sid);
    }
    /** 正挂着、且最后一条是「在等你」的会话（AgentService 据此对照 asks 撤旧卡）。 */
    static synchronized List<String> pendingAskSessions() {
        List<String> out = new ArrayList<>();
        for (Map.Entry<String, Conv> e : convs.entrySet()) {
            List<Msg> m = e.getValue().msgs;
            if (m.isEmpty()) continue;
            String k = m.get(m.size() - 1).kind;
            if ("question".equals(k) || "permission".equals(k)) out.add(e.getKey());
        }
        return out;
    }

    static synchronized boolean wasSeen(String id) { return seen.contains(id); }
    static synchronized void markSeen(String id) {
        seen.add(id);
        while (seen.size() > 500) { Iterator<String> it = seen.iterator(); it.next(); it.remove(); }
    }

    // —— 铃声 / 振动 ——
    /** 来了一条要提醒的：按设置 + 铃声模式 + 免打扰决定响不响、振不振。1.5 秒内只提醒一次（一下来好几条不连响）。 */
    static void alert(Context c, String kind, Prefs p) {
        if (p == null) p = prefs(c);
        if (!p.on || !canPost(c)) return;
        long now = System.currentTimeMillis();
        synchronized (MsgNotify.class) {
            if (now - lastAlert < 1500) return;
            lastAlert = now;
        }
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null && nm.getCurrentInterruptionFilter() > NotificationManager.INTERRUPTION_FILTER_ALL) return;   // 免打扰
            }
        } catch (Exception ignored) {}
        int mode = AudioManager.RINGER_MODE_NORMAL;
        try { AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE); if (am != null) mode = am.getRingerMode(); } catch (Exception ignored) {}
        if (mode == AudioManager.RINGER_MODE_SILENT) return;
        if (mode == AudioManager.RINGER_MODE_NORMAL && p.sound) playTone(c, p.tone, p.toneUri);
        if (p.vibrate) vibrate(c, p.vibe);
    }

    /** 提示音：默认（system / 不认识的值）= 手机自己的通知提示音；custom = 从手机里挑的；其余是内置的三个。 */
    static Uri toneUri(Context c, String tone, String custom) {
        if ("custom".equals(tone) && custom != null && !custom.isEmpty()) return Uri.parse(custom);
        if ("ding".equals(tone) || "drop".equals(tone) || "pop".equals(tone))
            return Uri.parse("android.resource://" + c.getPackageName() + "/raw/notice_" + tone);
        return RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
    }
    static synchronized void playTone(Context c, String tone, String custom) {
        try {
            if (playing != null) { try { playing.stop(); } catch (Exception ignored) {} }
            Ringtone r = RingtoneManager.getRingtone(c.getApplicationContext(), toneUri(c, tone, custom));
            if (r == null && !"system".equals(tone)) r = RingtoneManager.getRingtone(c.getApplicationContext(), toneUri(c, "system", ""));
            if (r == null) return;
            r.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            playing = r;
            r.play();
        } catch (Exception ignored) {}
    }

    static long[] pattern(String vibe) {
        if ("short".equals(vibe)) return new long[]{0, 160};
        if ("long".equals(vibe)) return new long[]{0, 420};
        return new long[]{0, 110, 90, 110};
    }
    static void vibrate(Context c, String vibe) {
        try {
            Vibrator v;
            if (Build.VERSION.SDK_INT >= 31) {
                android.os.VibratorManager vm = (android.os.VibratorManager) c.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                v = vm == null ? null : vm.getDefaultVibrator();
            } else {
                v = (Vibrator) c.getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (v == null || !v.hasVibrator()) return;
            long[] pt = pattern(vibe);
            if (Build.VERSION.SDK_INT >= 33) {
                v.vibrate(VibrationEffect.createWaveform(pt, -1),
                        android.os.VibrationAttributes.createForUsage(android.os.VibrationAttributes.USAGE_NOTIFICATION));
            } else if (Build.VERSION.SDK_INT >= 26) {
                v.vibrate(VibrationEffect.createWaveform(pt, -1),
                        new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION).build());
            } else {
                v.vibrate(pt, -1);
            }
        } catch (Exception ignored) {}
    }

    // —— 通知构造 ——
    private static boolean canPost(Context c) {
        try {
            if (Build.VERSION.SDK_INT >= 33
                    && c.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) return false;
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return false;
            if (Build.VERSION.SDK_INT >= 24 && !nm.areNotificationsEnabled()) return false;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = nm.getNotificationChannel(CH_MSG);
                if (ch != null && ch.getImportance() == NotificationManager.IMPORTANCE_NONE) return false;   // 用户在系统里关了这一类
            }
            return true;
        } catch (Exception e) { return true; }
    }

    static int idFor(String key) { return ID_BASE + (key.hashCode() & 0x3ff); }

    private static String label(Context c, String kind, String sub) {
        switch (kind) {
            case "question": return "offer".equals(sub) ? L.t(c, "建议新建会话", "Suggests a new session") : L.t(c, "待回复", "Awaiting reply");
            case "permission": return "plan".equals(sub) ? L.t(c, "计划待批准", "Plan awaiting approval") : L.t(c, "待批准", "Awaiting approval");
            case "done": return L.t(c, "已完成", "Completed");
            case "error": return L.t(c, "发生错误", "Something went wrong");
            default: return L.t(c, "提醒", "Reminder");
        }
    }
    private static String fallback(Context c, String kind) {
        switch (kind) {
            case "question": return L.t(c, "：有一个问题待选择", ": a question is awaiting your choice");
            case "permission": return L.t(c, "：有一项操作待批准", ": an action is awaiting approval");
            case "done": return L.t(c, "：回复已生成", ": response ready");
            case "error": return L.t(c, "：本轮未完成", ": this turn didn’t finish");
            default: return "";
        }
    }

    private static final int[] HUES = {18, 38, 152, 198, 222, 262, 330, 96};
    private static int hue(String key) { int h = 0; for (char ch : key.toCharArray()) h = h * 31 + ch; return HUES[(h & 0x7fffffff) % HUES.length]; }

    /** 会话头像：圆角方块、按会话取色的渐变底 + 会话名首字（与网页横幅同一套配色）。 */
    static Bitmap avatar(Context c, String key, String title, boolean routine) {
        int px = Math.round(64 * c.getResources().getDisplayMetrics().density);
        Bitmap b = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888);
        Canvas cv = new Canvas(b);
        int h = hue(key);
        Paint bg = new Paint(Paint.ANTI_ALIAS_FLAG);
        bg.setShader(new LinearGradient(0, 0, px, px,
                Color.HSVToColor(new float[]{h, 0.52f, 0.82f}), Color.HSVToColor(new float[]{h, 0.60f, 0.62f}), Shader.TileMode.CLAMP));
        cv.drawRoundRect(new RectF(0, 0, px, px), px * 0.28f, px * 0.28f, bg);
        Paint fg = new Paint(Paint.ANTI_ALIAS_FLAG);
        fg.setColor(Color.WHITE);
        if (routine) {
            fg.setStyle(Paint.Style.STROKE); fg.setStrokeWidth(px * 0.07f); fg.setStrokeCap(Paint.Cap.ROUND);
            float r = px * 0.28f, cx = px / 2f, cy = px / 2f;
            cv.drawCircle(cx, cy, r, fg);
            cv.drawLine(cx, cy, cx, cy - r * 0.62f, fg);
            cv.drawLine(cx, cy, cx + r * 0.5f, cy + r * 0.3f, fg);
            return b;
        }
        String s = title == null ? "" : title.trim();
        String ch = s.isEmpty() ? "C" : new String(Character.toChars(s.codePointAt(0))).toUpperCase();
        fg.setTextSize(px * 0.46f);
        fg.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        fg.setTextAlign(Paint.Align.CENTER);
        Paint.FontMetrics fm = fg.getFontMetrics();
        cv.drawText(ch, px / 2f, px / 2f - (fm.ascent + fm.descent) / 2f, fg);
        return b;
    }

    private static PendingIntent openIntent(Context c, String key, String sid) {
        // CLEAR_TOP：插件页压在主界面上面时光 SINGLE_TOP 不生效、会再建一个主界面（见 MainActivity.postNotif）
        Intent it = new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        if (sid != null && !sid.isEmpty()) it.putExtra(EXTRA_SESSION, sid);
        it.setAction("bridge.open." + key);   // 每个会话一个 action：PendingIntent 不互相顶掉 extra
        return PendingIntent.getActivity(c, idFor(key), it, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    @SuppressWarnings("deprecation")
    private static Notification build(Context c, String key, String sid, Conv cv) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, CH_MSG) : new Notification.Builder(c);
        Bitmap av = avatar(c, key, cv.title, "routine".equals(cv.sub));
        Msg last = cv.msgs.get(cv.msgs.size() - 1);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(cv.title)
         .setContentText(last.text)
         .setWhen(last.at).setShowWhen(true)
         .setAutoCancel(true)
         .setCategory(Notification.CATEGORY_MESSAGE)
         .setGroup(GROUP)
         .setNumber(cv.msgs.size())
         .setColor(0xFFD97757)
         .setContentIntent(openIntent(c, key, sid));
        if (Build.VERSION.SDK_INT < 26) {
            b.setPriority(Notification.PRIORITY_HIGH);
            b.setDefaults(0);
        }
        // 锁屏上的公开版本：只说有新消息（用户在锁屏设置里选了「隐藏敏感内容」时显示它）
        Notification.Builder pub = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, CH_MSG) : new Notification.Builder(c);
        pub.setSmallIcon(R.drawable.ic_stat_bridge).setContentTitle("Claude").setContentText(L.t(c, "你有一条新消息", "You have a new message"));
        b.setPublicVersion(pub.build());
        try {
            Notification.MessagingStyle st;
            if (Build.VERSION.SDK_INT >= 28) {
                android.app.Person me = new android.app.Person.Builder().setName(L.t(c, "我", "Me")).build();
                android.app.Person who = new android.app.Person.Builder().setName(cv.title).setKey(key).setIcon(Icon.createWithBitmap(av)).build();
                st = new Notification.MessagingStyle(me);
                st.setConversationTitle(cv.title);
                st.setGroupConversation(false);
                for (Msg m : cv.msgs) st.addMessage(new Notification.MessagingStyle.Message(m.text, m.at, who));
            } else {
                st = new Notification.MessagingStyle(L.t(c, "我", "Me"));
                st.setConversationTitle(cv.title);
                for (Msg m : cv.msgs) st.addMessage(m.text, m.at, cv.title);
                b.setLargeIcon(av);
            }
            b.setStyle(st);
        } catch (Exception e) {
            b.setStyle(new Notification.BigTextStyle().bigText(last.text));
            b.setLargeIcon(av);
        }
        return b.build();
    }

    /** 两个以上会话挂着时给一条组摘要（系统据此把它们折叠成一组，像微信）。 */
    private static void updateSummary(Context c) {
        if (convs.size() < 2) { cancel(c, ID_SUMMARY); return; }
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, CH_MSG) : new Notification.Builder(c);
        Notification.InboxStyle ib = new Notification.InboxStyle();
        int n = 0;
        for (Conv cv : convs.values()) { if (n++ < 6) ib.addLine(cv.title + "  " + cv.msgs.get(cv.msgs.size() - 1).text); }
        String sum = L.n(c, convs.size(), "{n} 个会话有新消息", "{n} session has new messages", "{n} sessions have new messages");
        ib.setSummaryText(sum);
        Intent it = new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle("Claude").setContentText(sum)
         .setStyle(ib)
         .setGroup(GROUP).setGroupSummary(true)
         .setAutoCancel(true)
         .setColor(0xFFD97757)
         .setContentIntent(PendingIntent.getActivity(c, ID_SUMMARY, it, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        if (Build.VERSION.SDK_INT >= 26) b.setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN);
        notify(c, ID_SUMMARY, b.build());
    }

    private static void notify(Context c, int id, Notification n) {
        try { NotificationManager m = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE); if (m != null) m.notify(id, n); } catch (Exception ignored) {}
    }
    private static void cancel(Context c, int id) {
        try { NotificationManager m = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE); if (m != null) m.cancel(id); } catch (Exception ignored) {}
    }
}
