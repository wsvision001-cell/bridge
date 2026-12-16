package com.claudebridge.app.nh;

import android.app.Activity;
import android.graphics.Color;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;

import org.json.JSONObject;

/**
 * 原生壁纸：月尘壁纸 + 主页暗角 + Dock 与账户胶囊两块玻璃由原生 GL 画，垫在 WebView 底下。
 * 主页上 WebView 变透明，图标、胶囊上的字、账户卡、菜单、转场都照旧是网页的——这层只替网页画「壁纸那一半」。
 * 网页侧见 web/src/lib/nativeHome.svelte.js。接口（AndroidStore）：
 *   nhVersion() = 3（2 = 没有 nhCollab 的旧包）
 *   nhSync(json)    场景：dpr、明暗、跟着时间的天色、视差开关与幅度、Dock 矩形与圆角与强度、胶囊布局矩形与圆角
 *   nhActive(bool)  原生壁纸接管（WebView 底色转透明、垫层显形）/ 交还（网页自己画壁纸）
 *   nhRun(bool)     主页露着就逐帧；被分页整页盖住就停（屏上留最后一帧）
 *   nhSlab(json)    Dock / 胶囊此刻：变换后的矩形与不透明度（开机落位、转场、按压、淡出时逐帧来；没报过就不画）
 *   nhMorph(json)   网页分页转场同步：open / close / reset + 原点 + 弹簧
 *   nhCollab(json)  协作通览的玻璃此刻的样子（块、卡边、详情卡、整屏虚化；有变化才来，见 CollabGL）。nhVersion() = 3 起才有
 * 原生 → 网页：__nh.cross(dark)（天色过半，网页这一刻换图标明暗）
 *            __nh.resync()（App 回到前台：请网页把协作玻璃整包重发一次，对齐到现在）
 */
public final class NativeWall implements NhRenderer.Listener, SurfaceHolder.Callback {
    public interface Host {
        void js(String script);
    }

    /** 安卓 10+（SurfaceView 与 WebView 的叠放、GLES 3 都稳） */
    public static boolean supported() { return Build.VERSION.SDK_INT >= 29; }

    private final Activity act;
    private final WebView web;
    private final int webBg;
    private final Host host;
    private final FrameLayout root;
    private final SurfaceView sv;
    private final NhRenderer r;
    private final NhTilt tilt;
    private final Handler ui = new Handler(Looper.getMainLooper());

    private boolean active, running, paused, parallaxOn;
    private float dpr = 3;
    private String parallaxKey = "";

    public static NativeWall create(Activity act, WebView web, int webBg, Host host) { return new NativeWall(act, web, webBg, host); }

