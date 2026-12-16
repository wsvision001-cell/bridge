package com.claudebridge.app;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.webkit.CookieManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 工作空间「上传文件」的原生上传器 —— 手机 App 里选的文件由本服务直接传到电脑。
 *
 * 为什么不在网页里传：WebView 里的 XHR 跟着页面走——退到后台久了页面被节流、进程被系统回收、WebView
 * 重载，传输就断了；而且以前前端那套还有「进度卡 0%」的状态 bug。现在：
 *   · 前端 window.BridgeUpload.pick() → 原生系统文件选择器（可多选）→ 每个文件一个任务；
 *   · 原生线程直接读 content://（持久化读权限，Activity 没了也能读完），按服务端的「按偏移写」
 *     分块协议上传（src/routes/file-core.mjs writePartAt/commitPart）：8MB 一块、每个文件 3 块并行
 *     （隧道上单连接吞吐有限）；块重发幂等，40 秒没字节进展就掐断重发；断网时等网络回来再续，
 *     不白耗重试次数；局域网地址连不上就换隧道地址；
 *   · 有任务时挂前台服务（通知栏进度条）+ 部分唤醒锁：退后台、锁屏照样传完；
 *   · 进度/速率/状态在进程级任务表里，前端轮询 list() 显示在「传输」面板，失败的可 retry() 从已传完的块接着传。
 */
public class UploadService extends Service {
    static final String CH = "bridge_upload";
    static final int ID_FG = 7301;
    private static final int ID_DONE_BASE = 7400;
    private static final int CHUNK = 8 * 1024 * 1024;
    private static final int PAR = 3;               // 每个文件同时在途的块数
    private static final int MAX_TRIES = 10;        // 一块/一次 commit 连续失败几次才放弃（等网络不计）
    private static final long STALL_MS = 40_000;    // 这么久没有任何字节进展＝卡死，掐断重发
    // 请求体写完之后等回执的耐心按块大小给（同网页引擎 RESP_MIN_BPS）：慢线路上系统的发送缓冲还压着几 MB，
    // 写调用早返回了、服务端却还在慢慢收——按 40 秒判卡死会把每一块都断开重发、永远传不完（Muse 隧道约 0.7 MB/s 实测）。
    private static final long RESP_MIN_BPS = 32 * 1024;
    private static long respPatience(int len) { return Math.max(STALL_MS, len * 1000L / RESP_MIN_BPS); }
    private static final int KEEP_FINISHED = 40;

    static final class Task {
        final String id;
        final Uri uri;
        final String[] urls;     // 不含 id/off 的上传地址（带 path/ws），第一个是首选（可能是局域网）
        final JSONObject headers;
        final String ctx;        // 前端带来的上下文（目标目录），原样回给前端
        final int seq;
        final long at = System.currentTimeMillis();
        final String upId = "an" + Long.toString(System.nanoTime(), 36) + Integer.toString((int) (Math.random() * 1e6), 36);
        volatile String name;
        volatile String status = "queued";   // queued / running / done / error / cancelled
        volatile String note = "";           // "" / "retry"（网络不稳，重连中）
        volatile long total = -1;
        volatile double bps = 0;
        volatile String error = "";
        volatile boolean cancel = false;
        volatile boolean halt = false;       // 本轮已有块彻底失败：别的并行块别再等退避，尽快收手
        volatile boolean persisted = false;
        volatile int urlIdx = 0;
        volatile Future<?> future;
        volatile int restarts = 0;
        final Set<Integer> acked = ConcurrentHashMap.newKeySet();
        final AtomicLong ackedBytes = new AtomicLong();
        final Map<Integer, Long> inflight = new ConcurrentHashMap<>();
        final AtomicLong moved = new AtomicLong();       // 真正发出去的字节（含重发），算速度用
        final Map<HttpURLConnection, long[]> live = new ConcurrentHashMap<>();   // 在途请求 → {最后进展时间}
        long sampleT = 0, sampleMoved = 0;
        Task(String id, Uri uri, String[] urls, String name, JSONObject headers, String ctx, int seq) {
            this.id = id; this.uri = uri; this.urls = urls; this.name = name; this.headers = headers; this.ctx = ctx; this.seq = seq;
        }
        boolean active() { return "queued".equals(status) || "running".equals(status); }
        long sent() {
            if ("done".equals(status)) return Math.max(0, total);
            long s = ackedBytes.get();
            for (Long v : inflight.values()) s += v;
            return total > 0 ? Math.min(s, total) : s;
        }
    }

