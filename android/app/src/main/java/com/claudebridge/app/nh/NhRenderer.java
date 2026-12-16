package com.claudebridge.app.nh;

import android.content.Context;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLExt;
import android.opengl.EGLSurface;
import android.opengl.GLES30;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Log;
import android.view.Choreographer;
import android.view.Surface;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 原生壁纸的渲染线程（垫在 WebView 底下，见 NativeWall）。一个 EGL 上下文里：
 *   月尘（MoonDust，离屏）→ 壁纸 + 主页暗角进 bg → 上屏：bg、Dock 玻璃（GlassGL 直接采 bg）、账户胶囊玻璃。
 * 胶囊玻璃先按它的布局矩形画进一张图层，上屏时按网页给的此刻矩形与透明度贴（等于网页里 CSS 变换缩放那块画布：液态按压、液滴菜单淡出）。
 * 网页分页转场（打开：主页以入口为原点推近 1.08、压暗到 .4；收回反过来）时，网页那边快照里已经没有壁纸，
 * 壁纸这半由这里用同一条弹簧曲线同步做：整张主页先进 home 离屏图再放大压暗上屏。
 * 帧节拍：Choreographer（本线程）；壁纸要不要下一帧听 MoonDust.frame()；转场 / 胶囊在动时逐 vsync 画。
 * 协作通览的玻璃（CollabGL）：一叠展开时的薄材质垫在 Dock 底下，块、详情卡与它背后的虚化画在 Dock 上面；
 * 详情卡开稳后那层不透明的虚化盖满整屏，底下的壁纸、Dock、别的块这一帧都不画。
 */
final class NhRenderer implements Choreographer.FrameCallback {
    interface Listener {
        /** 第一帧已经上屏（UI 线程收） */
        void onShown();
        /** 天色过半（明暗通用壁纸演黄昏 / 黎明到一半）：网页在这一刻换图标明暗（渲染线程） */
        void onThemeCross(boolean dark);
    }

    static final class Scene {
        float dpr = 3; boolean dark = true, themeAnimate = true;
        boolean clock, skyUp = true; float sky = -1;
        float dockX, dockY, dockW, dockH, dockR, dockStrength = 1; boolean dock;
        float pillX, pillY, pillW, pillH, pillR; boolean pill;
    }

    private final Context ctx;
    private final Listener listener;
    private final HandlerThread thread;
    private final Handler h;
    private Choreographer choreo;

    private EGLDisplay dpy = EGL14.EGL_NO_DISPLAY;
    private EGLContext ectx = EGL14.EGL_NO_CONTEXT;
    private EGLConfig cfg;
    private EGLSurface win = EGL14.EGL_NO_SURFACE, pbuf = EGL14.EGL_NO_SURFACE;
    private int W, H;

    private final NhGL gl = new NhGL();
    private int pSprite, pWall, pCompose;
    private final NhGL.Fbo bg = new NhGL.Fbo(), home = new NhGL.Fbo(), glassLayer = new NhGL.Fbo();
    private volatile MoonDust md;
    private GlassGL glass;

    private Scene scene;
    private boolean themeSet, curDark; private float lastSky = -2;

    // 协作通览的玻璃：有块要画时才建（第一次要编十几个着色器）；块都没了 15 秒后放掉
    private CollabGL collab;
    private CollabGL.Scene cScene;
    private long wallGen, collabDue;
    private final Runnable collabIdle = () -> {
        if (collab != null && (cScene == null || cScene.ops.length == 0)) { collab.release(); collab = null; if (DBG) Log.i(NhGL.TAG, "collab released"); }
    };

    private boolean running, scheduled;
    static boolean DBG;
    private long lastT, mdDue;
    private boolean dirty = true, bgValid, glassValid, announceShown;
    private long fadeStart; private float fade;

