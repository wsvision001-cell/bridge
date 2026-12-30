package com.claudebridge.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Map;
import java.util.Set;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 后台跟踪「当前 Claude 轮」的前台服务。
 *
 * 为什么需要它：离线壳的通知本来由 WebView 的 JS 驱动，App 退后台久了 JS 会被冻结，
 * 「完成」事件要等回前台才到。本服务作为原生前台服务独立运行，自己读
 * SharedPreferences 里的 PC 地址 + admin token，轮询 PC 的 /api/active，于是即使
 * App 退到后台、锁屏、甚至 Activity 被系统回收，也能在通知栏显示「处理中」并在
 * 跑完时弹「完成」。
 *
 * 只对 Claude 有意义：Claude 的 currentGen 在客户端断开后仍在 PC 上继续（可重连），
 * 所以值得后台跟踪。
 *
 * 前端在 send()（此刻必为前台）时 startAgentWatch() 拉起本服务，避开 Android 12+
 * 「后台不准启动前台服务」的限制。前台收尾时 stopAgentWatch() 投递 stop（不重复弹
 * 完成）；后台收尾时 JS 已冻结、不会投递，由本服务自己的轮询发现完成并弹通知。
 *
 * 会话消息通知（2026-11-07）：服务端 /api/active 带 notices（src/runtime/notices.mjs）时进「按会话」模式——
 * 每条通知交给 MsgNotify（每个会话单独一条、带会话名、自己放铃声振动），不再弹笼统的「Claude · 完成」，
 * 也不再理会前台收尾的 stop（按会话的通知不会重复，而别的会话可能还在跑）；没有会话在跑就自己收工。
 * 「后台保持接收」（设置 › 通用 › 通知）开着时常驻：没有会话在跑也每 15 秒看一眼，电脑上 / 定时任务发起的会话
 * 有动静照样通知；连不上就逐步放慢重试，不放弃。旧服务端（没有 notices）走下面原来的 pushes / asks / 完成那一套。
 */
public class AgentService extends Service {
    static final String CH_AGENT = "bridge_agent";   // 静默常驻（进度快照）
    static final String CH_DONE  = "bridge_done";    // 响铃一次（完成）
    static final String CH_ALERT = "bridge_alert";   // 横幅（模型主动推送 / 在等你回答）
    static final int ID_PROGRESS = 7001;             // 与 JS 端 AGENT_NOTIF_ID 一致，前后台共用一条
    static final int ID_DONE     = 7002;
    static final int ID_PUSH_BASE = 7100;            // 7100–7355：模型推送（按 id 散列，同一条不重复）
    static final int ID_ASK_BASE  = 7400;            // 7400–7655：等你回答（按会话散列，问题落定即撤）
    static final String ACTION_STOP = "stop";