    private static final LinkedHashMap<String, Task> TASKS = new LinkedHashMap<>();
    private static final ExecutorService FILES = Executors.newFixedThreadPool(2);     // 同时传 2 个文件，其余排队
    private static final ExecutorService CHUNKS = Executors.newCachedThreadPool();     // 文件内的并行块
    private static final ScheduledExecutorService WATCH = Executors.newSingleThreadScheduledExecutor();
    private static final AtomicInteger SEQ = new AtomicInteger();
    static volatile WeakReference<Runnable> onChange;

    static {
        // 卡死看门狗：在途请求 STALL_MS 内没有任何进展（写不出去 / 等不到回应）就断开它，让重试接手
        WATCH.scheduleWithFixedDelay(() -> {
            long now = System.currentTimeMillis();
            List<Task> ts;
            synchronized (TASKS) { ts = new ArrayList<>(TASKS.values()); }
            for (Task t : ts) {
                for (Map.Entry<HttpURLConnection, long[]> e : t.live.entrySet()) {
                    long[] m = e.getValue();
                    if (now - m[0] > (m.length > 1 && m[1] > 0 ? m[1] : STALL_MS)) {
                        e.getValue()[0] = now;   // 只断一次
                        try { e.getKey().disconnect(); } catch (Exception ignored) {}
                    }
                }
            }
        }, 5, 5, TimeUnit.SECONDS);
    }

    private static final class Cancelled extends IOException { Cancelled() { super("cancelled"); } }
    private static final class HttpFail extends IOException {
        final int code; final String body;
        HttpFail(int code, String body) { super("HTTP " + code); this.code = code; this.body = body; }
        boolean retryable() { return code >= 500 || code == 408 || code == 429; }
    }

    // ============================ 选文件（MainActivity 转交） ============================