    private NativeWall(Activity act, WebView web, int webBg, Host host) {
        this.act = act; this.web = web; this.webBg = webBg; this.host = host;
        root = new FrameLayout(act);
        sv = new SurfaceView(act);
        sv.getHolder().addCallback(this);
        root.addView(sv, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.setVisibility(View.GONE);
        // 垫在 WebView 底下：和 WebView 同一个父容器、排在它前面（SurfaceView 在窗口后面打洞，WebView 透明处露出它）
        ViewGroup parent = (ViewGroup) web.getParent();
        parent.addView(root, 0, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        NhRenderer.DBG = "1".equals(android.provider.Settings.Global.getString(act.getContentResolver(), "nh_log"));
        r = new NhRenderer(act, this);
        tilt = new NhTilt(act, act.getWindowManager().getDefaultDisplay(), (x, y) -> r.parallax(x, y));
    }

    // ———————————————————————————— 网页 → 原生（UI 线程） ————————————————————————————
    // 调试日志（adb shell settings put global nh_log 1）：网页报来的场景、玻璃此刻、运行开关、转场
    private Boolean dbg;
    private boolean dbg() { if (dbg == null) dbg = "1".equals(android.provider.Settings.Global.getString(act.getContentResolver(), "nh_log")); return dbg; }

    public void sync(String json) {
        if (dbg()) Log.i(NhGL.TAG, "sync " + json);
        try {
            JSONObject o = new JSONObject(json);
            NhRenderer.Scene s = new NhRenderer.Scene();
            float d = (float) o.optDouble("dpr", 3);
            s.dpr = d; dpr = d;
            s.dark = !"light".equals(o.optString("theme"));
            s.clock = o.optBoolean("clock"); s.sky = (float) o.optDouble("sky", -1); s.skyUp = o.optBoolean("skyUp", true);
            s.themeAnimate = !o.optBoolean("instant");
            JSONObject dk = o.optJSONObject("dock");
            if (dk != null) {
                s.dock = true;
                s.dockX = px(dk, "x", d); s.dockY = px(dk, "y", d); s.dockW = px(dk, "w", d); s.dockH = px(dk, "h", d); s.dockR = px(dk, "r", d);
                s.dockStrength = (float) dk.optDouble("strength", 1);
            }
            JSONObject p = o.optJSONObject("pill");
            if (p != null) {
                s.pill = true;
                s.pillX = px(p, "x", d); s.pillY = px(p, "y", d); s.pillW = px(p, "w", d); s.pillH = px(p, "h", d); s.pillR = px(p, "r", d);
            }
            boolean pOn = o.optBoolean("parallax", true);
            float pAmp = (float) (o.optDouble("parallaxAmp", 0.55) / 0.55);
            String pk = pOn + "|" + pAmp;
            if (!pk.equals(parallaxKey)) { parallaxKey = pk; parallaxOn = pOn; r.setParallax(pOn, pAmp); }
            tilt.set(running && !paused && parallaxOn);
            r.setScene(s);
        } catch (Exception e) { Log.w(NhGL.TAG, "sync", e); }
    }

    /** 玻璃此刻：k = dock / pill，变换后的矩形（CSS px）与不透明度 */
    public void slab(String json) {
        if (dbg()) Log.i(NhGL.TAG, "slab " + json);
        try {
            JSONObject p = new JSONObject(json);
            r.slabNow(p.optString("k"), px(p, "x", dpr), px(p, "y", dpr), px(p, "w", dpr), px(p, "h", dpr), (float) p.optDouble("a", 1));
        } catch (Exception ignored) {}
    }

    public void morph(String json) {
        if (dbg()) Log.i(NhGL.TAG, "morph " + json);
        try {
            JSONObject m = new JSONObject(json);
            r.morph(m.optString("kind"), px(m, "ox", dpr), px(m, "oy", dpr), m.optDouble("k", 0), m.optDouble("c", 0));
        } catch (Exception ignored) {}
    }

    /**
     * 协作通览的玻璃（任意线程调，在调用方线程解析）。网页动画期间每帧一次。
     * 不当场交给渲染线程：网页这一帧的字和图标要过一两帧（模拟器的软件渲染要几百毫秒）才真画到屏上，原生这边当场画的话，
     * 玻璃会比它上面的字先到——收起一叠时玻璃已经落到底、字还在半空。等 WebView 报「这一刻的 DOM 下一次 onDraw 就画」
     * （postVisualStateCallback）再交给渲染线程，两层落在同一帧
     */
    // 兜底：WebView 在换页 / 不出帧时会把这个回调吞掉（实测换页后的第一包一直没回来，块上没有玻璃），过 COLLAB_LATE 毫秒还没回就照样交过去。
    // 只交比已交出的更新的那一包（回调与兜底谁先到都行，旧包不会盖掉新包）
    private static final long COLLAB_LATE = 48;
    private long visualSeq, collabDone;
    public void collab(String json) {
        CollabGL.Scene s = CollabGL.parse(json);
        if (s == null) return;
        if (dbg()) Log.i(NhGL.TAG, "collab ops=" + s.ops.length);
        ui.post(() -> {
            if (!active) return;
            final long seq = ++visualSeq;
            try {
                web.postVisualStateCallback(seq, new WebView.VisualStateCallback() {
                    @Override public void onComplete(long requestId) { applyCollab(seq, s, "visual"); }
                });
            } catch (Throwable e) { applyCollab(seq, s, "direct"); return; }
            ui.postDelayed(() -> applyCollab(seq, s, "late"), COLLAB_LATE);
        });
    }
    private void applyCollab(long seq, CollabGL.Scene s, String via) {
        if (!active || seq <= collabDone) return;
        collabDone = seq;
        if (dbg() && !"visual".equals(via)) Log.i(NhGL.TAG, "collab via " + via + " #" + seq);
        r.setCollab(s);
    }

    /** 接管 / 交还。接管时先让垫层显形、画出第一帧，再把 WebView 底色转透明（反过来会先露一下窗口底色） */
    public void setActive(boolean on) {
        if (on == active) return;
        active = on;
        Log.i(NhGL.TAG, "wall active " + on);
        if (on) {
            root.setVisibility(View.VISIBLE);
        } else {
            web.setBackgroundColor(webBg);
            root.setVisibility(View.GONE);
            setRunning(false);
            r.setCollab(null);
        }
    }

    public void setRunning(boolean on) {
        if (dbg()) Log.i(NhGL.TAG, "run " + on);
        running = on && active;
        r.setRunning(running && !paused);
        tilt.set(running && !paused && parallaxOn);
    }

    /** 整条触摸交给壁纸流体（只在主页露着时）；MoonDust 当场读完事件再排进自己的队列，不吞事件 */
    public void touch(android.view.MotionEvent e) { if (running && !paused) r.pointer(e); }

    public void onPause() { paused = true; r.setRunning(false); tilt.set(false); }
    public void onResume() {
        paused = false; r.setRunning(running); tilt.set(running && parallaxOn);
        // 在后台那段网页不出帧，协作玻璃的最后几包可能没发出来：回到前台请它整包重发一次
        if (active) host.js("window.__nh&&__nh.resync&&__nh.resync()");
    }
    public void release() { tilt.set(false); r.release(); }

    @Override public void onShown() {
        ui.post(() -> { if (active) web.setBackgroundColor(Color.TRANSPARENT); });
    }

    @Override public void onThemeCross(boolean dark) {
        ui.post(() -> host.js("window.__nh&&__nh.cross(" + dark + ")"));
    }

    private static float px(JSONObject o, String k, float d) { return (float) (o.optDouble(k, 0) * d); }

    // ———————————————————————————— Surface ————————————————————————————
    @Override public void surfaceCreated(SurfaceHolder holder) {}
    @Override public void surfaceChanged(SurfaceHolder holder, int format, int w, int h) { r.surface(holder.getSurface(), w, h); }
    @Override public void surfaceDestroyed(SurfaceHolder holder) { r.surfaceGone(); }
}
