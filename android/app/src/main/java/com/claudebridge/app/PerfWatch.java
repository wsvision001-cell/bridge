package com.claudebridge.app;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.hardware.display.DisplayManager;
import android.net.TrafficStats;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.PowerManager;
import android.os.Process;
import android.os.SystemClock;
import android.os.health.HealthStats;
import android.os.health.SystemHealthManager;
import android.os.health.UidHealthStats;
import android.provider.Settings;
import android.system.Os;
import android.system.OsConstants;
import android.view.Display;
import android.view.FrameMetrics;
import android.view.Window;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.zip.GZIPOutputStream;

/**
 * 性能监控（设置 › 通用）：用户照常用，它在一旁记下每段时间的耗电、帧率、线程 CPU，连同网页那边报来的
 * 「正在放哪些动画、谁在要帧、哪段脚本卡住」，存成 jsonl 传给所连的服务器，由 src/runtime/perf/ 汇总成报告。
 *
 * 一段（窗口）在前台是 10 秒、后台是 60 秒，换了画面立刻断开另起一段，所以每段只属于一种画面。
 * 自己不能成为耗电的原因：
 *   · 不持唤醒锁。定时用 Handler（按 uptimeMillis 走），手机深睡时它跟着停，不会把手机叫醒；
 *   · 读数都在一条后台优先级的线程上；它自己花的 CPU 也单独记（cpu.self），报告里看得到；
 *   · 逐帧数据只在手指操作期间全收，静置时每段抽 2 秒。
 *
 * 网页渲染进程在独立沙箱里，本进程读不到它的 /proc。它的 CPU 只能从系统的「本应用健康快照」减去本进程得到（uid），
 * 系统几分钟才更新一次、而且充电时不累计，汇总时按两次更新之间的整段来算。
 */
final class PerfWatch {
    // 不用 bridge- 开头：那些键归网页管，切换服务器时会整套存档、换掉，监控开没开是这台手机自己的事
    private static final String KEY = "perf_on";
    private static final String TAG = "BridgePerf";
    private static final long FG_MS = 10_000, BG_MS = 60_000, PROBE_MS = 2_000;
    private static final long IDLE_FRAMES_MS = 2_000, TOUCH_TAIL_MS = 1_200;
    private static final long HEALTH_GAP_MS = 30_000, HEALTH_BG_GAP_MS = 10 * 60_000L, UPLOAD_GAP_MS = 10 * 60_000L;
    private static final int KEEP_DAYS = 7, CHUNK = 1 << 20, FLUSH_AT = 24 << 10, WEB_MAX = 24 << 10;
    private static final long KEEP_BYTES = 40L << 20;

    private static volatile PerfWatch me;

    // ———————————————————————————— 外面调的 ————————————————————————————

    static boolean enabled(Context c) { return "1".equals(prefs(c).getString(KEY, null)); }

    /** 开着就跑起来；界面和几个常驻服务的 onCreate 都调（进程可能只为服务而起）。已经在跑或没开就什么也不做 */
    static synchronized void ensure(Context c) {
        if (me == null && enabled(c)) me = new PerfWatch(c.getApplicationContext());
    }

    static synchronized void setOn(Context c, boolean on) {
        SharedPreferences.Editor e = prefs(c).edit();
        if (on) {
            if (!enabled(c)) e.putString(KEY, "1").putLong("perf_since", System.currentTimeMillis()).putLong("perf_fg_ms", 0).remove("perf_err");
            e.apply();
            ensure(c);
        } else {
            e.remove(KEY).apply();
            PerfWatch p = me;
            me = null;
            if (p != null) p.shutdown();
        }
    }

    /** 界面到前台 / 离开前台（UI 线程） */
    static void foreground(Activity a, WebView w, boolean on) { PerfWatch p = me; if (p != null) p.onForeground(a, w, on); }

    /** 每个触摸事件都经过这里：没开时只有一次读静态字段的开销 */
    static void touch() { PerfWatch p = me; if (p != null) p.onTouch(); }

    /** 网页换了画面：web 是上一种画面攒下的数据 */
    static void scene(String scene, String web) {
        PerfWatch p = me;
        if (p == null || scene == null || scene.length() > 200) return;
        p.h.post(() -> p.onScene(scene, web));
    }