    // Dock 与胶囊两块玻璃：按布局矩形画进 glassLayer（同一张图层、互不重叠，壁纸或布局变了才重画），
    // 上屏时按网页报来的「此刻」矩形与不透明度贴——开机落位、转场、液态按压、液滴菜单淡出时网页那块元素带着 CSS 变换与透明度，
    // 原生只贴图层就跟上了，不用每帧按新尺寸重建玻璃缓存。网页没报过之前不画（开机门洞阶段网页的 Dock 是藏着的）
    private static final class Slab { float x, y, w, h, a; boolean set; }
    private final Slab dockNow = new Slab(), pillNow = new Slab();

    // 转场：推近倍率与压暗量（1 = 原样）。from → to 按弹簧曲线走
    private float pushS = 1, pushD = 1, fromS = 1, fromD = 1, toS = 1, toD = 1, ox, oy;
    private NhMotion.Curve curve; private long morphT0 = -1;
    static final float HOME_PUSH = 1.08f, HOME_DIM = 0.4f;

    NhRenderer(Context ctx, Listener l) {
        this.ctx = ctx.getApplicationContext();
        this.listener = l;
        thread = new HandlerThread("BridgeWall", android.os.Process.THREAD_PRIORITY_DISPLAY);
        thread.start();
        h = new Handler(thread.getLooper());
        h.post(this::initGL);
    }

    // ———————————————————————————— EGL ————————————————————————————
    private void initGL() {
        choreo = Choreographer.getInstance();
        dpy = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
        int[] ver = new int[2];
        EGL14.eglInitialize(dpy, ver, 0, ver, 1);
        int[] attrs = { EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 0,
                EGL14.EGL_RENDERABLE_TYPE, EGLExt.EGL_OPENGL_ES3_BIT_KHR,
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT | EGL14.EGL_PBUFFER_BIT, EGL14.EGL_NONE };
        EGLConfig[] cs = new EGLConfig[1]; int[] n = new int[1];
        EGL14.eglChooseConfig(dpy, attrs, 0, cs, 0, 1, n, 0);
        cfg = cs[0];
        ectx = EGL14.eglCreateContext(dpy, cfg, EGL14.EGL_NO_CONTEXT, new int[]{ EGL14.EGL_CONTEXT_CLIENT_VERSION, 3, EGL14.EGL_NONE }, 0);
        pbuf = EGL14.eglCreatePbufferSurface(dpy, cfg, new int[]{ EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE }, 0);
        EGL14.eglMakeCurrent(dpy, pbuf, pbuf, ectx);
        gl.initQuad();
        pSprite = NhGL.compile(NhGL.VS_RECT, NhGL.FS_SPRITE, "sprite");
        pWall = NhGL.compile(NhGL.VS_RECT, NhGL.FS_WALL, "wall");
        pCompose = NhGL.compile(NhGL.VS_RECT, NhGL.FS_COMPOSE, "compose");
        Log.i(NhGL.TAG, "wall GL: " + GLES30.glGetString(GLES30.GL_RENDERER));
        // 调试开关（adb shell settings put global nh_nomd 1）：模拟器跑不动月尘（网页版也一样会把模拟器弄崩），测外壳时关掉它
        boolean noMd = "1".equals(android.provider.Settings.Global.getString(ctx.getContentResolver(), "nh_nomd"));
        if (!noMd) try {
            MoonDust m = new MoonDust(ctx);
            m.init();
            m.skipIntro();   // 开机门洞演出归网页：原生壁纸出来时颗粒不分批长、曝光不爬坡
            m.setWakeListener(() -> h.post(() -> { mdDue = 0; kick(); }));
            m.setThemeCrossListener(dark -> listener.onThemeCross(dark));
            md = m;
        } catch (Throwable e) { Log.e(NhGL.TAG, "MoonDust init", e); md = null; }
        try {
            glass = new GlassGL();
            glass.init();
            glass.setPreserveState(false);
        } catch (Throwable e) { Log.e(NhGL.TAG, "GlassGL init", e); glass = null; }
    }