    /** 打开系统文件选择器（可多选）。起始位置用壳里记的「上次选文件的文件夹」（pref pickDir）。 */
    static Intent pickIntent(Context ctx) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("*/*");
        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        if (Build.VERSION.SDK_INT >= 26) {
            String dir = ctx.getSharedPreferences("bridge", Context.MODE_PRIVATE).getString("pickDir", null);
            if (dir != null) { try { i.putExtra(DocumentsContract.EXTRA_INITIAL_URI, Uri.parse(dir)); } catch (Exception ignored) {} }
        }
        return i;
    }

    /** 选择器返回：每个文件建一个上传任务。optsJson = {urls:[…], headers:{…}, ctx:"…"}（前端 pickNativeUpload 给的）。 */
    static void onPicked(Activity act, Intent data, String optsJson) {
        if (data == null || optsJson == null) return;
        List<Uri> uris = new ArrayList<>();
        if (data.getClipData() != null) {
            for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                Uri u = data.getClipData().getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        } else if (data.getData() != null) uris.add(data.getData());
        if (uris.isEmpty()) return;
        JSONObject o;
        try { o = new JSONObject(optsJson); } catch (Exception e) { return; }
        List<String> urls = new ArrayList<>();
        JSONArray a = o.optJSONArray("urls");
        if (a != null) for (int i = 0; i < a.length(); i++) {
            String u = a.optString(i, "");
            String scheme = Uri.parse(u).getScheme();
            if (("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) && !urls.contains(u)) urls.add(u);
        }
        if (urls.isEmpty()) return;
        JSONObject headers = o.optJSONObject("headers");
        if (headers == null) headers = new JSONObject();
        String ctxStr = o.optString("ctx", "");
        Context app = act.getApplicationContext();
        ContentResolver cr = act.getContentResolver();
        for (Uri u : uris) {
            boolean persisted = false;
            // 持久化读权限：选择器给的临时授权跟着 Activity 走，Activity 被系统回收后后台线程就读不了了
            try { cr.takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION); persisted = true; } catch (Exception ignored) {}
            String name = "file"; long size = -1;
            try (Cursor c = cr.query(u, new String[]{ OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE }, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    if (!c.isNull(0)) name = c.getString(0);
                    if (!c.isNull(1)) size = c.getLong(1);
                }
            } catch (Exception ignored) {}
            String id = "nu" + Long.toString(System.currentTimeMillis(), 36) + SEQ.get();
            Task t = new Task(id, u, urls.toArray(new String[0]), DownloadService.cleanName(name).isEmpty() ? "file" : DownloadService.cleanName(name), headers, ctxStr, SEQ.incrementAndGet());
            t.total = size;
            t.persisted = persisted;
            synchronized (TASKS) {
                TASKS.put(id, t);
                prune(app);
                t.future = FILES.submit(() -> run(app, t));
            }
        }
        ensureService(app);
        kick();
    }

    // ============================ 对外（JS 桥） ============================

    static String list() {
        JSONArray a = new JSONArray();
        synchronized (TASKS) {
            for (Task t : TASKS.values()) {
                try {
                    JSONObject o = new JSONObject();
                    o.put("id", t.id);
                    o.put("name", t.name == null ? "" : t.name);
                    o.put("status", t.status);
                    o.put("note", t.note);
                    o.put("sent", t.sent());
                    o.put("total", t.total);
                    o.put("bps", (long) t.bps);
                    o.put("error", t.error);
                    o.put("at", t.at);
                    o.put("ctx", t.ctx);
                    a.put(o);
                } catch (Exception ignored) {}
            }
        }
        return a.toString();
    }

    static void cancel(Context ctx, String id) {
        Task t;
        synchronized (TASKS) { t = TASKS.get(id); }
        if (t == null) return;
        boolean queued;
        synchronized (t) {
            if (!t.active()) return;
            t.cancel = true;
            queued = "queued".equals(t.status);
            if (queued) { t.status = "cancelled"; t.bps = 0; }
        }
        Future<?> f = t.future;
        if (f != null) f.cancel(!queued);   // 打断退避等待
        for (HttpURLConnection c : t.live.keySet()) { try { c.disconnect(); } catch (Exception ignored) {} }
        if (queued) { release(ctx.getApplicationContext(), t); kick(); }
    }

    /** 失败的任务接着传（已确认的块不重发）。 */
    static boolean retry(Context ctx, String id) {
        Task t;
        synchronized (TASKS) { t = TASKS.get(id); }
        if (t == null) return false;
        Context app = ctx.getApplicationContext();
        synchronized (t) {
            if (!"error".equals(t.status)) return false;
            t.cancel = false; t.error = ""; t.note = ""; t.bps = 0;
            t.status = "queued";
            t.future = FILES.submit(() -> run(app, t));
        }
        ensureService(app);
        kick();
        return true;
    }

    static void forget(Context ctx, String id) {
        Task t = null;
        synchronized (TASKS) {
            Task x = TASKS.get(id);
            if (x != null && !x.active()) { TASKS.remove(id); t = x; }
        }
        if (t != null) release(ctx.getApplicationContext(), t);
    }

    private static int activeCount() {
        int n = 0;
        synchronized (TASKS) { for (Task t : TASKS.values()) if (t.active()) n++; }
        return n;
    }

    private static void prune(Context app) {   // 调用方持锁
        int finished = 0;
        for (Task t : TASKS.values()) if (!t.active()) finished++;
        Iterator<Task> it = TASKS.values().iterator();
        while (finished > KEEP_FINISHED && it.hasNext()) {
            Task t = it.next();
            if (!t.active()) { it.remove(); finished--; release(app, t); }
        }
    }

    /** 放掉持久化读权限（系统对每个 app 的持久授权数有上限）。 */
    private static void release(Context app, Task t) {
        if (!t.persisted) return;
        t.persisted = false;
        try { app.getContentResolver().releasePersistableUriPermission(t.uri, Intent.FLAG_GRANT_READ_URI_PERMISSION); } catch (Exception ignored) {}
    }

    private static void kick() {
        WeakReference<Runnable> w = onChange;
        Runnable r = w == null ? null : w.get();
        if (r != null) { try { r.run(); } catch (Exception ignored) {} }
    }

    private static void ensureService(Context app) {
        try {
            Intent i = new Intent(app, UploadService.class);
            if (Build.VERSION.SDK_INT >= 26) app.startForegroundService(i); else app.startService(i);
        } catch (Exception ignored) {}   // 前台化不了也照传，只是没有保活与通知栏进度
    }

    // ============================ 上传本体 ============================

    private static void run(Context ctx, Task t) {
        synchronized (t) {
            if (t.cancel || !"queued".equals(t.status)) return;
            t.status = "running";
        }
        t.sampleT = System.nanoTime(); t.sampleMoved = t.moved.get();
        kick();
        ParcelFileDescriptor pfd = null;
        try {
            t.halt = false;
            pfd = ctx.getContentResolver().openFileDescriptor(t.uri, "r");
            if (pfd == null) throw new IOException("open failed");
            long stat = pfd.getStatSize();
            if (stat >= 0) {
                t.total = stat;   // 以真实文件长度为准（选择器报的 SIZE 偶有不准）
                ParcelFileDescriptor p = pfd;
                pfd = null;       // 所有权交给 uploadSeekable 里的流（只关一次，Android 10+ fdsan 不报重复关闭）
                uploadSeekable(ctx, t, p);
            } else {
                pfd.close();      // 读不出长度的来源（管道）：顺序读，边读边发
                pfd = null;
                uploadStream(ctx, t);
            }
            finish(ctx, t, "done", "");
            release(ctx, t);
        } catch (Exception e) {
            if (t.cancel || e instanceof Cancelled) {
                finish(ctx, t, "cancelled", "");
                abortOnServer(t);
                release(ctx, t);
            } else {
                String why;
                if (e instanceof HttpFail) {
                    HttpFail h = (HttpFail) e;
                    why = h.code == 404 ? L.t(ctx, "目标文件夹不存在", "Destination folder not found")
                        : h.code == 413 ? L.t(ctx, "文件过大", "File too large")
                        : h.code == 401 || h.code == 403 ? L.t(ctx, "没有权限", "Permission denied") : e.getMessage();
                } else if (e instanceof SecurityException) {
                    why = L.t(ctx, "无法读取此文件：访问授权已失效", "Couldn’t read this file: access expired");
                } else {
                    why = L.t(ctx, "网络中断", "Network error");
                }
                finish(ctx, t, "error", why);
            }
        } finally {
            if (pfd != null) { try { pfd.close(); } catch (Exception ignored) {} }
        }
    }

    private static String baseUrl(Task t) {
        String u = t.urls[t.urlIdx % t.urls.length];
        try { return u + (u.contains("?") ? "&" : "?") + "id=" + t.upId; } catch (Exception e) { return u; }
    }

    private static String nameParam(Task t, long size) {
        try { return "&size=" + size + "&name=" + URLEncoder.encode(t.name, "UTF-8").replace("+", "%20"); }
        catch (Exception e) { return "&size=" + size + "&name=file"; }
    }

    /** 能按位置读的文件（绝大多数）：并行分块。 */
    private static void uploadSeekable(Context ctx, Task t, ParcelFileDescriptor pfd) throws Exception {
        final long size = t.total;
        try (FileInputStream fis = new ParcelFileDescriptor.AutoCloseInputStream(pfd)) {
            final FileChannel ch = fis.getChannel();
            if (size <= CHUNK) {
                withRetry(ctx, t, () -> sendChunk(t, 0, (int) size, ch, null, "&fin=1" + nameParam(t, size)));
                return;
            }
            final int n = (int) ((size + CHUNK - 1) / CHUNK);
            while (true) {
                t.halt = false;
                final AtomicInteger cursor = new AtomicInteger(0);
                final Exception[] failed = { null };
                List<Future<?>> ws = new ArrayList<>();
                for (int w = 0; w < Math.min(PAR, n); w++) {
                    ws.add(CHUNKS.submit(() -> {
                        while (failed[0] == null && !t.cancel) {
                            int i;
                            do { i = cursor.getAndIncrement(); } while (i < n && t.acked.contains(i));
                            if (i >= n) return;
                            final int idx = i;
                            final long off = (long) idx * CHUNK;
                            final int len = (int) Math.min(CHUNK, size - off);
                            try {
                                withRetry(ctx, t, () -> sendChunk(t, off, len, ch, null, ""), idx);
                            } catch (Exception e) {
                                boolean first;
                                synchronized (failed) { first = failed[0] == null; if (first) failed[0] = e; }
                                if (first) {
                                    t.halt = true;
                                    for (HttpURLConnection c : t.live.keySet()) { try { c.disconnect(); } catch (Exception ignored) {} }
                                }
                                return;
                            }
                            t.inflight.remove(idx);
                            if (t.acked.add(idx)) t.ackedBytes.addAndGet(len);
                        }
                    }));
                }
                for (Future<?> f : ws) {
                    try { f.get(); } catch (java.util.concurrent.ExecutionException ignored) {}
                    catch (InterruptedException ie) { t.cancel = true; for (Future<?> g : ws) g.cancel(true); throw new Cancelled(); }
                }
                t.inflight.clear();
                if (t.cancel) throw new Cancelled();
                if (failed[0] != null) throw failed[0];
                try {
                    withRetry(ctx, t, () -> sendChunk(t, 0, 0, null, null, "&commit=1" + nameParam(t, size)));
                    return;
                } catch (HttpFail e) {
                    // 服务端说长度对不上 / 半截文件没了：从头再传一遍，只兜一次
                    if (e.code == 409 && t.restarts++ < 1) { t.acked.clear(); t.ackedBytes.set(0); continue; }
                    throw e;
                }
            }
        }
    }

    /** 读不出长度的来源：顺序读满一块就发一块（块内重试用内存里的这份），最后 commit。 */
    private static void uploadStream(Context ctx, Task t) throws Exception {
        try (InputStream in = ctx.getContentResolver().openInputStream(t.uri)) {
            if (in == null) throw new IOException("open failed");
            byte[] buf = new byte[CHUNK];
            long off = 0;
            int idx = 0;
            while (true) {
                int len = 0, r;
                while (len < CHUNK && (r = in.read(buf, len, CHUNK - len)) > 0) len += r;
                if (len == 0 && off > 0) break;
                final long o = off; final int l = len; final int i = idx;
                withRetry(ctx, t, () -> sendChunk(t, o, l, null, buf, ""), i);
                t.inflight.remove(i);
                t.ackedBytes.addAndGet(len);
                off += len; idx++;
                if (len < CHUNK) break;
                if (t.cancel) throw new Cancelled();
            }
            t.total = off;
            final long size = off;
            withRetry(ctx, t, () -> sendChunk(t, 0, 0, null, null, "&commit=1" + nameParam(t, size)));
        }
    }

    private interface Op { void run() throws Exception; }

    private static void withRetry(Context ctx, Task t, Op op) throws Exception { withRetry(ctx, t, op, 0); }

    private static void withRetry(Context ctx, Task t, Op op, int idx) throws Exception {
        for (int i = 0; ; i++) {
            if (t.cancel) throw new Cancelled();
            try {
                t.inflight.put(idx, 0L);
                op.run();
                if ("retry".equals(t.note)) t.note = "";
                return;
            } catch (Cancelled e) {
                throw e;
            } catch (HttpFail e) {
                t.inflight.remove(idx);
                if (t.cancel) throw new Cancelled();
                if (!e.retryable() || i + 1 >= MAX_TRIES) throw e;
                t.note = "retry";
                pause(ctx, t, i);
            } catch (IOException e) {
                t.inflight.remove(idx);
                if (t.cancel) throw new Cancelled();
                // 连接层失败（没拿到状态码）：发个不带请求体的探针。服务端若早就回了 4xx（没权限、目录没了），
                // 大请求体没发完连接就可能被中间层掐断——探针把真正的状态码拿回来，直接判失败，别当断网空转。
                try { sendChunk(t, 0, 0, null, null, "&probe=1"); }
                catch (HttpFail pe) { if (!pe.retryable()) throw pe; }
                catch (Cancelled ce) { throw ce; }
                catch (IOException ignored) {}
                if (i + 1 >= MAX_TRIES) throw e;
                if (t.urls.length > 1) t.urlIdx = 1;   // 首选线路（局域网直连）断了就改走隧道，本任务不再回头
                t.note = "retry";
                pause(ctx, t, i);
            }
        }
    }

    /** 重试前的等待：先等有网（断网时不计次数，最多等 10 分钟），再按次数退避 1s→30s。 */
    private static void pause(Context ctx, Task t, int attempt) throws Cancelled {
        try {
            long until = System.currentTimeMillis() + 10 * 60_000;
            while (!online(ctx) && System.currentTimeMillis() < until) {
                if (t.cancel || t.halt) throw new Cancelled();
                Thread.sleep(2000);
            }
            long end = System.currentTimeMillis() + Math.min(30_000L, 1000L << Math.min(attempt, 5));
            while (System.currentTimeMillis() < end) {
                if (t.cancel || t.halt) throw new Cancelled();
                Thread.sleep(Math.min(1000L, Math.max(1L, end - System.currentTimeMillis())));
            }
        } catch (InterruptedException e) { throw new Cancelled(); }
        if (t.cancel) throw new Cancelled();
    }

    @SuppressWarnings("deprecation")
    private static boolean online(Context ctx) {
        try {
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            NetworkInfo ni = cm == null ? null : cm.getActiveNetworkInfo();
            return ni == null || ni.isConnected();   // 判不出来就当有网，交给请求本身去试
        } catch (Exception e) { return true; }
    }

    /** 发一个请求：len>0 时 body 是文件 [off, off+len)（从 ch 按位置读，或取 mem 里的前 len 字节）；extra 是附加参数。 */
    private static void sendChunk(Task t, long off, int len, FileChannel ch, byte[] mem, String extra) throws IOException {
        String url = baseUrl(t) + (extra.contains("commit=1") ? "" : "&off=" + off + "&len=" + len) + extra;
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        long[] mark = { System.currentTimeMillis(), STALL_MS };   // [最近一次进展, 此刻容许的静默时长]
        t.live.put(c, mark);
        final int idx = (int) (off / CHUNK);
        try {
            c.setConnectTimeout(15000);
            c.setReadTimeout((int) Math.max(60000, respPatience(len)));
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setUseCaches(false);
            c.setFixedLengthStreamingMode(len);
            c.setRequestProperty("Content-Type", "application/octet-stream");
            Iterator<String> keys = t.headers.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                String v = t.headers.optString(k, "");
                if (!k.isEmpty() && !v.isEmpty()) c.setRequestProperty(k, v);
            }
            try {
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null && !cookie.isEmpty() && !t.headers.has("Cookie")) c.setRequestProperty("Cookie", cookie);
            } catch (Exception ignored) {}
            if (t.cancel) throw new Cancelled();
            try (OutputStream os = c.getOutputStream()) {
                int done = 0;
                if (len > 0) {
                    ByteBuffer bb = ByteBuffer.allocate(Math.min(len, 128 * 1024));
                    while (done < len) {
                        if (t.cancel) throw new Cancelled();
                        int want = Math.min(bb.capacity(), len - done);
                        if (mem != null) {
                            os.write(mem, done, want);
                        } else {
                            bb.clear(); bb.limit(want);
                            while (bb.hasRemaining()) {
                                int r = ch.read(bb, off + done + bb.position());
                                if (r < 0) throw new IOException("file shrank");
                            }
                            os.write(bb.array(), 0, want);
                        }
                        done += want;
                        mark[0] = System.currentTimeMillis();
                        t.moved.addAndGet(want);
                        t.inflight.put(idx, (long) done);
                    }
                }
            }
            mark[1] = respPatience(len);   // 请求体交完了：接下来是等回执
            mark[0] = System.currentTimeMillis();
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) {
                String body = "";
                try (InputStream es = c.getErrorStream()) { if (es != null) body = readSmall(es); } catch (Exception ignored) {}
                throw new HttpFail(code, body);
            }
            try (InputStream is = c.getInputStream()) {
                String body = readSmall(is);
                if (extra.contains("name=")) {   // 转正了：用服务端最终的名字（重名会变成「名 (1)」）
                    try { String nm = new JSONObject(body).optString("name", ""); if (!nm.isEmpty()) t.name = nm; } catch (Exception ignored) {}
                }
            }
        } catch (IOException e) {
            if (t.cancel) throw new Cancelled();
            throw e;
        } finally {
            t.live.remove(c);
            try { c.disconnect(); } catch (Exception ignored) {}
        }
    }

    private static String readSmall(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        byte[] b = new byte[4096];
        int n;
        while ((n = in.read(b)) > 0 && bo.size() < 64 * 1024) bo.write(b, 0, n);
        return bo.toString("UTF-8");
    }

    /** 取消后让服务端删掉半截文件（尽力而为，不等结果）。 */
    private static void abortOnServer(Task t) {
        if (t.ackedBytes.get() == 0 && t.moved.get() == 0) return;
        CHUNKS.submit(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(baseUrl(t) + "&abort=1").openConnection();
                c.setConnectTimeout(10000); c.setReadTimeout(10000);
                c.setRequestMethod("POST"); c.setDoOutput(true); c.setFixedLengthStreamingMode(0);
                Iterator<String> keys = t.headers.keys();
                while (keys.hasNext()) { String k = keys.next(); String v = t.headers.optString(k, ""); if (!k.isEmpty() && !v.isEmpty()) c.setRequestProperty(k, v); }
                c.getOutputStream().close();
                c.getResponseCode();
            } catch (Exception ignored) {
            } finally { if (c != null) { try { c.disconnect(); } catch (Exception ignored) {} } }
        });
    }

    private static void finish(Context ctx, Task t, String status, String err) {
        t.status = status;
        t.error = err == null ? "" : err;
        t.note = "";
        t.bps = 0;
        t.inflight.clear();
        if (ctx != null && ("done".equals(status) || "error".equals(status))) notifyFinished(ctx, t);
        kick();
    }

    // ============================ 前台服务 + 通知 ============================

    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean ticking = false;
    private int lastStartId = 0;
    private PowerManager.WakeLock wake;

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        ensureChannel(this);
    }

    static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CH) != null) return;
        NotificationChannel c = new NotificationChannel(CH, L.t(ctx, "文件上传", "File uploads"), NotificationManager.IMPORTANCE_LOW);
        c.setDescription(L.t(ctx, "上传到电脑的进度与完成提醒", "Progress and completion of uploads to your computer"));
        c.setShowBadge(false);
        nm.createNotificationChannel(c);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        lastStartId = startId;
        try {
            Notification n = buildProgress();
            if (Build.VERSION.SDK_INT >= 34) startForeground(ID_FG, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(ID_FG, n);
        } catch (Exception e) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        // 锁屏后 CPU 会睡：有任务时持部分唤醒锁（屏幕照样灭），传完即放
        try {
            if (wake == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "bridge:upload");
                wake.setReferenceCounted(false);
            }
            wake.acquire(6 * 60 * 60_000L);
        } catch (Exception ignored) {}
        if (!ticking) { ticking = true; handler.post(tick); }
        return START_NOT_STICKY;
    }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            sampleSpeeds();
            if (activeCount() == 0) {
                ticking = false;
                releaseWake();
                try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
                stopSelf(lastStartId);
                return;
            }
            try {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(ID_FG, buildProgress());
            } catch (Exception ignored) {}
            handler.postDelayed(this, 1000);
        }
    };

    /** 每秒按「真正发出去的字节」算一次速度，EMA 平滑（重发也算在网络吞吐里）。 */
    private static void sampleSpeeds() {
        long now = System.nanoTime();
        synchronized (TASKS) {
            for (Task t : TASKS.values()) {
                if (!"running".equals(t.status)) continue;
                double dt = (now - t.sampleT) / 1e9;
                if (dt < 0.5) continue;
                long m = t.moved.get();
                double inst = (m - t.sampleMoved) / dt;
                t.bps = t.bps > 0 ? t.bps * 0.5 + inst * 0.5 : inst;
                t.sampleT = now; t.sampleMoved = m;
            }
        }
    }

    private void releaseWake() {
        try { if (wake != null && wake.isHeld()) wake.release(); } catch (Exception ignored) {}
    }

    @Override public void onDestroy() {
        handler.removeCallbacks(tick);
        ticking = false;
        releaseWake();
        super.onDestroy();
    }

    @Override public void onTimeout(int startId) {
        handler.removeCallbacks(tick);
        ticking = false;
        releaseWake();
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
        stopSelf();
    }

    private Notification buildProgress() {
        int n = 0; long sent = 0, total = 0; double bps = 0; boolean known = true; String one = "";
        synchronized (TASKS) {
            for (Task t : TASKS.values()) {
                if (!t.active()) continue;
                n++; one = t.name; sent += t.sent(); bps += t.bps;
                if (t.total > 0) total += t.total; else known = false;
            }
        }
        String title = n <= 1
                ? (one == null || one.isEmpty() ? L.t(this, "正在上传…", "Uploading…") : L.t(this, "正在上传 ", "Uploading ") + one)
                : L.n(this, n, "正在上传 {n} 个文件", "Uploading {n} file", "Uploading {n} files");
        String text = (known && total > 0 ? DownloadService.fmtSize(sent) + " / " + DownloadService.fmtSize(total) : DownloadService.fmtSize(sent))
                + (bps > 0 ? " · " + DownloadService.fmtSize(bps) + "/s" : "");
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CH) : new Notification.Builder(this);
        b.setSmallIcon(android.R.drawable.stat_sys_upload)
         .setContentTitle(title).setContentText(text)
         .setOngoing(true).setOnlyAlertOnce(true)
         .setContentIntent(openApp(this));
        if (known && total > 0) b.setProgress(1000, (int) Math.min(1000, sent * 1000 / total), false);
        else b.setProgress(0, 0, true);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
        return b.build();
    }

    private static PendingIntent openApp(Context ctx) {
        // CLEAR_TOP：插件页压在主界面上面时光 SINGLE_TOP 不生效、会再建一个主界面（见 MainActivity.postNotif）
        Intent it = new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(ctx, 1, it, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** 完成/失败各发一条（App 在前台时网页自己会提示，不打扰）。 */
    private static void notifyFinished(Context ctx, Task t) {
        if (MainActivity.inForeground) return;
        try {
            ensureChannel(ctx);
            NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return;
            boolean ok = "done".equals(t.status);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(ctx, CH) : new Notification.Builder(ctx);
            b.setSmallIcon(ok ? android.R.drawable.stat_sys_upload_done : android.R.drawable.stat_notify_error)
             .setContentTitle(ok ? L.t(ctx, "上传完成", "Upload complete") : L.t(ctx, "上传失败", "Upload failed"))
             .setContentText(ok ? t.name : t.name + (t.error.isEmpty() ? "" : " · " + t.error))
             .setAutoCancel(true).setContentIntent(openApp(ctx));
            if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
            nm.notify(ID_DONE_BASE + (t.seq % 500), b.build());
        } catch (Exception ignored) {}
    }
}
