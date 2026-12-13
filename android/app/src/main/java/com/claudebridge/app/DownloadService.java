package com.claudebridge.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.webkit.CookieManager;
import android.webkit.MimeTypeMap;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 「下载到本地」的内置下载器 —— app 自己把电脑上的文件下到手机的「下载」(Download/) 文件夹。
 *
 * 为什么不再交给 WebView/系统：离线壳的页面在 appassets 本地源，下载链接指向 PC（跨源），
 * <a download> 在跨源时只是一次普通导航 → shouldOverrideUrlLoading 把它当外链扔给系统浏览器，
 * 浏览器还得自己再鉴权一遍，app 里也看不到进度。这里改成：
 *   · 前端经 window.BridgeDownload.start() 交来地址 + 鉴权头（Bearer）→ 本类线程池直接 HTTP 下载；
 *   · 断网/切线路自动重试，Range 断点续传（/api/file 支持 Range），LAN 地址失败就换隧道地址接着下；
 *   · Android 10+ 写 MediaStore.Downloads（IS_PENDING 写完再公开，不需要任何存储权限），
 *     更老的系统写公共 Download/（没写权限就退到 app 专属下载目录）；
 *   · 进度、速率、状态在任务表里，前端轮询 list() 显示在工作空间的「传输」面板；
 *   · 有任务在下时本服务挂前台（通知栏进度条）+ 部分唤醒锁保活——退到后台/锁屏照样下完，完成后发一条可点开的通知；
 *   · 大文件（≥16MB 且服务端支持 Range）分 4 段并行下：隧道上单连接吞吐有限，实测并行快 1.6 倍以上。
 *     每段各自断点续传；断网时等网络回来再续（不计重试次数）。
 *
 * 任务表是进程级静态的：Activity 重建、WebView 重载后前端 list() 能接回来；进程被杀则一起没
 * （MediaStore 里没下完的 IS_PENDING 条目系统会自动清掉）。
 */
public class DownloadService extends Service {
    static final String CH = "bridge_download";
    static final int ID_FG = 7101;
    private static final int ID_DONE_BASE = 7200;   // 完成/失败通知：7200 + 任务序号（各占一条，不互相顶掉）
    private static final int MAX_ATTEMPTS = 10;     // 连续失败几次才放弃（断网等待不计）：手机切网络、过隧道常有几十秒空窗
    private static final long SEG_MIN = 16L * 1024 * 1024;   // 多大的文件才分段并行
    private static final int SEGS = 4;
    private static final int KEEP_FINISHED = 40;    // 任务表里最多留多少条已结束的（防无限增长）

    static final class Task {
        final String id;
        final String[] urls;
        final JSONObject headers;
        final int seq;
        final long at = System.currentTimeMillis();
        volatile String name;
        volatile String status = "queued";   // queued / running / done / error / cancelled
        volatile long sent = 0, total = -1;
        volatile double bps = 0;
        volatile String error = "";
        volatile String mime = "application/octet-stream";
        volatile Uri uri;      // Android 10+：MediaStore Downloads 条目
        volatile File file;    // 更老的系统：落盘文件
        volatile String wantName;   // 想要的文件名（同名占着时系统先给新文件起「名 (1)」，下完再换回来）
        volatile boolean cancel = false;
        volatile HttpURLConnection conn;
        volatile Future<?> future;
        volatile int urlIdx = 0;
        volatile Seg[] segs;            // 分段并行模式：各段进度（null＝单连接模式）
        volatile boolean noSeg = false; // 分段不灵（服务端不认 Range）：退回单连接
        final java.util.Set<HttpURLConnection> segConns = java.util.concurrent.ConcurrentHashMap.newKeySet();
        long sampleT = 0, sampleSent = 0;
        Task(String id, String[] urls, String name, JSONObject headers, int seq) {
            this.id = id; this.urls = urls; this.name = name; this.headers = headers; this.seq = seq;
        }
        boolean active() { return "queued".equals(status) || "running".equals(status); }
    }

    /** 分段：[start, end] 闭区间，pos＝下一个要写的位置。 */
    static final class Seg {
        final long start, end;
        volatile long pos;
        Seg(long start, long end) { this.start = start; this.end = end; this.pos = start; }
    }