    void surface(Surface s, int w, int hgt) {
        h.post(() -> {
            if (win != EGL14.EGL_NO_SURFACE) { EGL14.eglMakeCurrent(dpy, pbuf, pbuf, ectx); EGL14.eglDestroySurface(dpy, win); }
            win = EGL14.eglCreateWindowSurface(dpy, cfg, s, new int[]{ EGL14.EGL_NONE }, 0);
            EGL14.eglMakeCurrent(dpy, win, win, ectx);
            if (w != W || hgt != H) { W = w; H = hgt; bgValid = false; glassValid = false; if (md != null && scene != null) md.resize(W, H, scene.dpr); }
            dirty = true; announceShown = true;
            // 窗口刚建好：哪怕暂停着也补画一帧（底下垫着的是上一次停下的那一帧，不留黑）
            if (!running) h.post(() -> { if (scene != null && win != EGL14.EGL_NO_SURFACE) { render(!bgValid); EGL14.eglSwapBuffers(dpy, win); announce(); } });
            kick();
        });
    }

    void surfaceGone() {
        CountDownLatch l = new CountDownLatch(1);
        h.post(() -> {
            if (win != EGL14.EGL_NO_SURFACE) { EGL14.eglMakeCurrent(dpy, pbuf, pbuf, ectx); EGL14.eglDestroySurface(dpy, win); win = EGL14.EGL_NO_SURFACE; }
            l.countDown();
        });
        try { l.await(500, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
    }

    /** 主页露着（含转场、手势返回露出主页）时逐帧；被分页整页盖住时停下（屏上留最后一帧） */
    void setRunning(boolean on) {
        h.post(() -> {
            if (running == on) return;
            running = on;
            if (on) { lastT = 0; dirty = true; mdDue = 0; kick(); }
        });
    }

    void setScene(Scene s) {
        h.post(() -> {
            boolean dprChanged = scene == null || scene.dpr != s.dpr;
            boolean moved = scene == null || scene.pillX != s.pillX || scene.pillY != s.pillY || scene.pillW != s.pillW || scene.pillH != s.pillH
                    || scene.dockX != s.dockX || scene.dockY != s.dockY || scene.dockW != s.dockW || scene.dockH != s.dockH || scene.dockStrength != s.dockStrength;
            scene = s;
            if (moved) glassValid = false;
            if (md != null) {
                if (dprChanged && W > 0) md.resize(W, H, s.dpr);
                boolean fresh = !themeSet, flip = fresh || curDark != s.dark;
                if (flip) { md.setTheme(s.dark, !fresh && running && s.themeAnimate); curDark = s.dark; themeSet = true; mdDue = 0; }
                boolean timed = s.clock && s.sky >= 0;
                if (timed && (flip || Math.abs(s.sky - lastSky) > 1e-4)) {
                    // 跟着时间：天色说了算。换明暗的那一包也要再摆一次天色，不然上面的 setTheme 会把太阳一路演到全黑 / 全亮。
                    // 过半（换图标）照旧由 MoonDust 在天色越过 0.5 时回调
                    md.setSky(s.sky, s.skyUp, fresh || !running || !s.themeAnimate);
                    lastSky = s.sky; mdDue = 0;
                } else if (!timed && lastSky >= 0) {
                    // 刚关掉「跟着时间」：天色可能停在半路，按现在的明暗走到头（这一包本来就换了明暗的，上面已经在走了）
                    if (!flip) md.setTheme(s.dark, running);
                    lastSky = -2; mdDue = 0;
                }
            }
            dirty = true;
            kick();
        });
    }

    /** 玻璃此刻的样子（which = dock / pill；网页在动画期间逐帧来）：变换后的矩形与不透明度，物理像素 */
    void slabNow(String which, float x, float y, float w, float hh, float a) {
        h.post(() -> {
            Slab o = "dock".equals(which) ? dockNow : pillNow;
            o.x = x; o.y = y; o.w = w; o.h = hh; o.a = a; o.set = true;
            dirty = true; kick();
        });
    }

    /** 转场：kind = open（推近压暗）/ close（从推近退回原样）/ reset（直接原样，手势返回时主页原样露在身后） */
    void morph(String kind, float ox, float oy, double k, double c) {
        h.post(() -> {
            this.ox = ox; this.oy = oy;
            fromS = pushS; fromD = pushD;
            if ("open".equals(kind)) { toS = HOME_PUSH; toD = HOME_DIM; }
            else { toS = 1; toD = 1; }
            if ("reset".equals(kind) || k <= 0) { pushS = toS; pushD = toD; curve = null; morphT0 = -1; }
            else { curve = new NhMotion.Curve(k, c); morphT0 = 0; }
            dirty = true;
            kick();
        });
    }

    /** 协作通览此刻的样子（网页每帧有变化才来；null / 空 = 不画） */
    void setCollab(CollabGL.Scene s) {
        h.post(() -> {
            cScene = s;
            boolean any = s != null && s.ops.length > 0;
            h.removeCallbacks(collabIdle);
            if (any && collab == null && ectx != EGL14.EGL_NO_CONTEXT) {
                try { CollabGL c = new CollabGL(); c.init(); collab = c; }
                catch (Throwable e) { Log.e(NhGL.TAG, "CollabGL init", e); collab = null; }
            }
            if (collab != null) collab.setScene(s);
            if (!any && collab != null) h.postDelayed(collabIdle, 15000);
            dirty = true;
            kick();
        });
    }

    void pointer(android.view.MotionEvent e) { MoonDust m = md; if (m != null) m.pointer(e); }
    void parallax(float x, float y) { MoonDust m = md; if (m != null) m.parallax(x, y); }
    void setParallax(boolean on, float amp) { MoonDust m = md; if (m != null) m.setParallax(on, amp); }

    // ———————————————————————————— 帧循环 ————————————————————————————
    private void kick() {
        if (!running || scheduled || choreo == null) return;
        scheduled = true;
        h.removeCallbacks(wake);
        choreo.postFrameCallback(this);
    }
    private final Runnable wake = this::kick;

    @Override public void doFrame(long t) {
        scheduled = false;
        if (!running || scene == null) return;
        lastT = t;
        boolean anim = false, wall = false;
        if (md != null && t >= mdDue) {
            long d = md.frame(t);
            wall = md.rendered();
            mdDue = d < 0 ? Long.MAX_VALUE : t + Math.max(0, d) * 1_000_000L - 4_000_000L;
        }
        if (md != null && md.ready() && fade < 1) {
            if (fadeStart == 0) fadeStart = t;
            fade = (float) FADE_EASE.at(Math.min(1, (t - fadeStart) / 7e8));   // 网页 canvas：opacity .7s cubic-bezier(.2,.8,.2,1)
            wall = true; anim |= fade < 1;
        }
        if (curve != null) {
            if (morphT0 == 0) morphT0 = t;
            float p = curve.at((t - morphT0) / 1e9);
            pushS = NhMotion.lerp(fromS, toS, p); pushD = NhMotion.lerp(fromD, toD, p);
            if ((t - morphT0) / 1e9 >= curve.duration) { pushS = toS; pushD = toD; curve = null; }
            anim = true;
        }
        boolean cdue = collabDue != 0 && t >= collabDue;
        if ((wall || anim || dirty || cdue || !bgValid) && win != EGL14.EGL_NO_SURFACE && W > 0) {
            render(wall || !bgValid);
            EGL14.eglSwapBuffers(dpy, win);
            dirty = false;
            announce();
        }
        // 下一帧：壁纸要画的时刻、协作玻璃要补画的时刻，取早的那个
        long next = mdDue;
        if (collabDue != 0) next = Math.min(next, collabDue);
        if (anim || next <= t + 8_000_000L) kick();
        else if (next != Long.MAX_VALUE) { h.removeCallbacks(wake); h.postDelayed(wake, Math.max(1, (next - System.nanoTime()) / 1_000_000L)); }
    }
    private static final NhMotion.Bezier FADE_EASE = new NhMotion.Bezier(.2, .8, .2, 1);

    private void announce() {
        if (!announceShown) return;
        announceShown = false;
        choreo.postFrameCallback(ft -> listener.onShown());   // 交换 ≠ 上屏：再等一个 vsync
    }

    // ———————————————————————————— 画 ————————————————————————————
    private void render(boolean wall) {
        Scene s = scene;
        bg.ensure(W, H);
        GLES30.glDisable(GLES30.GL_BLEND);
        GLES30.glDisable(GLES30.GL_DEPTH_TEST);
        GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
        if (wall) {
            GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, bg.fb);
            GLES30.glViewport(0, 0, W, H);
            drawWall();
            bgValid = true;
            glassValid = false;
            wallGen++;
        }
        // 两块玻璃按布局矩形画进图层（壁纸变了、布局变了才重画）
        if (glass != null && !glassValid && (s.dock || s.pill)) {
            glassLayer.ensure(W, H);
            GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, glassLayer.fb);
            GLES30.glViewport(0, 0, W, H);
            if (s.dock) { clearRect(s.dockX, s.dockY, s.dockW, s.dockH); drawGlass(s.dockX, s.dockY, s.dockW, s.dockH, s.dockR, s.dockStrength, 1, glassLayer.fb); }
            if (s.pill) { clearRect(s.pillX, s.pillY, s.pillW, s.pillH); drawGlass(s.pillX, s.pillY, s.pillW, s.pillH, s.pillR, 1, 1, glassLayer.fb); }
            glassValid = true;
            if (DBG) Log.i(NhGL.TAG, "glass layer built dock=" + s.dock + " " + s.dockW + "x" + s.dockH + " pill=" + s.pill + " now dock a=" + dockNow.a + " pill a=" + pillNow.a);
        }
        // 协作玻璃：该重画的先画进各自的图（整屏虚化按需重做）
        boolean cOn = collab != null && collab.hasOps();
        collabDue = 0;
        if (cOn) {
            try { collabDue = collab.prepare(bg.tex, W, H, s.dpr, wallGen, System.nanoTime()); }
            catch (Throwable e) {
                // 画到一半抛出来：剪裁、混合、采样器、帧缓冲都停在半路，不摆回来的话接下来的壁纸和 Dock 玻璃会跟着画坏
                Log.e(NhGL.TAG, "collab", e); collab = null; cOn = false; restore(0);
            }
            // 协作卡在动的那一段每帧要重画好几块玻璃，这一段的帧慢不算壁纸的账：月尘的「跟不上就降一档分辨率」只降不升，
            // 不拦着的话展开收起几次壁纸就一直糊下去
            MoonDust m = md;
            if (cOn && m != null && collab.live()) m.perfHold();
        }
        boolean occluded = cOn && collab.occludesAll();
        boolean pushed = pushS != 1 || pushD != 1;
        int target = 0;
        if (pushed) { home.ensure(W, H); target = home.fb; }
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, target);
        GLES30.glViewport(0, 0, W, H);
        GLES30.glDisable(GLES30.GL_BLEND);
        if (!occluded) {
            sprite(bg.tex, 0, 0, W, H, 0, 1, 1, 0, 1);
            if (cOn) collab.drawUnder(W, H, s.dpr);
            if (glass != null && glassValid) {
                GLES30.glEnable(GLES30.GL_BLEND);
                GLES30.glBlendFunc(GLES30.GL_ONE, GLES30.GL_ONE_MINUS_SRC_ALPHA);
                if (s.dock) blitSlab(dockNow, s.dockX, s.dockY, s.dockW, s.dockH);
                if (s.pill) blitSlab(pillNow, s.pillX, s.pillY, s.pillW, s.pillH);
                GLES30.glDisable(GLES30.GL_BLEND);
            }
        }
        if (cOn) collab.drawOver(W, H, s.dpr);
        if (pushed) compose();
    }

    /** 图层里布局矩形那一块（GL 纹理原点左下）贴到此刻矩形；圆角边那一像素的抗锯齿外扩按同样比例带上 */
    private void blitSlab(Slab now, float lx, float ly, float lw, float lh) {
        if (!now.set || now.a <= 0.001f || now.w <= 0 || now.h <= 0 || lw <= 0 || lh <= 0) return;
        float px = 1, sx = now.w / lw, sy = now.h / lh;
        float u0 = (lx - px) / W, u1 = (lx + lw + px) / W;
        float vTop = 1 - (ly - px) / H, vBot = 1 - (ly + lh + px) / H;
        sprite(glassLayer.tex, now.x - px * sx, now.y - px * sy, now.w + 2 * px * sx, now.h + 2 * px * sy, u0, vTop, u1, vBot, now.a);
    }

    private void clearRect(float x, float y, float w, float hh) {
        int x0 = Math.max(0, (int) Math.floor(x) - 2), y0 = Math.max(0, (int) Math.floor(y) - 2);
        int x1 = Math.min(W, (int) Math.ceil(x + w) + 2), y1 = Math.min(H, (int) Math.ceil(y + hh) + 2);
        if (x1 <= x0 || y1 <= y0) return;
        GLES30.glEnable(GLES30.GL_SCISSOR_TEST);
        GLES30.glScissor(x0, H - y1, x1 - x0, y1 - y0);
        GLES30.glClearColor(0, 0, 0, 0);
        GLES30.glClear(GLES30.GL_COLOR_BUFFER_BIT);
        GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
    }

    private void drawGlass(float x, float y, float w, float hh, float r, float strength, float alpha, int target) {
        if (glass == null) return;
        try {
            glass.setAlpha(alpha);
            glass.draw(bg.tex, W, H, x, y, w, hh, r, strength, scene.dpr);
        } catch (Throwable e) { Log.e(NhGL.TAG, "glass", e); glass = null; }
        restore(target);
    }

    private void compose() {
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, 0);
        GLES30.glViewport(0, 0, W, H);
        GLES30.glUseProgram(pCompose);
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, home.tex);
        GLES30.glUniform1i(GLES30.glGetUniformLocation(pCompose, "u_tex"), 0);
        GLES30.glUniform4f(GLES30.glGetUniformLocation(pCompose, "u_rect"), 0, 0, W, H);
        GLES30.glUniform4f(GLES30.glGetUniformLocation(pCompose, "u_uv"), 0, 0, 1, 1);
        GLES30.glUniform2f(GLES30.glGetUniformLocation(pCompose, "u_view"), W, H);
        GLES30.glUniform2f(GLES30.glGetUniformLocation(pCompose, "u_origin"), ox, oy);
        GLES30.glUniform1f(GLES30.glGetUniformLocation(pCompose, "u_scale"), pushS);
        GLES30.glUniform1f(GLES30.glGetUniformLocation(pCompose, "u_dim"), pushD);
        GLES30.glUniform4f(GLES30.glGetUniformLocation(pCompose, "u_hole"), 0, 0, 0, 0);
        GLES30.glUniform1f(GLES30.glGetUniformLocation(pCompose, "u_radius"), 0);
        GLES30.glUniform1f(GLES30.glGetUniformLocation(pCompose, "u_cover"), 0);
        gl.drawQuad();
    }

    private void drawWall() {
        GLES30.glUseProgram(pWall);
        MoonDust m = md;
        int tex = m != null ? m.texture() : 0;
        float u0 = 0, u1 = 1, cy0 = 0, cy1 = 1;
        if (m != null && m.texW() > 0 && m.texH() > 0) {
            float ta = m.texW() / (float) m.texH(), va = W / (float) H;
            if (ta > va) { float k = va / ta; u0 = (1 - k) / 2; u1 = 1 - u0; }
            else if (ta < va) { float k = ta / va; cy0 = (1 - k) / 2; cy1 = 1 - cy0; }
        }
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, tex);
        GLES30.glUniform1i(GLES30.glGetUniformLocation(pWall, "u_tex"), 0);
        GLES30.glUniform4f(GLES30.glGetUniformLocation(pWall, "u_rect"), 0, 0, W, H);
        GLES30.glUniform4f(GLES30.glGetUniformLocation(pWall, "u_uv"), u0, 1 - cy0, u1, 1 - cy1);
        GLES30.glUniform2f(GLES30.glGetUniformLocation(pWall, "u_view"), W, H);
        GLES30.glUniform1f(GLES30.glGetUniformLocation(pWall, "u_veil"), 1);
        GLES30.glUniform1f(GLES30.glGetUniformLocation(pWall, "u_fade"), tex == 0 ? 0 : fade);
        boolean dark = scene == null || scene.dark;
        // 月尘定义里的 css（第一帧前的底色）：dark #05070b → #0b0e15(50%) → #05070b；light #a3acb2 → #ece8e0(49%) → #a9afb3
        float[] g = dark ? new float[]{ 5, 7, 11, 11, 14, 21, 5, 7, 11 } : new float[]{ 163, 172, 178, 236, 232, 224, 169, 175, 179 };
        GLES30.glUniform3f(GLES30.glGetUniformLocation(pWall, "u_g0"), g[0] / 255f, g[1] / 255f, g[2] / 255f);
        GLES30.glUniform3f(GLES30.glGetUniformLocation(pWall, "u_g1"), g[3] / 255f, g[4] / 255f, g[5] / 255f);
        GLES30.glUniform3f(GLES30.glGetUniformLocation(pWall, "u_g2"), g[6] / 255f, g[7] / 255f, g[8] / 255f);
        gl.drawQuad();
    }

    private void sprite(int tex, float x, float y, float w, float hh, float u0, float v0, float u1, float v1, float alpha) {
        GLES30.glUseProgram(pSprite);
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
        GLES30.glBindTexture(GLES30.GL_TEXTURE_2D, tex);
        GLES30.glUniform1i(GLES30.glGetUniformLocation(pSprite, "u_tex"), 0);
        GLES30.glUniform4f(GLES30.glGetUniformLocation(pSprite, "u_rect"), x, y, w, hh);
        GLES30.glUniform4f(GLES30.glGetUniformLocation(pSprite, "u_uv"), u0, v0, u1, v1);
        GLES30.glUniform2f(GLES30.glGetUniformLocation(pSprite, "u_view"), W, H);
        GLES30.glUniform1f(GLES30.glGetUniformLocation(pSprite, "u_alpha"), alpha);
        gl.drawQuad();
    }

    /** 玻璃画完后把我们要的状态摆回来（它会改程序、混合、视口、绑定、采样器） */
    private void restore(int target) {
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, target);
        GLES30.glViewport(0, 0, W, H);
        GLES30.glDisable(GLES30.GL_SCISSOR_TEST);
        GLES30.glDisable(GLES30.GL_STENCIL_TEST);
        GLES30.glDisable(GLES30.GL_DEPTH_TEST);
        GLES30.glDisable(GLES30.GL_BLEND);
        GLES30.glColorMask(true, true, true, true);
        GLES30.glBindVertexArray(0);
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, 0);
        for (int u = 0; u < 4; u++) GLES30.glBindSampler(u, 0);
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0);
    }

    void release() {
        h.post(() -> {
            running = false;
            try { if (md != null) md.release(); } catch (Throwable ignored) {}
            try { if (glass != null) glass.release(); } catch (Throwable ignored) {}
            try { if (collab != null) collab.release(); } catch (Throwable ignored) {}
            collab = null;
            bg.release(); home.release(); glassLayer.release();
            gl.releaseQuad();
            EGL14.eglMakeCurrent(dpy, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
            if (win != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(dpy, win);
            if (pbuf != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(dpy, pbuf);
            EGL14.eglDestroyContext(dpy, ectx);
            EGL14.eglTerminate(dpy);
            thread.quitSafely();
        });
    }
}
