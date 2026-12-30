package com.claudebridge.app;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/**
 * P8（K35）：后台跟踪 dimensio（harness 分页）的对话——「在等你批准 / 回答 / 审计划」与「跑完了」。
 *
 * 为什么需要它：dimensio 的网页通知靠 WebView 里的 JS（全局事件通道），App 久在后台 / 锁屏时 JS 被冻结，
 * 卡片挂在那儿却没人知道（harness 的倒计时到点就按拒绝 / 合理假设落定了）。本服务在网页发起一轮时由 JS 拉起
 * （此刻必在前台，避开 Android 12+「后台不准启动前台服务」），自己读 SharedPreferences 里的 PC 地址 + 令牌，
 * 每 5 秒轮询一次 /api/harness/pending（bridge 反代到 harness 的 /api/pending）：
 *   · 新出现的等待（按卡片 id 去重；第一次轮询看到的只作基线——发起那一刻人在看）→ 响铃通知；
 *   · 在跑的对话不见了（跑完了）→ 通知「完成」；
 *   · App 在前台时不发（网页自己会提示，卡片就在眼前）；
 *   · 连着 3 次没有在跑 / 在等的对话就收工；连不上约 30 秒放弃；硬上限 3 小时防僵尸。
 * 通知正文只放终态事实（在等哪一类、哪个工具、对话标题），不放命令、路径、模型原文。
 * 与 AgentService（Claude 分页）互不干扰：各自的通知 id，共用通知通道。
 */
public class HarnessWatchService extends Service {
    static final int ID_PROGRESS = 7101;
    static final int ID_ALERT_BASE = 7200;
    // 网页据此不再自己发系统通知（同一件事不响两次）
    static volatile boolean watching = false;

