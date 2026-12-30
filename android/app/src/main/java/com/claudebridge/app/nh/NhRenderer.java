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
import android.os.PowerManager;
import android.util.Log;
import android.view.Choreographer;
import android.view.Surface;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 原生壁纸的渲染线程（垫在 WebView 底下，见 NativeWall）。一个 EGL 上下文里：
 *   月尘（MoonDust，离屏）→ 壁纸 + 主页暗角进 bg → 上屏：bg、主页的玻璃（JellyGL：Dock、账户胶囊、协作通览与整屏虚化，直接采 bg）。
 * 网页分页转场（打开：主页以入口为原点推近 1.08、压暗到 .4；收回反过来）时，网页那边快照里已经没有壁纸，
 * 壁纸这半由这里用同一条弹簧曲线同步做：整张主页先进 home 离屏图再放大压暗上屏。
 * 帧节拍：Choreographer（本线程）；壁纸要不要下一帧听 MoonDust.frame()；转场、玻璃在动时逐 vsync 画。
 * 详情卡开稳后那层不透明的虚化盖满整屏，底下的壁纸、别的块这一帧都不画。
 */
final class NhRenderer implements Choreographer.FrameCallback {
    interface Listener {
        /** 第一帧已经上屏（UI 线程收） */
        void onShown();
        /** 天色过半（明暗通用壁纸演黄昏 / 黎明到一半）：网页在这一刻换图标明暗（渲染线程） */
        void onThemeCross(boolean dark);
        /** 玻璃的着色器在这台机器上编不过 / 画的时候抛错：请网页把壁纸和玻璃都接回去自己画（渲染线程） */
        void onGlassFailed();
    }

    static final class Scene {
        float dpr = 3; boolean dark = true, themeAnimate = true;
        boolean clock, skyUp = true; float sky = -1;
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
    private final NhGL.Fbo bg = new NhGL.Fbo(), home = new NhGL.Fbo();
    private volatile MoonDust md;
    private Scene scene;
    private boolean themeSet, curDark; private float lastSky = -2;

    private JellyGL jelly;
    private long wallGen, glassDue;

    private boolean running, scheduled;
    static boolean DBG;
    private long lastT, mdDue;
    private boolean dirty = true, bgValid, announceShown;
    private boolean homeValid;
    private long nextThermalRead;
    private int thermal;
    private long fadeStart; private float fade;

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
        // 调试开关（adb shell settings put global nh_noglass 1）：假装玻璃画不了，看网页有没有把壁纸和玻璃接回去
        boolean noGlass = "1".equals(android.provider.Settings.Global.getString(ctx.getContentResolver(), "nh_noglass"));
        try { if (noGlass) throw new IllegalStateException("nh_noglass"); jelly = new JellyGL(gl); }
        catch (Throwable e) { glassFailed("init", e); }
    }

    private void glassFailed(String at, Throwable e) {
        Log.e(NhGL.TAG, "JellyGL " + at, e);
        jelly = null;
        listener.onGlassFailed();
    }

    void surface(Surface s, int w, int hgt) {
        h.post(() -> {
            if (win != EGL14.EGL_NO_SURFACE) { EGL14.eglMakeCurrent(dpy, pbuf, pbuf, ectx); EGL14.eglDestroySurface(dpy, win); }
            win = EGL14.eglCreateWindowSurface(dpy, cfg, s, new int[]{ EGL14.EGL_NONE }, 0);
            EGL14.eglMakeCurrent(dpy, win, win, ectx);
            if (w != W || hgt != H) { W = w; H = hgt; bgValid = false; if (md != null && scene != null) md.resize(W, H, scene.dpr); }
            dirty = true; announceShown = true;
            // 窗口刚建好：哪怕暂停着也补画一帧（底下垫着的是上一次停下的那一帧，不留黑）
            if (!running) h.post(() -> { if (scene != null && win != EGL14.EGL_NO_SURFACE) { render(!bgValid); EGL14.eglSwapBuffers(dpy, win); announce(); } });
            kick();
        });
    }

    /**
     * 重新接管：再报一次「已上屏」。父容器 GONE 时 SurfaceView 的 Surface 不会销毁，关掉再打开等不到 surfaceChanged，
     * 不在这里补报的话 WebView 一直停在不透明的底色，把壁纸和玻璃都盖住
     */
    void reannounce() {
        h.post(() -> {
            announceShown = true; dirty = true;
            if (!running && scene != null && win != EGL14.EGL_NO_SURFACE) { render(!bgValid); EGL14.eglSwapBuffers(dpy, win); announce(); }
            kick();
        });
    }