    private static final LinkedHashMap<String, Task> TASKS = new LinkedHashMap<>();
    private static final ExecutorService POOL = Executors.newFixedThreadPool(3);   // 同时最多下 3 个，其余排队
    private static final ExecutorService SEG_POOL = Executors.newCachedThreadPool();
    private static final AtomicInteger SEQ = new AtomicInteger();
    /** 任务开始/结束时踢一下前端（MainActivity 挂弱引用，让 JS 立刻 list() 而不是等下一拍轮询）。 */
    static volatile WeakReference<Runnable> onChange;

    private static final class Cancelled extends IOException { Cancelled() { super("cancelled"); } }
    /** transferOnce 发现可以分段：不算失败，run 的循环立刻改走 segmented。 */
    private static final class SwitchToSegments extends IOException { SwitchToSegments() { super("segments"); } }
    /** 分段请求被服务端当整文件回了（不认 Range）：退回单连接从头下。 */
    private static final class NoRange extends IOException { NoRange() { super("no range"); } }
    private static final class HttpFail extends IOException {
        final int code;
        HttpFail(int code) { super("HTTP " + code); this.code = code; }
    }

    // ============================ 对外（MainActivity 的 JS 桥调用） ============================

    /** 新建下载任务。urlsJson = ["主地址","备用地址"…]（LAN 失败换隧道）；headersJson = {"Authorization":"Bearer …"}。
        id 为空则自动生成。返回任务 id；地址不合法返回空串。 */
    static String start(Context ctx, String id, String urlsJson, String name, String headersJson) {
        List<String> urls = new ArrayList<>();
        try {
            JSONArray a = new JSONArray(urlsJson == null ? "[]" : urlsJson);
            for (int i = 0; i < a.length(); i++) {
                String u = a.optString(i, "");
                String scheme = Uri.parse(u).getScheme();
                if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) { if (!urls.contains(u)) urls.add(u); }
            }
        } catch (Exception ignored) {}
        if (urls.isEmpty()) return "";
        JSONObject headers;
        try { headers = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson); }
        catch (Exception e) { headers = new JSONObject(); }
        String tid = id == null || id.isEmpty() ? "n" + System.currentTimeMillis() + "-" + SEQ.get() : id;
        final Context app = ctx.getApplicationContext();
        final Task t = new Task(tid, urls.toArray(new String[0]), cleanName(name), headers, SEQ.incrementAndGet());
        synchronized (TASKS) {
            Task old = TASKS.get(tid);
            if (old != null && old.active()) return tid;   // 同 id 重复点：不重复下
            TASKS.remove(tid);
            TASKS.put(tid, t);
            prune();
            t.future = POOL.submit(() -> run(app, t));
        }
        ensureService(app);
        kick();
        return tid;
    }

    /** 全部任务的快照（JSON 数组，按创建顺序）。 */
    static String list() {
        JSONArray a = new JSONArray();
        synchronized (TASKS) {
            for (Task t : TASKS.values()) {
                try {
                    JSONObject o = new JSONObject();
                    o.put("id", t.id);
                    o.put("name", t.name == null ? "" : t.name);
                    o.put("status", t.status);
                    o.put("sent", t.sent);
                    o.put("total", t.total);
                    o.put("bps", (long) t.bps);
                    o.put("error", t.error);
                    o.put("at", t.at);
                    a.put(o);
                } catch (Exception ignored) {}
            }
        }
        return a.toString();
    }

    static void cancel(String id) {
        Task t;
        synchronized (TASKS) { t = TASKS.get(id); }
        if (t == null) return;
        boolean queued;
        synchronized (t) {   // 与 run() 开头的「排队→开跑」交接互斥：要么没开跑就被摘掉，要么由 run 自己收尾
            if (!t.active()) return;
            t.cancel = true;
            queued = "queued".equals(t.status);
            if (queued) t.status = "cancelled";
        }
        Future<?> f = t.future;
        if (queued) {
            if (f != null) f.cancel(false);
            t.bps = 0;
            kick();
            return;
        }
        if (f != null) f.cancel(true);   // 打断重试前的退避等待
        HttpURLConnection c = t.conn;
        if (c != null) { try { c.disconnect(); } catch (Exception ignored) {} }   // 在途 read 立刻抛错
        for (HttpURLConnection sc : t.segConns) { try { sc.disconnect(); } catch (Exception ignored) {} }
    }

    /** 从任务表移除一条已结束的任务（「清除已完成」）。下好的文件不动。 */
    static void forget(String id) {
        synchronized (TASKS) {
            Task t = TASKS.get(id);
            if (t != null && !t.active()) TASKS.remove(id);
        }
    }

    static Task get(String id) { synchronized (TASKS) { return TASKS.get(id); } }

    private static int activeCount() {
        int n = 0;
        synchronized (TASKS) { for (Task t : TASKS.values()) if (t.active()) n++; }
        return n;
    }

    private static void prune() {   // 调用方持锁
        int finished = 0;
        for (Task t : TASKS.values()) if (!t.active()) finished++;
        Iterator<Task> it = TASKS.values().iterator();
        while (finished > KEEP_FINISHED && it.hasNext()) {
            Task t = it.next();
            if (!t.active()) { it.remove(); finished--; }
        }
    }

    private static void kick() {
        WeakReference<Runnable> w = onChange;
        Runnable r = w == null ? null : w.get();
        if (r != null) { try { r.run(); } catch (Exception ignored) {} }
    }

    private static void ensureService(Context app) {
        try {
            Intent i = new Intent(app, DownloadService.class);
            if (Build.VERSION.SDK_INT >= 26) app.startForegroundService(i); else app.startService(i);
        } catch (Exception ignored) {
            // Android 12+ 后台不准拉前台服务（理论上不会：下载总是用户在前台点出来的）——不影响下载本身。
        }
    }

    // ============================ 下载本体（线程池里跑） ============================

    private static void run(Context ctx, Task t) {
        synchronized (t) {
            if (t.cancel || !"queued".equals(t.status)) return;   // 排队时就被取消了（cancel 已收尾）
            t.status = "running";
        }
        kick();
        t.sampleT = System.nanoTime(); t.sampleSent = t.sent;
        int attempt = 0;
        try {
            while (true) {
                String url = t.urls[t.urlIdx % t.urls.length];
                try {
                    if (t.segs != null) segmented(ctx, t);
                    else transferOnce(ctx, t, url);
                    break;
                } catch (Cancelled e) {
                    throw e;
                } catch (SwitchToSegments e) {
                    continue;
                } catch (NoRange e) {
                    t.segs = null; t.noSeg = true; t.sent = 0;   // 退回单连接：transferOnce 从头下会把文件截到 0
                    continue;
                } catch (HttpFail e) {
                    // 4xx（没权限/文件没了）重试也没用；5xx 多半是隧道那头电脑一时没应，值得再试
                    if (e.code < 500 || ++attempt >= MAX_ATTEMPTS) throw e;
                    if (t.cancel) throw new Cancelled();
                    backoff(ctx, t, attempt);
                } catch (IOException e) {
                    if (t.cancel) throw new Cancelled();
                    if (++attempt >= MAX_ATTEMPTS) throw e;
                    if (t.urls.length > 1) t.urlIdx = 1;   // 首选线路（局域网直连）断了就改走隧道，本任务不再回头
                    backoff(ctx, t, attempt);
                }
                if (t.cancel) throw new Cancelled();
            }
            publish(ctx, t);
            finish(ctx, t, "done", "");
        } catch (Exception e) {
            discard(ctx, t);
            if (t.cancel || e instanceof Cancelled) finish(ctx, t, "cancelled", "");
            else finish(ctx, t, "error", e instanceof HttpFail ? e.getMessage() : L.t(ctx, "网络中断", "Network error"));
        }
    }

    /** 重试前的等待：先等有网（断网不计次数，最多等 10 分钟），再按次数退避 1s→30s。 */
    private static void backoff(Context ctx, Task t, int attempt) throws Cancelled {
        try {
            long until = System.currentTimeMillis() + 10 * 60_000;
            while (!online(ctx) && System.currentTimeMillis() < until) {
                if (t.cancel) throw new Cancelled();
                Thread.sleep(2000);
            }
            long end = System.currentTimeMillis() + Math.min(30_000L, 1000L << Math.min(attempt - 1, 5));
            while (System.currentTimeMillis() < end) {
                if (t.cancel) throw new Cancelled();
                Thread.sleep(Math.min(1000L, Math.max(1L, end - System.currentTimeMillis())));
            }
        } catch (InterruptedException e) { throw new Cancelled(); }
    }

    @SuppressWarnings("deprecation")
    static boolean online(Context ctx) {
        try {
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            NetworkInfo ni = cm == null ? null : cm.getActiveNetworkInfo();
            return ni == null || ni.isConnected();   // 判不出来就当有网，交给请求本身去试
        } catch (Exception e) { return true; }
    }

    /** 连一次、能下多少下多少；下完正常返回，中途断了抛 IOException（调用方带 Range 续传）。 */
    private static void transferOnce(Context ctx, Task t, String url) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        t.conn = c;
        FileChannel ch;
        Closeable2 holder = new Closeable2();
        try {
            c.setConnectTimeout(15000);
            c.setReadTimeout(30000);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("Accept-Encoding", "identity");   // 要真实字节数做进度，别让中间层 gzip
            Iterator<String> keys = t.headers.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                String v = t.headers.optString(k, "");
                if (!k.isEmpty() && !v.isEmpty()) c.setRequestProperty(k, v);
            }
            // 普通用户的登录态在 WebView cookie 里（admin 走 Bearer 头），两种都带上
            try {
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null && !cookie.isEmpty() && !t.headers.has("Cookie")) c.setRequestProperty("Cookie", cookie);
            } catch (Exception ignored) {}
            long from = t.sent;
            if (from > 0) c.setRequestProperty("Range", "bytes=" + from + "-");
            if (t.cancel) throw new Cancelled();
            int code = c.getResponseCode();
            if (code == 416 && from > 0 && t.total > 0 && from >= t.total) return;   // 其实已经下全了
            if (code != 200 && code != 206) throw new HttpFail(code);

            long offset = 0;
            if (code == 206) {
                long[] cr = parseContentRange(c.getHeaderField("Content-Range"));
                if (cr == null || cr[0] != from) { t.sent = 0; throw new IOException("range mismatch"); }   // 下一次从头来
                offset = from;
                if (cr[1] > 0) t.total = cr[1];
            } else {
                long len = c.getContentLengthLong();
                t.total = len > 0 ? len : -1;
            }
            t.sent = offset;

            if (t.uri == null && t.file == null) createTarget(ctx, t, c);
            // 从头下的大文件、服务端声明支持 Range：放掉这条连接，改分段并行（run 的循环接着走 segmented）
            if (offset == 0 && code == 200 && !t.noSeg && t.total >= SEG_MIN
                    && "bytes".equalsIgnoreCase(String.valueOf(c.getHeaderField("Accept-Ranges")).trim())) {
                long per = (t.total + SEGS - 1) / SEGS;
                Seg[] segs = new Seg[SEGS];
                for (int i = 0; i < SEGS; i++) segs[i] = new Seg(i * per, Math.min(t.total, (i + 1) * per) - 1);
                t.segs = segs;
                throw new SwitchToSegments();
            }
            if (t.uri != null) {
                ParcelFileDescriptor pfd = ctx.getContentResolver().openFileDescriptor(t.uri, "rw");
                if (pfd == null) throw new IOException("open failed");
                // AutoCloseOutputStream 接管 pfd：关流即关 fd，只有一个所有者（Android 10+ 的 fdsan 不报重复关闭）
                FileOutputStream fos = new ParcelFileDescriptor.AutoCloseOutputStream(pfd);
                holder.fos = fos;
                ch = fos.getChannel();
            } else {
                RandomAccessFile raf = new RandomAccessFile(t.file, "rw");
                holder.raf = raf;
                ch = raf.getChannel();
            }
            ch.truncate(offset);   // 从头下就清空，续传就切到已确认的长度
            ch.position(offset);

            byte[] buf = new byte[128 * 1024];
            try (InputStream in = c.getInputStream()) {
                int n;
                while ((n = in.read(buf)) > 0) {
                    if (t.cancel) throw new Cancelled();
                    ByteBuffer bb = ByteBuffer.wrap(buf, 0, n);
                    while (bb.hasRemaining()) ch.write(bb);
                    t.sent += n;   // 速率由服务的每秒节拍统一采样（sampleSpeeds）
                }
            }
            if (t.cancel) throw new Cancelled();
            if (t.total > 0 && t.sent < t.total) throw new IOException("incomplete");
            if (t.total <= 0) t.total = t.sent;
        } finally {
            t.conn = null;
            holder.close();
            try { c.disconnect(); } catch (Exception ignored) {}
        }
    }

    /** 分段并行：每段一条连接、各自带 Range 续传与重试；全部写完才算下完。任何一段彻底失败就整体失败。 */
    private static void segmented(Context ctx, Task t) throws IOException {
        final Seg[] segs = t.segs;
        Closeable2 holder = new Closeable2();
        try {
            final FileChannel ch;
            if (t.uri != null) {
                ParcelFileDescriptor pfd = ctx.getContentResolver().openFileDescriptor(t.uri, "rw");
                if (pfd == null) throw new IOException("open failed");
                FileOutputStream fos = new ParcelFileDescriptor.AutoCloseOutputStream(pfd);
                holder.fos = fos;
                ch = fos.getChannel();
            } else {
                RandomAccessFile raf = new RandomAccessFile(t.file, "rw");
                holder.raf = raf;
                ch = raf.getChannel();
            }
            final AtomicLong done = new AtomicLong();
            for (Seg s : segs) done.addAndGet(s.pos - s.start);
            t.sent = done.get();
            final IOException[] failed = { null };
            List<Future<?>> fs = new ArrayList<>();
            for (final Seg s : segs) {
                if (s.pos > s.end) continue;
                fs.add(SEG_POOL.submit(() -> {
                    int attempt = 0;
                    while (s.pos <= s.end) {
                        if (t.cancel || failed[0] != null) return;
                        try {
                            segOnce(t, s, ch, done);
                        } catch (IOException e) {
                            if (t.cancel || failed[0] != null) return;
                            boolean fatal = e instanceof NoRange || (e instanceof HttpFail && ((HttpFail) e).code < 500)
                                    || ++attempt >= MAX_ATTEMPTS;
                            if (fatal) {
                                synchronized (failed) { if (failed[0] == null) failed[0] = e; }
                                for (HttpURLConnection c : t.segConns) { try { c.disconnect(); } catch (Exception ignored) {} }
                                return;
                            }
                            if (t.urls.length > 1) t.urlIdx = 1;
                            try { backoff(ctx, t, attempt); } catch (Cancelled c) { return; }
                        }
                    }
                }));
            }
            for (Future<?> f : fs) {
                try { f.get(); }
                catch (java.util.concurrent.ExecutionException ignored) {}
                catch (InterruptedException ie) {
                    t.cancel = true;
                    for (HttpURLConnection c : t.segConns) { try { c.disconnect(); } catch (Exception ignored) {} }
                    for (Future<?> g : fs) g.cancel(true);
                    throw new Cancelled();
                }
            }
            if (t.cancel) throw new Cancelled();
            if (failed[0] != null) throw failed[0];
            for (Seg s : segs) if (s.pos <= s.end) throw new IOException("incomplete");
            t.sent = t.total;
        } finally {
            holder.close();
        }
    }

    /** 一段连一次：Range 从该段已写到的位置要到段尾，按位置写进同一个文件（FileChannel 的定位写线程安全）。 */
    private static void segOnce(Task t, Seg s, FileChannel ch, AtomicLong done) throws IOException {
        String url = t.urls[t.urlIdx % t.urls.length];
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        t.segConns.add(c);
        try {
            c.setConnectTimeout(15000);
            c.setReadTimeout(30000);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("Accept-Encoding", "identity");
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
            c.setRequestProperty("Range", "bytes=" + s.pos + "-" + s.end);
            if (t.cancel) throw new Cancelled();
            int code = c.getResponseCode();
            if (code == 200) throw new NoRange();
            if (code != 206) throw new HttpFail(code);
            long[] cr = parseContentRange(c.getHeaderField("Content-Range"));
            if (cr == null || cr[0] != s.pos) throw new NoRange();
            byte[] buf = new byte[128 * 1024];
            try (InputStream in = c.getInputStream()) {
                int n;
                while (s.pos <= s.end && (n = in.read(buf, 0, (int) Math.min(buf.length, s.end - s.pos + 1))) > 0) {
                    if (t.cancel) throw new Cancelled();
                    ByteBuffer bb = ByteBuffer.wrap(buf, 0, n);
                    long p = s.pos;
                    while (bb.hasRemaining()) p += ch.write(bb, p);
                    s.pos = p;
                    t.sent = done.addAndGet(n);
                }
            }
            if (s.pos <= s.end) throw new IOException("short segment");
        } catch (IOException e) {
            if (t.cancel) throw new Cancelled();
            throw e;
        } finally {
            t.segConns.remove(c);
            try { c.disconnect(); } catch (Exception ignored) {}
        }
    }

    /** 两种落盘句柄统一收尾（FileOutputStream / RandomAccessFile）。 */
    private static final class Closeable2 {
        FileOutputStream fos; RandomAccessFile raf;
        void close() {
            if (fos != null) { try { fos.close(); } catch (Exception ignored) {} }
            if (raf != null) { try { raf.close(); } catch (Exception ignored) {} }
        }
    }

    /** 首次拿到响应时建落盘目标（文件名此时才定：前端没给就看 Content-Disposition）。 */
    private static void createTarget(Context ctx, Task t, HttpURLConnection c) throws IOException {
        String name = t.name;
        if (name == null || name.isEmpty()) name = cleanName(nameFromDisposition(c.getHeaderField("Content-Disposition")));
        if (name.isEmpty()) name = cleanName(Uri.parse(c.getURL().toString()).getLastPathSegment());
        if (name.isEmpty()) name = "download";
        // MIME 一律按扩展名定：MediaStore 发现 MIME 与扩展名对不上会擅自补扩展名（如 a.html 被服务端按
        // text/plain 发 → 存成 a.html.txt）；认不出的扩展名给 octet-stream，原名照留。
        String mime = mimeFromName(name);
        t.mime = mime;
        t.wantName = name;
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues cv = new ContentValues();
            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            cv.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/");
            String src = t.urls.length > 0 ? sourceKey(t.urls[0]) : null;
            if (src != null) cv.put(MediaStore.DownloadColumns.DOWNLOAD_URI, src);   // 记下来源：再下同一份时据此替换旧版
            cv.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri uri = ctx.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
            if (uri == null) throw new IOException("insert failed");
            t.uri = uri;
            // 同名已存在时系统会自动改成「名 (1).扩展名」：读回真实名字给前端显示
            String real = queryName(ctx.getContentResolver(), uri);
            t.name = real != null && !real.isEmpty() ? real : name;
        } else {
            File dir = null;
            if (ctx.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED) {
                dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            }
            if (dir == null || !(dir.isDirectory() || dir.mkdirs())) dir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir == null) throw new IOException("no download dir");
            File f = uniqueFile(dir, name);
            if (!f.createNewFile() && !f.exists()) throw new IOException("create failed");
            t.file = f;
            t.name = f.getName();
        }
    }

    /** 下完：MediaStore 条目转正（别的 app 才看得见）；老系统让媒体库扫一下。
     *  同一份文件再下一次（更新后重下）要【替换】手机上的旧版：以前系统把新的存成「名 (1)」，原名那份还是旧的，
     *  从相册 / 文件管理点开看到的永远是老版本。新文件下完整了才动旧的——下到一半失败，旧版原样留着。 */
    private static void publish(Context ctx, Task t) {
        try {
            if (t.uri != null && Build.VERSION.SDK_INT >= 29) {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.MediaColumns.IS_PENDING, 0);
                ctx.getContentResolver().update(t.uri, cv, null, null);
                replaceOldMediaStore(ctx, t);
            } else if (t.file != null) {
                replaceOldFile(t);
                MediaScannerConnection.scanFile(ctx, new String[]{ t.file.getAbsolutePath() }, new String[]{ t.mime }, null);
            }
        } catch (Exception ignored) {}
    }

    /** Android 10+：删掉「下载」里本 app 以前下的同名旧版，再把新文件改回原名。
     *  只认来源相同的（DOWNLOAD_URI 记着服务器上的路径）——两个不同目录里都叫 README.md 的文件不会互相顶掉；
     *  没记来源的是这版之前下的，同名就当同一份。别的 app 存的同名文件本 app 看不见也删不了，那时保留「名 (1)」。 */
    private static void replaceOldMediaStore(Context ctx, Task t) {
        String want = t.wantName;
        if (want == null || want.isEmpty() || want.equals(t.name)) return;
        ContentResolver cr = ctx.getContentResolver();
        Uri coll = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
        long self = android.content.ContentUris.parseId(t.uri);
        String src = t.urls.length > 0 ? sourceKey(t.urls[0]) : null;
        boolean blocked = false;
        try (Cursor c = cr.query(coll,
                new String[]{ MediaStore.MediaColumns._ID, MediaStore.DownloadColumns.DOWNLOAD_URI },
                MediaStore.MediaColumns.RELATIVE_PATH + "=? AND " + MediaStore.MediaColumns.DISPLAY_NAME + "=?",
                new String[]{ Environment.DIRECTORY_DOWNLOADS + "/", want }, null)) {
            while (c != null && c.moveToNext()) {
                long id = c.getLong(0);
                if (id == self) continue;
                String old = c.getString(1);
                if (old != null && !old.isEmpty() && src != null && !old.equals(src)) { blocked = true; continue; }   // 同名但不是同一份
                try {
                    if (cr.delete(android.content.ContentUris.withAppendedId(coll, id), null, null) <= 0) blocked = true;
                } catch (Exception e) { blocked = true; }   // 不归本 app 管
            }
        } catch (Exception e) { return; }
        if (blocked) return;
        try {
            ContentValues cv = new ContentValues();
            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, want);
            cr.update(t.uri, cv, null, null);
        } catch (Exception ignored) {}
        String real = queryName(cr, t.uri);
        if (real != null && !real.isEmpty()) t.name = real;
    }

    /** 老系统（直接写文件）：同名旧文件删掉、新文件改回原名。拿不到来源信息，同名就当同一份。 */
    private static void replaceOldFile(Task t) {
        String want = t.wantName;
        File f = t.file;
        if (want == null || want.isEmpty() || f == null || want.equals(f.getName())) return;
        File old = new File(f.getParentFile(), want);
        if (old.exists() && !old.delete()) return;
        if (f.renameTo(old)) { t.file = old; t.name = old.getName(); }
    }

    /** 来源标识：只取路径 + 查询、去掉 token——在家走局域网、出门走隧道，主机名不同但是同一份文件。 */
    private static String sourceKey(String url) {
        try {
            Uri u = Uri.parse(url);
            Uri.Builder b = new Uri.Builder().scheme("bridge").encodedPath(u.getEncodedPath());
            for (String k : u.getQueryParameterNames()) {
                if ("token".equals(k)) continue;
                for (String v : u.getQueryParameters(k)) b.appendQueryParameter(k, v);
            }
            return b.build().toString();
        } catch (Exception e) { return null; }
    }

    /** 失败/取消：删掉没下完的半截文件。 */
    private static void discard(Context ctx, Task t) {
        try {
            if (t.uri != null) ctx.getContentResolver().delete(t.uri, null, null);
            else if (t.file != null) //noinspection ResultOfMethodCallIgnored
                t.file.delete();
        } catch (Exception ignored) {}
        t.uri = null; t.file = null;
    }

    private static void finish(Context ctx, Task t, String status, String err) {
        t.status = status;
        t.error = err == null ? "" : err;
        t.bps = 0;
        t.conn = null;
        if (ctx != null && ("done".equals(status) || "error".equals(status))) notifyFinished(ctx, t);
        kick();
    }

    /** 用 ACTION_VIEW 打开下好的文件所需的 content URI（老系统的落盘文件返回 null，由调用方自己拷进 provider）。 */
    static Uri contentUri(Task t) { return t == null ? null : t.uri; }

    // ============================ 工具 ============================

    static String cleanName(String name) {
        if (name == null) return "";
        String n = new File(name).getName();   // 只要文件名，剥掉任何路径成分（挡 ../ 越出 Download/）
        n = n.replaceAll("[\\\\/:*?\"<>|\\r\\n\\t]", "_").trim();
        if (n.equals(".") || n.equals("..")) return "";
        return n;
    }

    static String mimeFromName(String name) {
        int dot = name.lastIndexOf('.');
        if (dot > 0 && dot < name.length() - 1) {
            String m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase(Locale.ROOT));
            if (m != null && !m.isEmpty()) return m;
        }
        return "application/octet-stream";
    }

    private static String nameFromDisposition(String cd) {
        if (cd == null) return "";
        try {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("filename\\*\\s*=\\s*(?:UTF-8|utf-8)''([^;]+)").matcher(cd);
            if (m.find()) return URLDecoder.decode(m.group(1).trim(), "UTF-8");
            m = java.util.regex.Pattern.compile("filename\\s*=\\s*\"?([^\";]+)\"?").matcher(cd);
            if (m.find()) return m.group(1).trim();
        } catch (Exception ignored) {}
        return "";
    }

    /** "bytes 100-999/1000" → {100, 1000}；总长未知(*)时第二项 -1。 */
    private static long[] parseContentRange(String v) {
        if (v == null) return null;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)").matcher(v.trim());
        if (!m.find()) return null;
        try {
            long start = Long.parseLong(m.group(1));
            long total = "*".equals(m.group(3)) ? -1 : Long.parseLong(m.group(3));
            return new long[]{ start, total };
        } catch (Exception e) { return null; }
    }

    private static String queryName(ContentResolver cr, Uri uri) {
        try (Cursor c = cr.query(uri, new String[]{ MediaStore.MediaColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) {}
        return null;
    }

    private static File uniqueFile(File dir, String name) {
        File f = new File(dir, name);
        if (!f.exists()) return f;
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name, ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 1; i < 1000; i++) {
            f = new File(dir, base + " (" + i + ")" + ext);
            if (!f.exists()) return f;
        }
        return new File(dir, base + " (" + System.currentTimeMillis() + ")" + ext);
    }

    static String fmtSize(double b) {
        if (b < 1024) return ((long) b) + " B";
        if (b < 1024 * 1024) return String.format(Locale.ROOT, "%.0f KB", b / 1024);
        if (b < 1024L * 1024 * 1024) return String.format(Locale.ROOT, "%.1f MB", b / 1024 / 1024);
        return String.format(Locale.ROOT, "%.2f GB", b / 1024 / 1024 / 1024);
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
        NotificationChannel c = new NotificationChannel(CH, L.t(ctx, "文件下载", "File downloads"), NotificationManager.IMPORTANCE_LOW);
        c.setDescription(L.t(ctx, "下载到本地的进度与完成提醒", "Progress and completion of downloads to this phone"));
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
            // 前台化失败（极少见）：下载照常在线程池里跑，只是没有保活和通知栏进度
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        // 锁屏后 CPU 会睡：有任务时持部分唤醒锁（屏幕照样灭），下完即放
        try {
            if (wake == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "bridge:download");
                wake.setReferenceCounted(false);
            }
            wake.acquire(6 * 60 * 60_000L);
        } catch (Exception ignored) {}
        if (!ticking) { ticking = true; handler.post(tick); }
        // 进程被杀任务表就没了，重建服务也接不上 —— 不粘滞
        return START_NOT_STICKY;
    }

    // 主线程每秒刷新一次通知栏进度；没有在下的了就撤前台、停服（stopSelf 带最近一次的 startId：
    // 若恰好又来了新任务，系统会忽略这次停服，新的 onStartCommand 会重新起 tick）。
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

    /** 每秒采一次速度（单连接/分段两种模式统一），EMA 平滑。 */
    private static void sampleSpeeds() {
        long now = System.nanoTime();
        synchronized (TASKS) {
            for (Task t : TASKS.values()) {
                if (!"running".equals(t.status)) continue;
                double dt = (now - t.sampleT) / 1e9;
                if (dt < 0.5) continue;
                long s = t.sent;
                double inst = Math.max(0, (s - t.sampleSent) / dt);
                t.bps = t.bps > 0 ? t.bps * 0.5 + inst * 0.5 : inst;
                t.sampleT = now; t.sampleSent = s;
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

    /** Android 14+ 前台服务超时兜底（specialUse 正常不会触发），必须自行停服否则崩溃。 */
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
                n++; one = t.name; sent += t.sent; bps += t.bps;
                if (t.total > 0) total += t.total; else known = false;
            }
        }
        String title = n <= 1
                ? (one == null || one.isEmpty() ? L.t(this, "正在下载…", "Downloading…") : L.t(this, "正在下载 ", "Downloading ") + one)
                : L.n(this, n, "正在下载 {n} 个文件", "Downloading {n} file", "Downloading {n} files");
        String text = (known && total > 0 ? fmtSize(sent) + " / " + fmtSize(total) : fmtSize(sent))
                + (bps > 0 ? " · " + fmtSize(bps) + "/s" : "");
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CH) : new Notification.Builder(this);
        b.setSmallIcon(android.R.drawable.stat_sys_download)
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
        return PendingIntent.getActivity(ctx, 0, it, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** 完成：点通知直接用别的 app 打开这个文件（打不开就回 app）；失败：点了回 app。 */
    private static void notifyFinished(Context ctx, Task t) {
        try {
            ensureChannel(ctx);
            NotificationManager nm = (NotificationManager) ctx.getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return;
            boolean ok = "done".equals(t.status);
            PendingIntent pi = openApp(ctx);
            if (ok && t.uri != null) {
                Intent view = new Intent(Intent.ACTION_VIEW).setDataAndType(t.uri, t.mime)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                if (view.resolveActivity(ctx.getPackageManager()) != null) {
                    pi = PendingIntent.getActivity(ctx, ID_DONE_BASE + t.seq, view, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                }
            }
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(ctx, CH) : new Notification.Builder(ctx);
            b.setSmallIcon(ok ? android.R.drawable.stat_sys_download_done : android.R.drawable.stat_notify_error)
             .setContentTitle(ok ? L.t(ctx, "下载完成", "Download complete") : L.t(ctx, "下载失败", "Download failed"))
             .setContentText(ok ? t.name : t.name + (t.error.isEmpty() ? "" : " · " + t.error))
             .setAutoCancel(true).setContentIntent(pi);
            if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
            nm.notify(ID_DONE_BASE + (t.seq % 500), b.build());
        } catch (Exception ignored) {}
    }
}