    private volatile boolean running = false;
    private Thread worker;

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        PerfWatch.ensure(this);
        AgentService.ensureChannels(this);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        Notification n = buildProgress(L.t(this, "dimensio · 跟踪中", "dimensio · Watching"),
                L.t(this, "运行中的对话待处理或已完成时将发送通知。", "You’ll be notified when a running chat needs your input or completes."));
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(ID_PROGRESS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(ID_PROGRESS, n);
            }
        } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }
        if (!running) {
            running = true;
            watching = true;
            worker = new Thread(this::loop);
            worker.start();
        }
        return START_STICKY;
    }

    private void loop() {
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        String base = sp.getString("bridge-server", "");
        String token = sp.getString("bridge-token", null);
        if (base == null || base.isEmpty() || token == null || token.isEmpty()) { finish(); return; }
        base = base.replaceAll("/+$", "");

        Set<String> notified = new HashSet<>();
        Map<String, String> titles = new HashMap<>();
        Set<String> wasRunning = new HashSet<>();
        boolean baseline = true;
        int errCount = 0, idleCount = 0;
        long deadline = System.currentTimeMillis() + 3L * 60 * 60 * 1000;

        while (running && System.currentTimeMillis() < deadline) {
            JSONObject st = fetchPending(base, token);
            if (st == null) {
                if (++errCount >= 6) break;
            } else {
                errCount = 0;
                JSONArray rows = st.optJSONArray("sessions");
                Set<String> nowRunning = new HashSet<>();
                int waitingCount = 0;
                boolean quiet = MainActivity.inForeground;
                // dimensio 的通知偏好（权限请求 / 提问 / 任务完成三项；旧 harness 不带 notify = 全开）
                JSONObject nf = st.optJSONObject("notify");
                boolean nPerm = nf == null || nf.optBoolean("permission", true);
                boolean nAsk = nf == null || nf.optBoolean("question", true);
                boolean nDone = nf == null || nf.optBoolean("done", true);
                for (int i = 0; rows != null && i < rows.length(); i++) {
                    JSONObject r = rows.optJSONObject(i);
                    if (r == null) continue;
                    String id = r.optString("id", "");
                    titles.put(id, r.optString("title", ""));
                    if (r.optBoolean("running", false)) nowRunning.add(id);
                    JSONObject w = r.optJSONObject("waiting");
                    if (w == null) continue;
                    waitingCount++;
                    String kind = w.optString("kind", "");
                    boolean kindOn = "ask".equals(kind) ? nAsk : nPerm;   // permission / plan 都归「权限请求」
                    if (notified.add(w.optString("id", "")) && !baseline && !quiet && kindOn) {
                        alert(w.optString("id", ""), "dimensio · " + waitTitle(kind), waitText(name(titles.get(id)), kind, w.optString("tool", "")));
                    }
                }
                for (String id : wasRunning) {
                    if (!nowRunning.contains(id) && !baseline && !quiet && nDone) {
                        alert("done:" + id, L.t(this, "dimensio · 已完成", "dimensio · Done"),
                                name(titles.get(id)) + L.t(this, "本轮已完成", ": completed"));   // 与网页 notify-policy 的英文一致
                    }
                }
                wasRunning = nowRunning;
                baseline = false;
                if (nowRunning.isEmpty() && waitingCount == 0) {
                    if (++idleCount >= 3) break;
                } else {
                    idleCount = 0;
                    updateProgress(waitingCount > 0 ? L.t(this, "dimensio · 待处理", "dimensio · Needs input") : L.t(this, "dimensio · 处理中", "dimensio · Working"),
                            waitingCount > 0
                                    ? L.n(this, waitingCount, "{n} 个对话待处理", "{n} chat needs input", "{n} chats need input")
                                    : L.n(this, nowRunning.size(), "{n} 个对话运行中", "{n} chat running", "{n} chats running"));
                }
            }
            try { Thread.sleep(5000); } catch (InterruptedException e) { break; }
        }
        finish();
    }

    // 英文与网页端同一组通知（harness/web/src/lib/notify-policy.ts 的字典值）逐字一致。
    private String waitTitle(String kind) {
        switch (kind) {
            case "permission": return L.t(this, "待批准", "Awaiting approval");
            case "ask": return L.t(this, "待回复", "Awaiting reply");
            case "plan": return L.t(this, "计划待批准", "Plan awaiting approval");
            default: return L.t(this, "待处理", "Pending");
        }
    }

    /** 通知正文：{对话名}{在等什么}。英文以对话名作主语（name() 已按语言给出「…」/“…” 或「某个对话」/A chat）。 */
    private String waitText(String who, String kind, String tool) {
        boolean hasTool = tool != null && !tool.isEmpty();
        if (L.en(this)) {
            switch (kind) {
                case "permission": return who + " is awaiting approval" + (hasTool ? " (" + tool + ")" : "");
                case "ask": return who + " is awaiting your reply";
                case "plan": return who + " submitted a plan for approval";
                default: return who + " needs your input";
            }
        }
        switch (kind) {
            case "permission": return who + "待批准" + (hasTool ? "（" + tool + "）" : "");
            case "ask": return who + "待回复";
            case "plan": return who + "已提交计划，待批准";
            default: return who + "待处理";
        }
    }

    private String name(String title) {
        String t = title == null ? "" : title.replaceAll("\\s+", " ").trim();
        boolean en = L.en(this);
        if (t.isEmpty()) return en ? "A chat" : "某个对话";
        if (t.length() > 24) t = t.substring(0, 24) + "…";
        return en ? "“" + t + "”" : "「" + t + "」";
    }

    private JSONObject fetchPending(String base, String token) {
        HttpURLConnection c = null;
        try {
            URL u = new URL(base + "/api/harness/pending");
            c = (HttpURLConnection) u.openConnection();
            c.setRequestMethod("GET");
            c.setRequestProperty("Authorization", "Bearer " + token);
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            if (c.getResponseCode() != 200) return null;
            BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
            return new JSONObject(sb.toString());
        } catch (Exception e) {
            return null;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    // —— 通知 ——
    private NotificationManager nm() { return (NotificationManager) getSystemService(NOTIFICATION_SERVICE); }
    private PendingIntent openApp() {
        // CLEAR_TOP：插件页压在主界面上面时光 SINGLE_TOP 不生效、会再建一个主界面（见 MainActivity.postNotif）
        Intent it = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(this, 1, it, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
    private Notification buildProgress(String title, String text) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, AgentService.CH_AGENT) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(title).setContentText(text)
         .setOngoing(true).setOnlyAlertOnce(true)
         .setContentIntent(openApp());
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
        return b.build();
    }
    private void alert(String key, String title, String text) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, AgentService.CH_DONE) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(title).setContentText(text)
         .setAutoCancel(true).setContentIntent(openApp());
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_DEFAULT);
        // 同一张卡 / 同一次完成用同一个 id：重复触发只替换，不堆叠
        int id = ID_ALERT_BASE + (key.hashCode() & 0x7fffffff) % 1000;
        try { NotificationManager m = nm(); if (m != null) m.notify(id, b.build()); } catch (Exception ignored) {}
    }
    private void updateProgress(String title, String text) {
        try { NotificationManager m = nm(); if (m != null) m.notify(ID_PROGRESS, buildProgress(title, text)); } catch (Exception ignored) {}
    }

    private void finish() {
        running = false;
        watching = false;
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
        stopSelf();
    }

    @Override public void onTimeout(int startId) { finish(); }

    @Override public void onDestroy() {
        running = false;
        watching = false;
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }
}