    /**
     * 交还给网页：场景作废。留着的话，重新接管时会先拿离开前的明暗画一帧就报「已上屏」，露出一下旧壁纸；
     * 作废后要等网页报来新场景才画、才报，头一份场景也直接落位，不演黄昏
     */
    void forget() {
        h.post(() -> { scene = null; themeSet = false; lastSky = -2; bgValid = false; announceShown = false; });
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
            scene = s;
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

    /** 主页的玻璃此刻的样子（网页每帧有变化才来；null / 空 = 不画） */
    void setGlass(JellyGL.Scene s) {
        h.post(() -> {
            if (jelly != null) jelly.setScene(s);
            dirty = true;
            kick();
        });
    }

    void pointer(android.view.MotionEvent e) { MoonDust m = md; if (m != null) m.pointer(e); }
    void parallax(float x, float y) { MoonDust m = md; if (m != null) m.parallax(x, y); }
    void setParallax(boolean on, float amp) { MoonDust m = md; if (m != null) m.setParallax(on, amp); }

    // ———————————————————————————— 帧循环 ————————————————————————————
    private void kick() {
        if (!running || scheduled || choreo == null || win == EGL14.EGL_NO_SURFACE) return;
        scheduled = true;
        h.removeCallbacks(wake);
        choreo.postFrameCallback(this);
    }
    private final Runnable wake = this::kick;

    @Override public void doFrame(long t) {
        scheduled = false;
        if (!running || scene == null || win == EGL14.EGL_NO_SURFACE || W <= 0 || H <= 0) return;
        lastT = t;
        boolean anim = false, wall = false;
        if (md != null && t >= mdDue) {
            // 只在壁纸可见时低频取系统热状态，不让温控查询挤进 UI 线程或在后台定时唤醒。
            if (t >= nextThermalRead) {
                nextThermalRead = t + 2_000_000_000L;
                try { thermal = ctx.getSystemService(PowerManager.class).getCurrentThermalStatus(); }
                catch (RuntimeException ignored) { thermal = PowerManager.THERMAL_STATUS_NONE; }
            }
            md.setBudget(thermal, curve != null);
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
        boolean cdue = glassDue != 0 && t >= glassDue;
        if ((wall || anim || dirty || cdue || !bgValid) && win != EGL14.EGL_NO_SURFACE && W > 0) {
            // 只有镜头在动时直接推近上一张合成图。玻璃要补画、玻璃移动、换壁纸都必须重合成。
            if (homeValid && !wall && !dirty && !cdue && bgValid) compose();
            else render(wall || !bgValid);
            EGL14.eglSwapBuffers(dpy, win);
            NativeWall.frames++;
            dirty = false;
            announce();
        }
        // 下一帧：壁纸要画的时刻、玻璃要补画的时刻，取早的那个
        long next = mdDue;
        if (glassDue != 0) next = Math.min(next, glassDue);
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
            wallGen++;
        }
        // 玻璃：该重画的先画进它自己的图层
        boolean gOn = jelly != null && jelly.hasOps();
        glassDue = 0;
        if (gOn) {
            try { glassDue = jelly.prepare(bg.tex, W, H, s.dpr, wallGen, System.nanoTime()); }
            catch (Throwable e) { gOn = false; restore(0); glassFailed("prepare", e); }
            // 玻璃在动的那一段每帧要重做模糊、重画图层，这一段的帧慢不算壁纸的账：月尘的「跟不上就降一档分辨率」只降不升，
            // 不拦着的话展开收起几次壁纸就一直糊下去
            MoonDust m = md;
            if (gOn && m != null && jelly.live()) m.perfHold();
        }
        boolean occluded = gOn && jelly.occludesAll();
        boolean pushed = pushS != 1 || pushD != 1;
        homeValid = pushed;
        int target = 0;
        if (pushed) { home.ensure(W, H); target = home.fb; }
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, target);
        GLES30.glViewport(0, 0, W, H);
        GLES30.glDisable(GLES30.GL_BLEND);
        if (!occluded) sprite(bg.tex, 0, 0, W, H, 0, 1, 1, 0, 1);
        if (gOn) jelly.draw(W, H);
        if (pushed) compose();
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

    /** 玻璃画到一半抛出来：剪裁、混合、帧缓冲都停在半路，摆回来，不然接下来的壁纸会跟着画坏 */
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
            try { if (jelly != null) jelly.release(); } catch (Throwable ignored) {}
            jelly = null;
            bg.release(); home.release();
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