    private volatile boolean running = false;
    private volatile boolean stoppedByUser = false;
    private Thread worker;
    // 本服务这次跟踪期间已经弹过的推送 / 正挂着的「等你回答」（id → 通知 id）
    private final Set<String> seenPushes = new HashSet<>();
    private final Map<String, Integer> shownAsks = new HashMap<>();
    private long watchStartedAt = 0;
    // 服务端带 notices（按会话通知）：进程级记住，前台收尾的 stop 据此忽略
    static volatile boolean noticesMode = false;
    private volatile String lastTitle = null, lastText = null;
    private volatile boolean lastSpin = true;

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        PerfWatch.ensure(this);
        ensureChannels(this);
    }

    /** 通道幂等创建：Activity 没起过（服务被系统单独重建）时也要有通道，否则 26+ 发不出通知。 */
    static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (nm.getNotificationChannel(CH_AGENT) == null) {
            NotificationChannel a = new NotificationChannel(CH_AGENT, L.t(ctx, "Agent 进度", "Agent progress"), NotificationManager.IMPORTANCE_LOW);
            a.setDescription(L.t(ctx, "显示 Claude 正在处理的实时状态", "Shows what Claude is working on in real time"));
            a.setShowBadge(false);
            nm.createNotificationChannel(a);
        }
        if (nm.getNotificationChannel(CH_DONE) == null) {
            NotificationChannel d = new NotificationChannel(CH_DONE, L.t(ctx, "任务完成", "Completed tasks"), NotificationManager.IMPORTANCE_DEFAULT);
            nm.createNotificationChannel(d);
        }
        MsgNotify.ensureChannel(ctx, false);
        if (nm.getNotificationChannel(CH_ALERT) == null) {
            NotificationChannel al = new NotificationChannel(CH_ALERT, L.t(ctx, "Claude 提醒", "Claude alerts"), NotificationManager.IMPORTANCE_HIGH);
            al.setDescription(L.t(ctx, "Claude 推送的提醒与待回复的问题", "Alerts from Claude and questions awaiting your reply"));
            nm.createNotificationChannel(al);
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            if (running && noticesMode) return START_STICKY;   // 按会话通知不会重复弹；别的会话可能还在跑，跟踪不停
            stoppedByUser = true;
            stopProgressAndSelf();
            return START_NOT_STICKY;
        }
        // 必须在拉起后尽快前台化（Android 14+ 需带类型 + 对应权限；类型见 manifest = specialUse）。
        // 已经在跑（又一次 startAgentWatch）：沿用眼下显示的那条，别把「在线」闪回「处理中」
        Notification n = running && lastTitle != null ? buildProgress(lastTitle, lastText, lastSpin)
                : buildProgress(L.t(this, "Claude · 处理中", "Claude · Working"), L.t(this, "正在处理…", "Working…"), true);
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                // specialUse：见 manifest 注释——dataSync 的 6h/24h 上限会静默掐掉长任务跟踪。
                startForeground(ID_PROGRESS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(ID_PROGRESS, n);
            }
        } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }

        if (!running) {
            running = true;
            stoppedByUser = false;
            worker = new Thread(this::loop);
            worker.start();
        }
        // STICKY：被系统(内存压力)杀掉后重建继续跟踪（null intent，loop 会重读 /api/active）。
        return START_STICKY;
    }

    private void loop() {
        SharedPreferences sp = getSharedPreferences("bridge", MODE_PRIVATE);
        boolean sawActive = false, idleShown = false;
        int errCount = 0, idleCount = 0;
        watchStartedAt = System.currentTimeMillis();
        long deadline = watchStartedAt + 6L * 3600 * 1000;   // 6 小时硬上限防僵尸（「后台保持接收」开着时不设）

        while (running) {
            // 每拍现读：换服务器 / 换账号 / 设置里开关「后台保持接收」都即时跟上
            String base = sp.getString("bridge-server", "");
            String token = sp.getString("bridge-token", null);
            if (base == null || base.isEmpty() || token == null || token.isEmpty()) break;
            base = base.replaceAll("/+$", "");
            MsgNotify.Prefs pf = MsgNotify.prefs(this);
            boolean keep = pf.on && pf.keepAlive;
            if (!keep && System.currentTimeMillis() > deadline) break;

            long sleep = 5000;
            JSONObject st = fetchActive(base, token);
            if (st == null) {
                errCount++;
                if (!keep && errCount >= 6) break;     // 连续 ~30s 连不上 PC → 放弃
                if (keep) sleep = Math.min(60000, 5000L * errCount);
            } else {
                errCount = 0;
                noticesMode = st.has("notices");
                // 先弹提醒再判完成：这一轮最后几秒推的那条，也赶在「完成」之前送到。
                if (noticesMode) handleNotices(st); else handleAlerts(st);
                boolean claudeActive = st.optBoolean("active", false);
                // ext：别的分页（Antigravity）在跑的轮——顶层 active / runs 只说 Claude，光看它会在 agy 还干着活时就收工
                JSONObject extRun = firstExtRun(st);
                int extRuns = countExtRuns(st);
                boolean active = claudeActive || extRuns > 0;
                if (active) {
                    sawActive = true; idleCount = 0; idleShown = false;
                    JSONArray runs = st.optJSONArray("runs");
                    int nRuns = (claudeActive ? (runs == null ? 1 : Math.max(1, runs.length())) : 0) + extRuns;
                    // 只有一家在跑就写它的名字；两家都有（或一家好几轮）只说几个会话
                    String who = claudeActive ? (extRuns > 0 ? "bridge" : "Claude") : extLabel(st);
                    String head = nRuns > 1 ? L.n(this, nRuns, who + " · {n} 个会话运行中", who + " · {n} session running", who + " · {n} sessions running")
                            : L.t(this, who + " · 处理中", who + " · Working");
                    String text = claudeActive ? st.optString("userText", "") : (extRun == null ? "" : extRun.optString("userText", ""));
                    long started = claudeActive ? st.optLong("startedAt", 0) : (extRun == null ? 0 : extRun.optLong("startedAt", 0));
                    updateProgress(head, snippetWithElapsed(text, started), true);
                } else if (keep) {
                    sawActive = false; idleCount++;
                    sleep = 15000;
                    if (!idleShown) {
                        idleShown = true;
                        updateProgress(L.t(this, "Claude · 在线", "Claude · Online"),
                                L.t(this, "会话待处理、已完成或失败时将发送通知。", "You’ll be notified when a session needs your input, completes, or fails."), false);
                    }
                } else if (sawActive) {
                    onCompleted();                      // active→inactive：这一轮跑完了
                    return;
                } else if (++idleCount >= 3) {
                    break;                              // 始终没看到 active（秒完/没起来）→ 静默退出
                }
            }
            try { Thread.sleep(sleep); } catch (InterruptedException e) { break; }
        }
        stopProgressAndSelf();
    }

    /**
     * 按会话模式：/api/active 的 notices 每条交给 MsgNotify（按会话一条、铃声振动）。App 在前台时不弹
     * （网页自己出横幅），但记为已处理，切后台后不补弹旧的；只认本服务开始跟踪以来的（按服务端给的 ageMs）。
     * 「在等你」的那条，问题在别处答掉了（asks 里没了这个会话）就撤掉，别留一条过时的。
     */
    private void handleNotices(JSONObject st) {
        boolean quiet = MainActivity.inForeground;
        long tracked = System.currentTimeMillis() - watchStartedAt + 15000;
        JSONArray arr = st.optJSONArray("notices");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject n = arr.optJSONObject(i);
                if (n == null) continue;
                String id = n.optString("id", "");
                if (id.isEmpty() || MsgNotify.wasSeen(id)) continue;
                if (quiet || n.optLong("ageMs", Long.MAX_VALUE) > tracked) { MsgNotify.markSeen(id); continue; }
                MsgNotify.post(this, n, true);
            }
        }
        Set<String> askSids = new HashSet<>();
        JSONArray asks = st.optJSONArray("asks");
        if (asks != null) for (int i = 0; i < asks.length(); i++) {
            JSONObject a = asks.optJSONObject(i);
            if (a != null) askSids.add(a.optString("sessionId", ""));
        }
        // 别的分页（Antigravity）在等人的卡在 ext[].asks 里：不并进来的话，它的「在等你」刚弹出就会被当成「已在别处答掉」撤走
        JSONArray ext = st.optJSONArray("ext");
        if (ext != null) for (int i = 0; i < ext.length(); i++) {
            JSONObject e = ext.optJSONObject(i);
            JSONArray ea = e == null ? null : e.optJSONArray("asks");
            if (ea != null) for (int j = 0; j < ea.length(); j++) {
                JSONObject a = ea.optJSONObject(j);
                if (a != null) askSids.add(a.optString("sessionId", ""));
            }
        }
        for (String sid : MsgNotify.pendingAskSessions()) if (!askSids.contains(sid)) MsgNotify.retractAsk(this, sid);
    }

    // —— /api/active 的 ext：[{ agent, label, runs:[{ sessionId, userText, startedAt }], asks }]（老服务端没有这个字段）——
    private static int countExtRuns(JSONObject st) {
        JSONArray ext = st.optJSONArray("ext");
        int n = 0;
        if (ext != null) for (int i = 0; i < ext.length(); i++) {
            JSONObject e = ext.optJSONObject(i);
            JSONArray r = e == null ? null : e.optJSONArray("runs");
            if (r != null) n += r.length();
        }
        return n;
    }
    private static JSONObject firstExtRun(JSONObject st) {
        JSONArray ext = st.optJSONArray("ext");
        if (ext != null) for (int i = 0; i < ext.length(); i++) {
            JSONObject e = ext.optJSONObject(i);
            JSONArray r = e == null ? null : e.optJSONArray("runs");
            if (r != null && r.length() > 0) return r.optJSONObject(0);
        }
        return null;
    }
    private static String extLabel(JSONObject st) {
        JSONArray ext = st.optJSONArray("ext");
        if (ext != null) for (int i = 0; i < ext.length(); i++) {
            JSONObject e = ext.optJSONObject(i);
            JSONArray r = e == null ? null : e.optJSONArray("runs");
            if (r != null && r.length() > 0) { String l = e.optString("label", ""); return l.isEmpty() ? "bridge" : l; }
        }
        return "bridge";
    }

    /** 系统判前台服务超时（A14+ 配额；specialUse 正常不触发，兜底防
        ForegroundServiceDidNotStopInTimeException 崩溃）。必须自行停服。 */
    @Override public void onTimeout(int startId) {
        running = false;
        stopProgressAndSelf();
    }

    /**
     * /api/active 里的 pushes（模型用 PushNotification 主动推的提醒）与 asks（这一轮在等你回答的问题）
     * → 横幅通知。App 正在前台时不弹（人就在看，界面上已经有了），但照样记为已处理，切后台后不补弹旧的。
     * 推送按服务端给的 ageMs 判新旧（不比两端时钟）：只认本服务开始跟踪以来的。
     */
    private synchronized void handleAlerts(JSONObject st) {
        boolean quiet = MainActivity.inForeground;
        long tracked = System.currentTimeMillis() - watchStartedAt + 15000;
        JSONArray pushes = st.optJSONArray("pushes");
        if (pushes != null) {
            for (int i = 0; i < pushes.length(); i++) {
                JSONObject p = pushes.optJSONObject(i);
                if (p == null) continue;
                String id = p.optString("id", "");
                if (id.isEmpty() || seenPushes.contains(id)) continue;
                seenPushes.add(id);
                if (quiet || p.optLong("ageMs", Long.MAX_VALUE) > tracked) continue;
                notify(ID_PUSH_BASE + (id.hashCode() & 0xff), buildAlert("Claude", p.optString("message", "")));
            }
        }
        JSONArray asks = st.optJSONArray("asks");
        Set<String> now = new HashSet<>();
        if (asks != null) {
            for (int i = 0; i < asks.length(); i++) {
                JSONObject a = asks.optJSONObject(i);
                if (a == null) continue;
                String id = a.optString("id", "");
                if (id.isEmpty()) continue;
                now.add(id);
                if (shownAsks.containsKey(id)) continue;
                int nid = ID_ASK_BASE + (a.optString("sessionId", id).hashCode() & 0xff);
                shownAsks.put(id, nid);
                if (quiet) continue;
                String q = a.optString("question", "");
                notify(nid, buildAlert(L.t(this, "Claude · 待回复", "Claude · Awaiting reply"), q.isEmpty() ? a.optString("header", "") : q));
            }
        }
        // 问题已经答了 / 这一轮收了：撤掉那条「在等你」
        for (Iterator<Map.Entry<String, Integer>> it = shownAsks.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<String, Integer> e = it.next();
            if (!now.contains(e.getKey())) { cancel(e.getValue()); it.remove(); }
        }
    }

    private synchronized void cancelAsks() {
        for (Integer nid : shownAsks.values()) cancel(nid);
        shownAsks.clear();
    }

    private void onCompleted() {
        cancelAsks();
        if (!stoppedByUser && !noticesMode) {   // 按会话模式：完成那条已经按会话弹过了
            cancel(ID_PROGRESS);
            notify(ID_DONE, buildDone(L.t(this, "Claude · 已完成", "Claude · Done"), L.t(this, "回复已生成，点击查看", "Response ready. Tap to view.")));
        }
        running = false;
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
        stopSelf();
    }

    private JSONObject fetchActive(String base, String token) {
        HttpURLConnection c = null;
        try {
            URL u = new URL(base + "/api/active");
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

    private String snippetWithElapsed(String userText, long startedAt) {
        String s = userText == null ? "" : userText.replaceAll("\\s+", " ").trim();
        if (s.length() > 60) s = s.substring(0, 60) + "…";
        String el = "";
        boolean en = L.en(this);
        if (startedAt > 0) {
            long sec = Math.max(0, (System.currentTimeMillis() - startedAt) / 1000);
            el = en ? (sec >= 60 ? (sec / 60) + "m " + (sec % 60) + "s" : sec + "s")
                    : (sec >= 60 ? (sec / 60) + "分" + (sec % 60) + "秒" : sec + "秒");
        }
        if (s.isEmpty()) return el.isEmpty() ? (en ? "Working…" : "正在处理…") : (en ? "Running for " + el : "已运行 " + el);
        return el.isEmpty() ? s : (s + " · " + el);
    }

    // —— 通知构造 ——
    private NotificationManager nm() { return (NotificationManager) getSystemService(NOTIFICATION_SERVICE); }
    private PendingIntent openApp() {
        // CLEAR_TOP：插件页压在主界面上面时光 SINGLE_TOP 不生效、会再建一个主界面（见 MainActivity.postNotif）
        Intent it = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
    private Notification buildProgress(String title, String text, boolean spinning) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CH_AGENT) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(title).setContentText(text)
         .setOngoing(true).setOnlyAlertOnce(true)
         .setContentIntent(openApp());
        if (spinning) b.setProgress(0, 0, true);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
        return b.build();
    }
    private Notification buildDone(String title, String text) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CH_DONE) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(title).setContentText(text)
         .setAutoCancel(true).setContentIntent(openApp());
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_DEFAULT);
        return b.build();
    }
    private Notification buildAlert(String title, String text) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CH_ALERT) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_stat_bridge)
         .setContentTitle(title).setContentText(text)
         .setStyle(new Notification.BigTextStyle().bigText(text))
         .setAutoCancel(true).setContentIntent(openApp());
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);
        return b.build();
    }
    private void updateProgress(String title, String text, boolean spinning) {
        lastTitle = title; lastText = text; lastSpin = spinning;
        notify(ID_PROGRESS, buildProgress(title, text, spinning));
    }
    private void notify(int id, Notification n) { try { NotificationManager m = nm(); if (m != null) m.notify(id, n); } catch (Exception ignored) {} }
    private void cancel(int id) { try { NotificationManager m = nm(); if (m != null) m.cancel(id); } catch (Exception ignored) {} }

    private void stopProgressAndSelf() {
        cancelAsks();
        running = false;
        if (worker != null) worker.interrupt();
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
        stopSelf();
    }

    @Override public void onDestroy() {
        running = false;
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }
}