    /** 给设置页看的状态 */
    static String state(Context c) {
        SharedPreferences sp = prefs(c);
        JSONObject o = new JSONObject();
        try {
            boolean on = enabled(c);
            o.put("on", on);
            if (on) o.put("since", sp.getLong("perf_since", 0)).put("fgMs", sp.getLong("perf_fg_ms", 0));
            o.put("sentAt", sp.getLong("perf_sent_at", 0));
            String err = sp.getString("perf_err", null);
            if (err != null) o.put("err", err);
        } catch (Exception ignored) {}
        return o.toString();
    }

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("bridge", Context.MODE_PRIVATE); }

    // ———————————————————————————— 一次运行 ————————————————————————————

    private final Context ctx;
    private final SharedPreferences sp;
    private final HandlerThread thread;
    private final Handler h, ui = new Handler(Looper.getMainLooper());
    private final String boot = UUID.randomUUID().toString().substring(0, 8);
    private final PowerManager pm;
    private final BatteryManager bm;
    private final long tickMs;
    private volatile boolean fg, stopped;

    // 以下只在监控线程上读写
    private int n;
    private String scene = "boot", file = "";   // 网页还没起来的那一段叫 boot
    private long sceneAt, winEl, winUp, lastHealth, lastUpload;
    private long prevCpu, prevRx, prevTx;
    private int prevWall;
    private Map<Integer, Long> prevTicks = new HashMap<>();
    private long curSum, busySum, mhzSum; private int curN, gpuN;
    private boolean gpuDead;
    private final StringBuilder buf = new StringBuilder();
    private long fgMs;
    private final byte[] rd = new byte[1024];

    private PerfWatch(Context c) {
        ctx = c; sp = prefs(c);
        pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
        bm = (BatteryManager) c.getSystemService(Context.BATTERY_SERVICE);
        long hz = 100;
        try { hz = Os.sysconf(OsConstants._SC_CLK_TCK); } catch (Throwable ignored) {}
        tickMs = Math.max(1, 1000 / Math.max(1, hz));
        fgMs = sp.getLong("perf_fg_ms", 0);
        thread = new HandlerThread(TAG, Process.THREAD_PRIORITY_BACKGROUND);
        thread.start();
        h = new Handler(thread.getLooper());
        h.post(() -> { sceneAt = SystemClock.elapsedRealtime(); begin(); });
    }

    private void shutdown() {
        ui.post(this::unwatchFrames);
        h.post(() -> { close(null, false); flush(); stopped = true; h.removeCallbacksAndMessages(null); upload(); thread.quitSafely(); });
    }

    // ———————————————————————————— 分段 ————————————————————————————

    private final Runnable tick = () -> { close(null, true); begin(); };
    private final Runnable probe = new Runnable() {
        @Override public void run() { probe(); if (fg && !stopped) h.postDelayed(this, PROBE_MS); }
    };

    private void begin() {
        if (stopped) return;
        winEl = SystemClock.elapsedRealtime(); winUp = SystemClock.uptimeMillis();
        curSum = busySum = mhzSum = 0; curN = gpuN = 0;
        takeFrames(null);
        prevCpu = selfCpu(); prevTicks = threads(null, 0);
        int uid = Process.myUid();
        prevRx = TrafficStats.getUidRxBytes(uid); prevTx = TrafficStats.getUidTxBytes(uid);
        prevWall = com.claudebridge.app.nh.NativeWall.frames;
        h.removeCallbacks(tick); h.removeCallbacks(probe); ui.removeCallbacks(idleFrames);
        h.postDelayed(tick, fg ? FG_MS : BG_MS);
        if (fg) {
            h.postDelayed(probe, PROBE_MS / 2);
            ui.postDelayed(idleFrames, 1500);
        }
    }

    /** 这一段收尾并写下。ask：向网页要它那半边（换画面时网页自己带来了，关掉监控时不等） */
    private void close(String web, boolean ask) {
        long el = SystemClock.elapsedRealtime(), ms = el - winEl;
        if (stopped || ms < 50) return;   // 一晃而过的不成段，网页那半边也跟着不要：挂到上一段头上会盖掉它自己的
        final int id = ++n;
        try {
            if (curN == 0) probe();
            JSONObject o = new JSONObject();
            o.put("k", "s").put("n", id).put("t", System.currentTimeMillis()).put("ms", ms).put("up", SystemClock.uptimeMillis() - winUp);
            o.put("fg", fg ? 1 : 0).put("on", pm != null && pm.isInteractive() ? 1 : 0);
            o.put("sc", scene).put("age", el - sceneAt);
            o.put("bat", battery());
            thermal(o);
            JSONObject cpu = new JSONObject();
            cpu.put("ms", selfCpu() - prevCpu);
            threads(cpu, ms);
            o.put("cpu", cpu);
            // 后台放得很疏：取快照会让系统去向基带、无线网卡要一次耗电统计
            if (lastHealth == 0 || el - lastHealth >= (fg ? HEALTH_GAP_MS : HEALTH_BG_GAP_MS)) { lastHealth = el; health(o); }
            takeFrames(o);
            int wall = com.claudebridge.app.nh.NativeWall.frames - prevWall;
            if (wall > 0) o.put("wall", wall);
            if (gpuN > 0) o.put("gpu", new JSONObject().put("busy", busySum / gpuN).put("mhz", mhzSum / gpuN));
            int uid = Process.myUid();
            o.put("net", new JSONObject().put("rx", TrafficStats.getUidRxBytes(uid) - prevRx).put("tx", TrafficStats.getUidTxBytes(uid) - prevTx));
            if (fg) {
                // 亮度、用的哪块屏（折叠屏内外屏差很多）、刷新率：都会改变整机电流，不记下来就没法公平比较两种画面
                o.put("br", Settings.System.getInt(ctx.getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, -1));
                Display d = ((DisplayManager) ctx.getSystemService(Context.DISPLAY_SERVICE)).getDisplay(Display.DEFAULT_DISPLAY);
                if (d != null) o.put("px", Math.min(d.getMode().getPhysicalWidth(), d.getMode().getPhysicalHeight()) + "x" + Math.max(d.getMode().getPhysicalWidth(), d.getMode().getPhysicalHeight())).put("hz", Math.round(d.getRefreshRate()));
            }
            JSONArray svc = services();
            if (svc.length() > 0) o.put("svc", svc);
            line(o.toString());
        } catch (Exception e) { android.util.Log.w(TAG, "close", e); }
        if (fg) fgMs += ms;
        if (web != null) webLine(id, web);
        else if (ask && fg) askWeb(id);
        // 后台随时可能被系统收走，攒的时间短一些
        if (buf.length() > FLUSH_AT || (!fg && n % 10 == 0)) flush();
        if (fg && el - lastUpload > UPLOAD_GAP_MS) { flush(); upload(); }
    }

    private void askWeb(int id) {
        ui.post(() -> {
            WebView w = web.get();
            if (w == null || !fg) return;
            try { w.evaluateJavascript("window.__perf?window.__perf.take():null", v -> h.post(() -> webLine(id, v))); } catch (Throwable ignored) {}
        });
    }
    private void webLine(int id, String json) {
        if (stopped || json == null || json.length() < 3 || json.length() > WEB_MAX || json.charAt(0) != '{' || json.indexOf('\n') >= 0) return;
        try { new JSONObject(json); } catch (Exception e) { return; }   // 写坏一行，服务器那边整行丢掉
        line("{\"k\":\"w\",\"n\":" + id + ",\"d\":" + json + "}");
    }

    private void onScene(String s, String web) {
        if (stopped || s.equals(scene)) return;
        close(web, false);
        scene = s; sceneAt = SystemClock.elapsedRealtime();
        begin();
    }

    private void onForeground(Activity a, WebView w, boolean on) {
        if (on) { act = new WeakReference<>(a); web = new WeakReference<>(w); }
        else unwatchFrames();
        h.post(() -> {
            if (stopped || fg == on) return;
            lastHealth = 0;   // 前台后台的分界上各取一次，两边的 CPU 才分得开
            close(null, false);
            fg = on; sceneAt = SystemClock.elapsedRealtime();
            begin();
            flush();
            if (!on) upload();   // 每次离开都传：用户往往刚觉得卡，转头就去问 agent
        });
    }

    // ———————————————————————————— 读数 ————————————————————————————

    private JSONObject battery() throws Exception {
        JSONObject b = new JSONObject();
        if (curN > 0) b.put("ua", curSum / curN).put("n", curN);
        long cc = bm == null ? 0 : bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CHARGE_COUNTER);
        if (cc > 0) b.put("cc", cc);
        Intent i = ctx.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        if (i != null) {
            int scale = Math.max(1, i.getIntExtra(BatteryManager.EXTRA_SCALE, 100));
            b.put("pct", i.getIntExtra(BatteryManager.EXTRA_LEVEL, 0) * 100 / scale);
            b.put("plug", i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0));
            b.put("dc", i.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0));
            b.put("mv", i.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0));
        }
        return b;
    }

    private void probe() {
        if (bm != null) {
            int ua = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW);
            if (ua != Integer.MIN_VALUE && ua != 0) { curSum += ua; curN++; }
        }
        if (gpuDead || !fg) return;
        long busy = readInt("/sys/class/kgsl/kgsl-3d0/gpu_busy_percentage"), mhz = readInt("/sys/class/kgsl/kgsl-3d0/clock_mhz");
        if (busy < 0) { gpuDead = true; return; }   // 不是高通，或系统不让读：以后不再试
        busySum += busy; mhzSum += Math.max(0, mhz); gpuN++;
    }

    private void thermal(JSONObject o) throws Exception {
        if (pm == null || Build.VERSION.SDK_INT < 29) return;
        o.put("th", pm.getCurrentThermalStatus());
        if (Build.VERSION.SDK_INT >= 30 && fg) {
            float r = pm.getThermalHeadroom(0);
            if (!Float.isNaN(r)) o.put("hr", Math.round(r * 100) / 100.0);
        }
    }

    /** 整个应用（含网页渲染进程）的累计 CPU，见类头 */
    private void health(JSONObject o) {
        try {
            SystemHealthManager m = (SystemHealthManager) ctx.getSystemService(Context.SYSTEM_HEALTH_SERVICE);
            HealthStats s = m.takeMyUidSnapshot();
            long u = s.hasMeasurement(UidHealthStats.MEASUREMENT_USER_CPU_TIME_MS) ? s.getMeasurement(UidHealthStats.MEASUREMENT_USER_CPU_TIME_MS) : 0;
            long y = s.hasMeasurement(UidHealthStats.MEASUREMENT_SYSTEM_CPU_TIME_MS) ? s.getMeasurement(UidHealthStats.MEASUREMENT_SYSTEM_CPU_TIME_MS) : 0;
            o.put("uid", u + y).put("own", selfCpu());
        } catch (Throwable ignored) {}
    }

    private long selfCpu() { return Process.getElapsedCpuTime(); }

    /** 各线程的累计滴答。cpu 不为空时顺便算出与上次之差：最忙的几条写进 top，监控自己的写进 self */
    private Map<Integer, Long> threads(JSONObject cpu, long ms) {
        Map<Integer, Long> now = new HashMap<>();
        Map<String, Long> by = cpu == null ? null : new HashMap<>();
        String[] ids = new File("/proc/self/task").list();
        int pid = Process.myPid();
        if (ids != null) for (String s : ids) {
            int len = read("/proc/self/task/" + s + "/stat");
            long t = len > 0 ? PerfMath.ticks(rd, len) : -1;
            if (t < 0) continue;
            int id;
            try { id = Integer.parseInt(s); } catch (NumberFormatException e) { continue; }
            now.put(id, t);
            if (by == null) continue;
            Long was = prevTicks.get(id);
            long d = t - (was == null ? 0 : was);
            if (d <= 0) continue;
            String name = id == pid ? "main" : PerfMath.group(PerfMath.comm(rd, len));
            Long old = by.get(name);
            by.put(name, (old == null ? 0 : old) + d * tickMs);
        }
        if (cpu != null) try {
            Long self = by.remove(TAG);
            if (self != null) cpu.put("self", self);
            List<Map.Entry<String, Long>> l = new ArrayList<>(by.entrySet());
            l.sort((a, b) -> Long.compare(b.getValue(), a.getValue()));
            JSONObject top = new JSONObject();
            for (int i = 0; i < l.size() && i < 10 && l.get(i).getValue() * 500 >= ms; i++) top.put(l.get(i).getKey(), l.get(i).getValue());
            cpu.put("top", top);
        } catch (Exception ignored) {}
        return now;
    }

    @SuppressWarnings("deprecation")   // 从安卓 8 起只回本应用自己的服务，这里要的正是这些
    private JSONArray services() {
        JSONArray a = new JSONArray();
        try {
            ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            for (ActivityManager.RunningServiceInfo s : am.getRunningServices(30)) {
                if (!ctx.getPackageName().equals(s.service.getPackageName())) continue;
                a.put(s.service.getShortClassName().replaceFirst("^.*\\.", ""));
            }
        } catch (Throwable ignored) {}
        return a;
    }

    private int read(String path) {
        try (FileInputStream in = new FileInputStream(path)) { return in.read(rd); } catch (Exception e) { return -1; }
    }
    private long readInt(String path) {
        int len = read(path), i = 0; long v = 0; boolean any = false;
        while (i < len && rd[i] >= '0' && rd[i] <= '9') { v = v * 10 + rd[i++] - '0'; any = true; }
        return any ? v : -1;
    }

    // ———————————————————————————— 逐帧 ————————————————————————————
    // 模式（UI 线程换）：0 不收 / 1 静置抽样 / 2 手指操作中。静置时出帧多说明在白费电，操作时超时的多才是卡，两种分开记。

    private WeakReference<Activity> act = new WeakReference<>(null);
    private volatile WeakReference<WebView> web = new WeakReference<>(null);
    private Window watched;
    private long touchUntil;                       // UI 线程
    private final Object fl = new Object();        // 守着下面几个
    private volatile int mode;
    private long modeAt;
    private final long[] seen = new long[3];
    private final PerfMath.Frames[] fr = { null, new PerfMath.Frames(), new PerfMath.Frames() };

    private final Window.OnFrameMetricsAvailableListener onFrame = (w, m, dropped) -> {
        int md = mode;
        if (md == 0) return;
        long total = m.getMetric(FrameMetrics.TOTAL_DURATION);
        long due = Build.VERSION.SDK_INT >= 31 ? m.getMetric(FrameMetrics.DEADLINE) : 16_666_667;
        long gpu = Build.VERSION.SDK_INT >= 31 ? m.getMetric(FrameMetrics.GPU_DURATION) : 0;
        synchronized (fl) { fr[md].add(total, due, gpu); fr[md].n += Math.max(0, dropped); }   // dropped：来不及报给我们的那几张，也是画了的
    };

    private void setMode(int m) {
        long now = SystemClock.uptimeMillis();
        synchronized (fl) { if (mode != 0) seen[mode] += now - modeAt; modeAt = now; mode = m; }
    }

    private boolean watchFrames() {
        if (watched != null) return true;
        Activity a = act.get();
        if (a == null || stopped || !fg) return false;
        try { a.getWindow().addOnFrameMetricsAvailableListener(onFrame, h); watched = a.getWindow(); return true; }
        catch (Throwable e) { return false; }      // 窗口没开硬件加速
    }
    private void unwatchFrames() {
        ui.removeCallbacks(idleFrames); ui.removeCallbacks(idleEnd); ui.removeCallbacks(touchEnd);
        setMode(0);
        if (watched != null) try { watched.removeOnFrameMetricsAvailableListener(onFrame); } catch (Throwable ignored) {}
        watched = null;
    }

    private final Runnable idleFrames = new Runnable() {
        @Override public void run() { if (mode == 0 && watchFrames()) { setMode(1); ui.postDelayed(idleEnd, IDLE_FRAMES_MS); } }
    };
    private final Runnable idleEnd = () -> { if (mode == 1) unwatchFrames(); };
    private final Runnable touchEnd = new Runnable() {
        @Override public void run() {
            long left = touchUntil - SystemClock.uptimeMillis();
            if (left > 0) ui.postDelayed(this, left); else unwatchFrames();
        }
    };
    private void onTouch() {
        touchUntil = SystemClock.uptimeMillis() + TOUCH_TAIL_MS;
        if (mode == 2 || !watchFrames()) return;
        setMode(2);
        ui.removeCallbacks(idleEnd); ui.removeCallbacks(touchEnd);
        ui.postDelayed(touchEnd, TOUCH_TAIL_MS);
    }

    /** 取走这一段攒下的帧数据（o 为空就只清掉） */
    private void takeFrames(JSONObject o) {
        synchronized (fl) {
            long now = SystemClock.uptimeMillis();
            if (mode != 0) { seen[mode] += now - modeAt; modeAt = now; }
            for (int m = 1; m <= 2; m++) {
                PerfMath.Frames f = fr[m];
                if (o != null && seen[m] > 0) try {
                    o.put(m == 1 ? "idle" : "touch", new JSONObject().put("ms", seen[m]).put("n", f.n).put("late", f.late).put("big", f.big)
                            .put("sum", f.sum / 1_000_000).put("gpu", f.gpu / 1_000_000).put("max", f.max / 1_000_000));
                } catch (Exception ignored) {}
                f.clear(); seen[m] = 0;
            }
        }
    }

    // ———————————————————————————— 存盘 ————————————————————————————

    // 按服务器和账号分开放：谁登录着时记的就只传到谁名下，换服务器、换账号都不会把以前的带过去

    private File root() { return new File(ctx.getFilesDir(), "perf"); }
    /** 现在连着的服务器的身份（网页存的，见 web/src/lib/server.js 的 BOOK_KEY）；地址会变，不能拿来认 */
    private String home() {
        String id = "", who = "";
        try { id = new JSONObject(sp.getString("bridge-server-book", "{}")).optString("id", ""); } catch (Exception ignored) {}
        try { JSONObject m = new JSONObject(sp.getString("bridge-me", "{}")); who = m.optString("kind") + ":" + m.optString("user"); } catch (Exception ignored) {}
        return (id.matches("[A-Za-z0-9_-]{4,64}") ? id : UNKNOWN) + "-" + Integer.toHexString(who.hashCode());
    }
    private static final String UNKNOWN = "unknown";
    private static String today() { return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date()); }
    private static String mark(File f) { return "perf_at_" + f.getParentFile().getName() + "_" + f.getName(); }

    private void line(String s) { buf.append(s).append('\n'); }

    private void flush() {
        sp.edit().putLong("perf_fg_ms", fgMs).apply();
        if (buf.length() == 0) return;
        String home = home();
        // 刚装好、还没认清是哪台服务器：先在内存里攒着，写进去就认不出该传给谁了
        if (home.startsWith(UNKNOWN) && buf.length() < 200_000) return;
        File f = new File(new File(root(), home), today() + ".jsonl");
        try {
            String head = "";
            // 每次启动、每个新文件都先写一行这台机器的情况：汇总时按它给后面的行归属
            if (!f.getPath().equals(file)) { prune(); head = about() + "\n"; file = f.getPath(); }
            f.getParentFile().mkdirs();   // 在清理之后：清理会顺手删掉空目录
            try (FileOutputStream out = new FileOutputStream(f, true)) { out.write((head + buf).getBytes(StandardCharsets.UTF_8)); }
        } catch (Exception e) { android.util.Log.w(TAG, "flush", e); file = ""; }   // 没写成：下次重写那行说明
        buf.setLength(0);
    }

    private String about() throws Exception {
        JSONObject o = new JSONObject().put("k", "b").put("b", boot).put("t", System.currentTimeMillis());
        try {
            android.content.pm.PackageInfo p = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            o.put("app", p.versionCode).put("ver", p.versionName);
        } catch (Exception ignored) {}
        o.put("model", Build.MODEL).put("sdk", Build.VERSION.SDK_INT).put("cores", Runtime.getRuntime().availableProcessors());
        try { if (Build.VERSION.SDK_INT >= 26) o.put("webview", WebView.getCurrentWebViewPackage().versionName); } catch (Throwable ignored) {}
        return o.toString();
    }

    /** 只留最近几天、总量封顶；连不上服务器时也不会一直涨下去。今天的不删：删了从头写，和服务器上那份就接不上了 */
    private void prune() {
        File[] dirs = root().listFiles(File::isDirectory);
        if (dirs == null) return;
        List<File> all = new ArrayList<>();
        for (File d : dirs) all.addAll(Arrays.asList(files(d)));
        all.sort((a, b) -> b.getName().compareTo(a.getName()));
        String today = today(), oldest = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date(System.currentTimeMillis() - KEEP_DAYS * 86_400_000L));
        long total = 0;
        for (File f : all) {
            total += f.length();
            String day = f.getName().substring(0, 10);
            if (day.equals(today) || (day.compareTo(oldest) >= 0 && total <= KEEP_BYTES)) continue;
            sp.edit().remove(mark(f)).apply();
            f.delete();
        }
        for (File d : dirs) d.delete();   // 只删得掉空的
    }
    private static File[] files(File dir) {
        File[] l = dir.listFiles((d, name) -> name.matches("\\d{4}-\\d\\d-\\d\\d\\.jsonl"));
        if (l == null) return new File[0];
        Arrays.sort(l, (a, b) -> a.getName().compareTo(b.getName()));
        return l;
    }

    // ———————————————————————————— 上传 ————————————————————————————
    // 带着「从第几个字节起」传，服务器按那个位置写：传完没收到回应再传一遍，写在同一处，不会重。

    private volatile boolean sending;

    private void upload() {
        lastUpload = SystemClock.elapsedRealtime();
        if (sending) return;
        String base = sp.getString("bridge-server", ""), token = sp.getString("bridge-token", null);
        if (base == null || base.isEmpty() || token == null || token.isEmpty()) return;
        sending = true;
        File from = new File(root(), home());   // 和地址、令牌一起取：传到一半换了服务器，也不会张冠李戴
        Thread t = new Thread(() -> {
            try {
                Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
                for (File f : files(from)) while (send(base.replaceAll("/+$", ""), token, f)) { /* 一次一块，直到这个文件传完 */ }
                sp.edit().putLong("perf_sent_at", System.currentTimeMillis()).remove("perf_err").apply();
            } catch (Exception e) {
                sp.edit().putString("perf_err", e instanceof Refused ? e.getMessage() : "net").apply();
            } finally { sending = false; }
        }, TAG + "Up");
        t.start();
    }

    private static final class Refused extends Exception { Refused(int code) { super(String.valueOf(code)); } }

    /** 传一块；返回还有没有下一块 */
    private boolean send(String base, String token, File f) throws Exception {
        String key = mark(f);
        long at = sp.getLong(key, 0), size = f.length();
        if (at >= size) return false;
        byte[] raw = new byte[(int) Math.min(CHUNK, size - at)];
        try (RandomAccessFile in = new RandomAccessFile(f, "r")) { in.seek(at); in.readFully(raw); }
        int len = PerfMath.wholeLines(raw, raw.length);
        if (len == 0) return false;
        ByteArrayOutputStream z = new ByteArrayOutputStream(len / 6);
        try (GZIPOutputStream g = new GZIPOutputStream(z)) { g.write(raw, 0, len); }
        HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/perf/upload?day=" + f.getName().substring(0, 10) + "&at=" + at).openConnection();
        try {
            c.setRequestMethod("POST");
            c.setRequestProperty("Authorization", "Bearer " + token);
            c.setRequestProperty("X-Bridge-Device", DeviceIdentity.id(ctx));
            c.setRequestProperty("Content-Type", "application/gzip");
            c.setConnectTimeout(10_000); c.setReadTimeout(20_000);
            c.setDoOutput(true); c.setFixedLengthStreamingMode(z.size());
            try (OutputStream out = c.getOutputStream()) { z.writeTo(out); }
            int code = c.getResponseCode();
            if (code == 409) {
                // 两边对不上（服务器那份被清掉过）：从它说的位置接着传；它比手机上的还长就不管这个文件了
                long have = new JSONObject(text(c.getErrorStream())).optLong("size", -1);
                if (have < 0 || have == at) throw new Refused(code);
                sp.edit().putLong(key, Math.min(have, size)).apply();
                return have < size;
            }
            // 太大、日期太老：这个文件服务器不收，跳过它，别拦着后面几天的
            if (code == 413 || code == 422) { sp.edit().putLong(key, size).apply(); return false; }
            if (code != 200) throw new Refused(code);
            sp.edit().putLong(key, at + len).apply();
            return raw.length == CHUNK;
        } finally { c.disconnect(); }
    }

    private static String text(InputStream in) throws Exception {
        if (in == null) return "{}";
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] b = new byte[2048];
        for (int k; (k = in.read(b)) > 0 && o.size() < 65536; ) o.write(b, 0, k);
        return o.toString("UTF-8");
    }
}
